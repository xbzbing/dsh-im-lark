/**
 * 插件发出的消息登记表（撤回边界）。
 *
 * 撤回只允许动这里登记过的消息：平台允许机器人撤回自己发的消息，机器人当上
 * 群主时还能撤回**别人**的消息；登记表把模型能撤的范围收敛到「本插件自己发出去
 * 的那些」，与 `lark_doc_delete` 只删 `documents.json` 是同一条边界——不靠标题、
 * 不靠模型自述。
 *
 * 只存元数据（id、会话、类型、标签、交付 id、发送时间），不存正文。
 */

import { join } from 'node:path';

import { readJsonIfPresent, writePrivateFile } from './files.ts';
import type { StateLogger } from './files.ts';

export interface SentMessageRecord {
  /** 平台消息 id（`om_` 开头），撤回接口的入参。 */
  messageId: string;
  chatId: string;
  kind: 'card' | 'image' | 'file';
  /** 卡片标题或文件名（列表展示用；无标题的纯内容卡记「回答」，不存正文）。 */
  label: string;
  deliveryId: string;
  sentAt: number;
}

const SENT_FILE = 'sent-messages.json';
/** 登记表上限：只用来做撤回守卫与「最近发出」，不需要无限长。 */
const MAX_MESSAGES = 300;

function normalize(raw: unknown): SentMessageRecord[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SentMessageRecord[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const input = item as Record<string, unknown>;
    const messageId = typeof input.messageId === 'string' ? input.messageId.trim() : '';
    if (messageId === '' || seen.has(messageId)) continue;
    seen.add(messageId);
    out.push({
      messageId,
      chatId: typeof input.chatId === 'string' ? input.chatId : '',
      kind: input.kind === 'image' || input.kind === 'file' ? input.kind : 'card',
      label: typeof input.label === 'string' ? input.label : '',
      deliveryId: typeof input.deliveryId === 'string' ? input.deliveryId : '',
      sentAt: typeof input.sentAt === 'number' && Number.isFinite(input.sentAt) ? input.sentAt : 0,
    });
    if (out.length >= MAX_MESSAGES) break;
  }
  return out;
}

export class SentMessageStore {
  readonly #path: string;
  readonly #logger: StateLogger;
  #messages: SentMessageRecord[] | undefined;
  #loading: Promise<SentMessageRecord[]> | null = null;
  /** 串行读改写：并发发送时不要让后一次覆盖前一次。 */
  #queue: Promise<void> = Promise.resolve();

  constructor(options: { dataDir: string; logger?: StateLogger }) {
    this.#path = join(options.dataDir, SENT_FILE);
    this.#logger = options.logger ?? {};
  }

  async load(): Promise<SentMessageRecord[]> {
    if (this.#messages !== undefined) return this.#messages;
    if (this.#loading !== null) return this.#loading;
    this.#loading = readJsonIfPresent(this.#path, this.#logger)
      .then((raw) => {
        this.#messages = normalize(raw);
        return this.#messages;
      })
      .finally(() => {
        this.#loading = null;
      });
    return this.#loading;
  }

  /** 新发的排在最前；同一 messageId 只留最新一条。 */
  async record(record: SentMessageRecord): Promise<void> {
    await this.#enqueue(async () => {
      const current = await this.load();
      const next = [record, ...current.filter((item) => item.messageId !== record.messageId)]
        .slice(0, MAX_MESSAGES);
      await writePrivateFile(this.#path, `${JSON.stringify(next, null, 2)}\n`);
      this.#messages = next;
    });
  }

  async has(messageId: string): Promise<boolean> {
    // 进同一串行域：record 是 fire-and-forget，发送刚返回就撤回时不能读到写入前的快照。
    await this.#queue;
    return (await this.load()).some((item) => item.messageId === messageId);
  }

  /** 最近发出的若干条（登记顺序即最新在前）。 */
  async list(limit = 10): Promise<SentMessageRecord[]> {
    await this.#queue;
    return (await this.load()).slice(0, Math.max(0, limit));
  }

  /** 撤回成功后移除；失败的留着，让调用方能重试。 */
  async forget(messageId: string): Promise<void> {
    await this.#enqueue(async () => {
      const current = await this.load();
      const next = current.filter((item) => item.messageId !== messageId);
      await writePrivateFile(this.#path, `${JSON.stringify(next, null, 2)}\n`);
      this.#messages = next;
    });
  }

  async #enqueue(work: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(work, work);
    this.#queue = run.then(() => undefined, () => undefined);
    await run;
  }
}
