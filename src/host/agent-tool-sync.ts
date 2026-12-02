/**
 * 权限变化 → 模型工具集合的同步器。
 *
 * 从入口里抽出来是为了能单测「注销旧集合、注册新集合、空集、失败回全量」，
 * 同时让入口只负责接线。同步是幂等的：工具名集合没变就不重复注册。
 */

import { registerAgentTools } from './agent-tools.ts';
import type { AgentToolDeps } from './agent-tools.ts';
import type { PermissionRegistry } from './permissions.ts';

export interface AgentToolSyncDeps extends Omit<AgentToolDeps, 'tools'> {
  permissions: PermissionRegistry;
}

/** 立即同步一次，并订阅后续权限变化；返回清理函数。 */
export function startAgentToolSync(deps: AgentToolSyncDeps): () => void {
  const { permissions, ...toolDeps } = deps;
  let dispose: (() => void) | null = null;
  let lastKey = '';

  const sync = (): void => {
    const names = permissions.current.tools;
    const key = names.join(',');
    if (key === lastKey) return;
    dispose?.();
    dispose = null;
    lastKey = key;
    try {
      dispose = registerAgentTools({ ...toolDeps, tools: names });
    } catch (error) {
      // 注册失败时保留 lastKey，避免权限每次通知都重试同一组坏工具；
      // 真正的错误交给入口 logger，面板仍能看到权限状态。
      toolDeps.logger?.error?.(
        '注册模型工具失败',
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  const unsubscribe = permissions.subscribe(sync);
  sync();
  return () => {
    unsubscribe();
    dispose?.();
    dispose = null;
  };
}
