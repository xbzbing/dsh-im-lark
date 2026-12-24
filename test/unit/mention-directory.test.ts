import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MentionDirectory } from '../../src/host/mention-directory.ts';
import type { LarkChatMembersApi, LarkChatMember } from '../../src/host/lark/chat-members.ts';

function apiWith(options: {
  member?: LarkChatMember;
  memberLookupFails?: boolean;
  listFails?: boolean;
  chats?: Array<{ chatId: string; name: string }>;
} = {}): { api: LarkChatMembersApi; counts: { member: number; chats: number; list: number } } {
  const counts = { member: 0, chats: 0, list: 0 };
  const api: LarkChatMembersApi = {
    async listChats() {
      counts.chats += 1;
      if (options.listFails === true) throw new Error('没有权限');
      return { chats: options.chats ?? [{ chatId: 'oc_group', name: '工作区' }], truncated: false };
    },
    async listMembers() {
      counts.list += 1;
      return {
        chatId: 'oc_group',
        users: [],
        bots: [],
        userTotal: 0,
        botTotal: 0,
        truncated: false,
      };
    },
    async probeMembership() {
      return { verdicts: new Map(), scanned: 0, complete: true };
    },
    async lookupMember() {
      counts.member += 1;
      if (options.memberLookupFails === true) throw new Error('平台错误');
      return options.member ?? { openId: 'ou_member', name: '小明', kind: 'user' };
    },
  };
  return { api, counts };
}

test('群 @ 名字：查到名字与群名，缓存命中不重复请求', async () => {
  const { api, counts } = apiWith();
  const directory = new MentionDirectory({ api, now: () => 100 });
  assert.deepEqual(await directory.resolve('oc_group', 'ou_member'), { senderName: '小明', chatName: '工作区' });
  assert.deepEqual(await directory.resolve('oc_group', 'ou_member'), { senderName: '小明', chatName: '工作区' });
  assert.equal(counts.member, 1);
  assert.equal(counts.chats, 1);
});

test('群 @ 名字：没有 lookupMember 时退回成员列表，拿不到或不等于 id 就省略', async () => {
  const base = apiWith();
  const api: LarkChatMembersApi = {
    listChats: base.api.listChats,
    listMembers: async () => ({
      chatId: 'oc_group',
      users: [{ openId: 'ou_no_name', name: 'ou_no_name', kind: 'user' }],
      bots: [{ openId: 'ou_bot', name: '小鲸鱼', kind: 'bot' }],
      userTotal: 2,
      botTotal: 1,
      truncated: false,
    }),
    probeMembership: base.api.probeMembership,
  };
  const directory = new MentionDirectory({ api, now: () => 100 });
  assert.equal((await directory.resolve('oc_group', 'ou_no_name')).senderName, undefined);
  assert.equal((await directory.resolve('oc_group', 'ou_bot')).senderName, '小鲸鱼');
  assert.equal((await directory.resolve('oc_group', 'ou_missing')).senderName, undefined);
});

test('群 @ 名字：平台失败、无权限或超时都只返回空，不抛出', async () => {
  const failure = apiWith({ memberLookupFails: true, listFails: true });
  const directory = new MentionDirectory({ api: failure.api, now: () => 100 });
  const result = await directory.resolve('oc_group', 'ou_member');
  assert.equal(result.senderName, undefined);
  assert.equal(result.chatName, undefined);

  const hanging = apiWith();
  const hungApi: LarkChatMembersApi = {
    ...hanging.api,
    lookupMember: () => new Promise<LarkChatMember | undefined>(() => {}),
    listChats: () => new Promise<never>(() => {}),
  };
  const slow = new MentionDirectory({ api: hungApi, lookupBudgetMs: 10, now: () => 100 });
  const started = Date.now();
  assert.deepEqual(await slow.resolve('oc_group', 'ou_member'), {});
  assert.ok(Date.now() - started < 1_000, '查询必须有总预算，不能挂住群 @');
});
