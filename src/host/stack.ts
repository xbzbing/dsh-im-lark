/**
 * 一次连接对应的整套对象：OpenAPI 客户端、桥、入站流水线、事件去向。
 *
 * 凭据换了就必须整套重建（客户端里缓存着 token），所以这里做成工厂而不是
 * 在入口里逐个 new。核心连上来/断开的注册动作不在这里做：那属于协议接线，
 * 由入口统一处理，`stack` 只保证「有一份可用的桥」。
 */

import type { ClaimOutcome } from './claim.ts';
import type { LocalSettings, NormalizedConfig } from './config.ts';
import { createLarkBridge } from './bridge.ts';
import type { LarkBridge } from './bridge.ts';
import { InboundPipeline } from './inbound-pipeline.ts';
import { createSdkLarkApi } from './lark/api.ts';
import type { LarkApi, SdkClientLike } from './lark/api.ts';
import { createSdkLarkAppInfoApi, unavailableAppInfoApi } from './lark/app-info.ts';
import type { LarkAppInfoApi, SdkAppInfoClientLike } from './lark/app-info.ts';
import { createSdkLarkChatMembersApi, unavailableChatMembersApi } from './lark/chat-members.ts';
import type { LarkChatMembersApi, SdkChatMembersClientLike } from './lark/chat-members.ts';
import { createSdkLarkDocsApi, unavailableDocsApi } from './lark/docs.ts';
import type { LarkDocsApi, SdkDocsClientLike } from './lark/docs.ts';
import type { LarkLogger } from './lark/connection.ts';
import { createSdkClient } from './lark/sdk.ts';
import type { LarkCredentials } from './lark/types.ts';
import { OutboundChannel } from './outbound.ts';
import type { OutboundFile, OutboundImage, OutboundReceipt } from './outbound.ts';
import type { BridgeHealth, OwnerMessageDraft } from './protocol.ts';
import { addReaction, REACTION_DONE } from './reactions.ts';
import { SeenStore } from './state/seen.ts';
import { InboundRouteStore } from './state/inbound-routes.ts';
import { KnownGroupsStore } from './state/known-groups.ts';
import type { Card } from './cards.ts';
import type { LarkCardAction } from './lark/types.ts';
import type { LarkEventSink } from './runtime.ts';
import { StandaloneChat } from './standalone.ts';
import type { StandaloneController } from './standalone.ts';
import type { ModelCatalog } from './standalone-models.ts';
import type { DirectBindingStore, OwnerStore } from './state/direct.ts';
import type { ListingStore } from './state/listing.ts';
import type { SentMessageRecord, SentMessageStore } from './state/sent.ts';

