/**
 * dsh-weixin-bridge — 微信通道插件（DeepSeek Harness）
 *
 * 基于腾讯官方 iLink bot 协议（与 @tencent-weixin/openclaw-weixin 同一机制）：
 *   - 扫码登录（setup-weixin.mjs）获取 bot_token + api baseUrl + bot id
 *   - getUpdates 长轮询接收消息（get_updates_buf 断点续传）
 *   - sendMessage 发送回复（携带 inbound 的 context_token）
 *
 * 每个微信用户（from_user_id）对应一个独立的 DSH Agent 会话，会话落在
 * weixin-workspace 工作区；复用 Web 端同款 agent preset（默认 standard）。
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { installModelSelection } from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import z from "@deepseek-ai/schemastery";

/** 稳定插件名。 */
const name = "weixin-bridge";
/** 插件启动前必须就绪的宿主服务。 */
const inject = ["agents", "sessions", "agentDefaultModel", "agentPresets", "workspaceRegistry", "interactionBridge"];

/** 插件配置（由 cordis.patch.yml 中 weixin-bridge 行的 config 提供）。 */
const Config = z.object({
  /** 扫码登录凭证文件路径。留空默认 $DSH_HOME/weixin-accounts.json。 */
  accountsFile: z.string().default(""),
  /** 会话工作区名称（$workspaceRoot 下的目录名，也是 Workspace 标题）。 */
  workspaceName: z.string().default("weixin-workspace"),
  /** 工作区父目录。留空默认 $DSH_HOME/workspaces。 */
  workspaceRoot: z.string().default(""),
  /** 会话工作目录的显式覆盖（优先级最高）。留空则使用 workspaceName 对应的工作区。 */
  cwd: z.string().default(""),
  /** 每个会话挂载的 agent preset id。 */
  preset: z.string().default("standard"),
  /** 聊天↔会话映射的持久化文件路径。留空默认 $DSH_HOME/weixin-bridge.json。 */
  dataFile: z.string().default(""),
  /** 允许对话的用户 from_user_id 白名单；空列表 = 全部。 */
  allowUsers: z.array(z.string()).default([]),
  /** 收到消息后立即发送的"正在处理"提示；空字符串 = 不发送。 */
  ackText: z.string().default("收到，正在处理，请稍候…"),
  /** getUpdates 长轮询超时（毫秒）。 */
  longPollTimeoutMs: z.natural().default(35000),
  /** 连续失败退避阈值与时长。 */
  maxConsecutiveFailures: z.natural().default(3),
  backoffDelayMs: z.natural().default(30000),
});

// ── iLink bot 协议常量（与腾讯官方插件一致）─────────────────────
const FIXED_BASE_URL = "https://ilinkai.weixin.qq.com";
const ILINK_APP_ID = "bot";
const ILINK_APP_CLIENT_VERSION = String((0 << 16) | (1 << 8) | 0); // 0x00000100
const BOT_AGENT = "DSH/0.1.0";
const MessageItemType = { TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5 };
const MessageType = { USER: 1, BOT: 2 };
const MessageState = { FINISH: 2 };
const STALE_TOKEN_ERRCODE = 1004004; // 与官方插件一致的 token 失效错误码

/** X-WECHAT-UIN header：随机 uint32 -> 十进制字符串 -> base64。 */
function randomWechatUin() {
  const uint32 = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf-8").toString("base64");
}

function commonHeaders() {
  return {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": ILINK_APP_CLIENT_VERSION,
  };
}

async function apiPost(baseUrl, endpoint, body, token, timeoutMs) {
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}/${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      AuthorizationType: "ilink_bot_token",
      "X-WECHAT-UIN": randomWechatUin(),
      ...commonHeaders(),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs ?? 15000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return JSON.parse(await response.text());
}

function buildBaseInfo() {
  return { channel_version: "0.1.0", bot_agent: BOT_AGENT };
}

/**
 * 从消息的 item_list 提取正文文本（文本消息 + 语音转文字）。
 */
function extractText(msg) {
  const itemList = msg.item_list ?? [];
  for (const item of itemList) {
    if (item.type === MessageItemType.TEXT && item.text_item?.text != null) {
      return String(item.text_item.text);
    }
    if (item.type === MessageItemType.VOICE && item.voice_item?.text) {
      return String(item.voice_item.text);
    }
  }
  return "";
}

