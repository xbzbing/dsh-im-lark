/**
 * 模型工具的共享小工具：参数读取、输出 schema 拼装、栈与本机文件守卫。
 *
 * 从 `agent-tools.ts` 抽出：撤回工具（`agent-tool-recall.ts`）与主工具表都要用
 * 这些函数，放在任一侧都会造成循环 import。
 */

import type { AgentToolDeps } from './agent-tools.ts';
import type { LarkStack } from './stack.ts';

export function stackOf(deps: AgentToolDeps): LarkStack {
  const stack = deps.getStack();
  if (stack === null) {
    throw new Error('飞书未就绪：先在插件面板配置 App ID / App Secret，并确认连接已启动');
  }
  return stack;
}

/** 状态目录里有 App Secret 与主人身份，不能被「发本机文件」这条路径读出去。 */
export function denyOptions(deps: AgentToolDeps): { denyDirs: string[] } {
  return { denyDirs: [deps.config.dataDir] };
}

export function requireString(args: unknown, key: string): string {
  const value = (args !== null && typeof args === 'object')
    ? (args as Record<string, unknown>)[key]
    : undefined;
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${key} 不能为空`);
  return value;
}

export function optionalString(args: unknown, key: string): string | undefined {
  const value = (args !== null && typeof args === 'object')
    ? (args as Record<string, unknown>)[key]
    : undefined;
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`${key} 必须是字符串`);
  return value.trim() === '' ? undefined : value;
}

export function optionalBoolean(args: unknown, key: string): boolean | undefined {
  const value = (args !== null && typeof args === 'object')
    ? (args as Record<string, unknown>)[key]
    : undefined;
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${key} 必须是布尔值`);
  return value;
}

export function objectSchema(
  properties: Record<string, unknown>,
  required: readonly string[] = [],
): Record<string, unknown> {
  return {
    type: 'object',
    properties,
    ...(required.length === 0 ? {} : { required }),
    additionalProperties: true,
  };
}
