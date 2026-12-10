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
      // 准入判定：按 members 的 users/bots 回答在 / 不在；名单被截断时没扫到的算「无法确认」。
      probeMembership: async ({ chatId, openIds }: { chatId: string; openIds: readonly string[] }) => {
        if (input.members === undefined) throw new Error('unexpected probeMembership');
        assert.equal(chatId, input.members.chatId);
        const known = new Set(
          [...input.members.users, ...input.members.bots].map((member) => member.openId),
        );
        const verdicts = new Map<string, 'in' | 'out' | 'unknown'>();
        for (const openId of openIds) {
          verdicts.set(openId, known.has(openId) ? 'in' : (input.members.truncated ? 'unknown' : 'out'));
        }
        return { verdicts, scanned: known.size, truncated: input.members.truncated };
      },
    },
    groupSender: {
      send: async (message: Captured) => {
        captured.push(message);
        return { ok: true, messageIds: ['om_group'], messagesSent: 1 };
      },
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

test('群发工具：超过 10 个 mention 拒绝', async () => {
  const sent: Captured[] = [];
  const tool = sendGroupMessageTool(toolDeps({ members: MEMBERS, sent }));
  const many = Array.from({ length: 11 }, (_, index) => `ou_user${index}`);
  await assert.rejects(
    tool.execute({ chatId: 'oc_group', text: '你好', mentions: many }, { signal }),
    /最多 @ 10 人/,
  );
  assert.equal(sent.length, 0);
});

test('群发工具：正文手写 <at> 拒绝；代码块与行内代码里的示例放行', async () => {
  const sent: Captured[] = [];
  const tool = sendGroupMessageTool(toolDeps({ members: MEMBERS, sent }));
  await assert.rejects(
    tool.execute({ chatId: 'oc_group', text: '<at id=all></at> 开会了' }, { signal }),
    /不要写 <at> 标签/,
  );
  // 标题走 plain_text，`<at>` 本来就不会渲染成 @，这里一并挡只是防呆。
  await assert.rejects(
    tool.execute({ chatId: 'oc_group', text: '开会了', title: '<at id=ou_user2></at>' }, { signal }),
    /不要写 <at> 标签/,
  );
  assert.equal(sent.length, 0);

  // 讲解语法时把示例放进代码块 / 行内代码是允许的，不该被误杀。
  const fenced = await tool.execute(
    { chatId: 'oc_group', text: '语法是\n```\n<at id=ou_xxx></at>\n```\n要 @ 请用 mentions' },
    { signal },
  ) as { ok: boolean };
  assert.equal(fenced.ok, true);
  const inline = await tool.execute(
    { chatId: 'oc_group', text: '写法是 `<at id=all></at>`，别这么用' },
    { signal },
  ) as { ok: boolean };
  assert.equal(inline.ok, true);
  assert.equal(sent.length, 2);
});

test('群发工具：名单被截断、扫不到主人时报「无法确认」而不是「主人不在群」', async () => {
  const sent: Captured[] = [];
  const members: LarkChatMemberList = {
    ...MEMBERS,
    users: [{ openId: 'ou_user2', name: '同事', kind: 'user' }],
    botTotal: 0,
    truncated: true,
  };
  const tool = sendGroupMessageTool(toolDeps({ members, sent }));
  await assert.rejects(
    tool.execute({ chatId: 'oc_group', text: '你好' }, { signal }),
    /无法确认主人在不在群里/,
  );
  assert.equal(sent.length, 0);
});

test('群发工具：名单被截断、@ 对象没扫到时报「无法确认」而不是「非群成员」', async () => {
  const sent: Captured[] = [];
  const members: LarkChatMemberList = { ...MEMBERS, truncated: true };
  const tool = sendGroupMessageTool(toolDeps({ members, sent }));
  await assert.rejects(
    tool.execute({ chatId: 'oc_group', text: '你好', mentions: ['ou_far_away'] }, { signal }),
    /无法确认这些 open_id 是不是群成员/,
  );
  assert.equal(sent.length, 0);
});

test('群发工具：机器人不在群时把平台错误翻成可操作文案', async () => {
  const stack = {
    chatMembers: {
      listChats: async () => ({ chats: [], truncated: false }),
      listMembers: async () => MEMBERS,
      probeMembership: async () => {
        throw Object.assign(new Error('Bot not in chat'), { code: 232011, kind: 'forbidden', retriable: false });
      },
    },
    groupSender: { send: async () => ({ ok: true, messageIds: ['om_group'], messagesSent: 1 }) },
  } as unknown as LarkStack;
  const tool = sendGroupMessageTool({
    registry: { register: () => () => {} },
    config: normalizePluginConfig({}),
    getStack: () => stack,
    owners: { peek: () => OWNER },
    docs: {} as never,
    sent: {} as never,
  });
  await assert.rejects(
    tool.execute({ chatId: 'oc_group', text: '你好' }, { signal }),
    /机器人不在这个群里/,
  );
});
