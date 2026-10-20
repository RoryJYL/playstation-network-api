import type { CallValidHeaders } from "psn-api";

/**
 * 中文优先。
 *
 * PSN 的 trophy 接口在缺省时按请求出口 IP 猜语言，同一个 Worker 换个机房
 * 就可能中英文互换，还会被 KV 缓存固化。显式指定后至少行为稳定：有中文名
 * 的游戏给中文，没有的回退英文（覆盖率大约三成）。
 *
 * 注意：presence 接口不吃这个头，永远返回 PSN 账号区域的语言。
 */
export function getHeaderOverrides(): CallValidHeaders {
  return {
    "Accept-Language": "zh-Hans-CN",
  };
}
