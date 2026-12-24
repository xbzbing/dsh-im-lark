/**
 * 两种模式的互斥路由：接入核心时把桥注册给核心，否则走独立模式。
 *
 * 注册/摘除都是幂等的：凭据重建、开关反复切换后都能按当前模式重新接上。模式变化
 * 后要重排输入框的 `/` 面板（核心只认自己的命令表），由注入的 `onChanged` 通知
 * 装配层，避免这里反向依赖面板实现。
 */

import type { LarkLogger } from './lark/connection.ts';
import { GROUP_MENTIONS_FEATURE, PROTOCOL_V1 } from './protocol.ts';
import type { BridgeHandle, MySuperagentService, SourceHandle } from './protocol.ts';
import type { LarkStack } from './stack.ts';

export interface CoreRoutingDeps {
  /** 面板开关打开且核心服务在场。 */
  coreEnabled: () => boolean;
  service: () => MySuperagentService | undefined;
  stack: () => LarkStack | null;
  logger: LarkLogger;
  /** 接入核心后把在等的提醒交回 Web（避免两边同时打扰）；独立模式不管。 */
  cancelReminders: (reason: string) => void;
  /** 模式或句柄变化后调用（面板按模式换清单）。 */
  onChanged: () => void;
}

export class CoreRouting {
  readonly #deps: CoreRoutingDeps;
  #handle: BridgeHandle | undefined;
  #source: SourceHandle | undefined;

  constructor(deps: CoreRoutingDeps) {
    this.#deps = deps;
  }

  /** 核心当前给桥的句柄（含它支持的指令表）；未接入时 undefined。 */
  get handle(): BridgeHandle | undefined {
    return this.#handle;
  }

  /** 按当前模式接上/摘掉核心；重复调用无副作用。 */
  apply(): void {
    if (this.#deps.coreEnabled()) this.#register();
    else this.#unregister();
    this.#deps.onChanged();
  }

  /** 断开（插件停用或凭据重建）：只摘注册，不碰面板。 */
  dispose(): void {
    this.#unregister();
  }

  #register(): void {
    if (!this.#deps.coreEnabled()) return;
    const service = this.#deps.service();
    const stack = this.#deps.stack();
    if (service === undefined || stack === null || this.#handle !== undefined) return;
    try {
      const handle = service.bridges.register(stack.bridge.provider);
      this.#handle = handle;
      stack.bridge.attach(handle);
      this.#registerMentionSource(service, stack, handle);
      this.#deps.logger.info?.('已接入「我的超级助理」');
      this.#deps.cancelReminders('已接入核心，由核心处理');
    } catch (error) {
      // account 形状不合法、同一 account 重复注册等；不把插件带崩，面板仍可见。
      this.#deps.logger.warn?.('接入「我的超级助理」失败', error instanceof Error ? error.message : String(error));
    }
  }

  #unregister(): void {
    if (this.#handle === undefined) return;
    this.#handle = undefined;
    const stack = this.#deps.stack();
    stack?.pipeline.setMentionTarget(undefined);
    try {
      this.#source?.dispose();
    } catch (error) {
      this.#deps.logger.warn?.('释放群 @ 来源句柄失败', error instanceof Error ? error.message : String(error));
    }
    this.#source = undefined;
    // detach 会 dispose 核心给的句柄，注册表随之摘掉 provider。
    stack?.bridge.detach();
    this.#deps.logger.info?.('已断开「我的超级助理」');
  }

  /**
   * 核心声明 `group-mentions` 才注册群 @ 来源。
   *
   * 来源 id 固定为 `lark`；`SignalDraft.group.bridge` 用核心给的桥句柄 id
   * （`lark:<account>`）。来源注册失败只让群 @ 不可用，不影响主人消息与独立模式。
   */
  #registerMentionSource(service: MySuperagentService, stack: LarkStack, handle: BridgeHandle): void {
    if (service.protocol.features?.includes(GROUP_MENTIONS_FEATURE) !== true) return;
    const sources = service.sources;
    if (sources === undefined) {
      this.#deps.logger.warn?.('核心声明 group-mentions 但没有来源注册入口，群 @ 不启用');
      return;
    }
    try {
      const source = sources.register({
        id: 'lark',
        protocol: [PROTOCOL_V1],
        kinds: ['im.mention'],
      });
      this.#source = source;
      stack.pipeline.setMentionTarget({
        bridgeId: handle.id,
        emit: (draft) => source.emit(draft),
      });
    } catch (error) {
      this.#deps.logger.warn?.('注册群 @ 来源失败', error instanceof Error ? error.message : String(error));
    }
  }
}
