/**
 * dsh-interaction-bridge — 交互桥接插件（DeepSeek Harness）
 *
 * 把 DSH 的"用户交互"（ask_user_question 提问、工具审批 approval）路由到
 * 外部聊天通道（飞书 / 微信），同时保留 Web UI 的原路径：
 *
 *   - user-questions：monkey-patch UserQuestionService.prototype.ask
 *     （原型级替换，对所有作用域/实例生效，规避 cordis isolate 隔离）。
 *     来自桥接会话（agent id 带通道前缀）的提问走聊天通道；其他会话调用
 *     原 ask 继续走 Web。
 *   - approval：用 prepend 注册 approval/request waterfall 监听，桥接
 *     会话先应答；Web 会话调用 next() 放行给 host-apiproxy。
 *
 * 聊天通道插件（dsh-feishu-bridge / dsh-weixin-bridge）通过
 * ctx.interactionBridge.registerChannel() 注册自己；收到消息时先调用
 * tryResolve() 判断是否为挂起问题的答案。
 */
import { Service } from "@deepseek-ai/cordis";
import UserQuestionService from "@deepseek-ai/dsh-user-questions";

/** 稳定插件名。 */
const name = "interaction-bridge";
/** 插件启动前必须就绪的宿主服务。 */
const inject = ["userQuestions"];

/** 审批结果的合法取值（与 dsh-user-approval 的 OUTCOMES 一致）。 */
const APPROVAL_OUTCOMES = ["approved", "rejected", "cancelled", "unavailable"];

/** 挂起中的问题记录。 */
class PendingQuestion {
  constructor({ settle, reject, question, signal, onSettled, onAbortNotice }) {
    this.settleOnce = settle;
    this.rejectOnce = reject;
    this.question = question;
    this.settled = false;
    this.onAbort = () => {
      this.finish();
      // abort 必须走 reject（而非 resolve 一个 Error 对象），否则上层
      // `[...answer.selected]` 会把 Error 当答案展开，抛 "answer.selected
      // is not iterable" 这种误导性 TypeError。
      const error = new Error("ask_user_question was aborted before the user answered");
      if (this.rejectOnce) this.rejectOnce(error);
      else this.settleOnce(error);
      try {
        onAbortNotice?.();
      } catch {
        /* 通知失败不影响主流程 */
      }
    };
    this.onSettled = onSettled;
    if (signal) {
      if (signal.aborted) {
        this.onAbort();
      } else {
        signal.addEventListener("abort", this.onAbort, { once: true });
      }
    }
  }
  finish() {
    if (this.settled) return;
    this.settled = true;
    if (this.question.signal) this.question.signal.removeEventListener("abort", this.onAbort);
    this.onSettled?.();
  }
}

/** 交互桥接服务：通道注册 + 提问/审批的挂起与解析。 */
class InteractionBridgeService extends Service {
  channels = /* @__PURE__ */ new Map();
  pendings = /* @__PURE__ */ new Map();

  constructor(ctx) {
    super(ctx, "interactionBridge");
  }

  /**
   * 注册一个聊天通道。
   * @param prefix - agent id 前缀（如 "feishu-" / "weixin-"）。
   * @param send - (chatKey, text) => Promise，向该聊天发送消息。
   */
  registerChannel(prefix, send) {
    if (this.channels.has(prefix)) throw new Error(`interaction-bridge: channel ${JSON.stringify(prefix)} already registered`);
    this.channels.set(prefix, send);
    return () => {
      this.channels.delete(prefix);
    };
  }

  /** 按 agent id 匹配通道，返回 { chatKey, send } 或 undefined。 */
  channelForAgent(agentId) {
    for (const [prefix, send] of this.channels) {
      if (agentId.startsWith(prefix)) {
        return { chatKey: agentId.slice(prefix.length), send };
      }
    }
    return undefined;
  }

  /**
   * 通道收到新消息时调用：若该聊天有挂起问题，尝试把消息解析为答案。
   * @returns "consumed"（已回答）/ "retry"（有挂起问题但消息不是答案）/ "none"
   */
  tryResolve(chatKey, content) {
    const pending = this.pendings.get(chatKey);
    if (!pending) return "none";
    const parsed = parseAnswer(content, pending.question);
    if (!parsed) return "retry";
    pending.finish();
    this.pendings.delete(chatKey);
    pending.settleOnce(parsed);
    return "consumed";
  }

