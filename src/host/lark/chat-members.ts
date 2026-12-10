/**
 * 群与群成员的端口与 SDK 实现。
 *
 * 两个动作：
 * - `GET /im/v1/chats`：机器人所在的群列表（只含群聊，不含单聊）；
 * - `GET /im/v1/chats/:chat_id/members/list`：成员分桶返回 `users[]` 与 `bots[]`
 *   （`members/list` 才返回机器人；旧版 `chatMembers.get` 官方明确过滤机器人）。
 *
 * 成员接口有两种用途，别混：**展示**（整份名单，上限 500）与**准入判定**
 * （只回答「在 / 不在 / 无法确认」）。`is_in_chat` 只判定调用者自己是否在群，
 * 判不了任意 open_id，所以准入也只能翻页扫描——但必须扫到「确认不在」或
 * 「确实扫不完」为止，不能拿展示上限当结论。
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

/**
 * 单个 open_id 的准入判定：
 * - `in`：扫到了，确实在群；
 * - `out`：整份名单扫完了仍没有它，确认不在群；
 * - `unknown`：扫到上限还没扫完，无法确认。
 *
 * 三者必须分开：把 `unknown` 当成 `out` 报出去，大群里就会说假话
 * （「这个群里没有主人」而主人其实在群里）。
 */
export type MembershipVerdict = 'in' | 'out' | 'unknown';

export interface LarkMembershipProbe {
  readonly verdicts: ReadonlyMap<string, MembershipVerdict>;
  /** 判定时实际扫过的成员条数，用来解释 `unknown`。 */
  readonly scanned: number;
  /** 是否扫完了整份名单；false 时没扫到的 id 一律是 `unknown`，不是 `out`。 */
  readonly complete: boolean;
}

export interface LarkChatMembersApi {
  /** 机器人所在的群（分页取完，最多 `MAX_CHATS` 个）。 */
  listChats(): Promise<{ chats: LarkChatSummary[]; truncated: boolean }>;
  /** 群成员展示：用户与机器人分开返回（最多 `MAX_MEMBERS` 个）。 */
  listMembers(input: { chatId: string }): Promise<LarkChatMemberList>;
  /** 准入判定：只回答在 / 不在 / 无法确认，不把整份名单带出去。 */
  probeMembership(input: { chatId: string; openIds: readonly string[] }): Promise<LarkMembershipProbe>;
}

const PAGE_SIZE = 100;
/** 群列表上限：面板/工具列表够用即可，避免长跑进程一次拉几百页。 */
const MAX_CHATS = 200;
/** 单群成员展示上限：超过这个规模的群不该把整份名单塞进模型上下文。 */
const MAX_MEMBERS = 500;
/** 准入判定的扫描上限：命中即停；扫满还没见到就报 `unknown`，不当成「不在群」。 */
const MAX_PROBED_MEMBERS = 2_000;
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
  const envelope = outer.code === undefined ? recordOf(outer.data) : outer;
  if (envelope === null) throw new LarkFailure({ kind: 'other', message: `${operation}: 平台返回空响应` });
  // 平台偶尔把 code 写成字符串：统一成数字再判，否则错误码会被静默跳过。
  const code = envelope.code === undefined ? OK : Number(envelope.code);
  if (!Number.isFinite(code)) {
    throw new LarkFailure({ kind: 'other', message: `${operation}: 平台返回了无法识别的错误码` });
  }
  if (code !== OK) {
    throw failureOfCode(code, `${operation}: ${typeof envelope.msg === 'string' ? envelope.msg : '未知错误'}`);
  }
  const payload = recordOf(envelope.data);
  if (payload === null) {
    // 「平台没给数据」与「我们剥错层」必须分开报；都不该静默成空列表。
    throw new LarkFailure({ kind: 'other', message: `${operation}: 响应缺少 data` });
  }
  // 剥完还带着数字 code，说明这是信封套信封（层数不对）：宁可报错，也不要静默成空列表。
  if (typeof payload.code === 'number') {
    throw new LarkFailure({ kind: 'other', message: `${operation}: 响应层数不对（data 里还有 code）` });
  }
  return payload;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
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

interface MemberScan {
  users: LarkChatMember[];
  bots: LarkChatMember[];
  userTotal: number;
  botTotal: number;
  /** 是否把整份名单扫完了。false = 还有没扫到的部分（提前停 / 到上限 / 平台没给下一页 token）。 */
  complete: boolean;
  found: Set<string>;
}

