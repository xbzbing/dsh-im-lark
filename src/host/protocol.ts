/**
 * `my-superagent/v1` 的最小结构类型。
 *
 * **刻意不 import `dsh-my-superagent`**：宿主插件与核心服务通过这个结构契约
 * 协作，而不是共享编译产物。核心升级时，形状没变就不用跟着发版；形状变了，
 * 我们的类型检查会在边界上发现，而不是运行时才发现字段是 `undefined`。
 *
 * 字段含义以核心仓库的 `src/protocol/messages.ts` 为准（同一份协议的另一端）。
 */

export const PROTOCOL_V1 = 'my-superagent/v1';

/** 核心声明支持群 @ 时携带的 feature 名。 */
export const GROUP_MENTIONS_FEATURE = 'group-mentions';

export type DeliveryIntent = 'action' | 'confirm' | 'result' | 'progress' | 'digest';

export interface InteractionOption {
  label: string;
  description?: string;
}

export interface InteractionQuestion {
  id: string;
  question: string;
  detail?: string;
  header?: string;
  options?: readonly InteractionOption[];
  multiSelect?: boolean;
  intent?: 'plan-review' | 'approval';
}

export interface InteractionAnswerItem {
  id: string;
  selected: readonly string[];
  custom?: string;
}

export interface Interaction {
  questions: readonly InteractionQuestion[];
  suggested?: readonly InteractionAnswerItem[];
  rationale?: string;
}

export interface InteractionAnswerDraft {
  deliveryId: string;
  sender: string;
  answers: readonly InteractionAnswerItem[];
  at: number;
}

export interface DeliveryRef {
  kind: 'session' | 'signal' | 'task' | 'decision';
  id: string;
  title?: string;
}

export interface DeliveryStream {
  id: string;
  revision: number;
  final: boolean;
}

export interface DeliveryImage {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  data: string;
  name?: string;
  /**
   * 正文里的位置锚点（形如 `{{dsh-image:1}}`）。
   *
   * 只有桥声明 `outbound.inlineImages` 时核心才带：桥上传后把锚点换成
   * `![alt](image_key)`，图片就落在原文位置，不用再单发图片消息。
   */
  placeholder?: string;
  /** 替代文字：`placeholder` 的说明文字，缺省时退回 `name`。 */
  alt?: string;
}

/** 群回复的目标。`chat` 是群 id，`replyTo` 是平台消息 id（不是入站草稿的 messageId）。 */
export interface DeliveryGroup {
  chat: string;
  replyTo?: string;
}

export interface Delivery {
  protocol: string;
  id: string;
  recipient: string;
  intent: DeliveryIntent;
  title: string;
  body: string;
  detail?: string;
  interaction?: Interaction;
  refs?: readonly DeliveryRef[];
  expiresAt?: number;
  supersedes?: string;
  stream?: DeliveryStream;
  inReplyTo?: string;
  /**
   * 这次交付完成了哪些用户消息（`OwnerMessageDraft.messageId`，最多 20 条）。
   * 只有正常收尾的回合才会带：停滞提醒、重启孤儿、派发回执、转投确认、命令回复都不带。
   * 旧核心不发这个字段——漏打完成标记优于误打。
   */
  completes?: readonly string[];
  images?: readonly DeliveryImage[];
  /** 群会话的回复：发到指定群，可引用群里的某条消息。 */
  group?: DeliveryGroup;
}

export interface Receipt {
  deliveryId: string;
  status: 'sent' | 'failed' | 'uncertain';
  bridgeMessageId?: string;
  bridgeMessageIds?: readonly string[];
  messagesSent?: number;
  error?: string;
  errorCode?: 'window-closed' | 'rate-limited' | 'auth-expired' | 'too-long' | 'other';
}

export interface BridgeCapabilities {
  markdown: 'none' | 'basic' | 'full';
  maxText: { max: number; unit: 'char' | 'utf8-byte' };
  interaction?: {
    choice: boolean;
    multiChoice: boolean;
    freeText: boolean;
    maxOptions: number;
    maxQuestions: number;
    updateAfterAnswer: 'any' | 'immediate' | 'none';
  };
  edit?: { scope: 'any' | 'reply'; minIntervalMs: number; maxLifetimeMs?: number };
  detail: boolean;
  nativeCommands: boolean;
  quoteReply?: boolean;
  quotas?: readonly { scope: 'bot' | 'conversation'; max: number; windowMs: number }[];
  /** 群 @ 的能力：是否接收其他机器人的 @。 */
  groupMentions?: { bots: boolean };
  outbound: {
    requiresPriorInbound: boolean;
    windowMs?: number;
    maxMessagesPerWindow?: number;
    images?: boolean;
    /**
     * 能把 `images` 按 `placeholder` 内嵌进正文；只在 `images: true` 时有意义。
     *
     * 声明之后核心会把图片位置发成锚点、正文不等价于降级文本，所以桥必须自己
     * 兜住上传失败与卡片装不下两种情况下的说明文字。
     */
    inlineImages?: boolean;
    /** 能按 `Delivery.group` 发回群；群回复图片还要求 `images: true`。 */
    groupReply?: boolean;
  };
}