export interface LarkStackOptions {
  app: LarkCredentials;
  config: NormalizedConfig;
  logger: LarkLogger;
  /** 状态目录；群 @ 路由与已知群需要跨重启保留。不提供时只存内存（测试）。 */
  dataDir?: string;
  /** 收到消息是否打表情；来自面板设置。 */
  typing?: boolean;
  botOpenId?: () => string | undefined;
  ownerOpenId?: () => string | undefined;
  features?: () => readonly string[];
  /** 入站附件落盘目录（会话工作区）；不提供时只走协议字段。 */
  mediaDir?: () => string;
  isOwner?: (sender: string) => boolean | undefined;
  onOwner?: (sender: string, chatId: string, chatType: 'p2p' | 'group') => void;
  /** 当前设置（独立模式要读排队方式与状态行开关）。 */
  settings: () => LocalSettings;
  bindings: DirectBindingStore;
  owners: OwnerStore;
  /** `/sessions` 的序号快照。 */
  listing: ListingStore;
  /** 宿主的会话控制器；没注入时为 null（独立模式不可用）。 */
  controller: () => StandaloneController | null;
  /** 独立模式的默认工作区 id（插件自动创建）；空串表示用宿主默认位置。 */
  workspaceId?: () => string;
  /** 宿主 `llm` 服务：`/models` 与 `/model` 的目录来源。 */
  models?: () => ModelCatalog | null;
  /**
   * 入站文本先给提醒认领：返回 `settled` / `unsettled` 表示这条消息是问题/授权的作答
   * （前者已结算、后者还在等后续作答），都不再进会话；`undefined` 表示不是作答。
   */
  claim?: (draft: OwnerMessageDraft) => ClaimOutcome | undefined;
  /** 卡片回调先给提醒认领：独立模式的提问卡不是核心交付。 */
  claimCard?: (action: LarkCardAction) => boolean | Promise<boolean>;
  ownerLabel?: () => string;
  /** 长连接健康度：断线时让核心别继续排队。 */
  health?: () => BridgeHealth;
  /** 从本机镜像的 owner 找会话（重启后核心先回交付的场景）。 */
  chatFor?: (sender: string) => string | undefined;
  /** 测试注入；默认用官方 SDK 建客户端。 */
  createApi?: (app: LarkCredentials) => LarkApi;
  /** 测试注入；默认用同一个 SDK 客户端建文档端口。 */
  createDocsApi?: (app: LarkCredentials) => LarkDocsApi;
  /** 测试注入；默认用同一个 SDK 客户端建应用信息端口。 */
  createAppInfoApi?: (app: LarkCredentials) => LarkAppInfoApi;
  /** 测试注入；默认用同一个 SDK 客户端建群成员端口。 */
  createChatMembersApi?: (app: LarkCredentials) => LarkChatMembersApi;
  /** 已发消息登记表（撤回边界）；不给则不登记（测试）。 */
  sent?: SentMessageStore;
  now?: () => number;
}

/** 一次出站的结果：主人私聊与群发共用（不再叫 Owner*，群发不是发给主人）。 */
export interface SendResult {
  ok: boolean;
  messageIds: string[];
  messagesSent: number;
  error?: string;
}

/**
 * 群发端口：只对外暴露「已经过准入校验」的群发。
 *
 * 准入（机器人在群、主人在群、`mentions` 都是成员、正文没有裸 `<at>`）由
 * `lark_send_group_message` 在发送前完成；这里不做二次校验，所以别在别处
 * 拿它绕过工具直接发。收窄成独立端口而不是栈上再挂一个方法，就是为了让
 * 「绕过校验」需要显式多写一行、在评审里看得见。
 */
export interface GroupSender {
  send(input: { chatId: string; text: string; title?: string }): Promise<SendResult>;
}

export interface LarkStack {
  readonly app: LarkCredentials;
  readonly api: LarkApi;
  readonly docs: LarkDocsApi;
  readonly appInfo: LarkAppInfoApi;
  readonly chatMembers: LarkChatMembersApi;
  readonly bridge: LarkBridge;
  readonly pipeline: InboundPipeline;
  readonly standalone: StandaloneChat;
  readonly sink: LarkEventSink;
  /** 主动给主人发一条纯文本（提醒用）；没有主人或发送失败时返回 false。 */
  notify(text: string): Promise<boolean>;
  /** 给主人发一段 Markdown（工具用）；失败时带可读原因。 */
  sendOwnerMessage(input: { text: string; title?: string }): Promise<SendResult>;
  /** 给主人发一张图片（工具用）。 */
  sendOwnerImage(input: { bytes: Uint8Array; fileName: string }): Promise<SendResult>;
  /** 给主人发一个本机文件（工具用）。 */
  sendOwnerFile(input: { bytes: Uint8Array; fileName: string }): Promise<SendResult>;
  /** 给**已校验过**的群发一张 Markdown 卡片（只给工具层用）。 */
  readonly groupSender: GroupSender;
  /** 主动给主人发一张可作答的卡片；没有主人或发送失败时返回 null。 */
  sendCard(card: Card): Promise<string | null>;
  /** 把已发出的卡片改成终态；失败由调用方决定吞掉还是记日志。 */
  patchCard(messageId: string, card: Card): Promise<void>;
  /** 停机并等队列与状态写入排空；调用方要 await，否则旧实例的写可能覆盖新实例。 */
  dispose(): Promise<void>;
}