/**
 * 成员分页扫描：平台一页最多 100，可能有 `has_more`。
 *
 * 展示与准入共用一个扫描，差别只在参数：展示用 `MAX_MEMBERS`、不提前停；
 * 准入用 `MAX_PROBED_MEMBERS`、`stopAt` 命中即停。准入只要布尔答案，
 * 绝不能因为展示上限没扫到就断言「不在群」。
 */
async function scanMembers(
  client: SdkChatMembersClientLike,
  chatId: string,
  options: { limit: number; stopAt?: ReadonlySet<string> },
): Promise<MemberScan> {
  const users: LarkChatMember[] = [];
  const bots: LarkChatMember[] = [];
  const found = new Set<string>();
  const stopAt = options.stopAt ?? new Set<string>();
  let userTotal = 0;
  let botTotal = 0;
  let pageToken: string | undefined;
  let complete = true;
  /** 本轮拿到了下一页 token 并准备继续；循环自然结束（页数用尽）时靠它判定「还没扫完」。 */
  let more = false;

  for (let page = 0; page < Math.ceil(options.limit / PAGE_SIZE); page += 1) {
    more = false;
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
      found.add(openId);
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
      found.add(openId);
    }
    userTotal = Math.max(userTotal, countOf(data.user_total) ?? users.length);
    botTotal = Math.max(botTotal, countOf(data.bot_total) ?? bots.length);

    // 目标全找到就停：名单没扫完，但该回答的都回答了。
    if (stopAt.size > 0 && [...stopAt].every((openId) => found.has(openId))) {
      complete = false;
      break;
    }
    if (data.has_more !== true) break;
    const next = textOf(data.page_token);
    // 平台说还有下一页却不给 token：翻不下去，就是没扫完。
    if (next === '') {
      complete = false;
      break;
    }
    pageToken = next;
    if (users.length + bots.length >= options.limit) {
      complete = false;
      break;
    }
    more = true;
  }

  if (more) complete = false;
  if (userTotal + botTotal > users.length + bots.length) complete = false;
  return { users, bots, userTotal, botTotal, complete, found };
}

async function listMembersPaged(
  client: SdkChatMembersClientLike,
  chatId: string,
): Promise<LarkChatMemberList> {
  const scan = await scanMembers(client, chatId, { limit: MAX_MEMBERS });
  return {
    chatId,
    users: scan.users,
    bots: scan.bots,
    userTotal: scan.userTotal,
    botTotal: scan.botTotal,
    truncated: !scan.complete,
  };
}

/**
 * 准入判定。`members/list` 是唯一能按 open_id 验证成员身份的口径
 * （`is_in_chat` 只判定调用者自己），所以这里也翻页，但扫到目标就停，
 * 扫满上限没扫完则报 `unknown`——由调用方给出「无法确认」而不是「不在群」。
 */
async function probeMembershipPaged(
  client: SdkChatMembersClientLike,
  input: { chatId: string; openIds: readonly string[] },
): Promise<LarkMembershipProbe> {
  const wanted = new Set(input.openIds.filter((openId) => openId !== ''));
  // 没有要判的 id 就不要为了「什么都没问」去翻页。
  if (wanted.size === 0) return { verdicts: new Map(), scanned: 0, complete: true };
  const scan = await scanMembers(client, input.chatId, {
    limit: MAX_PROBED_MEMBERS,
    stopAt: wanted,
  });
  const verdicts = new Map<string, MembershipVerdict>();
  for (const openId of wanted) {
    verdicts.set(openId, scan.found.has(openId) ? 'in' : (scan.complete ? 'out' : 'unknown'));
  }
  return { verdicts, scanned: scan.users.length + scan.bots.length, complete: scan.complete };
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
      /** 本轮拿到了下一页 token 并准备继续；循环自然结束（页数用尽）时靠它判定截断。 */
      let more = false;

      for (let page = 0; page < Math.ceil(MAX_CHATS / PAGE_SIZE); page += 1) {
        more = false;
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
        // 平台说还有下一页却不给 token：翻不下去，就是没取完。
        if (next === '') {
          truncated = true;
          break;
        }
        pageToken = next;
        if (chats.length >= MAX_CHATS) {
          truncated = true;
          break;
        }
        more = true;
      }
      // 页数用尽却还有下一页：说明群比上限多，必须报截断而不是静默只给前 200 个。
      if (more) truncated = true;
      return { chats, truncated };
    },

    listMembers: (input) => listMembersPaged(client, input.chatId),
    probeMembership: (input) => probeMembershipPaged(client, input),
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
    probeMembership: fail,
  };
}
