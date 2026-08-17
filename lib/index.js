// dsh-channel-bridges 聚合入口：重新导出三个通道桥接插件。
// 实际加载走 cordis.patch.yml 里的子路径（dsh-channel-bridges/interaction 等），
// 此文件仅作为包根导出与类型参考。
export { default as interactionBridge } from "./interaction-bridge.js";
export { default as feishuBridge } from "./feishu-bridge.js";
export { default as weixinBridge } from "./weixin-bridge.js";
