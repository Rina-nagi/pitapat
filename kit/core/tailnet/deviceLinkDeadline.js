const { COMMAND_TIMEOUT_MS } = require('./TailscaleCommand');

// 一次对另一台设备的链接请求（加入、递卡）最多等这么久。
const REQUEST_TIMEOUT_MS = 10000;
// 后台在两段都等满以后才回码：它还要写一行 JSON、再经本机 HTTP 回到桌面，
// 那是毫秒级的一段。正好等于两段之和就是一场赛跑，所以留这一秒给它答完。
const RESPONSE_MARGIN_MS = 1000;
// 桌面问本机后台递卡时要留的期限：后台最慢的一趟是先问地址（COMMAND_TIMEOUT_MS），
// 再等这一趟请求（REQUEST_TIMEOUT_MS），最后加上那一段。都由这里算，不另写一个数。
const OFFER_BUDGET_MS = COMMAND_TIMEOUT_MS + REQUEST_TIMEOUT_MS + RESPONSE_MARGIN_MS;

module.exports = Object.freeze({ REQUEST_TIMEOUT_MS, RESPONSE_MARGIN_MS, OFFER_BUDGET_MS });