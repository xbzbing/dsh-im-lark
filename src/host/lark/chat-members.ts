/**
 * 群与群成员的端口与 SDK 实现。
 *
 * 两个动作：
 * - `GET /im/v1/chats`：机器人所在的群列表（只含群聊，不含单聊）；
 * - `GET /im/v1/chats/:chat_id/members/list`：成员分桶返回 `users[]` 与 `bots[]`
 *   （`members/list` 才返回机器人；旧版 `chatMembers.get` 官方明确过滤机器人）。
 *
 * `@larksuiteoapi/node-sdk` 1.76.0 的生成客户端还没有 `members/list`，这里用
 * `Client.request` 调同一个带 token 的客户端，不绕过鉴权、也不新增依赖。
 * 与 `api.ts` / `docs.ts` 一样，端口只描述插件真正使用的字段。
 */

import { LarkFailure, failureOfCode } from './errors.ts';

/** SDK 客户端只用到通用 request；其余按 unknown 收着。 */
export interface SdkChatMembersClientLike {
  request<T = unknown>(payload: {
    method: string;
    url: string;
    params?: Record<string, unknown>;
    headers?: Record<string, string>;
  }, options?: unknown): Promise<T>;
}

export interface LarkChatSummary {
  chatId: string;
  name: string;
  chatMode?: string;
  external?: boolean;
  userCount?: number;
  botCount?: number;
}

export interface LarkChatMember {
  /** open_id（本插件全程只用 open_id）。 */
  openId: string;
  name: string;
  kind: 'user' | 'bot';
  /** 仅机器人条目有：应用 App ID，用于区分同名机器人。 */
  appId?: string;
}

export interface LarkChatMemberList {
  chatId: string;
  users: LarkChatMember[];
  bots: LarkChatMember[];
  /** 平台给出的总数；分页截断时用它提示还有多少没取到。 */
  userTotal: number;
  botTotal: number;
  truncated: boolean;
}

export interface LarkChatMembersApi {
  /** 机器人所在的群（分页取完，最多 `MAX_CHATS` 个）。 */
  listChats(): Promise<{ chats: LarkChatSummary[]; truncated: boolean }>;
  /** 群成员：用户与机器人分开返回（最多 `MAX_MEMBERS` 个）。 */
  listMembers(input: { chatId: string }): Promise<LarkChatMemberList>;
}

const PAGE_SIZE = 100;
/** 群列表上限：面板/工具列表够用即可，避免长跑进程一次拉几百页。 */
const MAX_CHATS = 200;
/** 单群成员上限：超过这个规模的群不该靠模型工具逐页翻。 */
const MAX_MEMBERS = 500;
const OK = 0;

/**
 * 取响应的业务层。
 *
 * SDK 的 axios 拦截器已经把 `response.data` 剥掉，`Client.request` 实际返回
 * `{ code, msg, data }`；这里同时兼容未剥的 axios 形状（测试或换实例时），
 * 但不允许多剥一层——2026-12-10 真机首次接入时就是多剥一层导致列表恒空。
 */
function unwrap(raw: unknown, operation: string): Record<string, unknown> {
  const outer = recordOf(raw);
  if (outer === null) throw new LarkFailure({ kind: 'other', message: `${operation}: 平台返回空响应` });
  const envelope = typeof outer.code === 'number' ? outer : recordOf(outer.data);
  if (envelope === null) throw new LarkFailure({ kind: 'other', message: `${operation}: 平台返回空响应` });
  if (typeof envelope.code === 'number' && envelope.code !== OK) {
    throw failureOfCode(envelope.code, `${operation}: ${typeof envelope.msg === 'string' ? envelope.msg : '未知错误'}`);
  }
  return recordOf(envelope.data) ?? {};
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function itemRecords(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const record = recordOf(item);
    return record === null ? [] : [record];
  });
}

