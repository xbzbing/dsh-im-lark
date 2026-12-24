/**
 * 群 @ 的发送者名字与群名：可缺、可慢，但不能拖住消息、也不能把 id 当名字。
 *
 * 名字只用于核心按名字匹配白名单和材料展示；拿不到就省略，核心仍可用 `actor.id`
 * 匹配。每次解析有总预算，结果按群/成员缓存（负结果短缓存），超时或没有权限都只
 * 返回空，不抛出。
 */

import type { LarkChatMembersApi, LarkChatMember } from './lark/chat-members.ts';

const MEMBER_TTL_MS = 10 * 60 * 1000;
const CHAT_TTL_MS = 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 60 * 1000;
const LOOKUP_BUDGET_MS = 1_500;
const MAX_MEMBER_CACHE = 1_000;

export interface MentionIdentity {
  senderName?: string;
  chatName?: string;
}

interface MemberCacheEntry {
  name?: string;
  at: number;
}

export interface MentionDirectoryOptions {
  api: LarkChatMembersApi;
  now?: () => number;
  memberTtlMs?: number;
  chatTtlMs?: number;
  negativeTtlMs?: number;
  lookupBudgetMs?: number;
}

export class MentionDirectory {
  readonly #api: LarkChatMembersApi;
  readonly #now: () => number;
  readonly #memberTtlMs: number;
  readonly #chatTtlMs: number;
  readonly #negativeTtlMs: number;
  readonly #budgetMs: number;
  readonly #members = new Map<string, MemberCacheEntry>();
  #chats: { at: number; names: Map<string, string> | null } | undefined;

  constructor(options: MentionDirectoryOptions) {
    this.#api = options.api;
    this.#now = options.now ?? Date.now;
    this.#memberTtlMs = options.memberTtlMs ?? MEMBER_TTL_MS;
    this.#chatTtlMs = options.chatTtlMs ?? CHAT_TTL_MS;
    this.#negativeTtlMs = options.negativeTtlMs ?? NEGATIVE_TTL_MS;
    this.#budgetMs = options.lookupBudgetMs ?? LOOKUP_BUDGET_MS;
  }

  /** 在总预算内解析发送者名字与群名；任何失败都退化成空字段。 */
  async resolve(chatId: string, openId: string): Promise<MentionIdentity> {
    if (chatId === '') return {};
    const [senderName, chatName] = await Promise.all([
      openId === '' ? Promise.resolve(undefined) : this.#memberName(chatId, openId),
      this.#chatName(chatId),
    ]);
    return {
      ...(senderName === undefined ? {} : { senderName }),
      ...(chatName === undefined ? {} : { chatName }),
    };
  }

  async #memberName(chatId: string, openId: string): Promise<string | undefined> {
    const key = `${chatId}\u0000${openId}`;
    const cached = this.#members.get(key);
    if (cached !== undefined) {
      const ttl = cached.name === undefined ? this.#negativeTtlMs : this.#memberTtlMs;
      if (this.#now() - cached.at < ttl) {
        this.#members.delete(key);
        this.#members.set(key, cached);
        return cached.name;
      }
      this.#members.delete(key);
    }

    let member: LarkChatMember | undefined;
    try {
      if (this.#api.lookupMember !== undefined) {
        member = await this.#withinBudget(this.#api.lookupMember({ chatId, openId }));
      } else {
        const list = await this.#withinBudget(this.#api.listMembers({ chatId }));
        member = list === undefined
          ? undefined
          : [...list.users, ...list.bots].find((item) => item.openId === openId);
      }
    } catch {
      member = undefined;
    }
    const name = member === undefined || member.name === '' || member.name === member.openId ? undefined : member.name;
    this.#members.set(key, { ...(name === undefined ? {} : { name }), at: this.#now() });
    while (this.#members.size > MAX_MEMBER_CACHE) {
      const oldest = this.#members.keys().next();
      if (oldest.done) break;
      this.#members.delete(oldest.value);
    }
    return name;
  }

  async #chatName(chatId: string): Promise<string | undefined> {
    const cached = this.#chats;
    if (cached !== undefined) {
      const ttl = cached.names === null ? this.#negativeTtlMs : this.#chatTtlMs;
      if (this.#now() - cached.at < ttl) return cached.names?.get(chatId);
    }
    try {
      const result = await this.#withinBudget(this.#api.listChats());
      if (result === undefined) {
        this.#chats = { at: this.#now(), names: null };
        return undefined;
      }
      const names = new Map(result.chats.filter((chat) => chat.name !== chat.chatId).map((chat) => [chat.chatId, chat.name]));
      this.#chats = { at: this.#now(), names };
      return names.get(chatId);
    } catch {
      this.#chats = { at: this.#now(), names: null };
      return undefined;
    }
  }

  async #withinBudget<T>(work: Promise<T>): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), this.#budgetMs);
        }),
      ]);
    } catch {
      return undefined;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
