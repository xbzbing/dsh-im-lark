import assert from 'node:assert/strict';
import { test } from 'node:test';

import { chatMembersTool, sendGroupMessageTool } from '../../src/host/agent-tool-chat.ts';
import type { AgentToolDeps } from '../../src/host/agent-tools.ts';
import { normalizePluginConfig } from '../../src/host/config.ts';
import type { LarkChatMemberList, LarkChatSummary } from '../../src/host/lark/chat-members.ts';
import type { LarkStack } from '../../src/host/stack.ts';

const OWNER = { openId: 'ou_owner', chatId: 'oc_p2p' };

const MEMBERS: LarkChatMemberList = {
  chatId: 'oc_group',
  users: [
    { openId: 'ou_owner', name: '用户', kind: 'user' },
    { openId: 'ou_user2', name: '同事', kind: 'user' },
  ],
  bots: [{ openId: 'ou_bot', name: 'Windows小鲸鱼', kind: 'bot', appId: 'cli_bot' }],
  userTotal: 2,
  botTotal: 1,
  truncated: false,
};

interface Captured {
  chatId: string;
  text: string;
  title?: string;
}

function toolDeps(input: {
  chats?: LarkChatSummary[];
  members?: LarkChatMemberList;
  sent?: Captured[];
  owner?: typeof OWNER | null | undefined;
}): AgentToolDeps {
  const captured = input.sent ?? [];
  const stack = {
    chatMembers: {
      listChats: async () => ({ chats: input.chats ?? [], truncated: false }),
      listMembers: async ({ chatId }: { chatId: string }) => {
        if (input.members === undefined) throw new Error('unexpected listMembers');
        assert.equal(chatId, input.members.chatId);
        return input.members;
      },
    },
    sendGroupMessage: async (message: Captured) => {
      captured.push(message);
      return { ok: true, messageIds: ['om_group'], messagesSent: 1 };
    },
  } as unknown as Partial<LarkStack>;
  return {
    registry: { register: () => () => {} },
    config: normalizePluginConfig({}),
    getStack: () => stack as LarkStack,
    owners: { peek: () => (input.owner === undefined ? OWNER : input.owner) },
    docs: {} as never,
    sent: {} as never,
  };
}

const signal = new AbortController().signal;

test('群成员工具：不传 chatId 列出机器人所在的群', async () => {
  const tool = chatMembersTool(toolDeps({
    chats: [
      { chatId: 'oc_1', name: '工作区', userCount: 1, botCount: 2 },
      { chatId: 'oc_2', name: '测试群' },
    ],
  }));
  const result = await tool.execute({}, { signal }) as {
    ok: boolean;
    chats: LarkChatSummary[];
  };
  assert.equal(result.ok, true);
  assert.deepEqual(result.chats.map((chat) => chat.chatId), ['oc_1', 'oc_2']);
});

test('群成员工具：传 chatId 返回用户与机器人（含 app_id）', async () => {
  const tool = chatMembersTool(toolDeps({ members: MEMBERS }));
  const result = await tool.execute({ chatId: 'oc_group' }, { signal }) as LarkChatMemberList & { ok: boolean };
  assert.equal(result.ok, true);
  assert.equal(result.users.length, 2);
  assert.equal(result.bots[0]?.appId, 'cli_bot');
});

test('群发工具：主人在群、@ 对象是群成员时发出卡片，正文带 at 标签', async () => {
  const sent: Captured[] = [];
  const tool = sendGroupMessageTool(toolDeps({ members: MEMBERS, sent }));
  const result = await tool.execute({
    chatId: 'oc_group',
    text: '大家好',
    title: '通知',
    mentions: ['ou_bot', 'ou_user2', 'ou_bot'],
  }, { signal }) as { ok: boolean; mentions?: number };

  assert.equal(result.ok, true);
  assert.equal(result.mentions, 2, '重复 mention 去重');
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.chatId, 'oc_group');
  assert.equal(sent[0]?.title, '通知');
  assert.match(sent[0]?.text ?? '', /^<at id=ou_bot><\/at> <at id=ou_user2><\/at>\n大家好$/);
});

test('群发工具：主人不在群时拒绝，且不调用发送', async () => {
  const sent: Captured[] = [];
  const members: LarkChatMemberList = {
    ...MEMBERS,
    users: [{ openId: 'ou_user2', name: '同事', kind: 'user' }],
    userTotal: 1,
  };
  const tool = sendGroupMessageTool(toolDeps({ members, sent }));
  await assert.rejects(
    tool.execute({ chatId: 'oc_group', text: '你好' }, { signal }),
    /主人也在的群/,
  );
  assert.equal(sent.length, 0);
});

test('群发工具：@ 非群成员时拒绝', async () => {
  const sent: Captured[] = [];
  const tool = sendGroupMessageTool(toolDeps({ members: MEMBERS, sent }));
  await assert.rejects(
    tool.execute({ chatId: 'oc_group', text: '你好', mentions: ['ou_stranger'] }, { signal }),
    /非群成员/,
  );
  assert.equal(sent.length, 0);
});

test('群发工具：@所有人、非 ou_ 与坏群 ID 一律拒绝', async () => {
  const tool = sendGroupMessageTool(toolDeps({ members: MEMBERS }));
  await assert.rejects(
    tool.execute({ chatId: 'oc_group', text: '你好', mentions: ['all'] }, { signal }),
    /ou_/,
  );
  await assert.rejects(
    tool.execute({ chatId: 'work', text: '你好' }, { signal }),
    /oc_/,
  );
});

test('群发工具：没有主人时拒绝', async () => {
  const tool = sendGroupMessageTool(toolDeps({ members: MEMBERS, owner: null }));
  await assert.rejects(
    tool.execute({ chatId: 'oc_group', text: '你好' }, { signal }),
    /还没有主人/,
  );
});
