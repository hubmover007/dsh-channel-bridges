#!/usr/bin/env node
/**
 * DSH 微信一键接入脚本（扫码登录）
 *
 * 基于腾讯官方 iLink bot 协议（与 @tencent-weixin/openclaw-weixin 同一机制）：
 *   1. 向 https://ilinkai.weixin.qq.com 请求登录二维码
 *   2. 用手机微信扫码（或打开链接），可能需要输入手机上显示的数字验证码
 *   3. 轮询确认后取得 bot_token + api baseUrl + bot id
 *   4. 凭证写入 $DSH_HOME/weixin-accounts.json，重启 dsh web 即生效
 *
 * 用法：
 *   node setup-weixin.mjs                  # 完整流程
 *   node setup-weixin.mjs --accounts <path>   # 指定凭证文件
 *   node setup-weixin.mjs --timeout 300    # 等待扫码的最长秒数（默认 480）
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import QRCode from "qrcode";

const FIXED_BASE_URL = "https://ilinkai.weixin.qq.com";
const BOT_TYPE = "3";
const QR_POLL_TIMEOUT_MS = 35000;
const MAX_QR_REFRESH_COUNT = 3;

const ILINK_APP_ID = "bot";
const ILINK_APP_CLIENT_VERSION = String((0 << 16) | (1 << 8) | 0);

function commonHeaders() {
  return {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": ILINK_APP_CLIENT_VERSION,
  };
}

async function apiPost(baseUrl, endpoint, body) {
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}/${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...commonHeaders() },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return JSON.parse(await response.text());
}

async function apiGet(baseUrl, endpoint, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/${endpoint}`, {
      method: "GET",
      headers: commonHeaders(),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
    return JSON.parse(await response.text());
  } catch (error) {
    if (error?.name === "AbortError") return { status: "wait" };
    return { status: "wait" };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchQRCode(baseUrl, localTokenList) {
  const res = await apiPost(baseUrl, `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(BOT_TYPE)}`, {
    local_token_list: localTokenList ?? [],
  });
  if (!res.qrcode || !res.qrcode_img_content) throw new Error(`get_bot_qrcode 响应缺少字段：${JSON.stringify(res)}`);
  return res;
}

async function displayQRCode(url, pngPath) {
  try {
    const terminal = await QRCode.toString(url, { type: "terminal", small: true, margin: 0 });
    process.stdout.write(terminal.endsWith("\n") ? terminal : `${terminal}\n`);
  } catch (error) {
    console.log(`（终端二维码渲染失败：${error.message}）`);
  }
  try {
    await QRCode.toFile(pngPath, url, { width: 480, margin: 2 });
    console.log(`二维码图片已保存：${pngPath}`);
  } catch {
    /* 图片保存失败不影响流程 */
  }
  console.log(`\n授权链接：${url}`);
  console.log("（用手机微信扫码，或在手机/电脑浏览器打开链接；若提示验证码，输入手机微信上显示的数字）\n");
}