export interface BridgeHealth {
  state: 'ok' | 'degraded' | 'down';
  code?: 'auth-expired' | 'kicked' | 'rate-limited' | 'network' | 'other';
  reason?: string;
}

export type RejectReason =
  | 'invalid'
  | 'not-owner'
  | 'unknown'
  | 'settled'
  | 'expired'
  | 'wrong-bridge'
  | 'not-delivered'
  | 'not-allowed'
  | 'invalid-answer';

export type AcceptResult = { accepted: true } | { accepted: false; reason: RejectReason; detail?: string };

export interface OwnerImage {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  data: string;
  name?: string;
}

export interface OwnerFile {
  name: string;
  mediaType?: string;
  data: string;
}

export interface SignalActor {
  id: string;
  name?: string;
}

/** 一条群 @ 的上下文（核心协议 `SignalDraft.group`）。 */
export interface SignalGroup {
  /** 注册到核心的桥 id（`lark:<account>`），不是来源 id。 */
  bridge: string;
  chat: string;
  chatName?: string;
  message: string;
  senderKind: 'user' | 'bot';
  senderName?: string;
  quoted?: string;
  /** 拍平后的完整正文；`summary` 只是摘要。 */
  text: string;
  images?: readonly OwnerImage[];
}

/** 外部来源上报给核心的信号草稿（`my-superagent/v1` 的可选群字段）。 */
export interface SignalDraft {
  sourceEventId: string;
  kind: string;
  occurredAt: number;
  subject: string;
  summary: string;
  actor?: SignalActor;
  payload?: Record<string, unknown>;
  group?: SignalGroup;
}

export type SignalEmitResult =
  | { accepted: true; id: string; duplicate: boolean }
  | { accepted: false; reason: string };

export interface SourceProvider {
  id: string;
  protocol: readonly string[];
  kinds: readonly string[];
}

export interface SourceHandle {
  readonly id: string;
  emit(draft: SignalDraft): Promise<SignalEmitResult>;
  dispose(): void;
}

export interface OwnerMessageDraft {
  /** 渠道内唯一的去重键。 */
  messageId: string;
  sender: string;
  /** 消息所在会话。**桥内部使用**：协议 v1 没有这个字段，核心解析时会忽略。 */
  chatId?: string;
  /** 会话类型。**桥内部使用**：核心解析时会忽略；只用于区分群 @ 与单聊的路由。 */
  chatType?: 'p2p' | 'group';
  text: string;
  at: number;
  replyTo?: string;
  /** 平台消息 id；核心用它做引用目录的键。 */
  platformMessageId?: string;
  images?: readonly OwnerImage[];
  files?: readonly OwnerFile[];
}

export interface CommandInfo {
  name: string;
  usage: string;
  description: string;
}

export interface BridgeHandle {
  readonly id: string;
  readonly protocol: string;
  receive(message: OwnerMessageDraft): Promise<AcceptResult>;
  answer(answer: InteractionAnswerDraft): Promise<AcceptResult>;
  update(capabilities: BridgeCapabilities): void;
  commands(): readonly CommandInfo[];
  isOwner(sender: string): boolean;
  dispose(): void;
}

export interface BridgeProvider {
  platform: string;
  account: string;
  protocol: readonly string[];
  capabilities: BridgeCapabilities;
  deliver(delivery: Delivery): Promise<Receipt>;
  health(): BridgeHealth;
}

export interface Registry<P, H> {
  register(provider: P): H;
}

/** 宿主注入的核心服务：只声明我们用到的入口。 */
export interface MySuperagentService {
  readonly protocol: { versions: readonly string[]; features?: readonly string[] };
  readonly bridges: Registry<BridgeProvider, BridgeHandle>;
  /** 群 @ 来源注册表；旧核心没有这个入口。 */
  readonly sources?: Registry<SourceProvider, SourceHandle>;
}
