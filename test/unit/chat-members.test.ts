import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createSdkLarkChatMembersApi,
  unavailableChatMembersApi,
} from '../../src/host/lark/chat-members.ts';
import type { SdkChatMembersClientLike } from '../../src/host/lark/chat-members.ts';
import { LarkFailure } from '../../src/host/lark/errors.ts';

interface RequestPayload {
  method: string;
  url: string;
  params?: Record<string, unknown>;
}

type Handler = (payload: RequestPayload) => unknown;

function client(handler: Handler): SdkChatMembersClientLike {
  return {
    async request<T>(payload: RequestPayload): Promise<T> {
      return handler(payload) as T;
    },
  };
}

/** SDK 通用 request 的真机返回形状：拦截器已剥掉 axios 的 data，只剩业务信封。 */
function envelope(data: unknown): unknown {
  return { code: 0, msg: 'success', data };
}

/** 未剥 axios 形状时也要能解包（换 SDK 实例/测试注入的兼容路径）。 */
test('群成员：兼容 axios 双包形状', async () => {
  const api = createSdkLarkChatMembersApi({
    client: client(() => ({ data: { code: 0, msg: 'success', data: { items: [{ chat_id: 'oc_1' }], has_more: false } } })),
  });
  const result = await api.listChats();
  assert.deepEqual(result.chats.map((chat) => chat.chatId), ['oc_1']);
});

test('群成员：群列表映射名称与人数，并带上分页参数', async () => {
  const calls: RequestPayload[] = [];
  const api = createSdkLarkChatMembersApi({
    client: client((payload) => {
      calls.push(payload);
      return envelope({
        items: [
          { chat_id: 'oc_1', name: '工作区', chat_mode: 'group', user_count: 3, bot_count: 2 },
          { chat_id: 'oc_2', user_count: 1 },
        ],
        has_more: false,
      });
    }),
  });
  const result = await api.listChats();
  assert.equal(calls[0]?.url, '/open-apis/im/v1/chats');
  assert.equal(calls[0]?.params?.page_size, 100);
  assert.deepEqual(result.chats.map((chat) => [chat.chatId, chat.name]), [
    ['oc_1', '工作区'],
    ['oc_2', 'oc_2'],
  ]);
  assert.equal(result.chats[0]?.userCount, 3);
  assert.equal(result.chats[0]?.botCount, 2);
  assert.equal(result.truncated, false);
});

test('群成员：群列表按 page_token 翻页', async () => {
  const tokens: unknown[] = [];
  const api = createSdkLarkChatMembersApi({
    client: client((payload) => {
      tokens.push(payload.params?.page_token);
      return payload.params?.page_token === undefined
        ? envelope({ items: [{ chat_id: 'oc_1' }], has_more: true, page_token: 'p2' })
        : envelope({ items: [{ chat_id: 'oc_2' }], has_more: false });
    }),
  });
  const result = await api.listChats();
  assert.deepEqual(tokens, [undefined, 'p2']);
  assert.deepEqual(result.chats.map((chat) => chat.chatId), ['oc_1', 'oc_2']);
  assert.equal(result.truncated, false, '正好两页取完不算截断');
});

test('群成员：users 与 bots 分桶，机器人带 app_id', async () => {
  const calls: RequestPayload[] = [];
  const api = createSdkLarkChatMembersApi({
    client: client((payload) => {
      calls.push(payload);
      return envelope({
        users: [
          { member_id: 'ou_user', name: '用户' },
        ],
        bots: [
          { member_id: 'ou_bot', name: 'Windows小鲸鱼', app_id: 'cli_bot' },
          { member_id: 'ou_bot2' },
        ],
        user_total: 1,
        bot_total: 2,
        has_more: false,
      });
    }),
  });
  const result = await api.listMembers({ chatId: 'oc_1' });
  assert.equal(calls[0]?.url, '/open-apis/im/v1/chats/oc_1/members/list');
  assert.equal(calls[0]?.params?.member_id_type, 'open_id');
  assert.deepEqual(result.users.map((member) => [member.openId, member.kind]), [['ou_user', 'user']]);
  assert.deepEqual(result.bots.map((member) => [member.openId, member.name, member.appId]), [
    ['ou_bot', 'Windows小鲸鱼', 'cli_bot'],
    ['ou_bot2', 'ou_bot2', undefined],
  ]);
  assert.equal(result.userTotal, 1);
  assert.equal(result.botTotal, 2);
  assert.equal(result.truncated, false);
});