  /**
   * 通道收到卡片按钮回调时调用：从按钮 value 直接解析答案（不经文本解析）。
   * @param chatKey - 聊天标识
   * @param value - 按钮携带的 value（{ v, qid, i } 或 { v, qid, custom } 或 approval 类）
   * @returns "consumed"（已回答）/ "mismatch"（qid 不匹配，非本问题）/ "none"（无挂起）
   */
  resolveByAction(chatKey, value) {
    const pending = this.pendings.get(chatKey);
    if (!pending) return "none";
    const qid = value?.qid;
    if (qid !== undefined && qid !== pending.question.id) return "mismatch";

    // 审批类：value.approval 直接对应审批结果
    if (pending.question.kind === "approval") {
      const outcome = value?.approval;
      if (!APPROVAL_OUTCOMES.includes(outcome)) return "mismatch";
      pending.finish();
      this.pendings.delete(chatKey);
      pending.settleOnce(outcome);
      return "consumed";
    }

    // 单选按钮：value.i 指向选项下标
    const options = pending.question.options ?? [];
    if (typeof value?.i === "number" && options[value.i]) {
      const answer = { id: pending.question.id, selected: [options[value.i].label] };
      pending.finish();
      this.pendings.delete(chatKey);
      pending.settleOnce(answer);
      return "consumed";
    }
    // 自定义答案按钮：value.custom 即文本答案
    if (typeof value?.custom === "string" && value.custom !== "") {
      const answer = { id: pending.question.id, selected: [], custom: value.custom };
      pending.finish();
      this.pendings.delete(chatKey);
      pending.settleOnce(answer);
      return "consumed";
    }
    return "mismatch";
  }

  /** 取消某聊天的挂起问题。 */
  cancelPending(chatKey) {
    const pending = this.pendings.get(chatKey);
    if (!pending) return;
    pending.finish();
    this.pendings.delete(chatKey);
    pending.settleOnce(new Error("interaction cancelled by channel"));
  }

  /** 通过聊天通道询问一个问题，等待用户回复。 */
  async askQuestion(channel, question, signal) {
    const payload = { text: renderQuestion(question), card: renderQuestionCard(question) };
    await channel.send(channel.chatKey, payload);
    return new Promise((resolve, reject) => {
      const pending = new PendingQuestion({
        settle: resolve,
        reject,
        question: { ...question, signal },
        signal,
        onSettled: () => {
          if (this.pendings.get(channel.chatKey) === pending) this.pendings.delete(channel.chatKey);
        },
        onAbortNotice: () => {
          // 问题被取消/超时时尽量通知用户，避免"发了序号没反应"
          channel
            .send(channel.chatKey, { text: "⏳ 刚才的问题已过期（会话已结束），请重新发起提问。" })
            .catch(() => {});
        },
      });
      this.pendings.set(channel.chatKey, pending);
    });
  }

  /** 通过聊天通道发起一次工具审批。 */
  async askApproval(channel, req) {
    const payload = { text: renderApproval(req), card: renderApprovalCard(req) };
    await channel.send(channel.chatKey, payload);
    return new Promise((resolve) => {
      const settle = (outcome) => {
        if (this.pendings.get(channel.chatKey) === pending) this.pendings.delete(channel.chatKey);
        pending.finish();
        resolve(outcome);
      };
      const pending = new PendingQuestion({
        settle: (answer) => {
          const label = answer?.selected?.[0];
          settle(APPROVAL_OUTCOMES.includes(label) ? label : "unavailable");
        },
        reject: () => settle("unavailable"),
        question: { kind: "approval", signal: req.signal },
        signal: req.signal,
        onSettled: () => {
          if (this.pendings.get(channel.chatKey) === pending) this.pendings.delete(channel.chatKey);
        },
        onAbortNotice: () => {
          channel
            .send(channel.chatKey, { text: "⏳ 刚才的审批请求已过期（会话已结束）。" })
            .catch(() => {});
        },
      });
      this.pendings.set(channel.chatKey, pending);
      if (req.signal?.aborted) settle("cancelled");
    });
  }
}

/** 把一条消息解析为问题答案；无法解析返回 null。 */
function parseAnswer(content, question) {
  const text = (content ?? "").trim();
  if (!text) return null;
  const options = question.options ?? [];
  const multiSelect = question.multiSelect === true;

  if (options.length > 0) {
    const labels = options.map((option) => option.label);
    const tokens = text.split(/[,，\s、]+/).filter(Boolean);
    const selected = [];
    for (const token of tokens) {
      if (/^\d+$/.test(token)) {
        const index = Number(token) - 1;
        if (index >= 0 && index < options.length) selected.push(labels[index]);
      } else {
        const exact = labels.find((label) => label === token);
        if (exact) selected.push(exact);
      }
    }
    if (selected.length === 0) return null;
    if (!multiSelect && selected.length > 1) return null;
    return { id: question.id, selected: [...new Set(selected)] };
  }

  // 自由文本问题：整条消息即答案
  return { id: question.id, selected: [], custom: text };
}

/** 渲染问题文本（含选项序号）。 */
function renderQuestion(question) {
  const lines = ["🤔 需要你的回答：", ""];
  if (question.header) lines.push(`【${question.header}】`);
  lines.push(question.question);
  const options = question.options ?? [];
  if (options.length > 0) {
    lines.push("", "选项：");
    options.forEach((option, index) => {
      lines.push(`${index + 1}. ${option.label}${option.desc ? `（${option.desc}）` : ""}`);
    });
    lines.push("", question.multiSelect === true ? "请回复序号（可多个，如：1,3）或选项文字。" : "请回复序号（如：1）或选项文字。");
  } else {
    lines.push("", "请直接回复你的答案。");
  }
  return lines.join("\n");
}