/**
 * 从会话事件日志解析它实际运行的 preset（创建后可能切换过）。
 */
function resolveSessionPreset(session, fallback) {
  for (let index = session.events.length - 1; index >= 0; index -= 1) {
    const event = session.events[index];
    if (event?.type === "agent-preset/selected") return event.data.agentPreset;
  }
  return session.header.agentPreset ?? fallback;
}

/** 汇总一个 turn 区间内的最终助手文本与结束原因。 */
function summarize(events, firstSeq) {
  let started = false;
  let text = "";
  let reason;
  for (const event of events) {
    if (event.seq < firstSeq) continue;
    if (event.type === "turn/start") {
      started = true;
      continue;
    }
    if (!started) continue;
    if (event.type === "assistant/message") {
      const joined = event.data.message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
      if (joined !== "") text = joined;
    }
    if (event.type === "turn/end") reason = event.data.reason;
  }
  return { text, reason };
}

/** 把 turn 结束原因转成给用户看的提示文本。 */
function describeOutcome(reason) {
  if (!reason) return "（本轮没有生成回复）";
  switch (reason.kind) {
    case "error":
      return `⚠️ 出错了：${reason.error?.message ?? reason.error?.code ?? "未知错误"}`;
    case "blocked":
      return "⛔ 本轮被拦截（权限/审批策略拒绝），未生成回复。";
    case "completed":
      return "（本轮已完成，但没有生成文本回复。）";
    default:
      return `（本轮结束：${reason.kind}）`;
  }
}

/** 帮助文本。 */
function helpText() {
  return [
    "🤖 我是你的 DSH 助手，直接发消息即可对话。",
    "",
    "可用命令：",
    "/help — 显示本帮助",
    "/new — 开启全新会话（清空上下文）",
    "/status — 显示当前会话状态",
  ].join("\n");
}

/**
 * 应用主体。
 * @param ctx - 插件上下文（宿主 services）。
 * @param config - 校验后的配置。
 */
