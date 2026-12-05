import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseCommand } from '../../src/host/standalone-command.ts';
import { SLASH_COMMANDS } from '../../src/host/slash-panel.ts';
import { syncSlashPanel } from '../../src/host/slash-panel.ts';
import { corePanelCommands, SlashPanelRunner } from '../../src/host/panel-runner.ts';
import { HELP_TEXT } from '../../src/host/standalone-command.ts';

const APP = { appId: 'cli_a1b2c3d4e5f6', appSecret: 'secret', domain: 'feishu' as const };
const ENDPOINT = 'https://open.feishu.cn/open-apis/application/v7/app_slash_commands';

interface Call {
  method: string;
  url: string;
  body?: unknown;
}

interface Row {
  command: string;
  id: string;
  description: string;
  icon: string;
  seq: number;
}

/**
 * 一个有状态的假飞书：list 按创建时间倒序（新的在前），create 追加，delete 移除。
 * 这样「顺序」断言测的是平台事实，而不是用实现验证实现。
 */
class FakeFeishu {
  readonly rows: Row[] = [];
  readonly calls: Call[] = [];
  #seq = 0;
  /** 这些命令的创建请求返回业务错误。 */
  failCreate = new Set<string>();
  /** 所有面板接口返回这个 HTTP 状态（响应体没有业务码，模拟网关）。 */
  httpStatus: number | null = null;
  /** 所有面板接口返回这个业务码。 */
  businessCode: number | null = null;
  /** 面板接口返回非 JSON。 */
  rawBody: string | null = null;

  constructor(commands: readonly { command: string; zh: string; icon: string }[] = []) {
    for (const entry of commands) this.add(entry.command, entry.zh, entry.icon);
  }

  /** 按给定顺序预置条目：先给的先创建（因此平台里排在后面）。 */
  static from(commands: readonly { command: string; zh: string; icon: string }[]): FakeFeishu {
    const fake = new FakeFeishu();
    for (const entry of commands) fake.add(entry.command, entry.zh, entry.icon);
    return fake;
  }

  add(command: string, description: string, icon: string): Row {
    this.#seq += 1;
    const row: Row = { command, id: `id-${command}-${this.#seq}`, description, icon, seq: this.#seq };
    this.rows.push(row);
    return row;
  }

  get fetch(): typeof globalThis.fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, any> : undefined;
      this.calls.push({ method, url, ...(body === undefined ? {} : { body }) });
      const json = (payload: unknown, status = 200): Response => new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      });

      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        return json({ code: 0, tenant_access_token: 't-1' });
      }
      if (this.rawBody !== null) return new Response(this.rawBody, { status: 502, headers: { 'content-type': 'text/html' } });
      if (this.httpStatus !== null) return json({ message: 'Unauthorized' }, this.httpStatus);
      if (this.businessCode !== null) return json({ code: this.businessCode, msg: 'no permission' });

      if (url === ENDPOINT && method === 'GET') {
        const ordered = [...this.rows].sort((left, right) => right.seq - left.seq);
        return json({
          code: 0,
          data: {
            items: ordered.map((row) => ({
              command: row.command,
              command_id: row.id,
              create_time: String(row.seq),
              description: { default_value: row.description },
              icon: { icon_key: row.icon },
            })),
          },
        });
      }
      if (method === 'POST') {
        const command = String(body?.command ?? '');
        if (this.failCreate.has(command) || this.rows.some((row) => row.command === command)) {
          return json({ code: 7009, msg: 'command already exists' });
        }
        const icon = String((body?.icon as { icon_key?: string } | undefined)?.icon_key ?? '');
        this.add(command, String((body?.description as { default_value?: string } | undefined)?.default_value ?? ''), icon);
        return json({ code: 0, data: { command_id: `id-${command}-${this.#seq}` } });
      }
      if (method === 'DELETE') {
        const id = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));
        const index = this.rows.findIndex((row) => row.id === id);
        if (index < 0) return json({ code: 40400, msg: 'command not exist' }, 404);
        this.rows.splice(index, 1);
        return json({ code: 0 });
      }
      return json({ code: 404, msg: `unexpected ${method} ${url}` }, 404);
    }) as unknown as typeof globalThis.fetch;
  }

  /** 健壮性测试里不需要真实事件循环。 */
  get delay(): (ms: number) => Promise<void> {
    return async () => {};
  }
}

function specOf(command: string): { command: string; zh: string; icon: string } {
  const found = SLASH_COMMANDS.find((entry) => entry.command === command);
  assert.ok(found !== undefined, `SLASH_COMMANDS 里应有 /${command}`);
  return { command: found.command, zh: found.zh, icon: found.icon };
}

