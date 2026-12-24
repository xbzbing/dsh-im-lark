/**
 * `my-superagent/v1` 的飞书实现：把核心的交付变成卡片，把用户的消息与作答交回核心。
 *
 * 这里只做**协议语义**：幂等、流式修订、`supersedes`、回执字段、交互状态。
 * 具体怎么发、怎么切段在 `outbound.ts`；卡片长什么样在 `cards.ts`。
 *
 * 注册时机：凭据齐了才能拿到 `account`，所以 provider 必须在运行时可用之后再注册
 * （核心侧对「先注册后确定账号」没有宽容度）。
 */

import { DEFAULT_MAX_TEXT_CHARS } from '../shared/limits.ts';
import { InteractionStore, MAX_ANSWER_QUESTIONS, answerFromAction, isAnswerable, renderAnsweredCard, renderDeliveryCard, renderRejectedCard, renderRetryCard, renderSupersededCard, cardFits } from './cards.ts';
import type { Card } from './cards.ts';
import { errorText, failure, renderFallbackText } from './bridge-text.ts';
import { deliverGroupReply } from './group-delivery.ts';
import { prepareDeliveryImages } from './inline-delivery.ts';
import type { PreparedDelivery } from './inline-delivery.ts';
import type { LarkApi } from './lark/api.ts';
import type { LarkLogger } from './lark/connection.ts';
import type { LarkCardAction } from './lark/types.ts';
import { extensionOf } from './media.ts';
import { inlineMentionReason } from './mention-guard.ts';
import { OutboundChannel } from './outbound.ts';
import { PROTOCOL_V1 } from './protocol.ts';
import { InboundRouteStore } from './state/inbound-routes.ts';
import { KnownGroupsStore } from './state/known-groups.ts';
import type { SentMessageRecord } from './state/sent.ts';
import type {
  AcceptResult,
  BridgeCapabilities,
  BridgeHandle,
  BridgeHealth,
  BridgeProvider,
  Delivery,
  InteractionAnswerDraft,
  OwnerMessageDraft,
  Receipt,
  RejectReason,
} from './protocol.ts';

/** 能力声明：与方案设计 6.3 一致，测试里会用核心的 Schema 再校验一次。 */
const CAPABILITIES: BridgeCapabilities = {
  markdown: 'full',
  maxText: { max: DEFAULT_MAX_TEXT_CHARS, unit: 'char' },
  interaction: Object.freeze({
    choice: true,
    multiChoice: true,
    freeText: true,
    maxOptions: 20,
    // 多题收进同一张表单一次提交，所以能答满协议上限（`maxQuestions` schema 封顶 10）。
    maxQuestions: MAX_ANSWER_QUESTIONS,
    updateAfterAnswer: 'any',
  }),
  edit: Object.freeze({ scope: 'any', minIntervalMs: 2_000, maxLifetimeMs: 14 * 24 * 60 * 60 * 1000 }),
  detail: true,
  nativeCommands: false,
  quoteReply: true,
  quotas: Object.freeze([Object.freeze({ scope: 'conversation', max: 5, windowMs: 1_000 })]),
  groupMentions: Object.freeze({ bots: true }),
  // `inlineImages`：正文里的锚点会被换成 `image_key`，图片与文字落在同一张卡片里。
  // 声明它以后核心不再发降级正文，说明文字由桥自己给（见 `inline-delivery.ts`）。
  outbound: Object.freeze({
    requiresPriorInbound: false,
    images: true,
    inlineImages: true,
    groupReply: true,
  }),
};

export const LARK_CAPABILITIES: BridgeCapabilities = Object.freeze(CAPABILITIES);

