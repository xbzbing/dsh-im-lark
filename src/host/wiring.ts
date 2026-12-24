/**
 * 入口接线用的纯辅助：凭据比较、App ID 脱敏尾号与核心健康度映射。
 *
 * 从 `index.ts` 抽出，避免入口文件继续越过 500 行；这里不碰宿主状态，便于单测。
 */

import type { LarkCredentials } from './lark/types.ts';
import type { BridgeHealth } from './protocol.ts';

/** App ID 尾号：建会话标题用，避免把完整 id 写进会话名。 */
export function tailOf(appId: string): string {
  return appId.length > 6 ? appId.slice(-6) : appId;
}

/** 凭据是否仍是同一应用（同 App ID、Secret 与域），用于判断是否要重建栈。 */
export function sameApp(a: LarkCredentials, b: LarkCredentials): boolean {
  return a.appId === b.appId && a.appSecret === b.appSecret && a.domain === b.domain;
}

/** 日志里只写可读原因：Error 取 message，其余按字符串处理（入口层反复用到）。 */
export function errorBrief(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 连接状态 → 核心可理解的健康度：断线时别让核心继续排队。 */
export function bridgeHealth(state: string): BridgeHealth {
  switch (state) {
    case 'connected':
      return { state: 'ok' };
    case 'failed':
      return { state: 'down', code: 'network', reason: '飞书长连接已断开' };
    case 'connecting':
    case 'reconnecting':
      return { state: 'degraded', code: 'network', reason: '飞书长连接正在重连' };
    default:
      return { state: 'down', code: 'other', reason: '飞书长连接未启动' };
  }
}