test('指令面板：清单就是硬编码的这一份顺序（改顺序要改测试）', () => {
  assert.deepEqual(SLASH_COMMANDS.map((entry) => entry.command), [
    'new', 'sessions', 'switch', 'send', 'queue', 'stop',
    'models', 'model', 'status', 'trace', 'help',
  ]);
});

test('指令面板：清单里的每条命令都真的实现了，HELP_TEXT 也提到', () => {
  for (const entry of SLASH_COMMANDS) {
    const parsed = parseCommand(`/${entry.command}`);
    assert.notEqual(parsed?.kind, 'unknown', `/${entry.command} 应在解析表里`);
    assert.match(HELP_TEXT, new RegExp(`/${entry.command}\\b`, 'u'), `/help 应提到 /${entry.command}`);
  }
});

test('指令面板：已对齐时不写平台', async () => {
  // 平台顺序与清单相反地预置（先建新的在前）：这里按清单顺序 add，平台会倒着排，
  // 所以先 add 的应该在最后；为造出「已对齐」，按清单倒序 add。
  const aligned = FakeFeishu.from([...SLASH_COMMANDS].reverse().map((entry) => specOf(entry.command)));
  const result = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: aligned.fetch, delay: aligned.delay });
  assert.equal(result.ok, true);
  assert.equal(result.changed, false);
  assert.equal(aligned.calls.filter((call) => call.url === ENDPOINT && call.method !== 'GET').length, 0);
});

test('指令面板：顺序不对时删掉重建，平台最终按目标顺序', async () => {
  const fake = FakeFeishu.from([
    specOf('help'), specOf('new'), specOf('status'),
  ]);
  const result = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: fake.fetch, delay: fake.delay });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.deepEqual([...fake.rows].sort((left, right) => right.seq - left.seq).map((row) => row.command),
    SLASH_COMMANDS.map((entry) => entry.command));
  // 倒序创建：最后一条 help 最先建。
  const created = fake.calls.filter((call) => call.method === 'POST' && call.url === ENDPOINT)
    .map((call) => (call.body as { command: string }).command);
  assert.deepEqual(created, [...SLASH_COMMANDS].reverse().map((entry) => entry.command));
});

for (const change of [{ zh: '旧文案' }, { icon: 'skill_outlined' }]) {
  test(`指令面板：仅${'icon' in change ? '图标' : '描述'}变了也重建`, async () => {
    const stale = { ...specOf('new'), ...change };
    const fake = FakeFeishu.from([...[...SLASH_COMMANDS].reverse().slice(1).map((entry) => specOf(entry.command)), stale]);
    const result = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: fake.fetch, delay: fake.delay });
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.ok(fake.rows.some((row) => row.command === 'new'
      && row.description === specOf('new').zh && row.icon === specOf('new').icon));
    const again = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: fake.fetch, delay: fake.delay });
    assert.equal(again.ok, true);
    assert.equal(again.changed, false, '对齐新图标后不应反复重建');
  });
}

test('指令面板：同名重复条目每个 id 只删一次，不会残留或反复重建', async () => {
  const fake = FakeFeishu.from([...[...SLASH_COMMANDS].reverse().map((entry) => specOf(entry.command))]);
  const duplicate = fake.add('new', specOf('new').zh, specOf('new').icon);
  const result = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: fake.fetch, delay: fake.delay });
  assert.equal(result.ok, true);
  const deleted = fake.calls.filter((call) => call.method === 'DELETE').map((call) => call.url);
  assert.equal(new Set(deleted).size, deleted.length, '同一个 id 不应删两次');
  assert.ok(!fake.rows.some((row) => row.id === duplicate.id));
  assert.equal(fake.rows.filter((row) => row.command === 'new').length, 1);

  // 再跑一次应当完全幂等：不写平台。
  const before = fake.calls.length;
  const again = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: fake.fetch, delay: fake.delay });
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);
  const second = fake.calls.slice(before).filter((call) => call.url === ENDPOINT);
  assert.equal(second.length, 1, '第二次只应发一次面板读取');
  assert.equal(second[0]!.method, 'GET');
});

