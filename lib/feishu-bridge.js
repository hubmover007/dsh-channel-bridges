/**
 * dsh-feishu-bridge — 飞书长连接通道插件（DeepSeek Harness）
 *
 * 通过飞书开放平台的长连接（WebSocket）模式接收 im.message.receive_v1
 * 事件，把每条消息投递给一个按 chat_id 隔离的 DSH Agent 会话，并把
 * Agent 的回答通过飞书 API 发回原聊天。无需公网地址 / Webhook。
 *
 * 依赖的宿主服务：agents / sessions / agentDefaultModel / agentPresets。
 * 会话复用 Web 端同款 agent preset（默认 standard），因此机器人拥有与
 * Web UI 相同的工具集与提示词。
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { createLarkChannel, LoggerLevel } from "@larksuiteoapi/node-sdk";
import { installModelSelection } from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import z from "@deepseek-ai/schemastery";

/** 稳定插件名。 */
const name = "feishu-bridge";
/** 插件启动前必须就绪的宿主服务。 */
const inject = ["agents", "sessions", "agentDefaultModel", "agentPresets", "workspaceRegistry", "interactionBridge"];

/** 插件配置（由 cordis.patch.yml 中 feishu-bridge 行的 config 提供）。 */
const Config = z.object({
  /** 飞书自建应用的 App ID（cli_xxx）。留空则插件空闲。 */
  appId: z.string().default(""),
  /** 飞书自建应用的 App Secret。留空则插件空闲。 */
  appSecret: z.string().default(""),
  /** 每个会话挂载的 agent preset id。 */
  preset: z.string().default("standard"),
  /** 会话工作区名称（$workspaceRoot 下的目录名，也是 Workspace 标题）。
   *  飞书会话固定使用 feishu-workspace；后续微信通道可用 weixin-workspace。 */
  workspaceName: z.string().default("feishu-workspace"),
  /** 工作区父目录。留空默认 $DSH_HOME/workspaces。 */
  workspaceRoot: z.string().default(""),
  /** 会话工作目录的显式覆盖（优先级最高）。留空则使用 workspaceName 对应的工作区。 */
  cwd: z.string().default(""),
  /** 会话映射的持久化文件路径。留空默认 $DSH_HOME/feishu-bridge.json。 */
  dataFile: z.string().default(""),
  /** 群聊中是否要求 @机器人 才回复。 */
  groupRequireMention: z.boolean().default(true),
  /** 群聊中 @所有人 是否触发回复。 */
  respondToMentionAll: z.boolean().default(false),
  /** 单聊模式：open 全部 / disabled 关闭 / allowlist 仅白名单。 */
  dmMode: z.union([z.const("open"), z.const("disabled"), z.const("allowlist")]).default("open"),
  /** dmMode=allowlist 时允许的 sender open_id 列表。 */
  dmAllowlist: z.array(z.string()).default([]),
  /** 允许机器人发言的群 chat_id 白名单；空列表 = 全部。 */
  groupAllowlist: z.array(z.string()).default([]),
  /** 收到消息后立即发送的“正在处理”提示；空字符串 = 不发送。 */
  ackText: z.string().default("收到，正在处理，请稍候…"),
  /** SDK 日志级别。 */
  logLevel: z.union([z.const("trace"), z.const("debug"), z.const("info"), z.const("warn"), z.const("error")]).default("info"),
});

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

/**
 * 汇总一个 turn 区间内的最终助手文本与结束原因。
 * 与 headless runner 的 summarize 语义一致。
 */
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
    "/new — 在本聊天开启全新会话（清空上下文）",
    "/status — 显示当前会话状态",
  ].join("\n");
}

/**
 * 应用主体。
 * @param ctx - 插件上下文（宿主 services）。
 * @param config - 校验后的配置。
 */