test('群成员：平台给的总数大于返回条目时标记截断', async () => {
  const api = createSdkLarkChatMembersApi({
    client: client(() => envelope({
      users: [{ member_id: 'ou_user', name: '用户' }],
      bots: [],
      user_total: 3,
      bot_total: 0,
      has_more: false,
    })),
  });
  const result = await api.listMembers({ chatId: 'oc_1' });
  assert.equal(result.truncated, true);
});

test('群成员：232011 映射成不可重试的 forbidden', async () => {
  const api = createSdkLarkChatMembersApi({
    client: client(() => ({ data: { code: 232011, msg: 'Bot not in chat' } })),
  });
  await assert.rejects(api.listMembers({ chatId: 'oc_1' }), (error: unknown) => {
    assert.ok(error instanceof LarkFailure);
    assert.equal(error.code, 232011);
    assert.equal(error.kind, 'forbidden');
    assert.equal(error.retriable, false);
    return true;
  });
});

test('群成员：未装配端口时调用即失败，不静默返回空', async () => {
  const api = unavailableChatMembersApi('测试未装配');
  await assert.rejects(api.listChats(), /测试未装配/);
  await assert.rejects(api.listMembers({ chatId: 'oc_1' }), /测试未装配/);
  await assert.rejects(api.probeMembership({ chatId: 'oc_1', openIds: ['ou_a'] }), /测试未装配/);
});

test('群成员：成员列表按 page_token 翻页并拼接两页', async () => {
  const tokens: unknown[] = [];
  const api = createSdkLarkChatMembersApi({
    client: client((payload) => {
      tokens.push(payload.params?.page_token);
      return payload.params?.page_token === undefined
        ? envelope({ users: [{ member_id: 'ou_1' }], bots: [], user_total: 2, bot_total: 0, has_more: true, page_token: 'p2' })
        : envelope({ users: [{ member_id: 'ou_2' }], bots: [{ member_id: 'ou_bot' }], user_total: 2, bot_total: 1, has_more: false });
    }),
  });
  const result = await api.listMembers({ chatId: 'oc_1' });
  assert.deepEqual(tokens, [undefined, 'p2']);
  assert.deepEqual(result.users.map((member) => member.openId), ['ou_1', 'ou_2']);
  assert.deepEqual(result.bots.map((member) => member.openId), ['ou_bot']);
  assert.equal(result.userTotal, 2);
  assert.equal(result.botTotal, 1);
  assert.equal(result.truncated, false);
});

test('群成员：成员到达展示上限就停并标记截断（不超过 5 页）', async () => {
  let calls = 0;
  const api = createSdkLarkChatMembersApi({
    client: client(() => {
      calls += 1;
      const users = Array.from({ length: 100 }, (_, index) => ({ member_id: `ou_${calls}_${index}` }));
      // 故意不给 user_total：截断只能由「到达页数上限」本身产生。
      return envelope({ users, bots: [], has_more: true, page_token: `p${calls + 1}` });
    }),
  });
  const result = await api.listMembers({ chatId: 'oc_1' });
  assert.equal(calls, 5, '展示上限 500 条 / 每页 100');
  assert.equal(result.users.length, 500);
  assert.equal(result.truncated, true);
});

test('群成员：has_more 为真但 page_token 为空时终止，并标记没扫完', async () => {
  let calls = 0;
  const api = createSdkLarkChatMembersApi({
    client: client(() => {
      calls += 1;
      return envelope({ users: [{ member_id: 'ou_1' }], bots: [], has_more: true, page_token: '' });
    }),
  });
  const result = await api.listMembers({ chatId: 'oc_1' });
  assert.equal(calls, 1);
  assert.equal(result.truncated, true, '平台说还有下一页却翻不下去 = 没扫完');
  // 没扫完时，没见到的 id 只能是「无法确认」，不能断言「不在群」。
  const probe = await api.probeMembership({ chatId: 'oc_1', openIds: ['ou_missing'] });
  assert.equal(probe.complete, false);
  assert.equal(probe.verdicts.get('ou_missing'), 'unknown');
});

test('群成员：群列表页数用尽仍有下一页时标记截断', async () => {
  const api = createSdkLarkChatMembersApi({
    client: client(() => envelope({
      // 每页只给 60 个（少于 page_size 也可能 has_more）：条数没到上限，只能靠页数判定截断。
      items: Array.from({ length: 60 }, (_, index) => ({ chat_id: `oc_${index}` })),
      has_more: true,
      page_token: 'p_next',
    })),
  });
  const result = await api.listChats();
  assert.equal(result.chats.length, 120, '2 页 × 60 个');
  assert.equal(result.truncated, true, '还有下一页却已到上限，必须报截断');
});

