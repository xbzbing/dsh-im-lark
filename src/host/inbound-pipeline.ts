/**
 * 入站流水线：事件 → 去重 → 下载媒体 → 交核心。
 *
 * 事件回调必须在 **3 秒**内返回，所以 `handleMessage` / `handleCardAction` 只做
 * 解析与去重，真正的活（下载、调核心、改卡片）进串行队列。串行是有意的：同一
 * 个会话里的消息要按到达顺序交给核心，并发反而会让「先问后答」错位。
 *
 * 媒体只为主人下载：核心声明了 `owner-images` / `owner-files` 才带字节，否则只
 * 保留文字，避免为一个没接核心的部署白白拉几十兆。下载成功后顺手落盘到工作区，
 * 消息里带上路径，模型不能直接看图时还能按路径处理。
 */

import { MAX_FILE_BYTES, MAX_FILES_BYTES, MAX_IMAGE_BYTES, OWNER_FILES_MAX, OWNER_IMAGES_MAX } from '../shared/limits.ts';
import type { LarkApi } from './lark/api.ts';
import type { LarkChatMembersApi } from './lark/chat-members.ts';
import type { LarkLogger } from './lark/connection.ts';
import type { LarkCardAction, LarkInboundMessage } from './lark/types.ts';
import type { InboundBody, InboundFileRef, InboundImageRef } from './inbound.ts';
import { parseCardAction, parseMessageEvent } from './inbound.ts';
import { mediaTypeOfName, pruneInbox, sanitizeFileName, saveInboundMedia } from './inbound-media.ts';
import type { SavedInboundMedia } from './inbound-media.ts';
import type { LarkBridge } from './bridge.ts';
import { GROUP_MENTIONS_FEATURE } from './protocol.ts';
import type { AcceptResult, OwnerFile, OwnerImage, OwnerMessageDraft } from './protocol.ts';
import type { ClaimOutcome } from './claim.ts';
import { MentionDirectory } from './mention-directory.ts';
import { MentionIntake } from './mention-intake.ts';
import type { MentionTarget } from './mention-source.ts';
import { extensionOf, sniffImageType } from './media.ts';
import { addReaction, REACTION_ACK } from './reactions.ts';
import type { KnownGroupsStore } from './state/known-groups.ts';
import { SeenStore } from './state/seen.ts';

const TEXT_MAX = 20_000;
/** 一条群 @ 的图片下载总预算：至少能等到单张图的 30 秒超时，但不能被多张慢图无限拖住。 */
const MENTION_IMAGE_BUDGET_MS = 30_000;

/** 清理旧附件的最小间隔：每条消息都扫一次目录没必要。 */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export interface InboundPipelineOptions {
  api: LarkApi;
  bridge: LarkBridge;
  logger?: LarkLogger;
  seen?: SeenStore;
  /** 收到消息时打「收到」表情（`Get`）；完成标记由交付路径补。默认开。 */
  typing?: boolean;
  /** 机器人自己的 open_id：用来区分 @我 与 @别人。 */
  botOpenId?: () => string | undefined;
  /** 主人 open_id；已知时非主人消息直接忽略。 */
  ownerOpenId?: () => string | undefined;
  /** 核心声明的可选能力，决定要不要下载图片/文件。 */
  features?: () => readonly string[];
  /** 入站附件落盘目录（会话工作区）；不提供时只走协议字段。 */
  mediaDir?: () => string | undefined;
  /** 核心的 owner 判定（features 含 owner-lookup 时）：明确为 false 就不为这条消息下载媒体。 */
  isOwner?: (sender: string) => boolean | undefined;
  /** 核心确认主人后回调：入口据此镜像 owner.json，供 `/lark` 与 CLI 主动发送。 */
  onOwner?: (sender: string, chatId: string, chatType: 'p2p' | 'group') => void;
  now?: () => number;
  /**
   * 先给提醒认领：有问题/授权在等主人时，这条文本是作答，不再进会话。
   * 只对纯文本生效（带媒体/文件的草稿不当作答）。
   */
  claim?: (draft: OwnerMessageDraft) => ClaimOutcome | undefined;
  /** 提醒作答已经结算时补完成标记（与桥/独立模式共用同一条去重路径）。 */
  markDone?: (platformMessageId: string) => void;
  /**
   * 先给提醒认领卡片回调：独立模式的提问卡不是核心交付，核心桥认不出来。
   * 返回 true 表示已消化，不再交给桥。
   */
  claimCard?: (action: LarkCardAction) => boolean | Promise<boolean>;
  /** 没有核心时的去处（独立模式）。 */
  fallback?: (message: LarkInboundMessage, draft: OwnerMessageDraft) => Promise<void>;
  /** 群 @ 的来源目标；核心声明 group-mentions 并注册成功后由接线层调用 `setMentionTarget`。 */
  knownGroups?: KnownGroupsStore;
  /** 解析群 @ 发送者名字与群名；没有群成员端口时名字留空。 */
  chatMembers?: LarkChatMembersApi;
}