export interface BridgeDeps {
  /** 桥的账号标识：用 App ID，重启与换版本都不变。 */
  account: string;
  api: LarkApi;
  logger?: LarkLogger;
  maxText?: number;
  now?: () => number;
  health?: () => BridgeHealth;
  /** 重启后还没收到入站消息时，从本机镜像的 owner 找到会话。 */
  chatFor?: (sender: string) => string | undefined;
  /**
   * 这一轮正常收尾后，给触发它的原消息补 `DONE`（入参是平台消息 id，桥已翻译好）。
   * 一条交付可能完成多条原消息（核心把连发的几条并成一轮），所以逐个调用。
   * 是否打表情（面板开关）由注入方判断；桥只在「完成且送达成功」时调用。
   */
  markDone?: (platformMessageId: string) => void;
  /** 核心交付发出的消息登记（撤回用）；与独立模式共用同一份登记表。 */
  onSent?: (record: SentMessageRecord) => void;
  /** 群 @ 回复路由（`messageId` → 原会话）；不传时用内存表。 */
  routes?: InboundRouteStore;
  /** 收到过 @ 的已知群；不传时用内存表。 */
  knownGroups?: KnownGroupsStore;
}

export interface LarkBridge {
  readonly provider: BridgeProvider;
  readonly interactions: InteractionStore;
  /** 核心注册后把它的句柄交进来；未接入核心时保持空。 */
  attach(handle: BridgeHandle): void;
  detach(): void;
  /** 把一条入站消息交给核心；没接核心时回 `unknown`。 */
  receive(message: OwnerMessageDraft): Promise<AcceptResult>;
  /** 把一次作答交给核心。 */
  answer(answer: InteractionAnswerDraft): Promise<AcceptResult>;
  /** 处理卡片按钮回调：校验 → 交核心 → 把卡改成终态。 */
  applyCardAction(action: LarkCardAction): Promise<AcceptResult>;
  dispose(): void;
}

/**
 * 作答被拒的可见说明：核心模式没有独立模式那条提示通道，拒绝如果只写调试日志，
 * 用户看到的就是「点了没反应」。文案对齐独立模式（`questions.ts` 的提示）。
 */
const REJECT_NOTES: Record<Exclude<RejectReason, 'settled'>, string> = {
  invalid: '这张卡的作答信息不完整，请在 Web 端作答。',
  'not-owner': '这张卡只认主人作答，请在 Web 端作答。',
  unknown: '这张卡已经失效（插件重启过），不再接收作答；请在 Web 端重新作答。',
  expired: '这张卡已经过期，请在 Web 端重新作答。',
  'wrong-bridge': '这张卡不属于当前接入的机器人，请在 Web 端作答。',
  'not-delivered': '这张卡没有真正发出去，请在 Web 端作答。',
  'not-allowed': '审批要在 Web 端处理，飞书里不代答。',
  'invalid-answer': '没认出这次选择：单选题只能勾一项，选好后点「提交」。',
};

/** 这些原因意味着卡不能再答：改成失效态，别留一排还能点的勾选框。 */
const TERMINAL_REJECTS = new Set<RejectReason>(['unknown', 'expired', 'wrong-bridge', 'not-delivered']);

/** 已交付记录与流式修订的内存上限：长跑进程不能让它们无限涨。 */
const MAX_DELIVERED = 2_000;
/** 「收件人 → 会话」表的上限；跨重启的入站路由在 `InboundRouteStore`。 */
const MAX_SENDER_CHATS = 50;