test('指令面板：删掉旧桥遗留，名单之外的手工条目不动', async () => {
  const fake = FakeFeishu.from([
    ...SLASH_COMMANDS.map((entry) => specOf(entry.command)),
    { command: 'version', zh: '旧桥版本', icon: 'skill_outlined' },
    { command: 'handmade', zh: '手工加的', icon: 'skill_outlined' },
  ]);
  const result = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: fake.fetch, delay: fake.delay });
  assert.equal(result.ok, true);
  assert.ok(!fake.rows.some((row) => row.command === 'version'));
  assert.ok(fake.rows.some((row) => row.command === 'handmade'), '未知条目不该被删');
});

test('指令面板：网关 401（没有业务码）当失败，不谎报成功', async () => {
  const fake = new FakeFeishu();
  fake.httpStatus = 401;
  const result = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: fake.fetch, delay: fake.delay });
  assert.equal(result.ok, false);
  assert.equal(result.changed, false);
  assert.equal(result.created, 0);
  assert.match(result.error ?? '', /HTTP 401/u);
});

test('指令面板：非 JSON 响应当失败，并给出可读原因', async () => {
  const fake = new FakeFeishu();
  fake.rawBody = '<html>bad gateway</html>';
  const result = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: fake.fetch, delay: fake.delay });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /不是 JSON/u);
});

test('指令面板：业务码非 0 当失败，不把删除后的空面板当成功', async () => {
  const fake = FakeFeishu.from(SLASH_COMMANDS.map((entry) => specOf(entry.command)));
  fake.businessCode = 99991672;
  const result = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: fake.fetch, delay: fake.delay });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /99991672/u);
});

test('指令面板：删到一半遇到 404 当「已不存在」，继续走完', async () => {
  const fake = FakeFeishu.from([
    { command: 'version', zh: '旧桥', icon: 'skill_outlined' },
    { command: 'repair', zh: '旧桥', icon: 'skill_outlined' },
  ]);
  // 模拟并发实例先删了一条：把它从平台状态里移除，但请求仍会打到 404。
  const ghost = fake.rows[0]!;
  const originalFetch = fake.fetch;
  let firstDelete = true;
  const fetchWithGhost = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (firstDelete && (init?.method ?? 'GET') === 'DELETE' && url.endsWith(ghost.id)) {
      firstDelete = false;
      fake.rows.splice(fake.rows.indexOf(ghost), 1);
    }
    return originalFetch(input, init);
  }) as unknown as typeof globalThis.fetch;

  const result = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: fetchWithGhost, delay: fake.delay });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.deleted, 1, '404 的那条不计入删除数');
});

test('指令面板：某一条创建失败不拖垮其余，最后按平台复核给结论', async () => {
  const fake = new FakeFeishu();
  fake.failCreate.add('switch');
  const result = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: fake.fetch, delay: fake.delay });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /\/switch/u);
  assert.equal(result.changed, true);
  // 其余条目仍然建出来了（不是「一条失败全停」）。
  assert.equal(fake.rows.length, SLASH_COMMANDS.length - 1);
});

test('指令面板：核心命令表转成面板条目，help 垫底，空表表示不接管', () => {
  assert.deepEqual(corePanelCommands([]), []);
  const mapped = corePanelCommands([
    { name: 'help', usage: '/help', description: '命令清单' },
    { name: 'new', usage: '/new', description: '换一个新的前台会话' },
    { name: 'compact', usage: '/compact', description: '压缩上下文' },
  ]);
  assert.deepEqual(mapped.map((entry) => entry.command), ['new', 'compact', 'help']);
  assert.equal(mapped[0]!.zh, '换一个新的前台会话');
  assert.equal(mapped.find((entry) => entry.command === 'compact')!.icon, 'ai-block_outlined');
});

test('指令面板：runner 对同一清单只跑一次，清单变了才再跑', async () => {
  const fake = FakeFeishu.from([...SLASH_COMMANDS].reverse().map((entry) => specOf(entry.command)));
  let commands: readonly { command: string; zh: string; en: string; icon: string }[] = SLASH_COMMANDS;
  const runner = new SlashPanelRunner({
    logger: {},
    commands: () => commands,
    fetch: fake.fetch,
    delay: fake.delay,
  });
  runner.setApp(APP);
  runner.schedule();
  runner.schedule();
  await runner.drain();
  assert.equal(fake.calls.filter((call) => call.url === ENDPOINT).length, 1, '两次 schedule 只该读一次');

  runner.schedule();
  await runner.drain();
  assert.equal(fake.calls.filter((call) => call.url === ENDPOINT).length, 1, '对齐后同一清单不再读');

  commands = SLASH_COMMANDS.map((entry) => ({ ...entry, zh: `${entry.zh}（改）` }));
  runner.schedule();
  await runner.drain();
  assert.equal(runner.lastResult()?.ok, true);
  assert.equal(
    fake.calls.filter((call) => call.url === ENDPOINT && call.method === 'POST').length,
    SLASH_COMMANDS.length,
  );
});

