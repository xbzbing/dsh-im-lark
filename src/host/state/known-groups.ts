/**
 * 收到过群 @ 的群：`Delivery.group` 只允许发到这里。
 *
 * 只存 chat id 与最近一次收到 @ 的时间，不存消息正文；按应用隔离，有界且带过期。
 * 落盘是为了插件或宿主重启后，核心仍能把延迟的群回复发回原来的群。
 */

import { join } from 'node:path';

import { appScopedFileName, readJsonIfPresent, writePrivateFile } from './files.ts';
import type { StateLogger } from './files.ts';

const DEFAULT_MAX = 500;
const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface GroupRow {
  chatId: string;
  seenAt: number;
}

interface FileShape {
  appId: string;
  chats: GroupRow[];
}

export interface KnownGroupsStoreOptions {
  dataDir?: string;
  appId?: string;
  logger?: StateLogger;
  now?: () => number;
  max?: number;
  ttlMs?: number;
}

function normalize(raw: unknown, appId: string | undefined): GroupRow[] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const record = raw as Record<string, unknown>;
  const fileAppId = typeof record.appId === 'string' ? record.appId : '';
  // 换了应用以后，旧应用去过的群不能成为新应用的发送白名单。
  if (appId !== undefined && fileAppId !== appId) return [];
  const chats = Array.isArray(record.chats) ? record.chats : [];
  const seen = new Set<string>();
  const out: GroupRow[] = [];
  for (const item of chats) {
    if (item === null || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const chatId = typeof row.chatId === 'string' ? row.chatId.trim() : '';
    if (chatId === '' || seen.has(chatId)) continue;
    seen.add(chatId);
    out.push({
      chatId,
      seenAt: typeof row.seenAt === 'number' && Number.isFinite(row.seenAt) ? row.seenAt : 0,
    });
  }
  return out;
}

export class KnownGroupsStore {
  readonly #path: string | undefined;
  readonly #appId: string | undefined;
  readonly #logger: StateLogger;
  readonly #now: () => number;
  readonly #max: number;
  readonly #ttlMs: number;
  #rows: GroupRow[] | undefined;
  #loading: Promise<GroupRow[]> | null = null;
  /** 串行读改写：多个群 @ 同时到达时不要让后一次覆盖前一次。 */
  #queue: Promise<void> = Promise.resolve();

  constructor(options: KnownGroupsStoreOptions = {}) {
    this.#path = options.dataDir === undefined
      ? undefined
      : join(options.dataDir, appScopedFileName('known-groups', options.appId));
    this.#appId = options.appId;
    this.#logger = options.logger ?? {};
    this.#now = options.now ?? Date.now;
    this.#max = Math.max(1, options.max ?? DEFAULT_MAX);
    this.#ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_TTL_MS);
  }

  async #loadRows(): Promise<GroupRow[]> {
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

  /**
   * 等内部写队列排空。
   *
   * 停机或换应用时要等它：同一个 App ID 映射到同一个状态文件，旧实例晚到的写会覆盖
   * 新实例已经落盘的内容（表现为重启后已知群/路由缺失）。
   */
  async drain(): Promise<void> {
    await this.#queue;
  }

  async #enqueue(work: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(work, work);
    this.#queue = run.then(() => undefined, () => undefined);
    await run;
  }

  /** 收到过这个群的 @ 且在有效期内。 */
  async has(chatId: string): Promise<boolean> {
    if (chatId === '') return false;
    await this.#queue;
    const rows = await this.#loadRows();
    const row = rows.find((item) => item.chatId === chatId);
    return row !== undefined && this.#now() - row.seenAt < this.#ttlMs;
  }

  /** 记下收到 @ 的群；落盘失败向上抛，由调用方决定只记日志。 */
  async remember(chatId: string): Promise<void> {
    if (chatId === '') return;
    await this.#enqueue(async () => {
      const current = await this.#loadRows();
      const now = this.#now();
      const next = [
        { chatId, seenAt: now },
        ...current.filter((item) => item.chatId !== chatId && now - item.seenAt < this.#ttlMs),
      ].slice(0, this.#max);
      this.#rows = next;
      if (this.#path !== undefined) {
        const data: FileShape = { appId: this.#appId ?? '', chats: next };
        await writePrivateFile(this.#path, `${JSON.stringify(data, null, 2)}\n`);
      }
    });
  }
}
