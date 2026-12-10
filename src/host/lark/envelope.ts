/**
 * 飞书响应的统一解包。
 *
 * SDK 的 axios 拦截器已经把 `response.data` 剥掉，真机拿到的是业务信封
 * `{ code, msg, data }`；这里同时兼容未剥的 axios 形状，并把四种历史坑一次堵掉：
 *
 * 1. **多剥一层**：只有外层没有 `code` 时才往下走 `data`，否则业务体自带的 `data`
 *    会被当信封（2026-12-10 真机首次接入就踩过：列表恒空）；
 * 2. **字符串错误码**：`code` 偶尔是 `'232011'`，先 `Number()` 归一，别让错误码被跳过；
 * 3. **缺 data**：成功但没有 `data` 时直接报错，不能静默成空列表（分不清「平台没给」
 *    与「我们剥错层」）；
 * 4. **层数不对**：解包后还带数字 `code`，说明是信封套信封，报错而不是当数据。
 *
 * 端口层（`chat-members.ts` / `app-info.ts`）共用这一份，避免只改一边。
 */

import { LarkFailure, failureOfCode } from './errors.ts';

const OK = 0;

/** 只认「普通对象」：数组与 null 都不算 record。 */
export function recordOf(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * 解出响应的业务体（`data`）。
 *
 * @param operation 错误文案前缀，例如「读取群成员」。
 */
export function unwrapEnvelope(raw: unknown, operation: string): Record<string, unknown> {
  const outer = recordOf(raw);
  if (outer === null) throw new LarkFailure({ kind: 'other', message: `${operation}: 平台返回空响应` });
  const envelope = outer.code === undefined ? recordOf(outer.data) : outer;
  if (envelope === null) throw new LarkFailure({ kind: 'other', message: `${operation}: 平台返回空响应` });

  const code = envelope.code === undefined ? OK : Number(envelope.code);
  if (!Number.isFinite(code)) {
    throw new LarkFailure({ kind: 'other', message: `${operation}: 平台返回了无法识别的错误码` });
  }
  if (code !== OK) {
    throw failureOfCode(code, `${operation}: ${typeof envelope.msg === 'string' ? envelope.msg : '未知错误'}`);
  }

  const payload = recordOf(envelope.data);
  if (payload === null) {
    throw new LarkFailure({ kind: 'other', message: `${operation}: 响应缺少 data` });
  }
  if (typeof payload.code === 'number') {
    throw new LarkFailure({ kind: 'other', message: `${operation}: 响应层数不对（data 里还有 code）` });
  }
  return payload;
}