/** 卡片回调的重推窗口：没有 `event_id` 时用它兜住平台重推，窗口之外允许同一张卡再提交。 */
const CARD_RETRY_WINDOW_MS = 5_000;

export class InboundPipeline {
  readonly #api: LarkApi;
  readonly #bridge: LarkBridge;
  readonly #logger: LarkLogger;
  readonly #seen: SeenStore;
  readonly #typing: boolean;
  readonly #botOpenId: () => string | undefined;
  readonly #ownerOpenId: () => string | undefined;
  readonly #features: () => readonly string[];
  readonly #mediaDir: (() => string | undefined) | undefined;
  readonly #isOwner: ((sender: string) => boolean | undefined) | undefined;
  readonly #onOwner: ((sender: string, chatId: string, chatType: 'p2p' | 'group') => void) | undefined;
  readonly #now: () => number;
  readonly #claim: InboundPipelineOptions['claim'];
  readonly #markDone: InboundPipelineOptions['markDone'];
  readonly #claimCard: InboundPipelineOptions['claimCard'];
  readonly #fallback: InboundPipelineOptions['fallback'];
  readonly #knownGroups: KnownGroupsStore | undefined;
  readonly #mentions: MentionIntake;
  #chain: Promise<void> = Promise.resolve();
  #prunedAt = 0;
  /** 「无法判定主人身份」是否已经警告过：避免核心缺能力时每条群 @ 刷一条 warn。 */
  #undecidedReported = false;

  constructor(options: InboundPipelineOptions) {
    this.#api = options.api;
    this.#bridge = options.bridge;
    this.#logger = options.logger ?? {};
    this.#seen = options.seen ?? new SeenStore();
    this.#typing = options.typing ?? true;
    this.#botOpenId = options.botOpenId ?? (() => undefined);
    this.#ownerOpenId = options.ownerOpenId ?? (() => undefined);
    this.#features = options.features ?? (() => []);
    this.#mediaDir = options.mediaDir;
    this.#isOwner = options.isOwner;
    this.#onOwner = options.onOwner;
    this.#now = options.now ?? Date.now;
    this.#claim = options.claim;
    this.#markDone = options.markDone;
    this.#claimCard = options.claimCard;
    this.#fallback = options.fallback;
    this.#knownGroups = options.knownGroups;
    const names = options.chatMembers === undefined
      ? undefined
      : new MentionDirectory({ api: options.chatMembers, now: this.#now });
    // 群 @ 与主人消息分开串行：群图下载/名字查询不阻塞主人的消息。
    this.#mentions = new MentionIntake({
      logger: this.#logger,
      now: this.#now,
      ...(names === undefined ? {} : { names }),
      downloadImages: (message, refs, notes) => this.#downloadImages(message, refs, notes, MENTION_IMAGE_BUDGET_MS),
    });
  }

  /** 接线层在核心注册来源后注入；撤销来源时传 undefined。 */
  setMentionTarget(target: MentionTarget | undefined): void {
    this.#mentions.setTarget(target);
  }

