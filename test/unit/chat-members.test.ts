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
});
