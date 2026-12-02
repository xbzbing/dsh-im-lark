/**
 * 独立模式的公共类型：宿主会话控制器的结构类型、提示内容与排队方式。
 *
 * 拆出来是为了让命令编排（`standalone-send.ts`）与提示构造（`prompt-content.ts`）
 * 都能引用，而不必反向依赖 `standalone.ts`。
 */

import type { LarkLogger } from './lark/connection.ts';
import type { LocalSettings } from './config.ts';
import type { OutboundChannel } from './outbound.ts';
import type { SessionLister } from './session-list.ts';
import type { ModelCatalog } from './standalone-models.ts';
import type { DirectBindingStore, OwnerStore } from './state/direct.ts';
import type { ListingStore } from './state/listing.ts';

export type BusyMode = 'queue' | 'steer';

export type PromptPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; data: string; name?: string };

/** 宿主 `sessionController` 里独立模式用到的方法（结构类型）。 */
export interface StandaloneController extends SessionLister {
  create(request: { workspaceId?: string }): Promise<{ sessionId: string }>;
  prompt(
    request: {
      requestId: string;
      sessionId: string;
      mode: BusyMode;
      content: readonly PromptPart[];
      clientTimeZone?: string;
    },
    signal: AbortSignal,
  ): Promise<{ accepted?: boolean }>;
  cancel?(request: { sessionId: string }): { accepted?: boolean } | Promise<{ accepted?: boolean }>;
  rename?(request: { sessionId: string; title: string }): Promise<unknown>;
  /** 切换会话模型；宿主没提供时 `/model` 明确说不可用。 */
  selectModel?(request: {
    sessionId: string;
    provider: string;
    model: string;
    reasoningEffort?: string;
  }): Promise<{ selected?: { provider?: string; model?: string; reasoningEffort?: string } }>;
}

/** 独立模式的装配参数（`standalone.ts` 只留编排，类型放这里）。 */
export interface StandaloneOptions {
  outbound: OutboundChannel;
  bindings: DirectBindingStore;
  owners: OwnerStore;
  /** `/sessions` 的序号快照（落盘在 `sessions.json`）。 */
  listing: ListingStore;
  settings: () => LocalSettings;
  controller: () => StandaloneController | null;
  /** 插件自动创建的默认工作区 id；空串表示用宿主默认位置。 */
  workspaceId?: () => string;
  /** 宿主 `llm` 服务：`/models`、`/model` 的目录来源；不提供时命令明确报不可用。 */
  models?: () => ModelCatalog | null;
  logger?: LarkLogger;
  now?: () => number;
  /** 建会话时标题里带的主人标识（App ID 尾号）。 */
  ownerLabel?: () => string;
  /** 提交超时：只约束「受理前」的等待。 */
  submitTimeoutMs?: number;
  /** `/send`、`/queue` 等回答的上限（默认 30 分钟；测试可调小）。 */
  sendTimeoutMs?: number;
  /** 测试注入的定时器（生产用 `setTimeout().unref()`）。 */
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /**
   * 这一轮真正结束（回答已发出）或命令处理完后，给触发它的原消息补 `DONE`
   * （入参是平台消息 id）。是否打表情（面板开关）由注入方判断。
   */
  markDone?: (platformMessageId: string) => void;
}

/** 独立模式的运行状态快照（`/status` 与面板共用）。 */
export interface StandaloneStatus {
  bound: boolean;
  sessionId?: string;
  running: boolean;
  available: boolean;
  mode: BusyMode;
}
