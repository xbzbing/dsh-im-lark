/**
 * 群 @ 入站处理：独立于主人消息队列，避免下载群图或查名字拖住前台消息。
 *
 * 这里不碰消息表情、提醒作答与独立模式兜底；只把消息变成 `im.mention` 信号交给
 * 已注册的来源。来源未注册、图片/名字查询失败都不抛出，更不因此丢掉整条信号。
 */

import type { InboundBody } from './inbound.ts';
import type { LarkLogger } from './lark/connection.ts';
import type { LarkInboundMessage } from './lark/types.ts';
import type { MentionDirectory } from './mention-directory.ts';
import { buildMentionDraft } from './mention-source.ts';
import type { MentionTarget } from './mention-source.ts';
import type { OwnerImage } from './protocol.ts';

/** 同时最多处理几条群 @ 的媒体：按群排队挡不住「很多群一起 @」带来的并发下载。 */
const DEFAULT_MAX_CONCURRENT = 3;

export interface MentionIntakeOptions {
  logger?: LarkLogger;
  now: () => number;
  names?: MentionDirectory;
  /** 全局并发上限（按群队列之外再加一道），默认 3。 */
  maxConcurrent?: number;
  downloadImages(
    message: LarkInboundMessage,
    refs: InboundBody['images'],
    notes: string[],
  ): Promise<OwnerImage[]>;
}

export class MentionIntake {
  readonly #logger: LarkLogger;
  readonly #now: () => number;
  readonly #names: MentionDirectory | undefined;
  readonly #downloadImages: MentionIntakeOptions['downloadImages'];
  #target: MentionTarget | undefined;
  /** 按群串行：同群保序，一个群的慢图片下载不拖住其他群。 */
  readonly #chains = new Map<string, Promise<void>>();
  /** 全局并发闸门：N 个群同时 @ 且都带图时，不能让 N×9 个下载一起跑。 */
  readonly #maxConcurrent: number;
  #active = 0;
  readonly #waiting: Array<() => void> = [];

  constructor(options: MentionIntakeOptions) {
    this.#logger = options.logger ?? {};
    this.#now = options.now;
    this.#names = options.names;
    this.#downloadImages = options.downloadImages;
    this.#maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
  }

  /** 接线层在核心注册来源后注入；撤销来源时传 undefined。 */
  setTarget(target: MentionTarget | undefined): void {
    this.#target = target;
  }

  /** 入队一条群 @；`releaseSeen` 在信号构造/上报失败时归还去重名额，等平台重推。 */
  enqueue(message: LarkInboundMessage, body: InboundBody, releaseSeen: () => void): void {
    const previous = this.#chains.get(message.chatId) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        try {
          await this.#process(message, body);
        } catch (error) {
          releaseSeen();
          throw error;
        }
      })
      .catch((error: unknown) => {
        this.#logger.warn?.('群 @ 处理失败', error instanceof Error ? error.message : String(error));
      });
    this.#chains.set(message.chatId, next);
    void next.finally(() => {
      if (this.#chains.get(message.chatId) === next) this.#chains.delete(message.chatId);
    });
  }

  async #acquire(): Promise<void> {
    if (this.#active < this.#maxConcurrent) {
      this.#active += 1;
      return;
    }
    await new Promise<void>((resolve) => this.#waiting.push(resolve));
    this.#active += 1;
  }

  #release(): void {
    this.#active -= 1;
    const next = this.#waiting.shift();
    if (next !== undefined) next();
  }

  /** 只圈住下载与名字查询：这两步才占内存与带宽，上报本身很快。 */
  async #withSlot<T>(work: () => Promise<T>): Promise<T> {
    await this.#acquire();
    try {
      return await work();
    } finally {
      this.#release();
    }
  }

  async drain(): Promise<void> {
    while (this.#chains.size > 0) await Promise.all([...this.#chains.values()]);
  }

  async #process(message: LarkInboundMessage, body: InboundBody): Promise<void> {
    const target = this.#target;
    if (target === undefined) {
      this.#logger.debug?.('群 @ 来源未注册，忽略', message.messageId);
      return;
    }
    const notes: string[] = [];
    const [images, identity] = await this.#withSlot(() =>
      Promise.all([
        this.#downloadImages(message, body.images, notes),
        this.#names === undefined
          ? Promise.resolve({})
          : this.#names.resolve(message.chatId, message.senderOpenId),
      ]),
    );
    const draft = buildMentionDraft({
      message,
      body,
      bridgeId: target.bridgeId,
      images,
      notes,
      now: this.#now(),
      ...identity,
    });
    // 下载群图/查名字期间核心可能断开或切换模式：来源已撤销就不要再往旧句柄里塞。
    // 与「来源未注册」一致：只记日志、不归还去重名额——来源停用期间丢掉的 @ 不该在
    // 恢复后集中补报（写完的正文已经过时，平台重推也只有有限次）。
    if (this.#target !== target) {
      this.#logger.debug?.('群 @ 来源已撤销，丢弃在途信号', message.messageId);
      return;
    }
    const result = await target.emit(draft);
    if (!result.accepted) this.#logger.debug?.('群 @ 信号未被核心接受', result.reason);
  }
}
