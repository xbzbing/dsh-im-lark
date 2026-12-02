import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SLASH_COMMANDS, syncSlashPanel } from '../../src/host/slash-panel.ts';

const APP = { appId: 'cli_a1b2c3d4e5f6', appSecret: 'secret', domain: 'feishu' as const };
const ENDPOINT = 'https://open.feishu.cn/open-apis/application/v7/app_slash_commands';

interface Call {
  method: string;
  url: string;
  body?: unknown;
}

/** 造一个只会应答指定面板的飞书：登录、列表、删除、创建。 */
function fakeFetch(options: {
  registered?: readonly string[];
  failToken?: boolean;
  failCreate?: boolean;
  calls: Call[];
}): typeof globalThis.fetch {
  let nextId = 1;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined;
    options.calls.push({ method, url, ...(body === undefined ? {} : { body }) });

    const json = (payload: unknown): Response => new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

    if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      return options.failToken === true
        ? json({ code: 10003, msg: 'invalid app_secret' })
        : json({ code: 0, tenant_access_token: 't-1' });
    }
    if (url === ENDPOINT && method === 'GET') {
      return json({
        code: 0,
        data: {
          items: (options.registered ?? []).map((command) => ({
            command,
            command_id: `id-${command}-${nextId++}`,
            create_time: '1',
          })),
        },
      });
    }
    if (method === 'DELETE') return json({ code: 0 });
    if (method === 'POST') {
      return options.failCreate === true
        ? json({ code: 99991672, msg: 'no permission' })
        : json({ code: 0, data: { command_id: `new-${nextId++}` } });
    }
    return json({ code: 404, msg: `unexpected ${method} ${url}` });
  }) as unknown as typeof globalThis.fetch;
}

test('指令面板：已对齐时不写平台', async () => {
  const calls: Call[] = [];
  const result = await syncSlashPanel({
    app: APP,
    fetch: fakeFetch({ registered: SLASH_COMMANDS.map((entry) => entry.command), calls }),
    delay: async () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.changed, false);
  assert.equal(calls.filter((call) => call.url === ENDPOINT && call.method !== 'GET').length, 0);
});

test('指令面板：删掉遗留与旧顺序，按目标顺序的倒序重建', async () => {
  const calls: Call[] = [];
  const result = await syncSlashPanel({
    app: APP,
    // 平台返回新的在上：旧桥的 version 排最前，本插件的 help/new 落在后面。
    fetch: fakeFetch({ registered: ['version', 'help', 'new'], calls }),
    delay: async () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.deleted, 3);
  assert.equal(result.created, SLASH_COMMANDS.length);

  const creates = calls.filter((call) => call.method === 'POST' && call.url === ENDPOINT);
  assert.deepEqual(
    creates.map((call) => (call.body as { command: string }).command),
    [...SLASH_COMMANDS].map((entry) => entry.command).reverse(),
  );
  const deletes = calls.filter((call) => call.method === 'DELETE');
  assert.equal(deletes.length, 3);
  assert.ok(deletes.every((call) => /\/id-(version|help|new)-\d+$/u.test(call.url)));
});

test('指令面板：只删已知的遗留条目，手工加的未知指令不动', async () => {
  const calls: Call[] = [];
  const result = await syncSlashPanel({
    app: APP,
    fetch: fakeFetch({ registered: ['version', 'handmade'], calls }),
    delay: async () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.deleted, 1);
  assert.ok(calls.every((call) => !call.url.endsWith('/handmade')));
});

test('指令面板：换不到访问凭证时只记失败，不抛错', async () => {
  const calls: Call[] = [];
  const result = await syncSlashPanel({
    app: APP,
    fetch: fakeFetch({ failToken: true, calls }),
    delay: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.changed, false);
  assert.match(result.error ?? '', /10003/u);
});

test('指令面板：创建被拒时停下并留下原因，已删的保持删除状态', async () => {
  const calls: Call[] = [];
  const result = await syncSlashPanel({
    app: APP,
    fetch: fakeFetch({ registered: ['version'], failCreate: true, calls }),
    delay: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.deleted, 1);
  assert.equal(result.created, 0);
  assert.match(result.error ?? '', /99991672/u);
});