function chatOf(record: Record<string, unknown>): LarkChatSummary | null {
  const chatId = textOf(record.chat_id);
  if (chatId === '') return null;
  const userCount = countOf(record.user_count);
  const botCount = countOf(record.bot_count);
  return {
    chatId,
    name: textOf(record.name) || chatId,
    ...(textOf(record.chat_mode) === '' ? {} : { chatMode: textOf(record.chat_mode) }),
    ...(record.external === true ? { external: true } : {}),
    ...(userCount === undefined ? {} : { userCount }),
    ...(botCount === undefined ? {} : { botCount }),
  };
}

/**
 * 成员分页：平台一页最多 100，可能有 `has_more`。取到上限就停并标记截断，
 * 不能把 500 人以上的群一次性拉进模型上下文。
 */
async function listMembersPaged(
  client: SdkChatMembersClientLike,
  chatId: string,
): Promise<LarkChatMemberList> {
  const users: LarkChatMember[] = [];
  const bots: LarkChatMember[] = [];
  let userTotal = 0;
  let botTotal = 0;
  let pageToken: string | undefined;
  let truncated = false;

  for (let page = 0; page < Math.ceil(MAX_MEMBERS / PAGE_SIZE); page += 1) {
    const data = unwrap(await client.request({
      method: 'GET',
      url: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/list`,
      params: {
        member_id_type: 'open_id',
        page_size: PAGE_SIZE,
        ...(pageToken === undefined ? {} : { page_token: pageToken }),
      },
    }), '读取群成员');

    for (const item of itemRecords(data.users)) {
      const openId = textOf(item.member_id);
      if (openId === '') continue;
      users.push({ openId, name: textOf(item.name) || openId, kind: 'user' });
    }
    for (const item of itemRecords(data.bots)) {
      const openId = textOf(item.member_id);
      if (openId === '') continue;
      bots.push({
        openId,
        name: textOf(item.name) || openId,
        kind: 'bot',
        ...(textOf(item.app_id) === '' ? {} : { appId: textOf(item.app_id) }),
      });
    }
    userTotal = Math.max(userTotal, countOf(data.user_total) ?? users.length);
    botTotal = Math.max(botTotal, countOf(data.bot_total) ?? bots.length);

    if (data.has_more !== true) break;
    const next = textOf(data.page_token);
    if (next === '') break;
    pageToken = next;
    if (users.length + bots.length >= MAX_MEMBERS) {
      truncated = true;
      break;
    }
  }

  if (userTotal + botTotal > users.length + bots.length) truncated = true;
  return { chatId, users, bots, userTotal, botTotal, truncated };
}

export function createSdkLarkChatMembersApi(options: {
  client: SdkChatMembersClientLike;
}): LarkChatMembersApi {
  const { client } = options;
  return {
    async listChats() {
      const chats: LarkChatSummary[] = [];
      let pageToken: string | undefined;
      let truncated = false;

      for (let page = 0; page < Math.ceil(MAX_CHATS / PAGE_SIZE); page += 1) {
        const data = unwrap(await client.request({
          method: 'GET',
          url: '/open-apis/im/v1/chats',
          params: {
            page_size: PAGE_SIZE,
            ...(pageToken === undefined ? {} : { page_token: pageToken }),
          },
        }), '读取群列表');
        for (const item of itemRecords(data.items)) {
          const chat = chatOf(item);
          if (chat !== null) chats.push(chat);
        }
        if (data.has_more !== true) break;
        const next = textOf(data.page_token);
        if (next === '') break;
        pageToken = next;
        if (chats.length >= MAX_CHATS) {
          truncated = true;
          break;
        }
      }
      return { chats, truncated };
    },

    listMembers: (input) => listMembersPaged(client, input.chatId),
  };
}

/** 测试或极简装配下没有群端口：调用时给出明确失败，而不是静默空结果。 */
export function unavailableChatMembersApi(reason = '群成员 API 未装配'): LarkChatMembersApi {
  const fail = async (): Promise<never> => {
    throw new LarkFailure({ kind: 'other', message: reason });
  };
  return {
    listChats: fail,
    listMembers: fail,
  };
}