  /** 事件入口：同步返回，处理进队列。 */
  handleMessage(envelope: unknown): void {
    const parsed = parseMessageEvent(envelope, { botOpenId: this.#botOpenId() });
    if (parsed.kind === 'ignored') {
      this.#logger.debug?.('入站事件忽略', parsed.reason);
      return;
    }

    const { message, body } = parsed;
    const groupMentionMode = message.chatType === 'group' && this.#features().includes(GROUP_MENTIONS_FEATURE);
    if (!groupMentionMode && message.senderType === 'bot') {
      // 旧核心/未开群 @ 时保持原来的回声判断：所有机器人消息都不进前台。
      this.#logger.debug?.('机器人消息在群 @ 未启用时忽略', message.messageId);
      return;
    }
    let ownerVerdict: boolean | undefined;
    if (groupMentionMode) {
      if (message.senderOpenId === '') {
        this.#logger.debug?.('群 @ 缺少发送者 open_id，忽略', message.messageId);
        return;
      }
      ownerVerdict = this.#ownerVerdict(message.senderOpenId);
      if (ownerVerdict === undefined) {
        // 核心说有这项能力但给不出判定时不能退回本地 owner 缓存猜：那会把非主人放进前台。
        // 只警告一次：核心缺这项能力时每条 @ 都会走到这里，逐条警告会刷屏；
        // 但完全不吭声的话，用户只会看到「@ 了机器人没反应」，无从排查。
        if (this.#undecidedReported) this.#logger.debug?.('群 @ 无法判定主人身份，忽略', message.messageId);
        else {
          this.#undecidedReported = true;
          this.#logger.warn?.('群 @ 无法判定主人身份，已忽略：核心声明了 group-mentions 但 isOwner 不可用', message.messageId);
        }
        return;
      }
      this.#undecidedReported = false;
    }

    const fromOwner = groupMentionMode ? ownerVerdict === true : this.#ownerVerdict(message.senderOpenId) === true;
    if (fromOwner) {
      this.#onOwner?.(message.senderOpenId, message.chatId, message.chatType);
    }
    if (!groupMentionMode) {
      const owner = this.#ownerOpenId();
      if (owner !== undefined && owner !== '' && message.senderOpenId !== owner) {
        this.#logger.debug?.('非主人消息，忽略', message.senderOpenId);
        return;
      }
    }

    // 去重按 message_id（官方明确不要用 event_id）。
    const key = `${message.chatId}:${message.messageId}`;
    if (!this.#seen.claim(key)) {
      this.#logger.debug?.('重复投递，忽略', message.messageId);
      return;
    }

    if (groupMentionMode) {
      // `Delivery.group` 只允许发到收到过 @ 的群：主人与非主人的群 @ 都算。
      const recorded = this.#knownGroups?.remember(message.chatId);
      if (recorded !== undefined) {
        void recorded.catch((error: unknown) => {
          this.#logger.warn?.('记录已知群失败', error instanceof Error ? error.message : String(error));
        });
      }
      if (ownerVerdict === true) this.#enqueueOwner(key, message, body, true);
      else this.#mentions.enqueue(message, body, () => this.#seen.release(key));
      return;
    }
    this.#enqueueOwner(key, message, body, fromOwner);
  }

  /** `ownerConfirmedAtEntry`：入口裁决时发送者是否已被核心确认为主人（不是指 owner.json 已存在）。 */
  #enqueueOwner(key: string, message: LarkInboundMessage, body: InboundBody, ownerConfirmedAtEntry: boolean): void {
    this.#enqueue(async () => {
      try {
        await this.#processMessage(message, body, ownerConfirmedAtEntry);
      } catch (error) {
        // 处理失败不算「已消费」：平台重推时还要能再进来。
        this.#seen.release(key);
        throw error;
      }
    });
  }

