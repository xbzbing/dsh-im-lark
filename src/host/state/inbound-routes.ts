/**
 * 入站消息的路由表：核心的 `messageId` → 原会话与平台消息 id。
 *
 * 主人自己的群 @ 回复走普通交付（`inReplyTo` 是入站草稿的 messageId），桥需要
 * 回到原群并引用原消息。只在内存里记的话，插件一重启或核心延迟回复就会退回
 * “发送者最近一次会话”，多群/私聊场景会串台。按应用隔离、有界、带过期。
 */

import { join } from 'node:path';

import { readJsonIfPresent, writePrivateFile } from './files.ts';
import type { StateLogger } from './files.ts';

const DEFAULT_MAX = 2_000;
const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface InboundRoute {
  chatId: string;
  platformMessageId: string;
}

interface RouteRow extends InboundRoute {
  key: string;
  at: number;
}

interface FileShape {
  appId: string;
  routes: RouteRow[];
}

export interface InboundRouteStoreOptions {
  dataDir?: string;
  appId?: string;
  logger?: StateLogger;
  now?: () => number;
  max?: number;
  ttlMs?: number;
}

function normalize(raw: unknown, appId: string | undefined): RouteRow[] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const record = raw as Record<string, unknown>;
  const fileAppId = typeof record.appId === 'string' ? record.appId : '';
  if (appId !== undefined && fileAppId !== appId) return [];
  const routes = Array.isArray(record.routes) ? record.routes : [];
  const seen = new Set<string>();
  const out: RouteRow[] = [];
  for (const item of routes) {
    if (item === null || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const key = typeof row.key === 'string' ? row.key : '';
    const chatId = typeof row.chatId === 'string' ? row.chatId : '';
    const platformMessageId = typeof row.platformMessageId === 'string' ? row.platformMessageId : '';
    if (key === '' || chatId === '' || platformMessageId === '' || seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      chatId,
      platformMessageId,
      at: typeof row.at === 'number' && Number.isFinite(row.at) ? row.at : 0,
    });
  }
  return out;
}

export class InboundRouteStore {
  readonly #path: string | undefined;
  readonly #appId: string | undefined;
  readonly #logger: StateLogger;
  readonly #now: () => number;
  readonly #max: number;
  readonly #ttlMs: number;
  #rows: RouteRow[] | undefined;
  #loading: Promise<RouteRow[]> | null = null;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: InboundRouteStoreOptions = {}) {
    const suffix = options.appId === undefined || options.appId === '' ? '' : `-${encodeURIComponent(options.appId)}`;
    this.#path = options.dataDir === undefined ? undefined : join(options.dataDir, `inbound-routes${suffix}.json`);
    this.#appId = options.appId;
    this.#logger = options.logger ?? {};
    this.#now = options.now ?? Date.now;
    this.#max = Math.max(1, options.max ?? DEFAULT_MAX);
    this.#ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_TTL_MS);
  }

  async #loadRows(): Promise<RouteRow[]> {
    if (this.#rows !== undefined) return this.#rows;
    if (this.#loading !== null) return this.#loading;
    this.#loading = (this.#path === undefined ? Promise.resolve(undefined) : readJsonIfPresent(this.#path, this.#logger))
      .then((raw) => {
        this.#rows = normalize(raw, this.#appId);
        return this.#rows;
      })
      .finally(() => {
        this.#loading = null;
      });
    return this.#loading;
  }

  async #enqueue(work: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(work, work);
    this.#queue = run.then(() => undefined, () => undefined);
    await run;
  }

  async lookup(key: string): Promise<InboundRoute | undefined> {
    if (key === '') return undefined;
    await this.#queue;
    const rows = await this.#loadRows();
    const row = rows.find((item) => item.key === key && this.#now() - item.at < this.#ttlMs);
    return row === undefined ? undefined : { chatId: row.chatId, platformMessageId: row.platformMessageId };
  }

  /**
   * 入站交给核心前记下路由；落盘失败向上抛，但不应阻止把消息交给核心。
   * 单聊的路由沿用旧的内存语义（`persist: false`），只有群消息需要跨重启保留。
   */
  async remember(
    key: string,
    chatId: string,
    platformMessageId: string,
    options: { persist?: boolean } = {},
  ): Promise<void> {
    if (key === '' || chatId === '' || platformMessageId === '') return;
    await this.#enqueue(async () => {
      const current = await this.#loadRows();
      const now = this.#now();
      const next = [
        { key, chatId, platformMessageId, at: now },
        ...current.filter((item) => item.key !== key && now - item.at < this.#ttlMs),
      ].slice(0, this.#max);
      this.#rows = next;
      if (this.#path !== undefined && options.persist !== false) {
        const data: FileShape = { appId: this.#appId ?? '', routes: next };
        await writePrivateFile(this.#path, `${JSON.stringify(data, null, 2)}\n`);
      }
    });
  }
}
