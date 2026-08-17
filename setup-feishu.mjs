#!/usr/bin/env node
/**
 * DSH 飞书一键接入脚本（scan-to-create）
 *
 * 基于飞书开放平台官方 OAuth 设备码注册端点（accounts.feishu.cn/oauth/v1/app/registration），
 * 扫码/打开链接授权后自动创建"个人智能体"应用并取得 App ID / App Secret，
 * 然后自动写入 web profile 的 cordis.patch.yml（feishu-bridge 条目），
 * 最后只需重启 dsh web 即可与机器人对话。与 OpenClaw @openclaw/feishu 同一机制。
 *
 * 用法：
 *   node setup-feishu.mjs                  # 完整流程（默认飞书域名）
 *   node setup-feishu.mjs --domain lark    # 海外版 Lark
 *   node setup-feishu.mjs --patch <path>   # 指定 cordis.patch.yml 路径
 *   node setup-feishu.mjs --timeout 120    # 等待扫码的最长秒数（默认 600）
 */
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import QRCode from "qrcode";

const FEISHU_ACCOUNTS_URL = "https://accounts.feishu.cn";
const LARK_ACCOUNTS_URL = "https://accounts.larksuite.com";
const REGISTRATION_PATH = "/oauth/v1/app/registration";
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const DEFAULT_EXPIRE_SECONDS = 600;
const SCAN_TO_CREATE_TP = "ob_cli_app";

function accountsBaseUrl(domain) {
  return domain === "lark" ? LARK_ACCOUNTS_URL : FEISHU_ACCOUNTS_URL;
}

async function postRegistration(baseUrl, body) {
  const response = await fetch(`${baseUrl}${REGISTRATION_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return await response.json();
}

async function initRegistration(domain) {
  const res = await postRegistration(accountsBaseUrl(domain), { action: "init" });
  if (!res.supported_auth_methods?.includes("client_secret")) {
    throw new Error("当前环境不支持 client_secret 认证方式，无法一键创建。");
  }
}

async function beginRegistration(domain) {
  const res = await postRegistration(accountsBaseUrl(domain), {
    action: "begin",
    archetype: "PersonalAgent",
    auth_method: "client_secret",
    request_user_info: "open_id",
  });
  const qrUrl = new URL(res.verification_uri_complete);
  qrUrl.searchParams.set("from", "oc_onboard");
  qrUrl.searchParams.set("tp", SCAN_TO_CREATE_TP);
  return {
    deviceCode: res.device_code,
    qrUrl: qrUrl.toString(),
    userCode: res.user_code,
    interval: Number.isFinite(res.interval) ? res.interval : DEFAULT_POLL_INTERVAL_SECONDS,
    expireIn: Number.isFinite(res.expire_in) ? res.expire_in : DEFAULT_EXPIRE_SECONDS,
  };
}

async function pollRegistration({ deviceCode, interval, expireIn, initialDomain = "feishu", timeoutSeconds }) {
  let currentInterval = interval;
  let domain = initialDomain;
  let domainSwitched = false;
  const deadline = Date.now() + (timeoutSeconds ?? expireIn) * 1000;
  while (Date.now() < deadline) {
    let pollRes;
    try {
      pollRes = await postRegistration(accountsBaseUrl(domain), {
        action: "poll",
        device_code: deviceCode,
        tp: SCAN_TO_CREATE_TP,
      });
    } catch {
      await sleepMs(currentInterval * 1000);
      continue;
    }
    if (pollRes.user_info?.tenant_brand) {
      const isLark = pollRes.user_info.tenant_brand === "lark";
      if (!domainSwitched && isLark) {
        domain = "lark";
        domainSwitched = true;
        continue;
      }
    }
    if (pollRes.client_id && pollRes.client_secret) {
      return {
        status: "success",
        result: {
          appId: pollRes.client_id,
          appSecret: pollRes.client_secret,
          domain,
          openId: pollRes.user_info?.open_id,
        },
      };
    }
    if (pollRes.error) {
      if (pollRes.error === "authorization_pending") {
        /* 继续等待 */
      } else if (pollRes.error === "slow_down") {
        currentInterval += 5;
      } else if (pollRes.error === "access_denied") {
        return { status: "access_denied" };
      } else if (pollRes.error === "expired_token") {
        return { status: "expired" };
      } else {
        return { status: "error", message: `${pollRes.error}: ${pollRes.error_description ?? "unknown"}` };
      }
    }
    await sleepMs(currentInterval * 1000);
  }
  return { status: "timeout" };
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 终端二维码（无边框，保证可扫）。 */
async function printQr(url) {
  const output = await QRCode.toString(url, { type: "terminal", small: true, margin: 0 });
  process.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
}

/** 打开系统浏览器（尽力而为，失败不报错）。 */
function openBrowser(url) {
  try {
    const cmd = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.unref();
  } catch {
    /* ignore */
  }
}

/** 默认 patch 文件路径。 */
function defaultPatchFile() {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  return join(home, "profiles", "web", "cordis.patch.yml");
}

/** 把 appId/appSecret 写入 cordis.patch.yml 的 feishu-bridge 条目。 */
async function writeCredentials(patchFile, appId, appSecret) {
  let text = await readFile(patchFile, "utf8");
  const quote = (value) => `'${value.replace(/'/g, "''")}'`;
  const replaceField = (name, value) => {
    const pattern = new RegExp(`^(\\s*${name}:\\s*)(['"]).*?\\2`, "m");
    if (!pattern.test(text)) throw new Error(`在 ${patchFile} 中找不到 feishu-bridge 的 ${name} 字段，请先按 README 注册插件条目。`);
    text = text.replace(pattern, `$1${quote(value)}`);
  };
  replaceField("appId", appId);
  replaceField("appSecret", appSecret);
  await writeFile(patchFile, text, "utf8");
}