test('指令面板：runner 失败后可重试（不把失败当成已对齐）', async () => {
  const fake = FakeFeishu.from([...SLASH_COMMANDS].reverse().map((entry) => specOf(entry.command)));
  fake.httpStatus = 500;
  const runner = new SlashPanelRunner({ logger: {}, commands: () => SLASH_COMMANDS, fetch: fake.fetch, delay: fake.delay });
  runner.setApp(APP);
  runner.schedule();
  await runner.drain();
  assert.equal(runner.lastResult()?.ok, false);

  fake.httpStatus = null;
  runner.schedule();
  await runner.drain();
  assert.equal(runner.lastResult()?.ok, true);
});

test('指令面板：日志脱敏把完整 App ID 换成尾号', async () => {
  const fake = new FakeFeishu();
  fake.businessCode = 99991672;
  const result = await syncSlashPanel({
    app: { ...APP, appId: 'cli_abcdef123456' },
    commands: SLASH_COMMANDS,
    fetch: fake.fetch,
    delay: fake.delay,
  });
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.error ?? '', /cli_abcdef123456/u);
});

test('指令面板：核心模式拿不到命令表时不接管（空清单不发请求）', async () => {
  const fake = new FakeFeishu();
  const runner = new SlashPanelRunner({ logger: {}, commands: () => [], fetch: fake.fetch, delay: fake.delay });
  runner.setApp(APP);
  runner.schedule();
  await runner.drain();
  assert.equal(fake.calls.length, 0);
});

test('指令面板：核心清单里的 /compact 不会被当成旧桥遗留删掉', async () => {
  const core = [
    { command: 'new', zh: '换一个新的前台会话', en: '', icon: 'chat-ai_outlined' },
    { command: 'compact', zh: '压缩上下文', en: '', icon: 'ai-block_outlined' },
    { command: 'help', zh: '命令清单', en: '', icon: 'promptword_outlined' },
  ];
  // 平台里已经有 core 三条 + 旧桥的 version，且顺序正确（倒序 add）。
  const fake = FakeFeishu.from([...core].reverse().map((entry) => ({ command: entry.command, zh: entry.zh, icon: entry.icon })));
  fake.add('version', '旧桥版本', 'skill_outlined');

  const result = await syncSlashPanel({ app: APP, commands: core, fetch: fake.fetch, delay: fake.delay });
  assert.equal(result.ok, true, result.error);
  assert.ok(fake.rows.some((row) => row.command === 'compact'), '/compact 不该被删');
  assert.ok(!fake.rows.some((row) => row.command === 'version'));
});

test('指令面板：5xx 退避后重试一次，最终成功', async () => {
  const fake = FakeFeishu.from([...SLASH_COMMANDS].reverse().map((entry) => specOf(entry.command)));
  const originalFetch = fake.fetch;
  let first = true;
  const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (first && url === ENDPOINT) {
      first = false;
      return new Response(JSON.stringify({ message: 'bad gateway' }), { status: 502 });
    }
    return originalFetch(input, init);
  }) as unknown as typeof globalThis.fetch;

  const result = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: flaky, delay: fake.delay });
  assert.equal(result.ok, true, result.error);
});

test('指令面板：形状不认识的 command_id 不发删除请求', async () => {
  const fake = new FakeFeishu();
  fake.rows.push({ command: 'version', id: '..', description: '', icon: '', seq: 99 });
  const before = fake.calls.length;
  const result = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: fake.fetch, delay: fake.delay });
  // 删除被拒但同步继续（其它条目照建），失败原因留在 error 里。
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /形状不认识/u);
  assert.ok(fake.calls.slice(before).every((call) => !call.url.endsWith('/..')), '不该把 .. 拼进路径');
});