  /** 核心主人判定是权威；缺失/抛错都算「无法判定」，不能当主人。 */
  #ownerVerdict(sender: string): boolean | undefined {
    try {
      const verdict = this.#isOwner?.(sender);
      return typeof verdict === 'boolean' ? verdict : undefined;
    } catch {
      return undefined;
    }
  }

  /** 卡片回调入口：同样只解析与去重，作答进队列。 */
  handleCardAction(envelope: unknown): void {
    const action = parseCardAction(envelope);
    if (action === null) {
      this.#logger.debug?.('卡片回调缺少必要字段');
      return;
    }

    // 作答人必须是主人：本地镜像只在单聊写入，主人「从没私聊过、只在群里 @ 过」时它是空的，
    // 而群里的卡片任何成员都点得到，所以此时交给核心 `isOwner` 裁决，给不出结论就拒绝。
    const owner = this.#ownerOpenId();
    const operator = action.operatorOpenId;
    const allowed =
      owner !== undefined && owner !== ''
        ? operator === owner
        : operator !== '' && this.#ownerVerdict(operator) === true;
    if (!allowed) {
      this.#logger.debug?.('非主人卡片回调，忽略', operator);
      return;
    }

    // 去重键要带上**表单值**：同一张卡每次提交的 `value` 都一样，勾选项在 `form_value` 里。
    // 只按 `value` 去重会把「改一项重新提交」当成平台重推丢掉——真机上表现为「提示收到了，
    // 但此后不能再答」。没有 `event_id` 时也只覆盖重推窗口（几秒），窗口之外允许再提交。
    const stamp = Math.floor(this.#now() / CARD_RETRY_WINDOW_MS);
    const key = `card:${
      action.eventId ||
      `${action.messageId}:${JSON.stringify(action.value)}:${JSON.stringify(action.formValues ?? null)}:${
        String(action.option ?? '')
      }:${stamp}`
    }`;
    if (!this.#seen.claim(key)) return;

    this.#enqueue(async () => {
      try {
        if ((await this.#claimCard?.(action)) === true) return;
        const result = await this.#bridge.applyCardAction(action);
        if (!result.accepted && result.reason !== 'settled') {
          this.#logger.debug?.('卡片作答未被接受', `${result.reason} ${result.detail ?? ''}`);
        }
      } catch (error) {
        this.#seen.release(key);
        throw error;
      }
    });
  }

  /** 等队列清空（测试与停机用）。 */
  async drain(): Promise<void> {
    await this.#chain;
    await this.#mentions.drain();
  }

  #enqueue(work: () => Promise<void>): void {
    this.#chain = this.#chain.then(work).catch((error: unknown) => {
      this.#logger.warn?.('入站处理失败', error instanceof Error ? error.message : String(error));
    });
  }

  /**
   * 入站只负责「收到」标记（`Get`，取值与打点约定见 `reactions.ts`）。
   * `DONE` 不在这里打：`receive` 返回 accepted 只代表消息入队，任务是之后异步跑的
   * （核心 emit 事件即返回、独立模式提交即返回），入队就打会给「已完成」的假信号。
   * 完成标记在回答真正送达时补（bridge 的交付路径、独立模式的回合结束），
   * 唯一例外是提醒作答：只有**结算成功**时当场打，没答完（`unsettled`）不打。
   */
  async #processMessage(message: LarkInboundMessage, body: InboundBody, ownerConfirmedAtEntry: boolean): Promise<void> {
    if (this.#typing) await addReaction(this.#api, message.messageId, REACTION_ACK);

    const draft = await this.#toDraft(message, body);
    if (draft === null) return;

    // 提醒的作答先于一切：主人回「批准」「2」时不该把它当聊天送进会话。
    // 只有**已结算**的作答当场补完成标记；多题只答一半时提醒还在等（回了格式提示），
    // 那条消息不算处理完，不能盖 DONE。普通消息的完成标记由回答送达时补。
    const claim = this.#claim?.(draft);
    if (claim !== undefined) {
      if (claim === 'settled') this.#markDone?.(message.messageId);
      return;
    }

    const result: AcceptResult = await this.#bridge.receive(draft);
    if (!result.accepted && result.reason === 'unknown' && this.#fallback !== undefined) {
      await this.#fallback(message, draft);
    } else if (!result.accepted) {
      this.#logger.debug?.('消息未被核心接受', `${result.reason} ${result.detail ?? ''}`);
    }
    // 第一条私聊可能正是 /pair：入口判定时绑定还没建立，onOwner 不会触发。
    // 核心接受（完成配对）后再问一次，把主人单聊映射补落盘，避免重载后主动交付找不到会话。
    if (
      result.accepted &&
      !ownerConfirmedAtEntry &&
      message.chatType === 'p2p' &&
      this.#ownerVerdict(message.senderOpenId) === true
    ) {
      this.#onOwner?.(message.senderOpenId, message.chatId, message.chatType);
    }
  }

  /** 事件 → 协议草稿；媒体下载失败时降级成文字说明，不让整条消息丢掉。 */
  async #toDraft(message: LarkInboundMessage, body: InboundBody): Promise<OwnerMessageDraft | null> {
    const notes: string[] = [];
    let text = body.text;
    if (body.unsupported !== undefined) {
      text = `（收到一条暂不支持的消息类型：${body.unsupported}）`;
    }

    const features = this.#features();
    // 核心明确说「不是主人」时不为这条消息下载媒体；文字仍要上报，配对命令可能来自非主人。
    const mediaAllowed = this.#isOwner?.(message.senderOpenId) !== false;
    const canImages = mediaAllowed && features.includes('owner-images');
    const canFiles = mediaAllowed && features.includes('owner-files');
    if (!mediaAllowed && body.images.length > 0) notes.push('（非主人消息，未下载图片）');
    else if (!canImages && body.images.length > 0) notes.push('（收到图片，但当前未开启图片接收）');
    if (!mediaAllowed && body.files.length > 0) notes.push('（非主人消息，未下载文件）');
    else if (!canFiles && body.files.length > 0) notes.push('（收到文件，但当前未开启文件接收）');

    const images = canImages ? await this.#downloadImages(message, body.images, notes) : [];
    const files = canFiles ? await this.#downloadFiles(message, body.files, notes) : [];
    const persist = this.#canPersistMedia(message);
    const saved = persist ? await this.#saveMedia(message, images, files) : undefined;
    const extras: string[] = [];
    if (saved !== undefined && saved.images.length + saved.files.length > 0) {
      const paths = [
        ...saved.images.map((path) => `图片：${path}`),
        ...saved.files.map((path) => `文件：${path}`),
      ];
      extras.push(`（附件已保存到工作区：\n${paths.join('\n')}\n）`);
    }
    if (saved !== undefined && saved.failed > 0) {
      extras.push('（有附件保存到工作区失败）');
    }
    if (!persist && images.length + files.length > 0) {
      extras.push('（附件未保存到工作区：还没确认主人身份）');
    }
    extras.push(...notes);
    // 说明放在正文前面：正文超长被截断时，附件路径与失败原因不能跟着被切掉。
    if (extras.length > 0) text = [extras.join('\n\n'), text].filter((part) => part !== '').join('\n\n');

    if (text === '' && images.length === 0 && files.length === 0) return null;

    return {
      messageId: `${message.chatId}:${message.messageId}`,
      sender: message.senderOpenId,
      chatId: message.chatId,
      chatType: message.chatType,
      text: text.slice(0, TEXT_MAX),
      at: message.createTime > 0 ? message.createTime : this.#now(),
      ...(message.parentId === undefined ? {} : { replyTo: message.parentId }),
      platformMessageId: message.messageId,
      ...(images.length === 0 ? {} : { images }),
      ...(files.length === 0 ? {} : { files }),
    };
  }

  async #saveMedia(
    message: LarkInboundMessage,
    images: readonly OwnerImage[],
    files: readonly OwnerFile[],
  ): Promise<SavedInboundMedia | undefined> {
    if (images.length === 0 && files.length === 0) return undefined;
    const dir = this.#mediaDir?.();
    if (dir === undefined || dir.trim() === '') return undefined;
    try {
      const saved = await saveInboundMedia({
        dir,
        messageId: message.messageId,
        images,
        files,
        logger: this.#logger,
      });
      if (saved.images.length + saved.files.length > 0) this.#maybePrune(dir);
      return saved;
    } catch (error) {
      this.#logger.warn?.('入站附件保存失败', error instanceof Error ? error.message : String(error));
      return { images: [], files: [], failed: images.length + files.length };
    }
  }

  /**
   * 是否把附件落盘。
   *
   * 设计口径是「只处理主人发来的图片/文件」：主人已知时只认本人；主人还不知道时
   * 只认单聊（独立模式的第一条私聊还没走完认主人流程），群消息一律不落盘，避免
   * 陌生人的附件堆进用户工作区。
   */
  #canPersistMedia(message: LarkInboundMessage): boolean {
    const trusted = this.#isOwner?.(message.senderOpenId);
    if (trusted === false) return false;
    const owner = this.#ownerOpenId();
    if (owner !== undefined && owner !== '') return owner === message.senderOpenId;
    if (trusted === true) return true;
    return message.chatType === 'p2p';
  }

  /** 顺手清一次旧附件目录；节流到一小时一次，失败不影响当前消息。 */
  #maybePrune(dir: string): void {
    const now = this.#now();
    if (now - this.#prunedAt < PRUNE_INTERVAL_MS) return;
    this.#prunedAt = now;
    void pruneInbox(dir, { now, logger: this.#logger }).catch((error: unknown) => {
      this.#logger.warn?.('清理入站附件失败', error instanceof Error ? error.message : String(error));
    });
  }

  async #downloadImages(
    message: LarkInboundMessage,
    refs: readonly InboundImageRef[],
    notes: string[],
    budgetMs?: number,
  ): Promise<OwnerImage[]> {
    const images: OwnerImage[] = [];
    const deadline = budgetMs === undefined ? undefined : this.#now() + budgetMs;
    for (const ref of refs.slice(0, OWNER_IMAGES_MAX)) {
      if (deadline !== undefined && this.#now() >= deadline) {
        notes.push('（图片下载总时长超出预算，其余图片未接收）');
        break;
      }
      try {
        const resource = await this.#api.downloadResource({
          messageId: message.messageId,
          fileKey: ref.imageKey,
          type: 'image',
        });
        if (resource.bytes.byteLength > MAX_IMAGE_BYTES) {
          notes.push('（有一张图片超过 10 MB，未能接收）');
          continue;
        }
        const mediaType = sniffImageType(resource.bytes, resource.contentType);
        if (mediaType === null) {
          notes.push('（有一张图片格式不受支持，未能接收）');
          continue;
        }
        images.push({
          mediaType,
          data: Buffer.from(resource.bytes).toString('base64'),
          name: `图片.${extensionOf(mediaType)}`,
        });
      } catch (error) {
        this.#logger.warn?.('图片下载失败', error instanceof Error ? error.message : String(error));
        notes.push('（有一张图片未能下载）');
      }
    }
    return images;
  }

  async #downloadFiles(message: LarkInboundMessage, refs: readonly InboundFileRef[], notes: string[]): Promise<OwnerFile[]> {
    const files: OwnerFile[] = [];
    let total = 0;

    for (const ref of refs.slice(0, OWNER_FILES_MAX)) {
      try {
        const resource = await this.#api.downloadResource({
          messageId: message.messageId,
          fileKey: ref.fileKey,
          type: 'file',
        });
        if (resource.bytes.byteLength > MAX_FILE_BYTES || total + resource.bytes.byteLength > MAX_FILES_BYTES) {
          notes.push(`（${ref.fileName} 超过大小上限，未能接收）`);
          continue;
        }
        total += resource.bytes.byteLength;
        files.push({
          name: sanitizeFileName(ref.fileName),
          ...(mediaTypeOfName(ref.fileName) === undefined ? {} : { mediaType: mediaTypeOfName(ref.fileName) }),
          data: Buffer.from(resource.bytes).toString('base64'),
        });
      } catch (error) {
        this.#logger.warn?.('文件下载失败', error instanceof Error ? error.message : String(error));
        notes.push(`（${ref.fileName} 未能下载）`);
      }
    }
    return files;
  }

}
