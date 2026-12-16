import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  AGENT_TOOL_NAMES,
  PermissionRefresher,
  PermissionRegistry,
  allowedTools,
  describePermissionError,
  relevantPermissionScopes,
  shouldRefreshPermissions,
  tenantUsableScopes,
} from '../../src/host/permissions.ts';
import type { LarkAppScope } from '../../src/host/lark/app-info.ts';
import { LarkFailure } from '../../src/host/lark/errors.ts';

const ALL_SCOPES = [
  'im:message:send_as_bot',
  'im:resource',
  'docx:document:readonly',
  'docx:document',
  'docx:document:write_only',
  'docx:document.block:convert',
  'wiki:node:read',
  'drive:drive',
  'im:chat:readonly',
];

function scope(name: string): LarkAppScope {
  return { scope: name, description: `${name} 描述`, level: 1 };
}

test('权限：全量 scope 启用全部工具；缺关键 scope 时只去掉对应工具', () => {
  assert.deepEqual(allowedTools(ALL_SCOPES), [...AGENT_TOOL_NAMES]);

  assert.deepEqual(
    allowedTools(ALL_SCOPES.filter((item) => item !== 'drive:drive')),
    ['lark_send_message', 'lark_send_image', 'lark_send_file', 'lark_send_group_message', 'lark_recall_message', 'lark_chat_members', 'lark_doc_read', 'lark_doc_create', 'lark_doc_append', 'lark_doc_update'],
  );
  assert.deepEqual(
    allowedTools(ALL_SCOPES.filter((item) => item !== 'docx:document.block:convert')),
    ['lark_send_message', 'lark_send_image', 'lark_send_file', 'lark_send_group_message', 'lark_recall_message', 'lark_chat_members', 'lark_doc_read', 'lark_doc_download_image', 'lark_doc_update', 'lark_doc_delete'],
  );
  assert.deepEqual(
    allowedTools(ALL_SCOPES.filter((item) => item !== 'wiki:node:read')),
    // wiki scope 只在解析 /wiki/ 链接时需要，不参与 lark_doc_read 的注册判定。
    [...AGENT_TOOL_NAMES],
  );
  assert.deepEqual(allowedTools([]), []);
});

test('权限：只有 docx 读 scope 也能注册 lark_doc_read（wiki 链接在调用期提示）', () => {
  assert.deepEqual(allowedTools(['docx:document:readonly']), ['lark_doc_read']);
  assert.deepEqual(allowedTools(['wiki:node:read']), [], '只有 wiki scope 读不了 docx');
});

test('权限：下载文档图片要 docx 读 + 下载 scope 任一；不缺读工具', () => {
  assert.deepEqual(allowedTools(['docs:document.media:download']), [], '只有下载 scope 读不了块，拿不到 token');
  for (const scope of ['docs:document.media:download', 'docs:doc', 'docs:doc:readonly', 'drive:drive', 'drive:drive:readonly']) {
    const tools = allowedTools(['docx:document:readonly', scope]);
    assert.ok(tools.includes('lark_doc_read'), `${scope}: 读工具仍应注册`);
    assert.ok(tools.includes('lark_doc_download_image'), `${scope} 也应让下载工具注册`);
  }
  assert.deepEqual(
    allowedTools(['docx:document:readonly', 'docs:document.media:download']),
    ['lark_doc_read', 'lark_doc_download_image'],
  );
  assert.deepEqual(
    allowedTools(['docx:document', 'docs:document.media:download']),
    ['lark_doc_read', 'lark_doc_download_image', 'lark_doc_update'],
  );
});

test('权限：撤回工具按官方「任一权限」判定（im:message / im:message:recall / send_as_bot）', () => {
  assert.deepEqual(allowedTools(['im:message']), ['lark_recall_message']);
  assert.deepEqual(allowedTools(['im:message:recall']), ['lark_recall_message']);
  // send_as_bot 同时是发消息权限，所以这里两个工具都在。
  assert.deepEqual(allowedTools(['im:message:send_as_bot']), ['lark_send_message', 'lark_recall_message']);
  assert.deepEqual(allowedTools(['im:resource']), [], '资源上传权限不等于撤回权限');
});

test('权限：群发需要发送 + 群读；群成员只需要群读', () => {
  // 群读是「主人在群、@ 对象是群成员」边界校验的前置条件，缺它就不注册群发工具。
  assert.deepEqual(allowedTools(['im:chat:readonly']), ['lark_chat_members']);
  assert.deepEqual(
    allowedTools(['im:message:send_as_bot', 'im:chat:readonly']),
    ['lark_send_message', 'lark_send_group_message', 'lark_recall_message', 'lark_chat_members'],
  );
  assert.deepEqual(
    allowedTools(['im:message:send_as_bot', 'im:chat']),
    ['lark_send_message', 'lark_send_group_message', 'lark_recall_message', 'lark_chat_members'],
  );
});