const CORE_SPECS: readonly { command: string; zh: string; en: string; icon: string }[] = [
  { command: 'help', zh: '命令清单', en: '', icon: 'promptword_outlined' },
  { command: 'pair', zh: '绑定用户身份', en: '', icon: 'skill_outlined' },
  { command: 'status', zh: '助理状态概况', en: '', icon: 'ai-functions_outlined' },
  { command: 'sessions', zh: '列出会话', en: '', icon: 'chat-ai_outlined' },
  { command: 'new', zh: '换一个新的前台会话', en: '', icon: 'chat-ai_outlined' },
  { command: 'compact', zh: '压缩上下文', en: '', icon: 'ai-block_outlined' },
  { command: 'send', zh: '发到指定会话', en: '', icon: 'promptword_outlined' },
  { command: 'trace', zh: '订阅会话进展', en: '', icon: 'ai-functions_outlined' },
  { command: 'stop', zh: '停止这一轮', en: '', icon: 'clear_outlined' },
  { command: 'quiet', zh: '临时免打扰', en: '', icon: 'ai-functions_outlined' },
  { command: 'intents', zh: '暂停或恢复意图', en: '', icon: 'skill_outlined' },
  { command: 'weekly', zh: '工作总结', en: '', icon: 'ai-functions_outlined' },
  { command: 'daily', zh: '日报', en: '', icon: 'ai-functions_outlined' },
];

test('指令面板：独立模式切到核心后，独立专属命令被清掉', async () => {
  const fake = FakeFeishu.from([...SLASH_COMMANDS].reverse().map((entry) => specOf(entry.command)));
  const result = await syncSlashPanel({ app: APP, commands: CORE_SPECS, fetch: fake.fetch, delay: fake.delay });
  assert.equal(result.ok, true, result.error);
  const commands = fake.rows.map((row) => row.command);
  for (const gone of ['switch', 'queue', 'models', 'model']) {
    assert.ok(!commands.includes(gone), `/${gone} 应被清掉`);
  }
  assert.ok(commands.includes('compact'), '核心的 /compact 应保留');
  assert.deepEqual([...fake.rows].sort((a, b) => b.seq - a.seq).map((row) => row.command),
    CORE_SPECS.map((entry) => entry.command));
});

test('指令面板：核心切回独立后，核心专属命令被清掉', async () => {
  const fake = FakeFeishu.from([...CORE_SPECS].reverse());
  const result = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: fake.fetch, delay: fake.delay });
  assert.equal(result.ok, true, result.error);
  const commands = fake.rows.map((row) => row.command);
  for (const gone of ['pair', 'quiet', 'intents', 'weekly', 'daily', 'compact']) {
    assert.ok(!commands.includes(gone), `/${gone} 应被清掉`);
  }
  assert.deepEqual([...fake.rows].sort((a, b) => b.seq - a.seq).map((row) => row.command),
    SLASH_COMMANDS.map((entry) => entry.command));
});

test('指令面板：command_id 含点号也能删除（白名单只挡路径分隔符）', async () => {
  const fake = FakeFeishu.from([...SLASH_COMMANDS].reverse().map((entry) => specOf(entry.command)));
  const stale = fake.rows.find((row) => row.command === 'new')!;
  // 换成含点号的 id，并让描述过期以触发重建（顺带验证 id 能拼进路径）。
  stale.id = 'cmd.1-2';
  stale.description = '旧文案';
  const result = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: fake.fetch, delay: fake.delay });
  assert.equal(result.ok, true, result.error);
  assert.ok(fake.calls.some((call) => call.method === 'DELETE' && call.url.endsWith('/cmd.1-2')));
});

test('指令面板：响应缺 data/items 时当失败，不盲目创建', async () => {
  for (const payload of [{ code: 0 }, { code: 0, data: {} }, { code: 0, data: { items: 'nope' } }]) {
    const calls: Call[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ method: init?.method ?? 'GET', url });
      if (url.endsWith('/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't' }), { status: 200 });
      }
      return new Response(JSON.stringify(payload), { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    const result = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: fakeFetch, delay: async () => {} });
    assert.equal(result.ok, false, JSON.stringify(payload));
    assert.equal(result.created, 0);
    assert.ok(
      calls.every((call) => !(call.method === 'POST' && call.url === ENDPOINT)),
      '不该盲建',
    );
  }
});

test('指令面板：平台谎报成功（没真建）时复核给出原因，不当作已对齐', async () => {
  const fake = new FakeFeishu();
  const originalCreate = fake.fetch;
  let lied = 0;
  // 前 11 次创建都返回成功但不落库：模拟网关/并发把创建吞掉。
  const lyingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === ENDPOINT && (init?.method ?? 'GET') === 'POST' && lied < SLASH_COMMANDS.length) {
      lied += 1;
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }
    return originalCreate(input, init);
  }) as unknown as typeof globalThis.fetch;

  const result = await syncSlashPanel({ app: APP, commands: SLASH_COMMANDS, fetch: lyingFetch, delay: async () => {} });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /复核后面板仍未对齐/u);
});