/** 渲染审批请求文本。 */
function renderApproval(req) {
  const lines = ["🔐 需要你的审批：", ""];
  if (req.toolName) lines.push(`工具：${req.toolName}`);
  if (req.reason) lines.push(`原因：${req.reason}`);
  lines.push("", "回复 1（或“批准”）同意，回复 2（或“拒绝”）拒绝。");
  return lines.join("\n");
}

/**
 * 渲染问题为飞书交互卡片（按钮即选项）。
 * 按钮 value：{ v: 1, qid: <question.id>, i: <optionIndex> }
 * 仅单选/审批走按钮；多选与自由文本回退文本输入（卡片内注明）。
 * 纯 JSON，不依赖飞书 SDK——由通道插件选择发送方式。
 */
function renderQuestionCard(question) {
  const options = question.options ?? [];
  const multiSelect = question.multiSelect === true;
  const elements = [];
  if (question.header) {
    elements.push({
      tag: "div",
      text: { tag: "lark_md", content: `**【${question.header}】**` },
    });
  }
  elements.push({
    tag: "div",
    text: { tag: "lark_md", content: question.question },
  });
  if (options.length > 0 && !multiSelect) {
    elements.push({
      tag: "action",
      actions: options.map((option, index) => ({
        tag: "button",
        text: { tag: "plain_text", content: option.label },
        type: index === 0 ? "primary" : "default",
        value: { v: 1, qid: question.id, i: index },
      })),
    });
    const descs = options
      .map((option, index) => `${index + 1}. ${option.label}${option.desc ? `（${option.desc}）` : ""}`)
      .join("\n");
    elements.push({
      tag: "div",
      text: { tag: "lark_md", content: `也可直接回复序号：\n${descs}` },
    });
  } else if (options.length > 0) {
    const descs = options
      .map((option, index) => `${index + 1}. ${option.label}${option.desc ? `（${option.desc}）` : ""}`)
      .join("\n");
    elements.push({
      tag: "div",
      text: { tag: "lark_md", content: `多选问题，请回复序号（可多个，如：1,3）或选项文字：\n${descs}` },
    });
  } else {
    elements.push({
      tag: "div",
      text: { tag: "lark_md", content: "请直接输入你的回答。" },
    });
  }
  return {
    config: { wide_screen_mode: true },
    header: { template: "blue", title: { tag: "plain_text", content: "🤔 需要你的回答" } },
    elements,
  };
}

/** 渲染审批请求为飞书交互卡片（✅ 批准 / ❌ 拒绝 两个按钮）。 */
function renderApprovalCard(req) {
  const lines = [];
  if (req.toolName) lines.push(`**工具**：${req.toolName}`);
  if (req.reason) lines.push(`**原因**：${req.reason}`);
  return {
    config: { wide_screen_mode: true },
    header: { template: "orange", title: { tag: "plain_text", content: "🔐 需要你的审批" } },
    elements: [
      { tag: "div", text: { tag: "lark_md", content: lines.join("\n") || "请审批此操作。" } },
      {
        tag: "action",
        actions: [
          { tag: "button", text: { tag: "plain_text", content: "✅ 批准" }, type: "primary", value: { v: 1, qid: "approval", approval: "approved" } },
          { tag: "button", text: { tag: "plain_text", content: "❌ 拒绝" }, type: "danger", value: { v: 1, qid: "approval", approval: "rejected" } },
        ],
      },
    ],
  };
}

/**
 * 应用主体：monkey-patch ask + prepend approval 监听。
 */
function apply(ctx) {
  const service = new InteractionBridgeService(ctx);
  ctx.logger.info("[interaction-bridge] 已启动，等待通道注册…");

  // ── 1. user-questions：原型级 ask 路由（规避 isolate/实例差异）────
  const originalAsk = UserQuestionService.prototype.ask;
  const bridgedAsk = async function (request) {
    const agentId = request.agent?.id ?? "";
    const channel = service.channelForAgent(agentId);
    if (!channel) return originalAsk.call(this, request);
    const answers = [];
    for (const question of request.questions) {
      const answer = await service.askQuestion(channel, question, request.signal);
      answers.push(answer);
    }
    return { answers };
  };
  UserQuestionService.prototype.ask = bridgedAsk;
  ctx.logger.info("[interaction-bridge] user-questions ask 已路由（Web + 桥接通道双通道）");

  // ── 2. approval：prepend waterfall 监听（桥接会话先应答）──────
  const disposeApproval = ctx.on(
    "approval/request",
    (req, next) => {
      const agentId = req.agent?.id ?? "";
      const channel = service.channelForAgent(agentId);
      if (!channel) return next();
      return service.askApproval(channel, req);
    },
    { prepend: true },
  );

  ctx.effect(() => () => {
    disposeApproval();
    if (UserQuestionService.prototype.ask === bridgedAsk) {
      UserQuestionService.prototype.ask = originalAsk;
    }
    for (const chatKey of [...service.pendings.keys()]) service.cancelPending(chatKey);
  });
}

export default { name, inject, apply };