test('权限：只有 user token 能用的 scope 不算已授权', () => {
  const scopes: LarkAppScope[] = [
    { scope: 'im:message:send_as_bot', description: '', level: 1, tokenTypes: ['tenant'] },
    { scope: 'docx:document', description: '', level: 1, tokenTypes: ['user'] },
    { scope: 'drive:drive', description: '', level: 1 },
  ];
  assert.deepEqual(
    tenantUsableScopes(scopes).map((item) => item.scope),
    ['im:message:send_as_bot', 'drive:drive'],
    '缺 token_types 时按未知处理，不拦',
  );
});

test('权限：docx:document 同时覆盖读、建、追加、改；创建也可用 create scope', () => {
  const base = ['im:message:send_as_bot', 'im:resource', 'docx:document.block:convert', 'wiki:node:read', 'drive:drive', 'im:chat:readonly'];
  assert.deepEqual(allowedTools([...base, 'docx:document']), [...AGENT_TOOL_NAMES]);
  assert.deepEqual(allowedTools([...base, 'docx:document:create', 'docx:document:write_only', 'docx:document:readonly']), [...AGENT_TOOL_NAMES]);
});

test('权限：面板只保留聊天与云文档 scope，并带分类', () => {
  const filtered = relevantPermissionScopes([
    scope('application:application:self_manage'),
    scope('contact:user.base:readonly'),
    scope('drive:drive'),
    scope('im:resource'),
    scope('docx:document'),
    scope('im:message:send_as_bot'),
  ]);

  assert.deepEqual(filtered.map((item) => [item.scope, item.category]), [
    ['im:message:send_as_bot', 'chat'],
    ['im:resource', 'chat'],
    ['docx:document', 'doc'],
    ['drive:drive', 'doc'],
  ]);
});

test('权限：错误码翻成可操作文案', () => {
  assert.match(describePermissionError(new LarkFailure({ kind: 'other', code: 210508 })), /application:application:self_manage/);
  assert.match(describePermissionError(new LarkFailure({ kind: 'network' })), /网络错误/);
  assert.match(describePermissionError(new LarkFailure({ kind: 'other', message: '平台拒绝' })), /平台拒绝/);
  assert.equal(describePermissionError(new Error('/Users/ankh/secret/path')), '读取权限失败');
});

test('权限：只有接入开关由关到开才补读一次', () => {
  assert.equal(shouldRefreshPermissions(false, true), true);
  assert.equal(shouldRefreshPermissions(true, true), false, '一直开着不重复读');
  assert.equal(shouldRefreshPermissions(null, true), false, '首次加载由连接建立那条路径读');
  assert.equal(shouldRefreshPermissions(true, false), false);
});

test('权限缓存：并发的重读共用一次请求，结束后可以再读', async () => {
  const registry = new PermissionRegistry();
  let calls = 0;
  const refresher = new PermissionRefresher(registry, () => ({
    appId: 'cli_test',
    appInfo: {
      async getScopes() {
        calls += 1;
        return { scopes: [scope('im:message:send_as_bot')] };
      },
    },
  }));

  await Promise.all([refresher.run(), refresher.run()]);
  assert.equal(calls, 1);
  await refresher.run();
  assert.equal(calls, 2);

  const idle = new PermissionRefresher(registry, () => null);
  await idle.run();
  assert.equal(calls, 2, '没有目标时什么都不做');
});

test('权限缓存：成功时按 scope 过滤工具并通知订阅者', async () => {
  const registry = new PermissionRegistry();
  const states: string[][] = [];
  const unsubscribe = registry.subscribe((state) => states.push(state.tools));

  const result = await registry.refresh({
    async getScopes() {
      return {
        scopes: [
          scope('im:message:send_as_bot'),
          scope('im:resource'),
          scope('docx:document:readonly'),
          scope('wiki:node:read'),
        ],
      };
    },
  }, 'cli_test');

  assert.deepEqual(result.tools, ['lark_send_message', 'lark_send_image', 'lark_send_file', 'lark_recall_message', 'lark_doc_read']);
  assert.equal(result.checkedAt !== null, true);
  assert.deepEqual(result.scopes.map((item) => item.scope), ['im:message:send_as_bot', 'im:resource', 'docx:document:readonly', 'wiki:node:read']);
  assert.deepEqual(states.at(-1), result.tools);
  unsubscribe();
});