export function createLarkStack(options: LarkStackOptions): LarkStack {
  const { app, logger } = options;
  const now = options.now ?? Date.now;
  let sdkClient: SdkClientLike | undefined;
  const api = options.createApi?.(app) ?? createSdkLarkApi({
    client: (sdkClient = createSdkClient({
      ...app,
      ...(logger === undefined ? {} : { logger }),
    })),
    logger,
  });
  const docs = options.createDocsApi?.(app)
    ?? (sdkClient === undefined
      ? unavailableDocsApi('没有注入文档端口')
      : createSdkLarkDocsApi({ client: sdkClient as unknown as SdkDocsClientLike }));
  const appInfo = options.createAppInfoApi?.(app)
    ?? (sdkClient === undefined
      ? unavailableAppInfoApi('没有注入应用信息端口')
      : createSdkLarkAppInfoApi({ client: sdkClient as unknown as SdkAppInfoClientLike }));
  const chatMembers = options.createChatMembersApi?.(app)
    ?? (sdkClient === undefined
      ? unavailableChatMembersApi('没有注入群成员端口')
      : createSdkLarkChatMembersApi({ client: sdkClient as unknown as SdkChatMembersClientLike }));

  // 「处理状态表情」开关同时管完成标记：关掉时收到的 Get 与完成的 DONE 都不打。
  const typing = options.typing ?? options.config.typingIndicator;
  // 同一平台消息只补一次 DONE：交付重投、同一入站收到多条 result 时不要重复加表情
  // （重复加同一表情时平台行为未验证，去重后无论如何都不会发生）。
  const doneSeen = new SeenStore({ ttlMs: 6 * 60 * 60 * 1000, max: 2_000 });
  const markDone = (platformMessageId: string): void => {
    if (!typing) return;
    if (!doneSeen.claim(platformMessageId)) return;
    void addReaction(api, platformMessageId, REACTION_DONE);
  };

  // 撤回登记：核心交付与独立模式/工具发送共用一份登记表；登记失败只记日志。
  const onSent = (record: SentMessageRecord): void => {
    const sent = options.sent;
    if (sent === undefined) return;
    void sent.record(record).catch((error: unknown) => {
      logger.warn?.('登记已发消息失败', error instanceof Error ? error.message : String(error));
    });
  };

  const routes = new InboundRouteStore({
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    appId: app.appId,
    logger,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const knownGroups = new KnownGroupsStore({
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    appId: app.appId,
    logger,
    ...(options.now === undefined ? {} : { now: options.now }),
  });

  const bridge = createLarkBridge({
    account: app.appId,
    api,
    logger,
    maxText: options.config.maxText,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.health === undefined ? {} : { health: options.health }),
    ...(options.chatFor === undefined ? {} : { chatFor: options.chatFor }),
    markDone,
    onSent,
    routes,
    knownGroups,
  });

  const standaloneOutbound = new OutboundChannel({
    api,
    maxText: options.config.maxText,
    logger,
    ...(options.now === undefined ? {} : { now: options.now }),
    onSent,
  });

  const standalone = new StandaloneChat({
    outbound: standaloneOutbound,
    bindings: options.bindings,
    owners: options.owners,
    listing: options.listing,
    settings: options.settings,
    controller: options.controller,
    logger,
    ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
    ...(options.models === undefined ? {} : { models: options.models }),
    ...(options.ownerLabel === undefined ? {} : { ownerLabel: options.ownerLabel }),
    ...(options.now === undefined ? {} : { now: options.now }),
    markDone,
  });

  const pipeline = new InboundPipeline({
    api,
    bridge,
    logger,
    typing,
    ...(options.botOpenId === undefined ? {} : { botOpenId: options.botOpenId }),
    ...(options.ownerOpenId === undefined ? {} : { ownerOpenId: options.ownerOpenId }),
    ...(options.features === undefined ? {} : { features: options.features }),
    ...(options.mediaDir === undefined ? {} : { mediaDir: options.mediaDir }),
    ...(options.isOwner === undefined ? {} : { isOwner: options.isOwner }),
    ...(options.onOwner === undefined ? {} : { onOwner: options.onOwner }),
    knownGroups,
    chatMembers,
    ...(options.claim === undefined ? {} : { claim: options.claim }),
    markDone,
    ...(options.claimCard === undefined ? {} : { claimCard: options.claimCard }),
    ...(options.now === undefined ? {} : { now: options.now }),
    fallback: (message, draft) => standalone.handleInbound(message, draft),
  });

  const sink: LarkEventSink = {
    onMessage: (envelope) => pipeline.handleMessage(envelope),
    onCardAction: (envelope) => pipeline.handleCardAction(envelope),
  };

  let sequence = 0;
  /** `receipt` → 工具可见结果；主人私聊与群发共用，避免两份逐字重复的映射。 */
  const toSendResult = (receipt: OutboundReceipt): SendResult => ({
    ok: receipt.errorCode === undefined,
    messageIds: receipt.messageIds,
    messagesSent: receipt.messagesSent,
    ...(receipt.error === undefined ? {} : { error: receipt.error }),
  });

  const sendOwner = async (input: {
    text?: string;
    title?: string;
    images?: readonly OutboundImage[];
    files?: readonly OutboundFile[];
  }): Promise<SendResult> => {
    const owner = options.owners.peek();
    if (owner === null || owner.chatId === '') {
      return { ok: false, messageIds: [], messagesSent: 0, error: '还没有主人：先在飞书里私聊机器人。' };
    }
    const receipt = await standaloneOutbound.deliver({
      deliveryId: `agent-${now()}-${(sequence += 1)}`,
      chatId: owner.chatId,
      text: input.text ?? '',
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.images === undefined ? {} : { images: input.images }),
      ...(input.files === undefined ? {} : { files: input.files }),
    });
    return toSendResult(receipt);
  };
  const notify = async (text: string): Promise<boolean> => (await sendOwner({ text })).ok;

  const groupSender: GroupSender = {
    async send(input) {
      const receipt = await standaloneOutbound.deliver({
        deliveryId: `group-${now()}-${(sequence += 1)}`,
        chatId: input.chatId,
        text: input.text,
        ...(input.title === undefined ? {} : { title: input.title }),
      });
      return toSendResult(receipt);
    },
  };

  let cardSequence = 0;
  const sendCard = async (card: Card): Promise<string | null> => {
    const owner = options.owners.peek();
    if (owner === null || owner.chatId === '') return null;
    const receipt = await standaloneOutbound.deliver({
      deliveryId: `reminder-card-${now()}-${(cardSequence += 1)}`,
      chatId: owner.chatId,
      text: '',
      card,
    });
    if (receipt.errorCode !== undefined) return null;
    return receipt.messageIds[0] ?? null;
  };

  return {
    app,
    api,
    docs,
    appInfo,
    chatMembers,
    bridge,
    pipeline,
    standalone,
    sink,
    notify,
    sendOwnerMessage: (input) => sendOwner(input),
    sendOwnerImage: (input) => sendOwner({ images: [{ bytes: input.bytes, fileName: input.fileName }] }),
    sendOwnerFile: (input) => sendOwner({ files: [{ bytes: input.bytes, fileName: input.fileName }] }),
    groupSender,
    sendCard,
    patchCard: async (messageId, card) => {
      await api.patchCard({ messageId, card });
    },
    dispose: () => {
      standalone.stop();
      bridge.dispose();
      // 标题事件、入站队列与状态写入都是 fire-and-forget：停机与换应用时先排空，
      // 否则旧实例晚到的写会覆盖新实例已经落盘的内容（同 App ID 是同一个文件）。
      return Promise.all([standalone.drain(), pipeline.drain(), knownGroups.drain(), routes.drain()]).then(
        () => undefined,
      );
    },
  };
}