function apply(ctx, config) {
  if (!config.appId || !config.appSecret) {
    ctx.logger.warn("[feishu-bridge] appId/appSecret 未配置，插件保持空闲。请在 web profile 的 cordis.patch.yml 中填写飞书应用凭证后重启。");
    return;
  }

  // 版本标记：重启后在宿主日志中应能看到本行，用于确认加载的是新版插件。
  ctx.logger.info(`[feishu-bridge] v2 已加载（workspace=${config.workspaceName}，preset=${config.preset}）`);

  const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
  const dataFile = config.dataFile || join(dshHome, "feishu-bridge.json");
  const logTag = "[feishu-bridge]";

  // 临时诊断：把消息/卡片事件写入 $DSH_HOME/card-debug.log，用于排查
  // "卡片点击无响应"（事件是否从飞书长连接到达）。诊断文件仅追加，随时可删。
  const diagFile = join(dshHome, "card-debug.log");
  function diag(kind, data) {
    const line = JSON.stringify({ t: Date.now(), kind, data });
    import("node:fs").then((fs) =>
      fs.appendFile(diagFile, line + "\n", () => {})
    ).catch(() => {});
  }

  /** chatId -> { sessionId, preset, createdAt } 的持久化映射。 */
  let mapping = {};
  const liveAgents = new Set();
  /** 被 /stop 打断的聊天（用于抑制该轮 turn 的总结回复）。 */
  const stoppedChats = new Set();

  // ── 工作区：飞书会话统一落在 feishu-workspace ─────────────────
  // 工作区目录不存在时先创建再注册到 ctx.workspaceRegistry，此后所有
  // 飞书会话的 cwd 都指向它，Web UI 的会话列表会按工作区分组显示。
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

  /** 会话 cwd：显式配置优先，否则使用 feishu-workspace 工作区。 */
  async function sessionCwd() {
    return config.cwd ? resolve(config.cwd) : (await ensureWorkspace()).path;
  }

  /**
   * 把会话挂到工作区（与 Web 端创建会话后的行为一致）。
   * attach 需要持久化 header 可读，失败时延迟重试一次；仍失败只告警不阻断回复。
   */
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

  // ── 映射持久化 ──────────────────────────────────────────────
  async function loadMapping() {
    try {
      const raw = await readFile(dataFile, "utf8");
      const parsed = JSON.parse(raw);
      mapping = parsed && typeof parsed === "object" ? parsed : {};
    } catch (error) {
      if (error?.code !== "ENOENT") ctx.logger.warn(`${logTag} 读取映射失败：${error.message}`);
      mapping = {};
    }
  }

  async function saveMapping() {
    try {
      await mkdir(join(dataFile, ".."), { recursive: true });
      const tmp = `${dataFile}.tmp`;
      await writeFile(tmp, JSON.stringify(mapping, null, 2), "utf8");
      await rename(tmp, dataFile);
    } catch (error) {
      ctx.logger.warn(`${logTag} 保存映射失败：${error.message}`);
    }
  }

  // ── Agent 会话管理 ──────────────────────────────────────────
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

  async function createAgent(chatId) {
    const sessionId = SessionId(`feishu-${chatId}`);
    const preset = config.preset;
    const { agent } = await ctx.agents.create({
      sessionId,
      meta: { cwd: await sessionCwd() },
      agentOptions: agentOptionsFor(),
      setup: (agentCtx) => setupAgent(agentCtx, preset),
    });
    await attachToWorkspace(String(sessionId));
    mapping[chatId] = { sessionId: String(sessionId), preset, createdAt: Date.now() };
    liveAgents.add(agent);
    ctx.on("agent/disposed", (payload) => {
      if (payload?.agent === agent) liveAgents.delete(agent);
    });
    await saveMapping();
    return agent;
  }

  async function resumeAgent(chatId, record) {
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

  async function ensureAgent(chatId) {
    const record = mapping[chatId];
    if (record) {
      const live = ctx.agents.get(record.sessionId);
      if (live) return live;
      try {
        return await resumeAgent(chatId, record);
      } catch (error) {
        ctx.logger.warn(`${logTag} 恢复会话 ${record.sessionId} 失败（${error.message}），重新创建。`);
      }
    }
    return createAgent(chatId);
  }

  async function resetChat(chatId) {
    const record = mapping[chatId];
    if (!record) return false;
    const live = ctx.agents.get(record.sessionId);
    if (live) {
      try {
        await live.dispose();
      } catch (error) {
        ctx.logger.warn(`${logTag} 释放会话失败：${error.message}`);
      }
    }
    delete mapping[chatId];
    await saveMapping();
    return true;
  }

  // ── 消息处理 ────────────────────────────────────────────────
  async function handleMessage(msg) {
    const content = (msg.content ?? "").trim();
    if (!content) return;

    // 交互桥接：当前聊天若有挂起问题（提问/审批），优先解析为答案
    const interaction = ctx.interactionBridge.tryResolve(msg.chatId, content);
    if (interaction === "consumed") return;
    if (interaction === "retry") {
      await channel
        .send(msg.chatId, { text: "⏳ 当前有一个待回答的问题，请直接回复序号或选项文字。" }, { replyTo: msg.messageId })
        .catch(() => {});
      return;
    }

    if (content.startsWith("/")) {
      const cmd = content.split(/\s+/)[0].toLowerCase();
      if (cmd === "/help") {
        await channel.send(msg.chatId, { text: helpText() }, { replyTo: msg.messageId });
        return;
      }
      if (cmd === "/new") {
        const had = await resetChat(msg.chatId);
        await channel.send(
          msg.chatId,
          { text: had ? "✅ 已开启全新会话，之前的上下文已清空。" : "ℹ️ 当前聊天还没有历史会话。" },
          { replyTo: msg.messageId },
        );
        return;
      }
      if (cmd === "/status") {
        const record = mapping[msg.chatId];
        const text = record
          ? `📋 会话：${record.sessionId}\nPreset：${record.preset}\n创建于：${new Date(record.createdAt).toLocaleString()}`
          : "📋 当前聊天尚未创建会话。";
        await channel.send(msg.chatId, { text }, { replyTo: msg.messageId });
        return;
      }
      if (cmd === "/stop") {
        const record = mapping[msg.chatId];
        if (record) {
          const live = ctx.agents.get(record.sessionId);
          if (live) {
            stoppedChats.add(msg.chatId);
            live.cancel({ kind: "user-interrupt", message: "stopped via feishu" });
            await channel.send(msg.chatId, { text: "🛑 已停止当前任务。" }, { replyTo: msg.messageId }).catch(() => {});
            return;
          }
        }
        await channel.send(msg.chatId, { text: "ℹ️ 当前没有运行中的任务。" }, { replyTo: msg.messageId });
        return;
      }
    }

    if (config.ackText) {
      await channel.send(msg.chatId, { text: config.ackText }, { replyTo: msg.messageId }).catch(() => {});
    }

    try {
      const agent = await ensureAgent(msg.chatId);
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
      if (stoppedChats.has(msg.chatId)) {
        stoppedChats.delete(msg.chatId);
        return;
      }
      const outcome = summarize(agent.session.events, firstSeq);
      const reply = outcome.text || describeOutcome(outcome.reason);
      if (reply.trim() !== "") {
        await channel.send(msg.chatId, { markdown: reply }, { replyTo: msg.messageId });
      }
    } catch (error) {
      ctx.logger.error(`${logTag} 处理消息失败：`, error);
      await channel
        .send(msg.chatId, { text: `⚠️ 处理失败：${error instanceof Error ? error.message : String(error)}` }, { replyTo: msg.messageId })
        .catch(() => {});
    }
  }

  // ── 飞书长连接 ──────────────────────────────────────────────
  //
  // WS 帧泵会串行等待每个事件的 handler 返回：如果 handler 一直不返回，
  // 整个连接（包括其他聊天的消息）都会被阻塞。因此消息处理必须
  // fire-and-forget，立即向飞书回 ack；同一聊天内的串行化由下面的
  // per-chat 链保证，跨聊天的去重由 SDK 的 SeenCache/ProcessingLock 兜底。
  const channel = createLarkChannel({
    appId: config.appId,
    appSecret: config.appSecret,
    loggerLevel: LoggerLevel[config.logLevel.toUpperCase()] ?? LoggerLevel.info,
    policy: {
      groupAllowlist: config.groupAllowlist,
      requireMention: config.groupRequireMention,
      respondToMentionAll: config.respondToMentionAll,
      dmMode: config.dmMode,
      dmAllowlist: config.dmAllowlist,
    },
  });

  /** 每个 chatId 一条处理链：同一聊天的消息严格按到达顺序处理。 */
  const chains = new Map();
  function enqueue(chatId, task) {
    const prev = chains.get(chatId) ?? Promise.resolve();
    const next = prev.then(task, task);
    chains.set(
      chatId,
      next.then(
        () => {},
        () => {},
      ),
    );
    return next;
  }

  channel.on("message", (msg) => {
    diag("message", { chatId: msg.chatId, content: String(msg.content ?? "").slice(0, 80) });
    const content = (msg.content ?? "").trim();
    // 中断命令：即时执行，不走 per-chat 串行链——否则会被卡住的 whenIdle 阻塞，
    // 起不到"打断死锁"的作用（与 cardAction 同一个原因）。
    if (content === "/stop" || content === "/cancel" || content === "停止" || content === "取消") {
      void handleStopCommand(msg.chatId).catch((error) =>
        ctx.logger.error(`${logTag} handleStopCommand 异常：`, error),
      );
      return;
    }
    void enqueue(msg.chatId, () => handleMessage(msg)).catch((error) =>
      ctx.logger.error(`${logTag} handleMessage 异常：`, error),
    );
  });

  /**
   * 中断当前 chat 的运行中任务（与 Web UI 的停止按钮一致）。
   * 直接调用 live agent 的 cancel，不依赖串行链。
   */
  async function handleStopCommand(chatId) {
    const record = mapping[chatId];
    if (!record) {
      await channel.send(chatId, { text: "ℹ️ 当前聊天还没有会话。" }, {}).catch(() => {});
      return;
    }
    const agent = ctx.agents.get(record.sessionId);
    if (!agent) {
      await channel.send(chatId, { text: "ℹ️ 当前没有运行中的任务。" }, {}).catch(() => {});
      return;
    }
    if (typeof agent.cancel !== "function") {
      await channel.send(chatId, { text: "⚠️ 当前 agent 不支持中断。" }, {}).catch(() => {});
      return;
    }
    agent.cancel({ kind: "user" }, { keepInbox: true });
    await channel.send(chatId, { text: "⏹️ 已中断当前任务。" }, {}).catch(() => {});
  }

  // ── 卡片交互：问题/审批按钮回调 ────────────────────────────────
  // 卡片按钮 value 由 interaction-bridge 生成：
  //   { v:1, qid:<questionId>, i:<optionIndex> }  单选
  //   { v:1, qid:'approval', approval:'approved'|'rejected' }  审批
  // 点击后直接结算挂起问题，无需用户打字回序号。
  // 注意：卡片回调必须「即时」处理，不能进 per-chat 串行链（enqueue）。
  // 否则会死锁：message 的 handleMessage 卡在 await agent.whenIdle() 等待
  // 用户回答，而 cardAction 排在链后永远轮不到 —— pending 只能超时。
  channel.on("cardAction", (evt) => {
    diag("cardAction", { chatId: evt.chatId, action: evt.action });
    void handleCardAction(evt).catch((error) =>
      ctx.logger.error(`${logTag} handleCardAction 异常：`, error),
    );
  });

  async function handleCardAction(evt) {
    const value = evt.action?.value;
    if (!value || value.v !== 1) return;
    const result = ctx.interactionBridge.resolveByAction(evt.chatId, value);
    if (result === "consumed") {
      await channel
        .send(evt.chatId, { text: "✅ 已收到你的选择，继续处理中…" }, {})
        .catch(() => {});
      return;
    }
    if (result === "mismatch") {
      await channel
        .send(evt.chatId, { text: "⚠️ 该按钮与当前待回答的问题不匹配，请忽略。" }, {})
        .catch(() => {});
      return;
    }
    // none：没有挂起问题（可能已过期）
    await channel
      .send(evt.chatId, { text: "⏳ 这个问题已过期或不存在，请重新发起提问。" }, {})
      .catch(() => {});
  }

  channel.on("reconnecting", () => ctx.logger.warn(`${logTag} 飞书长连接重连中…`));
  channel.on("reconnected", () => ctx.logger.info(`${logTag} 飞书长连接已重连`));

  // 注册到交互桥接：飞书聊天可回答 DSH 的提问/审批（agent id 前缀 feishu-）
  // payload 为 { text, card } 对象：支持卡片的通道发卡片，否则回退文本。
  ctx.interactionBridge.registerChannel("feishu-", (chatId, payload) => {
    if (payload && typeof payload === "object" && payload.card) {
      return channel
        .send(chatId, { card: payload.card }, {})
        .catch((error) => ctx.logger.warn(`${logTag} 发送交互卡片失败：${error instanceof Error ? error.message : String(error)}`));
    }
    const text = payload && typeof payload === "object" ? payload.text ?? String(payload) : String(payload);
    return channel
      .send(chatId, { text }, {})
      .catch((error) => ctx.logger.warn(`${logTag} 发送交互消息失败：${error instanceof Error ? error.message : String(error)}`));
  });
  ctx.logger.info(`${logTag} 已接入交互桥接（Web UI 与飞书双通道，支持卡片交互）`);

  ctx.effect(async () => {
    await loadMapping();
    const connected = channel
      .connect()
      .then(() => ctx.logger.info(`${logTag} 已连接飞书长连接，等待消息（appId=${config.appId}）`))
      .catch((error) => ctx.logger.error(`${logTag} 连接飞书长连接失败：${error instanceof Error ? error.message : String(error)}`));
    return async () => {
      try {
        channel.disconnect();
      } catch (error) {
        ctx.logger.warn(`${logTag} 断开连接失败：${error instanceof Error ? error.message : String(error)}`);
      }
      await Promise.allSettled([...liveAgents].map((agent) => agent.dispose()));
      await connected.catch(() => {});
      await saveMapping().catch(() => {});
    };
  });
}

export default { name, inject, Config, apply };
