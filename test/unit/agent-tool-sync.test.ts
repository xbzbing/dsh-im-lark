import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startAgentToolSync } from '../../src/host/agent-tool-sync.ts';
import type { AgentToolDefinition } from '../../src/host/agent-tools.ts';
import { normalizePluginConfig } from '../../src/host/config.ts';
import { AGENT_TOOL_NAMES, PermissionRegistry } from '../../src/host/permissions.ts';
import type { LarkAppScope } from '../../src/host/lark/app-info.ts';
import { DocumentStore } from '../../src/host/state/docs.ts';
import { SentMessageStore } from '../../src/host/state/sent.ts';
import { withTempDir } from './helpers/temp.ts';

function scope(name: string): LarkAppScope {
  return { scope: name, description: name, level: 1 };
}

test('工具同步：按权限注销/注册，空集清空，失败回全量', async () => {
  await withTempDir(async (dir) => {
    const permissions = new PermissionRegistry();
    const registered: string[][] = [];
    let disposed = 0;
    const registry = {
      register(tool: AgentToolDefinition) {
        registered.push([tool.name]);
        return () => {
          disposed += 1;
        };
      },
    };
    const docs = new DocumentStore({ dataDir: dir.path });
    const sent = new SentMessageStore({ dataDir: dir.path });
    const stop = startAgentToolSync({
      registry,
      config: normalizePluginConfig({}),
      getStack: () => null,
      owners: { peek: () => null },
      docs,
      sent,
      permissions,
    });

    assert.equal(registered.length, 11);
    await permissions.refresh({
      async getScopes() {
        return { scopes: [scope('im:message:send_as_bot')] };
      },
    }, 'cli_test');
    assert.equal(disposed, 11);
    assert.deepEqual(
      registered.slice(-2).map(([name]) => name),
      ['lark_send_message', 'lark_recall_message'],
    );

    await permissions.refresh({
      async getScopes() {
        return { scopes: [] };
      },
    }, 'cli_test');
    assert.equal(disposed, 13);
    // 空集只注销旧工具，不会调用 register，因此 registered 最后一项仍是上一条。
    assert.equal(registered.at(-1)?.length, 1);

    await permissions.refresh({
      async getScopes(): Promise<never> {
        throw new Error('network');
      },
    }, 'cli_test');
    assert.equal(disposed, 13);
    assert.deepEqual(registered.slice(-11).map(([name]) => name), [...AGENT_TOOL_NAMES]);

    stop();
    assert.equal(disposed, 24);
  });
});

test('工具同步：同一集合不重复注册；注册到一半失败会撤掉已注册项', async () => {
  await withTempDir(async (dir) => {
    const permissions = new PermissionRegistry();
    let calls = 0;
    let disposed = 0;
    const registry = {
      register(_tool: AgentToolDefinition) {
        calls += 1;
        if (calls === 2) throw new Error('register boom');
        return () => {
          disposed += 1;
        };
      },
    };
    const docs = new DocumentStore({ dataDir: dir.path });
    const stop = startAgentToolSync({
      registry,
      config: normalizePluginConfig({}),
      getStack: () => null,
      owners: { peek: () => null },
      docs,
      sent: new SentMessageStore({ dataDir: dir.path }),
      permissions,
      logger: {},
    });

    // 第一次注册第 2 个工具失败，已经注册的第 1 个要撤掉。
    assert.equal(calls, 2);
    assert.equal(disposed, 1);

    // 同一组工具再次通知不应重试注册。
    await permissions.refresh({
      async getScopes() {
        return {
          scopes: [
            scope('im:message:send_as_bot'),
            scope('im:resource'),
            scope('docx:document'),
            scope('docx:document.block:convert'),
            scope('wiki:node:read'),
            scope('drive:drive'),
            scope('im:chat:readonly'),
          ],
        };
      },
    }, 'cli_test');
    assert.equal(calls, 2);

    stop();
  });
});