export function createLarkBridge(deps: BridgeDeps): LarkBridge {
  const now = deps.now ?? Date.now;
  const logger = deps.logger ?? {};
  const routes = deps.routes ?? new InboundRouteStore();
  const knownGroups = deps.knownGroups ?? new KnownGroupsStore();
  const interactions = new InteractionStore();
  // 一个通道服务所有会话：幂等表按 deliveryId 建，与聊天无关。
  const outbound = new OutboundChannel({
    api: deps.api,
    maxText: deps.maxText ?? DEFAULT_MAX_TEXT_CHARS,
    logger,
    now,
    ...(deps.onSent === undefined ? {} : { onSent: deps.onSent }),
  });

  let coreHandle: BridgeHandle | null = null;
  let capabilities: BridgeCapabilities = LARK_CAPABILITIES;
  let disposed = false;

  /**
   * 已交付的记录：PATCH 终态与 supersedes 都要回看原文。
   *
   * `delivery` 是**渲染用**的那份（见 `presented`），不是核心原样：重画必须和首屏一致，
   * 否则作答后「参考」段会凭空冒出来。
   */
  const delivered = new Map<string, { delivery: Delivery; messageId: string }>();
  /**
   * 图片内容哈希 → `image_key`（有界）。流式修订会重复投递同一批图片，
   * 同一份内容只上传一次；键用内容而不是 `name`，`name` 可缺省也可重复。
   */
  const imageKeys = new Map<string, string>();
  /** 流式交付的当前修订：低于它的修订不再产生平台操作。`quoted` 记首屏有没有引用气泡。 */
  const streams = new Map<string, { revision: number; messageId: string; quoted: boolean }>();
  /** 卡片装不下的流：已用分条消息发过一次，后续修订不再原地 PATCH，避免消息瀑布。 */
  const detachedStreams = new Map<string, string>();
  /** 收件人（核心传的是 sender/open_id）→ 最近一次说话的会话 id（有界）。 */
  const senderChats = new Map<string, string>();

  const provider: BridgeProvider = {
    platform: 'lark',
    account: deps.account,
    protocol: [PROTOCOL_V1],
    get capabilities() {
      return capabilities;
    },
    deliver: (delivery) => deliver(delivery),
    health: () => deps.health?.() ?? { state: disposed ? 'down' : 'ok' },
  };


  async function deliver(delivery: Delivery): Promise<Receipt> {
    const deliveryId = delivery.id;
    if (disposed) return failure(deliveryId, 'other', '桥已销毁');

    if (delivery.expiresAt !== undefined && delivery.expiresAt <= now()) {
      return failure(deliveryId, 'window-closed', '交付已过期，未发送');
    }

    // 群会话的回复走独立路径：一次性文本/图片，不参与流式、交互与入站引用映射。
    if (delivery.group !== undefined) return deliverGroupReply(delivery, { outbound, knownGroups, logger });

    // 本次交付完成的原消息；只在平台确认发送/更新成功后打（判据见 completionTargets）。
    const doneTargets = await completionTargets(delivery);
    const markDone = (): void => {
      for (const target of doneTargets) deps.markDone?.(target);
    };

    // 图文混排必须在任何渲染与切分之前完成：锚点换成 `![alt](image_key)` 之后才受分条保护。
    // 但只在真要发东西时才做——迟到的修订与已转分条的流会提前返回，没必要为它们上传图片。
    let preparation: Promise<PreparedDelivery> | undefined;
    const prepare = (): Promise<PreparedDelivery> => {
      preparation ??= prepareDeliveryImages(delivery, {
        upload: async (bytes, fileName) => (await deps.api.uploadImage({ bytes, fileName })).imageKey,
        onUploadError: (error, fileName) => {
          logger.warn?.('图片没能内嵌，正文已改成说明文字', fileName, errorText(error));
        },
      }, imageKeys);
      return preparation;
    };

    const stream = delivery.stream;
    let streamOversized = false;
    if (stream !== undefined) {
      const detached = detachedStreams.get(stream.id);
      if (detached !== undefined && stream.final !== true) {
        // 这条流已经改用分条消息了：中间修订再发只会刷屏。
        // 终稿不能在这里吞掉——它和中间修订内容不同，要往下走正常发送。
        return { deliveryId, status: 'sent', bridgeMessageId: detached, messagesSent: 0 };
      }
      const current = streams.get(stream.id);
      if (current !== undefined && stream.revision < current.revision) {
        // 迟到的旧修订：什么都不做，但也要回「已送达」，否则核心会一直重投。
        return { deliveryId, status: 'sent', bridgeMessageId: current.messageId, messagesSent: 0 };
      }
      if (current !== undefined) {
        const prepared = await prepare();
        const card = renderDeliveryCard(presented(inlinedDelivery(delivery, prepared), current.quoted), { interactive: false });
        if (!cardFits(card)) {
          // 这次修订装不进卡片：只发一次分条最终稿，并把这条流标记为「不再原地更新」。
          streamOversized = true;
          logger.warn?.('流式卡片超过体积上限，改为一次性分条发送', stream.id);
        } else {
          try {
            await deps.api.patchCard({ messageId: current.messageId, card });
            remember(streams, stream.id, { revision: stream.revision, messageId: current.messageId, quoted: current.quoted }, MAX_DELIVERED);
            markDone();
            return { deliveryId, status: 'sent', bridgeMessageId: current.messageId, messagesSent: 0 };
          } catch (error) {
            logger.warn?.('流式更新失败，改为重新发送', errorText(error));
          }
        }
      }
    }

    const route = await routeOf(delivery.inReplyTo);
    const chatId = route?.chatId ?? chatOf(delivery.recipient);
    if (chatId === undefined) {
      return failure(deliveryId, 'other', '收件人没有可用的会话：先让主人给机器人发一条消息');
    }
    // 主人群 @ 的回复经 inReplyTo 走普通交付（可以带交互卡，主人作答）；但只要目标是
    // 已知群，正文里的 `<at>` 一样会真的点名，所以和 Delivery.group 用同一套判定。
    if (route !== undefined && (await isKnownGroup(chatId))) {
      const problem = inlineMentionReason(delivery.body) ?? inlineMentionReason(delivery.title);
      if (problem !== undefined) return failure(deliveryId, 'other', `群回复正文${problem}`);
    }

    const replyTarget = route?.platformMessageId;
    // 引用气泡已经定位到原消息，卡片里不用再列一遍 `refs`（见 presented）。
    const quoted = replyTarget !== undefined;
    const prepared = await prepare();
    // 即使一张都没内嵌也要用 prepared.body：上传失败时那是说明文字，不是原始锚点。
    const rendered = inlinedDelivery(delivery, prepared);
    const card = renderDeliveryCard(presented(rendered, quoted), { interactive: delivery.interaction !== undefined });
    const useCard = cardFits(card);
    // 交互卡装不下时明确降级：内容照发，回执里带 error 说明；状态仍是 sent，避免核心重投。
    const interactionDropped = delivery.interaction !== undefined && !useCard;
    const fallbackNote = interactionDropped
      ? '\n\n（内容超过卡片上限，交互已降级为纯文本卡片；可直接回复文字作答，或到 Web 端处理。）'
      : '';
    // 卡片装得下时只带「没能内嵌」的图片；装不下时整个正文降级成说明文字，图片全部单发。
    const outgoing = useCard ? prepared.cardImages : prepared.fallbackImages;
    const outgoingImages = outgoing.map((image) => ({
      bytes: Buffer.from(image.data, 'base64'),
      fileName: image.name ?? `图片.${extensionOf(image.mediaType)}`,
    }));

    let receipt: Awaited<ReturnType<OutboundChannel['deliver']>>;
    try {
      receipt = await outbound.deliver({
        deliveryId,
        chatId,
        text: useCard ? '' : `${renderFallbackText({ ...delivery, body: prepared.noteBody })}${fallbackNote}`,
        ...(useCard ? { card: card as Card } : {}),
        ...(outgoingImages.length > 0 ? { images: outgoingImages } : {}),
        ...(replyTarget === undefined ? {} : { replyTo: replyTarget }),
        ...(delivery.expiresAt === undefined ? {} : { expiresAt: delivery.expiresAt }),
        title: useCard ? undefined : delivery.title,
      });
    } catch (error) {
      return failure(deliveryId, 'other', errorText(error));
    }

    if (receipt.errorCode !== undefined) {
      return {
        deliveryId,
        status: 'failed',
        ...(receipt.messageIds[0] === undefined ? {} : { bridgeMessageId: receipt.messageIds[0] }),
        ...(receipt.messageIds.length === 0 ? {} : { bridgeMessageIds: receipt.messageIds }),
        messagesSent: receipt.messagesSent,
        errorCode: receipt.errorCode,
        ...(receipt.error === undefined ? {} : { error: receipt.error }),
      };
    }
    // 回答送达成功才补 DONE；发送失败只留「收到」，不给假信号。
    markDone();

    const messageId = receipt.messageIds[0];
    if (messageId !== undefined) {
      // 存渲染副本：作答/过期重画要和首屏一致，不能再把「参考」段补回来。
      // 正文存实际发出去的那份：卡片里是 image_key，文本降级里是说明文字，重画才不会回退成锚点。
      const shown = useCard ? rendered : { ...delivery, body: prepared.noteBody };
      remember(delivered, deliveryId, { delivery: presented(shown, quoted), messageId }, MAX_DELIVERED);
      if (stream !== undefined) {
        if (streamOversized || !cardFits(card)) {
          remember(detachedStreams, stream.id, messageId, MAX_DELIVERED);
        } else {
          remember(streams, stream.id, { revision: stream.revision, messageId, quoted }, MAX_DELIVERED);
        }
      }
    }
    if (
      delivery.interaction !== undefined &&
      messageId !== undefined &&
      useCard &&
      isAnswerable(delivery.interaction)
    ) {
      // 同一交付被重投时不要把它从「已作答」打回待作答。
      const previous = interactions.get(deliveryId);
      interactions.add({
        deliveryId,
        chatId,
        messageId,
        questions: delivery.interaction.questions,
        createdAt: now(),
        ...(delivery.expiresAt === undefined ? {} : { expiresAt: delivery.expiresAt }),
        answered: previous?.answered ?? false,
      });
    }

    // 新卡发成功后再作废旧卡：发送失败时旧卡仍然有效，不会两头落空。
    if (delivery.supersedes !== undefined) await supersede(delivery.supersedes);

    const sent: Receipt = {
      deliveryId,
      status: 'sent',
      ...(messageId === undefined ? {} : { bridgeMessageId: messageId }),
      ...(receipt.messageIds.length === 0 ? {} : { bridgeMessageIds: receipt.messageIds }),
      messagesSent: receipt.messagesSent,
    };
    // 内容已经送达，只是交互改在文字上作答；回成功避免核心重投或换路由。
    return interactionDropped
      ? { ...sent, error: '交互卡片超过平台上限，已降级为纯文本卡片；可在飞书回复文字作答，或到 Web 端处理' }
      : sent;
  }

  /**
   * 这次交付完成了哪些原消息（平台侧消息 id）。
   *
   * 判据直接读核心的 `completes`（my-superagent#3）：只有「该轮以 completed 结束 +
   * 消息自己的 rpcId 在这轮里 + 这条交付送达」三条同时成立才会带，停滞提醒、重启孤儿、
   * 派发回执、转投确认、命令回复都不带。**不再按 `refs`/标题猜**——那套启发式会误判：
   * 派发恢复告知与转投确认带 refs 却任务未完（误打），前台会话收尾不带 refs 却是正常
   * 回答（漏打）。
   *
   * 旧核心不发这个字段 → 空数组 → 不打完成标记（漏打优于误打）。一条交付可能完成多条
   * 消息（宿主把连发的几条并成一轮），所以返回数组逐个打。
   */
  async function completionTargets(delivery: Delivery): Promise<string[]> {
    const targets: string[] = [];
    for (const id of delivery.completes ?? []) {
      // 核心给的是入站草稿的 messageId，要翻成平台消息 id；查不到就不打。
      // 常见原因：入站路由过期/被淘汰、核心契约漂移。留一条调试日志，
      // 否则「少打了一个 DONE」在线上无从排查（不打对用户无害，但说不清为什么）。
      const route = await routeOf(id);
      if (route !== undefined) targets.push(route.platformMessageId);
      else logger.debug?.('完成标记找不到对应的平台消息，跳过', id);
    }
    return targets;
  }

  /** 路由读取失败只当没找到：过期或坏状态文件不能让整条交付抛错。 */
  async function routeOf(key: string | undefined): Promise<{ chatId: string; platformMessageId: string } | undefined> {
    if (key === undefined || key === '') return undefined;
    try {
      return await routes.lookup(key);
    } catch (error) {
      logger.warn?.('读取入站回复路由失败', errorText(error));
      return undefined;
    }
  }

  /** 已知群判定失败只当「不是群」：这里只是加防护，不能让正常的私聊交付失败。 */
  async function isKnownGroup(chatId: string): Promise<boolean> {
    try {
      return await knownGroups.has(chatId);
    } catch (error) {
      logger.warn?.('校验已知群失败', errorText(error));
      return false;
    }
  }

  /** 核心传的是 sender/open_id；飞书发消息要 chat_id，用入站学到的映射翻译。 */
  function chatOf(recipient: string): string | undefined {
    const learned = senderChats.get(recipient);
    if (learned !== undefined) return learned;
    const persisted = deps.chatFor?.(recipient);
    if (persisted !== undefined && persisted !== '') return persisted;
    // 显式给会话 id 的调用方（一致性测试、命令行）原样放行。
    return recipient.startsWith('oc_') ? recipient : undefined;
  }

  /**
   * 交给卡片渲染的那份交付。
   *
   * 只有这次**真的用引用回复**定位到了原消息，才把 `refs` 去掉：「参考」段是给没有
   * 引用气泡的消息用的（告诉用户这是哪个会话），引用气泡已经交代清楚了，再列一遍
   * 会话标题只是噪音。判据必须是 `replyTarget` 解析成功而不是 `inReplyTo` 有值——
   * `inbound` 只是内存缓存，插件重启后一律解析不到（重启孤儿通知正是这种），那时
   * 消息没有引用气泡，「参考」是唯一的定位线索。
   *
   * 返回的是渲染副本，核心原交付不动（`completes`、`interaction` 都原样保留）。
   */
  function presented(delivery: Delivery, quoted: boolean): Delivery {
    return quoted ? { ...delivery, refs: undefined } : delivery;
  }

  /** 旧卡改成终态；失败只记日志，不能让新交付因此失败。 */
  async function supersede(deliveryId: string): Promise<void> {
    const record = delivered.get(deliveryId);
    if (record === undefined) {
      logger.warn?.('旧卡片已不在内存里，无法标记为已替代', deliveryId);
      return;
    }
    try {
      await deps.api.patchCard({ messageId: record.messageId, card: renderSupersededCard(record.delivery) });
    } catch (error) {
      logger.debug?.('旧卡片改写失败', errorText(error));
    }
    interactions.markAnswered(deliveryId);
  }

  /**
   * 作答被拒时说清原因。
   *
   * 核心模式没有独立模式那条提示通道：拒绝如果只写调试日志，用户看到的就是「点了没反应」。
   * 能答的卡要**重画**——飞书的表单提交是一次性的，提交过的卡不会再触发回调，只发一句
   * 提示等于把这张卡废掉；不能再答的直接改成失效态。都改写同一张卡，所以不会刷屏；
   * 只有卡不在手里（重启丢了记录、回调缺 id）才退化成一条文字提示，同卡同原因只发一次。
   */
  async function noteRejected(
    action: LarkCardAction,
    reason: RejectReason,
    deliveryId: string | undefined,
    detail?: string,
  ): Promise<void> {
    if (reason === 'settled') return; // 已经答过了，再提示只会吵。
    // 具体原因（第几题没答、第几题多勾了）比通用文案有用，有就用它。
    const note = detail !== undefined && detail !== '' ? detail : REJECT_NOTES[reason];
    const terminal = TERMINAL_REJECTS.has(reason);
    const record = deliveryId === undefined ? undefined : delivered.get(deliveryId);
    if (record !== undefined) {
      const card = terminal
        ? renderRejectedCard(record.delivery, note)
        : renderRetryCard(record.delivery, note, action.formValues);
      try {
        await deps.api.patchCard({ messageId: record.messageId, card });
        if (terminal && deliveryId !== undefined) interactions.delete(deliveryId);
        return;
      } catch (error) {
        logger.debug?.('卡片改写失败，改为发提示', errorText(error));
      }
    }
    const key = `note:${action.messageId}:${reason}`;
    const receipt = await outbound.deliver({ deliveryId: key, chatId: action.chatId, text: note }).catch((error: unknown) => {
      logger.debug?.('作答被拒的提示没发出去', errorText(error));
      return undefined;
    });
    if (receipt !== undefined && receipt.errorCode !== undefined) {
      logger.debug?.('作答被拒的提示发送失败', `${receipt.errorCode} ${receipt.error ?? ''}`);
    }
  }

  async function applyCardAction(action: LarkCardAction): Promise<AcceptResult> {
    const deliveryId = typeof action.value.d === 'string' ? action.value.d : undefined;
    // 审批卡不登记待作答（见 isAnswerable），回调到这里就没有记录；不先认出来会
    // 被当成「已失效」并提示重启过，与实际原因（IM 不代答审批）相差很远。
    const sentRecord = deliveryId === undefined ? undefined : delivered.get(deliveryId);
    if (sentRecord?.delivery.interaction?.questions.some((question) => question.intent === 'approval') === true) {
      await noteRejected(action, 'not-allowed', deliveryId);
      return { accepted: false, reason: 'not-allowed', detail: '审批请在 Web 端处理' };
    }
    const result = answerFromAction(action.value, action.formValues, action.operatorOpenId, interactions, now());
    if ('reason' in result) {
      await noteRejected(action, result.reason, deliveryId, result.detail);
      return { accepted: false, reason: result.reason, ...(result.detail === undefined ? {} : { detail: result.detail }) };
    }

    const accepted = await answer(result);
    if (!accepted.accepted) {
      await noteRejected(action, accepted.reason, deliveryId);
      return accepted;
    }

    interactions.markAnswered(result.deliveryId);
    const record = delivered.get(result.deliveryId);
    if (record === undefined) return { accepted: true };

    // 终态改写异步做：回调本身必须在 3 秒内返回。
    void deps.api
      .patchCard({ messageId: record.messageId, card: renderAnsweredCard(record.delivery, result.answers) })
      .catch((error: unknown) => {
        logger.debug?.('作答后卡片改写失败', errorText(error));
      });
    return { accepted: true };
  }

  async function receive(message: OwnerMessageDraft): Promise<AcceptResult> {
    // 先记映射再交核心：核心可能在 receive 返回后立刻回交付。
    // 单聊的「发送者 → 会话」只在内存里记；群消息不能覆盖这个默认目标。
    if (message.chatType !== 'group' && message.chatId !== undefined && message.chatId !== '' && message.sender !== '') {
      remember(senderChats, message.sender, message.chatId, MAX_SENDER_CHATS);
    }
    if (
      message.chatId !== undefined &&
      message.chatId !== '' &&
      message.platformMessageId !== undefined &&
      message.platformMessageId !== ''
    ) {
      try {
        await routes.remember(message.messageId, message.chatId, message.platformMessageId, {
          persist: message.chatType === 'group',
        });
      } catch (error) {
        logger.warn?.('记录入站回复路由失败', errorText(error));
      }
    }
    if (coreHandle === null) return { accepted: false, reason: 'unknown' };
    return coreHandle.receive(message);
  }

  async function answer(draft: InteractionAnswerDraft): Promise<AcceptResult> {
    if (coreHandle === null) return { accepted: false, reason: 'unknown' };
    return coreHandle.answer(draft);
  }

  function attach(handle: BridgeHandle): void {
    coreHandle = handle;
    // 核心可能改我们的能力（例如降级 markdown），跟着它走。
    handle.update(capabilities);
  }

  function detach(): void {
    const handle = coreHandle;
    coreHandle = null;
    try {
      handle?.dispose();
    } catch (error) {
      // 核心清理失败不该把插件的停机流程一起带崩。
      logger.warn?.('释放核心句柄失败', errorText(error));
    }
  }

  function dispose(): void {
    disposed = true;
    detach();
    delivered.clear();
    streams.clear();
    detachedStreams.clear();
    interactions.clear();
  }

  return { provider, interactions, attach, detach, receive, answer, applyCardAction, dispose };
}

/** 有界 Map：超出上限先删最早插入的键（Map 保序）。 */
function remember<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  // 先删再插：Map 的迭代顺序就是淘汰顺序，命中要刷新，否则热键会被旧键挤掉。
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

/** 渲染用副本：正文换成锚点已解析的那份，锚点字段留在 images 上不影响出站。 */
function inlinedDelivery(delivery: Delivery, prepared: PreparedDelivery): Delivery {
  return prepared.body === delivery.body ? delivery : { ...delivery, body: prepared.body };
}