function parseArgs(argv) {
  const args = { domain: "feishu", patch: undefined, timeout: undefined, noBrowser: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--domain") args.domain = argv[++i] ?? "feishu";
    else if (arg === "--patch") args.patch = argv[++i];
    else if (arg === "--timeout") args.timeout = Number(argv[++i]);
    else if (arg === "--no-browser") args.noBrowser = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(`用法：node setup-feishu.mjs [--domain feishu|lark] [--patch <cordis.patch.yml>] [--timeout <秒>] [--no-browser]`);
      process.exit(0);
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const domain = args.domain === "lark" ? "lark" : "feishu";
  const patchFile = args.patch ?? defaultPatchFile();
  const brand = domain === "lark" ? "Lark" : "飞书";

  console.log(`\n===== DSH × ${brand} 一键接入 =====\n`);

  console.log("[1/4] 初始化注册环境…");
  await initRegistration(domain);

  console.log("[2/4] 正在创建应用…");
  const begin = await beginRegistration(domain);
  const openUrl = begin.qrUrl;

  console.log("\n请用" + (domain === "lark" ? " Lark" : " 飞书") + " App 扫码授权（或复制下面链接到手机/浏览器打开）：");
  console.log(`\n  授权链接: ${openUrl}`);
  console.log(`  授权码:   ${begin.userCode}\n`);
  try {
    await printQr(openUrl);
  } catch (error) {
    console.log(`（二维码渲染失败：${error.message}）`);
  }
  if (!args.noBrowser) openBrowser(openUrl);
  console.log(`\n等待授权（最长 ${args.timeout ?? begin.expireIn} 秒）…\n`);

  const outcome = await pollRegistration({
    deviceCode: begin.deviceCode,
    interval: begin.interval,
    expireIn: begin.expireIn,
    initialDomain: domain,
    timeoutSeconds: args.timeout,
  });

  if (outcome.status !== "success") {
    const messages = {
      access_denied: "授权被拒绝。",
      expired: "授权已过期，请重新运行本脚本。",
      timeout: "等待超时，请重新运行本脚本。",
      error: `注册失败：${outcome.message}`,
    };
    console.error(`\n✗ ${messages[outcome.status] ?? "未知错误"}\n`);
    process.exit(1);
  }

  const { appId, appSecret } = outcome.result;
  console.log(`[3/4] 应用创建成功！`);
  console.log(`      App ID:     ${appId}`);
  console.log(`      App Secret: ${appSecret}`);
  console.log(`      （凭证已写入 ${patchFile}）\n`);

  await writeCredentials(patchFile, appId, appSecret);

  console.log("[4/4] 配置完成。");
  console.log("──────────────────────────────────────────────");
  console.log("下一步：重启 dsh web 使插件生效。");
  console.log("  方式一（推荐）：双击 scripts\\restart-dsh-web.cmd（计划任务托管）");
  console.log("  方式二：双击 work\\restart-dsh-web.cmd（同一方案的封装）");
  console.log("重启后在飞书里搜索应用名称，即可开始对话。\n");
}

main().catch((error) => {
  console.error(`\n✗ 失败：${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
