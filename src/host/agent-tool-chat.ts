/**
 * 群相关工具：查群与群成员、往群里发卡片并可 @ 成员。
 *
 * 安全边界（ADR-0012 补充）：群发只允许发到**主人也在**的群；机器人必须先在该群；
 * @ 对象必须从群成员里选。发送前现查成员，不靠模型自述，也不维护影子名单。
 */

import type { AgentToolDefinition, AgentToolDeps } from './agent-tools.ts';
import { objectSchema, optionalString, requireString, stackOf } from './agent-tool-helpers.ts';
import type { LarkChatMember, LarkChatMemberList, LarkChatSummary, LarkMembershipProbe } from './lark/chat-members.ts';
import { toLarkFailure } from './lark/errors.ts';

/** 单次发送最多 @ 的人数：再多就是刷屏，也会撑大卡片。 */
const MAX_MENTIONS = 10;
/** 展示用：成员名单最多渲染这么多行，完整数据仍在返回值里。 */
const MAX_RENDERED_MEMBERS = 30;
const OPEN_ID = /^ou_[A-Za-z0-9_]+$/;
/** 代码块 / 行内代码：讲解 `@` 语法时常用，里面的 `<at>` 只是示例。 */
const CODE_SPANS = [/```[\s\S]*?```/g, /~~~[\s\S]*?~~~/g, /`[^`\n]*`/g] as const;

export function chatMembersTool(deps: AgentToolDeps): AgentToolDefinition {
  return {
    name: 'lark_chat_members',
    description:
      '查询机器人所在的群与群成员。不传 chatId 时列出机器人所在的群；传 chatId 时返回该群用户与机器人（机器人带 app_id 与 open_id），可用返回的 open_id 作为 lark_send_group_message 的 mentions，用来 @ 其他机器人。',
    parameters: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: '群 ID（oc_ 开头）；不传则列出机器人所在的群' },
      },
      additionalProperties: false,
    },
    output: {
      schema: objectSchema({
        ok: { type: 'boolean' },
        chats: { type: 'array' },
        chatId: { type: 'string' },
        users: { type: 'array' },
        bots: { type: 'array' },
        truncated: { type: 'boolean' },
      }, ['ok']),
      render: (_args, value) => {
        const result = value as {
          chats?: LarkChatSummary[];
          chatId?: string;
          users?: LarkChatMember[];
          bots?: LarkChatMember[];
          truncated?: boolean;
        };
        return [{
          type: 'text',
          text: result.chats !== undefined ? renderChats(result.chats) : renderMembers({
            chatId: result.chatId ?? '',
            users: result.users ?? [],
            bots: result.bots ?? [],
            truncated: result.truncated === true,
          }),
        }];
      },
    },
    async execute(args) {
      const stack = stackOf(deps);
      const chatId = optionalString(args, 'chatId');
      try {
        if (chatId === undefined) {
          const result = await stack.chatMembers.listChats();
          return { ok: true, chats: result.chats, truncated: result.truncated };
        }
        const result = await stack.chatMembers.listMembers({ chatId: requireChatId(chatId) });
        return { ok: true, ...result };
      } catch (error) {
        throw new Error(describeChatError(error, chatId === undefined ? '读取群列表' : '读取群成员'));
      }
    },
  };
}

export function sendGroupMessageTool(deps: AgentToolDeps): AgentToolDefinition {
  return {
    name: 'lark_send_group_message',
    description:
      '把一段 Markdown 渲染成飞书卡片发到指定群。边界：机器人必须在该群，且主人也必须在该群；不能发给主人不在的群。mentions 传群成员的 open_id（可先用 lark_chat_members 查），会在正文前 @ 这些人，可 @ 其他机器人——但对方是否响应取决于它自己的配置。正文里禁止手写 <at> 标签（@ 只能用 mentions）；成员超过 2000 人的群可能无法确认成员身份。',
    parameters: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: '群 ID（oc_ 开头，来自 lark_chat_members）' },
        text: { type: 'string', description: '卡片正文，支持 Markdown；不要写 <at> 标签，@ 成员请用 mentions' },
        title: { type: 'string', description: '可选卡片标题' },
        mentions: {
          type: 'array',
          items: { type: 'string' },
          description: `要 @ 的成员 open_id 列表，最多 ${MAX_MENTIONS} 个；必须是该群成员`,
        },
      },
      required: ['chatId', 'text'],
      additionalProperties: false,
    },
    output: {
      schema: objectSchema({
        ok: { type: 'boolean' },
        chatId: { type: 'string' },
        messagesSent: { type: 'number' },
        mentions: { type: 'number' },
      }, ['ok']),
      render: (_args, value) => {
        const result = value as { chatId?: string; messagesSent?: number; mentions?: number };
        return [{
          type: 'text',
          text: `已发送到群 ${result.chatId ?? ''}（${result.messagesSent ?? 0} 条${result.mentions === undefined || result.mentions === 0 ? '' : `，@ ${result.mentions} 人`}）。`,
        }];
      },
    },
    async execute(args) {
      const chatId = requireChatId(requireString(args, 'chatId'));
      const text = requireString(args, 'text');
      const title = optionalString(args, 'title');
      const mentions = parseMentions(args);
      const owner = deps.owners.peek();
      if (owner === null || owner.openId === '') {
        throw new Error('还没有主人：先在飞书里私聊机器人。');
      }
      // 手写 `<at>` 会绕过 mentions 的成员校验（包括 @所有人），一律拒绝。
      assertNoInlineMentions(text, '正文');
      if (title !== undefined) assertNoInlineMentions(title, '标题');
      const stack = stackOf(deps);

      let probe: LarkMembershipProbe;
      try {
        probe = await stack.chatMembers.probeMembership({
          chatId,
          openIds: [owner.openId, ...mentions],
        });
      } catch (error) {
        throw new Error(describeChatError(error, '读取群成员'));
      }

      // 只有「确认不在群」才允许用断言语气；扫不完就说扫不完。
      const ownerVerdict = probe.verdicts.get(owner.openId) ?? 'unknown';
      if (ownerVerdict === 'out') {
        throw new Error('只能发到主人也在的群：这个群里没有主人，已拒绝发送。');
      }
      if (ownerVerdict === 'unknown') {
        throw new Error(`群成员太多（已扫描 ${probe.scanned} 人仍未扫完），无法确认主人在不在群里，已拒绝发送。`);
      }

      const absent = mentions.filter((id) => probe.verdicts.get(id) === 'out');
      if (absent.length > 0) {
        throw new Error(`mentions 里有非群成员：${absent.join('、')}；先用 lark_chat_members 查群成员 open_id。`);
      }
      const unverified = mentions.filter((id) => probe.verdicts.get(id) !== 'in');
      if (unverified.length > 0) {
        throw new Error(`无法确认这些 open_id 是不是群成员（已扫描 ${probe.scanned} 人仍未扫完）：${unverified.join('、')}`);
      }

      const body = mentions.length === 0
        ? text
        : `${mentions.map((id) => `<at id=${id}></at>`).join(' ')}\n${text}`;
      const result = await stack.groupSender.send({
        chatId,
        text: body,
        ...(title === undefined ? {} : { title }),
      });
      if (!result.ok) throw new Error(result.error ?? '发送失败');
      return {
        ok: true,
        chatId,
        messageIds: result.messageIds,
        messagesSent: result.messagesSent,
        ...(mentions.length === 0 ? {} : { mentions: mentions.length }),
      };
    },
  };
}

/** `oc_` 群 ID；先用 lark_chat_members（不带参数）拿群列表。 */
function requireChatId(value: string): string {
  const trimmed = value.trim();
  if (!/^oc_[A-Za-z0-9_]+$/.test(trimmed)) {
    throw new Error('chatId 必须是群 ID（oc_ 开头）；可在 lark_chat_members 的群列表里取');
  }
  return trimmed;
}

/** mentions 去重、限长、只收 open_id：只认 `ou_`，避免模型误传 `all` 或邮箱。 */
function parseMentions(args: unknown): string[] {
  const value = (args !== null && typeof args === 'object')
    ? (args as Record<string, unknown>).mentions
    : undefined;
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('mentions 必须是 open_id 字符串数组');
  const unique: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !OPEN_ID.test(item.trim())) {
      throw new Error('mentions 里只能放 open_id（ou_ 开头）；不支持 @所有人');
    }
    const id = item.trim();
    if (!unique.includes(id)) unique.push(id);
  }
  if (unique.length > MAX_MENTIONS) throw new Error(`一次最多 @ ${MAX_MENTIONS} 人`);
  return unique;
}

/**
 * `@` 只能走 mentions：正文里手写 `<at>` 会绕过「必须是群成员」的校验。
 *
 * 代码块与行内代码不算（讲解语法时常这样写示例），先把它们剔掉再查；
 * 标题走 `plain_text`，`<at>` 在标题里本来就不会渲染成 @，这里一并挡只是防呆。
 */
function assertNoInlineMentions(value: string, where: string): void {
  const prose = CODE_SPANS.reduce((text, span) => text.replace(span, ' '), value);
  if (/<\s*at\b/i.test(prose)) {
    throw new Error(`${where}里不要写 <at> 标签：@ 成员请用 mentions，手写标签会绕过成员校验；只是讲解语法的话请放进反引号或改写。`);
  }
}

function renderChats(chats: readonly LarkChatSummary[]): string {
  if (chats.length === 0) return '机器人还没有加入任何群。';
  const lines = ['机器人所在的群：'];
  for (const chat of chats) {
    const counts = [
      chat.userCount === undefined ? '' : `${chat.userCount} 人`,
      chat.botCount === undefined ? '' : `${chat.botCount} 个机器人`,
    ].filter((part) => part !== '').join(' · ');
    lines.push(`- ${chat.chatId}「${chat.name}」${counts === '' ? '' : ` ${counts}`}`);
  }
  return lines.join('\n');
}

function renderMembers(result: Pick<LarkChatMemberList, 'chatId' | 'users' | 'bots' | 'truncated'>): string {
  const lines = [`群 ${result.chatId} 的成员：`];
  const rows = [
    ...result.users.map((user) => `- 用户 ${user.name} ${user.openId}`),
    ...result.bots.map((bot) => `- 机器人 ${bot.name} ${bot.openId}${bot.appId === undefined ? '' : `（${bot.appId}）`}`),
  ];
  lines.push(...rows.slice(0, MAX_RENDERED_MEMBERS));
  if (rows.length === 0) {
    lines.push('- （没有可读取的成员）');
  } else if (rows.length > MAX_RENDERED_MEMBERS) {
    lines.push(`（共 ${rows.length} 个，只列前 ${MAX_RENDERED_MEMBERS} 个；完整名单在返回值的 users / bots 里）`);
  }
  if (result.truncated) lines.push('（成员过多，列表已截断）');
  return lines.join('\n');
}

/** 群接口错误 → 可操作文案；不把堆栈与 App Secret 带出去。 */
function describeChatError(error: unknown, action: string): string {
  const failure = toLarkFailure(error);
  switch (failure.code) {
    case 232011:
    case 230002:
      return '机器人不在这个群里：先把机器人拉进群，或确认群 ID 正确';
    case 232033:
      return '这是外部群，应用未开启对外共享能力，无法读取群信息';
    case 99991672:
    case 99991679:
      return '应用缺少群相关权限：需要任一 im:chat:readonly / im:chat / im:chat.members:read / im:chat.group_info:readonly，并在开发者后台发布版本';
    case 230027:
      return '应用缺少发送权限：需要 im:message:send_as_bot';
    default: {
      const detail = failure.message === '' || failure.message === failure.kind ? '' : failure.message;
      return detail === '' ? `${action}失败` : `${action}失败：${detail}`;
    }
  }
}