function apply(ctx, config) {
  const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
  const accountsFile = config.accountsFile || join(dshHome, "weixin-accounts.json");
  const dataFile = config.dataFile || join(dshHome, "weixin-bridge.json");
  const contextTokenFile = join(dshHome, "weixin-context-tokens.json");
  const syncBufFile = join(dshHome, "weixin-getupdates-buf.json");
  const logTag = "[weixin-bridge]";

  /** chatId(from_user_id) -> { sessionId, preset, createdAt } 的持久化映射。 */
  let mapping = {};
  /** from_user_id -> context_token（inbound 下发，发送时必须原样回传）。 */
  let contextTokens = {};
  let getUpdatesBuf = "";
  const liveAgents = new Set();
  /** 被 /stop 打断的聊天（用于抑制该轮 turn 的总结回复）。 */
  const stoppedChats = new Set();

  // ── 工作区：微信会话统一落在 weixin-workspace ─────────────────
  let workspaceEntity = null;
  async function ensureWorkspace() {
    if (workspaceEntity) return workspaceEntity;
    const dir = resolve(config.workspaceRoot || join(dshHome, "workspaces"), config.workspaceName);
    await mkdir(dir, { recursive: true });
    const registry = ctx.get("workspaceRegistry");
    if (registry) {
      const workspace = await registry.create(dir, config.workspaceName);
      workspaceEntity = workspace;
      ctx.logger.info(`${logTag} 会话工作区：${workspace.path}（id=${workspace.id}）`);
    } else {
      workspaceEntity = { id: "", path: dir, attachSession: async () => {} };
    }
    return workspaceEntity;
  }

  /** 会话 cwd：显式配置优先，否则使用 weixin-workspace 工作区。 */
  async function sessionCwd() {
    return config.cwd ? resolve(config.cwd) : (await ensureWorkspace()).path;
  }

  /** 把会话挂到工作区（与 Web 端创建会话后的行为一致）。 */
  async function attachToWorkspace(sessionId) {
    const attempt = async () => {
      const workspace = await ensureWorkspace();
      await workspace.attachSession(sessionId);
    };
    try {
      await attempt();
    } catch (error) {
      await new Promise((resolveRetry) => setTimeout(resolveRetry, 1000));
      try {
        await attempt();
      } catch (error2) {
        ctx.logger.warn(`${logTag} 会话 ${sessionId} 挂载工作区失败：${error2 instanceof Error ? error2.message : String(error2)}`);
      }
    }
  }

  // ── 持久化 ──────────────────────────────────────────────────
  async function loadJson(file, fallback) {
    try {
      const raw = await readFile(file, "utf8");
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }
  async function saveJson(file, value) {
    try {
      await mkdir(join(file, ".."), { recursive: true });
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
      await rename(tmp, file);
    } catch (error) {
      ctx.logger.warn(`${logTag} 保存 ${file} 失败：${error.message}`);
    }
  }
  const loadMapping = async () => { mapping = await loadJson(dataFile, {}); };
  const saveMapping = async () => { await saveJson(dataFile, mapping); };
  const loadContextTokens = async () => { contextTokens = await loadJson(contextTokenFile, {}); };
  const saveContextTokens = async () => { await saveJson(contextTokenFile, contextTokens); };
  const loadSyncBuf = async () => {
    const saved = await loadJson(syncBufFile, null);
    if (saved && typeof saved.buf === "string") getUpdatesBuf = saved.buf;
  };
  const saveSyncBuf = async () => { await saveJson(syncBufFile, { buf: getUpdatesBuf }); };

  // ── Agent 会话管理（与 feishu-bridge 同构）────────────────────
  const defaultSelection = () => ctx.get("agentDefaultModel")?.currentSelection();

  function installSelection(agentCtx) {
    const agent = agentCtx.agent;
    const selection = {
      get current() {
        return defaultSelection();
      },
      set current(_next) {
        /* 桥接会话固定使用宿主默认模型 */
      },
      assembled: undefined,
    };
    installModelSelection(agent.ctx, selection);
  }

  async function setupAgent(agentCtx, presetId) {
    installSelection(agentCtx);
    const agentPresets = ctx.get("agentPresets");
    if (agentPresets) await agentPresets.mount(agentCtx, presetId);
  }

  function agentOptionsFor() {
    const selection = defaultSelection();
    return selection ? { provider: selection.provider, model: selection.model } : {};
  }

  async function createAgent(fromUserId) {
    const sessionId = SessionId(`weixin-${fromUserId}`);
    const preset = config.preset;
    const { agent } = await ctx.agents.create({
      sessionId,
      meta: { cwd: await sessionCwd() },
      agentOptions: agentOptionsFor(),
      setup: (agentCtx) => setupAgent(agentCtx, preset),
    });
    await attachToWorkspace(String(sessionId));
    mapping[fromUserId] = { sessionId: String(sessionId), preset, createdAt: Date.now() };
    liveAgents.add(agent);
    ctx.on("agent/disposed", (payload) => {
      if (payload?.agent === agent) liveAgents.delete(agent);
    });
    await saveMapping();
    return agent;
  }

  async function resumeAgent(fromUserId, record) {
    const { agent } = await ctx.agents.resume({
      resumeSessionId: record.sessionId,
      agentOptions: agentOptionsFor(),
      setup: async (agentCtx) => {
        const agentPresets = ctx.get("agentPresets");
        const preset = agentPresets
          ? resolveSessionPreset(agentCtx.agent.session, record.preset)
          : record.preset;
        await setupAgent(agentCtx, preset);
      },
    });
    await attachToWorkspace(record.sessionId);
    liveAgents.add(agent);
    ctx.on("agent/disposed", (payload) => {
      if (payload?.agent === agent) liveAgents.delete(agent);
    });
    return agent;
  }

  async function ensureAgent(fromUserId) {
    const record = mapping[fromUserId];
    if (record) {
      const live = ctx.agents.get(record.sessionId);
      if (live) return live;
      try {
        return await resumeAgent(fromUserId, record);
      } catch (error) {
        ctx.logger.warn(`${logTag} 恢复会话 ${record.sessionId} 失败（${error.message}），重新创建。`);
      }
    }
    return createAgent(fromUserId);
  }

  async function resetChat(fromUserId) {
    const record = mapping[fromUserId];
    if (!record) return false;
    const live = ctx.agents.get(record.sessionId);
    if (live) {
      try {
        await live.dispose();
      } catch (error) {
        ctx.logger.warn(`${logTag} 释放会话失败：${error.message}`);
      }
    }
    delete mapping[fromUserId];
    await saveMapping();
    return true;
  }

  // ── 消息处理 ────────────────────────────────────────────────
  async function sendReply(to, text, contextToken, replyTo) {
    void replyTo;
    const msg = {
      from_user_id: "",
      to_user_id: to,
      client_id: randomUUID(),
      message_type: MessageType.BOT,
      message_state: MessageState.FINISH,
      item_list: text ? [{ type: MessageItemType.TEXT, text_item: { text } }] : [],
      ...(contextToken ? { context_token: contextToken } : {}),
    };
    await apiPost(credentials.baseUrl, "ilink/bot/sendmessage", { msg, base_info: buildBaseInfo() }, credentials.token, 15000);
  }

  async function handleMessage(full) {
    const fromUserId = full.from_user_id ?? "";
    if (!fromUserId) return;
    if (config.allowUsers.length > 0 && !config.allowUsers.includes(fromUserId)) return;
    const content = extractText(full).trim();
    if (!content) return;
    const contextToken = full.context_token ?? contextTokens[fromUserId];
    if (contextToken) {
      contextTokens[fromUserId] = contextToken;
      await saveContextTokens();
    }

    // 交互桥接：当前聊天若有挂起问题（提问/审批），优先解析为答案
    const interaction = ctx.interactionBridge.tryResolve(fromUserId, content);
    if (interaction === "consumed") return;
    if (interaction === "retry") {
      await sendReply(fromUserId, "⏳ 当前有一个待回答的问题，请直接回复序号或选项文字。", contextToken).catch(() => {});
      return;
    }

    if (content.startsWith("/")) {
      const cmd = content.split(/\s+/)[0].toLowerCase();
      if (cmd === "/help") {
        await sendReply(fromUserId, helpText(), contextToken);
        return;
      }
      if (cmd === "/new") {
        const had = await resetChat(fromUserId);
        await sendReply(fromUserId, had ? "✅ 已开启全新会话，之前的上下文已清空。" : "ℹ️ 当前还没有历史会话。", contextToken);
        return;
      }
      if (cmd === "/status") {
        const record = mapping[fromUserId];
        const text = record
          ? `📋 会话：${record.sessionId}\nPreset：${record.preset}\n创建于：${new Date(record.createdAt).toLocaleString()}`
          : "📋 当前尚未创建会话。";
        await sendReply(fromUserId, text, contextToken);
        return;
      }
      if (cmd === "/stop") {
        const record = mapping[fromUserId];
        if (record) {
          const live = ctx.agents.get(record.sessionId);
          if (live) {
            stoppedChats.add(fromUserId);
            live.cancel({ kind: "user-interrupt", message: "stopped via weixin" });
            await sendReply(fromUserId, "🛑 已停止当前任务。", contextToken).catch(() => {});
            return;
          }
        }
        await sendReply(fromUserId, "ℹ️ 当前没有运行中的任务。", contextToken);
        return;
      }
    }

    if (config.ackText) {
      await sendReply(fromUserId, config.ackText, contextToken).catch(() => {});
    }

    try {
      const agent = await ensureAgent(fromUserId);
      const firstSeq = agent.session.seq;
      agent.followup(
        createUserMessage({
          content: [{ type: "text", text: content }],
          source: { kind: "user" },
        }),
      );
      await agent.whenIdle();
      await ctx.get("sessions").flush(agent.session);
      // 若该聊天刚被 /stop 打断，不再重复发送本轮总结
      if (stoppedChats.has(fromUserId)) {
        stoppedChats.delete(fromUserId);
        return;
      }
      const outcome = summarize(agent.session.events, firstSeq);
      const reply = outcome.text || describeOutcome(outcome.reason);
      if (reply.trim() !== "") {
        await sendReply(fromUserId, reply, contextToken);
      }
    } catch (error) {
      ctx.logger.error(`${logTag} 处理消息失败：`, error);
      await sendReply(fromUserId, `⚠️ 处理失败：${error instanceof Error ? error.message : String(error)}`, contextToken).catch(() => {});
    }
  }

  // ── getUpdates 长轮询主循环 ─────────────────────────────────
  let stopped = false;
  async function monitorLoop() {
    let consecutiveFailures = 0;
    let pausedUntil = 0;
    while (!stopped) {
      if (Date.now() < pausedUntil) {
        await sleep(Math.min(pausedUntil - Date.now(), 30000));
        continue;
      }
      try {
        const resp = await apiPost(
          credentials.baseUrl,
          "ilink/bot/getupdates",
          { get_updates_buf: getUpdatesBuf, base_info: buildBaseInfo() },
          credentials.token,
          config.longPollTimeoutMs,
        );
        if (resp.ret !== undefined && resp.ret !== 0 || resp.errcode !== undefined && resp.errcode !== 0) {
          if (resp.errcode === STALE_TOKEN_ERRCODE || resp.ret === STALE_TOKEN_ERRCODE) {
            pausedUntil = Date.now() + 30 * 60 * 1000;
            ctx.logger.error(`${logTag} 微信 token 已失效，暂停 30 分钟。请重新运行 setup-weixin.mjs 扫码登录。`);
            consecutiveFailures = 0;
            continue;
          }
          consecutiveFailures += 1;
          ctx.logger.warn(`${logTag} getUpdates 失败 ret=${resp.ret} errcode=${resp.errcode} errmsg=${resp.errmsg ?? ""}（${consecutiveFailures}/${config.maxConsecutiveFailures}）`);
          await sleep(consecutiveFailures >= config.maxConsecutiveFailures ? config.backoffDelayMs : 2000);
          continue;
        }
        consecutiveFailures = 0;
        if (resp.get_updates_buf != null && resp.get_updates_buf !== "" && resp.get_updates_buf !== getUpdatesBuf) {
          getUpdatesBuf = resp.get_updates_buf;
          await saveSyncBuf();
        }
        const list = resp.msgs ?? [];
        for (const full of list) {
          void enqueue(full.from_user_id ?? "", () => handleMessage(full)).catch((error) =>
            ctx.logger.error(`${logTag} 处理消息异常：`, error),
          );
        }
      } catch (error) {
        if (stopped) return;
        consecutiveFailures += 1;
        ctx.logger.warn(`${logTag} getUpdates 网络错误（${consecutiveFailures}/${config.maxConsecutiveFailures}）：${error instanceof Error ? error.message : String(error)}`);
        await sleep(consecutiveFailures >= config.maxConsecutiveFailures ? config.backoffDelayMs : 2000);
      }
    }
  }

  /** 每个用户一条处理链：同一用户的消息严格按到达顺序处理。 */
  const chains = new Map();
  function enqueue(userId, task) {
    const prev = chains.get(userId) ?? Promise.resolve();
    const next = prev.then(task, task);
    chains.set(
      userId,
      next.then(
        () => {},
        () => {},
      ),
    );
    return next;
  }

  function sleep(ms) {
    return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
  }

  // ── 启动 ────────────────────────────────────────────────────
  let credentials = null;
  ctx.effect(async () => {
    credentials = await loadJson(accountsFile, null);
    if (!credentials?.token || !credentials?.baseUrl) {
      ctx.logger.warn(`${logTag} 未找到微信登录凭证（${accountsFile}）。请运行 setup-weixin.mjs 扫码登录后重启。`);
      return;
    }
    // 注册到交互桥接：微信聊天可回答 DSH 的提问/审批（agent id 前缀 weixin-）
    ctx.interactionBridge.registerChannel("weixin-", (fromUserId, text) =>
      sendReply(fromUserId, text, contextTokens[fromUserId] ?? "").catch((error) =>
        ctx.logger.warn(`${logTag} 发送交互消息失败：${error instanceof Error ? error.message : String(error)}`),
      ),
    );
    ctx.logger.info(`${logTag} 已接入交互桥接（Web UI 与微信双通道）`);
    ctx.logger.info(`${logTag} v1 已加载（workspace=${config.workspaceName}，preset=${config.preset}，account=${credentials.accountId ?? "?"}）`);
    await loadMapping();
    await loadContextTokens();
    await loadSyncBuf();
    await sleep(1000); // 等 agent 相关服务稳定
    monitorLoop().catch((error) => ctx.logger.error(`${logTag} 轮询循环异常退出：`, error));
    return async () => {
      stopped = true;
      await saveMapping().catch(() => {});
      await saveContextTokens().catch(() => {});
      await saveSyncBuf().catch(() => {});
      await Promise.allSettled([...liveAgents].map((agent) => agent.dispose()));
    };
  });
}

export default { name, inject, Config, apply };