test('群成员：code 是字符串时仍按错误处理，不静默成空', async () => {
  const api = createSdkLarkChatMembersApi({
    client: client(() => ({ code: '232011', msg: 'Bot not in chat' })),
  });
  await assert.rejects(api.listMembers({ chatId: 'oc_1' }), (error: unknown) => {
    assert.ok(error instanceof LarkFailure);
    assert.equal(error.code, 232011);
    return true;
  });
});

test('群成员：成功码但缺 data 时报错，不静默成空列表', async () => {
  const api = createSdkLarkChatMembersApi({
    client: client(() => ({ code: 0, msg: 'success' })),
  });
  await assert.rejects(api.listChats(), /响应缺少 data/);
});

test('群成员：准入判定区分在群 / 不在群，并命中即停', async () => {
  let calls = 0;
  const api = createSdkLarkChatMembersApi({
    client: client(() => {
      calls += 1;
      return envelope({
        users: [{ member_id: 'ou_owner' }],
        bots: [{ member_id: 'ou_bot' }],
        user_total: 1,
        bot_total: 1,
        has_more: false,
      });
    }),
  });
  const probe = await api.probeMembership({ chatId: 'oc_1', openIds: ['ou_owner', 'ou_bot', 'ou_stranger'] });
  assert.equal(calls, 1);
  assert.equal(probe.verdicts.get('ou_owner'), 'in');
  assert.equal(probe.verdicts.get('ou_bot'), 'in');
  assert.equal(probe.verdicts.get('ou_stranger'), 'out', '整份名单扫完没有它才算 out');
});

test('群成员：准入判定扫到上限仍未扫完时报 unknown，不当成不在群', async () => {
  const api = createSdkLarkChatMembersApi({
    client: client((payload) => {
      const page = Number(textOfToken(payload.params?.page_token));
      return envelope({
        users: Array.from({ length: 100 }, (_, index) => ({ member_id: `ou_${page}_${index}` })),
        bots: [],
        has_more: true,
        page_token: String(page + 1),
      });
    }),
  });
  const probe = await api.probeMembership({ chatId: 'oc_1', openIds: ['ou_owner'] });
  assert.equal(probe.complete, false);
  assert.equal(probe.verdicts.get('ou_owner'), 'unknown');
  assert.equal(probe.scanned, 2000, '准入扫描上限 2000 条');
});

test('群成员：群列表完整取完（末页 has_more=false）不报截断', async () => {
  const api = createSdkLarkChatMembersApi({
    client: client((payload) => payload.params?.page_token === undefined
      ? envelope({ items: Array.from({ length: 100 }, (_, index) => ({ chat_id: `oc_a${index}` })), has_more: true, page_token: 'p2' })
      : envelope({ items: [{ chat_id: 'oc_b' }], has_more: false })),
  });
  const result = await api.listChats();
  assert.equal(result.chats.length, 101);
  assert.equal(result.truncated, false, '末页 has_more=false 就是取完了');
});

test('群成员：没有要判的 open_id 时不发请求', async () => {
  let calls = 0;
  const api = createSdkLarkChatMembersApi({
    client: client(() => {
      calls += 1;
      return envelope({ users: [], bots: [], has_more: false });
    }),
  });
  const probe = await api.probeMembership({ chatId: 'oc_1', openIds: [] });
  assert.equal(calls, 0);
  assert.equal(probe.verdicts.size, 0);
});

test('群成员：按 open_id 找名字命中即停，找不到返回 undefined', async () => {
  let turns = 0;
  const api = createSdkLarkChatMembersApi({
    client: client((payload) => {
      turns += 1;
      assert.match(payload.url, /members\/list$/u);
      return payload.params?.page_token === undefined
        ? envelope({
            users: [{ member_id: 'ou_other', name: '别人' }],
            bots: [{ member_id: 'ou_bot', name: '小鲸鱼', app_id: 'cli_bot' }],
            has_more: true,
            page_token: 'p2',
            user_total: 100,
            bot_total: 1,
          })
        : envelope({ users: [], bots: [], has_more: false });
    }),
  });
  const found = await api.lookupMember?.({ chatId: 'oc_1', openId: 'ou_bot' });
  assert.deepEqual(found, { openId: 'ou_bot', name: '小鲸鱼', kind: 'bot', appId: 'cli_bot' });
  assert.equal(turns, 1, '目标已在第一页时不应继续翻页');

  const missing = await api.lookupMember?.({ chatId: 'oc_1', openId: 'ou_missing' });
  assert.equal(missing, undefined);
});

function textOfToken(value: unknown): string {
  return typeof value === 'string' && value !== '' ? value : '0';
}