function askVerifyCode() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question("输入手机微信显示的数字验证码：", (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function parseArgs(argv) {
  const args = { accounts: undefined, timeout: undefined, png: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--accounts") args.accounts = argv[++i];
    else if (argv[i] === "--timeout") args.timeout = Number(argv[++i]);
    else if (argv[i] === "--png") args.png = argv[++i];
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("用法：node setup-weixin.mjs [--accounts <凭证文件>] [--timeout <秒>] [--png <二维码图片路径>]");
      process.exit(0);
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  const accountsFile = args.accounts || join(home, "weixin-accounts.json");
  const pngPath = args.png || join(process.cwd(), "weixin-qr.png");
  const timeoutMs = Math.max(args.timeout ?? 480, 10) * 1000;
  const deadline = Date.now() + timeoutMs;

  console.log("\n===== DSH × 微信 一键接入 =====\n");

  // 已有凭证？提示会覆盖
  try {
    const existing = JSON.parse(await readFile(accountsFile, "utf8"));
    if (existing?.token) {
      console.log(`检测到已有登录凭证（account=${existing.accountId ?? "?"}）。重新扫码将覆盖旧凭证。`);
    }
  } catch {
    /* 无旧凭证 */
  }

  console.log("[1/3] 正在向微信服务器申请登录二维码…");
  let qrResponse = await fetchQRCode(FIXED_BASE_URL, []);
  let qrcode = qrResponse.qrcode;
  let currentBaseUrl = FIXED_BASE_URL;
  let qrRefreshCount = 1;

  console.log("[2/3] 请用手机微信扫码（10 分钟内有效）：\n");
  await displayQRCode(qrResponse.qrcode_img_content, pngPath);

  let pendingVerifyCode = "";
  while (Date.now() < deadline) {
    let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
    if (pendingVerifyCode) endpoint += `&verify_code=${encodeURIComponent(pendingVerifyCode)}`;
    const statusResponse = await apiGet(currentBaseUrl, endpoint, QR_POLL_TIMEOUT_MS);
    const status = statusResponse.status;

    if (status === "wait") {
      /* 继续等待 */
    } else if (status === "scaned") {
      if (pendingVerifyCode) pendingVerifyCode = "";
      console.log("\n✅ 已扫码，正在验证…");
    } else if (status === "need_verifycode") {
      pendingVerifyCode = await askVerifyCode();
      continue;
    } else if (status === "expired") {
      qrRefreshCount += 1;
      if (qrRefreshCount > MAX_QR_REFRESH_COUNT) {
        console.error("\n✗ 二维码多次过期，请稍后重新运行。");
        process.exit(1);
      }
      console.log("\n⏳ 二维码已过期，正在刷新…");
      qrResponse = await fetchQRCode(currentBaseUrl, []);
      qrcode = qrResponse.qrcode;
      pendingVerifyCode = "";
      await displayQRCode(qrResponse.qrcode_img_content, pngPath);
    } else if (status === "binded_redirect") {
      console.log("\n✅ 该微信已连接过本 DSH，无需重复连接。");
      process.exit(0);
    } else if (status === "scaned_but_redirect") {
      if (statusResponse.redirect_host) {
        currentBaseUrl = `https://${statusResponse.redirect_host}`;
        console.log(`\n🔀 检测到接入点切换：${statusResponse.redirect_host}`);
      }
    } else if (status === "confirmed") {
      if (!statusResponse.ilink_bot_id) {
        console.error("\n✗ 登录失败：服务器未返回 ilink_bot_id。");
        process.exit(1);
      }
      const credential = {
        accountId: statusResponse.ilink_bot_id,
        token: statusResponse.bot_token,
        baseUrl: statusResponse.baseurl || currentBaseUrl,
        userId: statusResponse.ilink_user_id,
        updatedAt: new Date().toISOString(),
      };
      await mkdir(join(accountsFile, ".."), { recursive: true });
      await writeFile(accountsFile, JSON.stringify(credential, null, 2), "utf8");
      console.log(`\n[3/3] ✅ 微信登录成功！`);
      console.log(`      Bot ID:     ${credential.accountId}`);
      console.log(`      API 地址:   ${credential.baseUrl}`);
      console.log(`      凭证已写入 ${accountsFile}\n`);
      console.log("下一步：重启 dsh web 使插件生效。");
      console.log("  推荐：双击 scripts\\restart-dsh-web.cmd（计划任务托管）");
      console.log("  或：双击 work\\restart-dsh-web.cmd（同一方案的封装）");
      console.log("重启后给该微信发消息即可开始对话。\n");
      process.exit(0);
    } else {
      console.error(`\n✗ 登录失败：未知状态 ${JSON.stringify(statusResponse)}`);
      process.exit(1);
    }

    await new Promise((resolveSleep) => setTimeout(resolveSleep, 1000));
  }

  console.error("\n✗ 等待扫码超时，请重新运行本脚本。");
  process.exit(1);
}

main().catch((error) => {
  console.error(`\n✗ 失败：${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