test('权限缓存：user-only scope 不进面板，也不注册对应工具', async () => {
  const registry = new PermissionRegistry();
  const result = await registry.refresh({
    async getScopes() {
      return {
        scopes: [
          { scope: 'im:message:send_as_bot', description: '', level: 1, tokenTypes: ['tenant'] },
          { scope: 'docx:document', description: '', level: 1, tokenTypes: ['user'] },
        ],
      };
    },
  }, 'cli_test');

  assert.deepEqual(result.scopes.map((item) => item.scope), ['im:message:send_as_bot']);
  assert.deepEqual(result.tools, ['lark_send_message', 'lark_recall_message']);
});

test('权限缓存：读取失败退回全量并带原因；reset 回到未读取', async () => {
  const registry = new PermissionRegistry();
  const result = await registry.refresh({
    async getScopes(): Promise<never> {
      throw new LarkFailure({ kind: 'other', code: 210508 });
    },
  }, 'cli_test');

  assert.deepEqual(result.tools, [...AGENT_TOOL_NAMES]);
  assert.equal(result.checkedAt, null);
  assert.match(result.error ?? '', /self_manage/);

  registry.reset();
  assert.deepEqual(registry.current.tools, [...AGENT_TOOL_NAMES]);
  assert.equal(registry.current.error, undefined);
});

test('权限缓存：旧应用的晚到结果不覆盖新应用', async () => {
  const registry = new PermissionRegistry();
  let resolveOld: ((value: { scopes: LarkAppScope[] }) => void) | undefined;
  const oldCall = registry.refresh({
    async getScopes() {
      return await new Promise<{ scopes: LarkAppScope[] }>((resolve) => {
        resolveOld = resolve;
      });
    },
  }, 'cli_old');
  const newResult = await registry.refresh({
    async getScopes() {
      return { scopes: [scope('im:message:send_as_bot')] };
    },
  }, 'cli_new');

  resolveOld?.({ scopes: [scope('drive:drive')] });
  await oldCall;

  assert.deepEqual(registry.current.tools, newResult.tools);
  assert.deepEqual(registry.current.tools, ['lark_send_message', 'lark_recall_message']);
});

test('权限缓存：同一应用后发请求优先，失败保留上次成功列表', async () => {
  const registry = new PermissionRegistry();
  let resolveOld: ((value: { scopes: LarkAppScope[] }) => void) | undefined;
  const oldCall = registry.refresh({
    async getScopes() {
      return await new Promise<{ scopes: LarkAppScope[] }>((resolve) => {
        resolveOld = resolve;
      });
    },
  }, 'cli_same');
  const newer = await registry.refresh({
    async getScopes() {
      return { scopes: [scope('im:message:send_as_bot')] };
    },
  }, 'cli_same');
  resolveOld?.({ scopes: [scope('drive:drive')] });
  await oldCall;
  assert.deepEqual(registry.current.tools, newer.tools);

  const failed = await registry.refresh({
    async getScopes(): Promise<never> {
      throw new LarkFailure({ kind: 'network' });
    },
  }, 'cli_same');
  assert.deepEqual(failed.scopes.map((item) => item.scope), ['im:message:send_as_bot']);
  assert.equal(failed.checkedAt, newer.checkedAt);
  assert.deepEqual(failed.tools, [...AGENT_TOOL_NAMES]);
  assert.match(failed.error ?? '', /网络错误/);
});

test('权限缓存：监听器抛错不把权限读取判成失败', async () => {
  const errors: unknown[] = [];
  const registry = new PermissionRegistry((error) => errors.push(error));
  registry.subscribe(() => {
    throw new Error('listener boom');
  });

  const result = await registry.refresh({
    async getScopes() {
      return { scopes: [scope('im:message:send_as_bot')] };
    },
  }, 'cli_test');

  assert.equal(result.checkedAt !== null, true);
  assert.equal(result.error, undefined);
  // 首次 refresh 会先 reset 一次状态，监听器可能收到两次通知。
  assert.ok(errors.length >= 1);
});

test('权限缓存：应用信息里的 app_id 与当前绑定不一致时拒绝', async () => {
  const registry = new PermissionRegistry();
  const result = await registry.refresh({
    async getScopes() {
      return { appId: 'cli_other', scopes: [scope('im:message:send_as_bot')] };
    },
  }, 'cli_test');

  assert.deepEqual(result.tools, [...AGENT_TOOL_NAMES]);
  assert.match(result.error ?? '', /不一致/);
});
