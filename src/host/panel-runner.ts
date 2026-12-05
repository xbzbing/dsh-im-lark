/**
 * `/` 指令面板的调度：按当前模式取期望清单、去重、单飞、失败可重试。
 *
 * 为什么要单飞：面板同步会先删后建；两次并发（启动 + 打开开关、或换凭据）读到
 * 彼此半成品都会把面板删空。这里让同一时刻只有一个同步在跑，其间来的请求合并成
 * 一个「待跑」，结束后按最新清单再跑一次。
 *
 * 为什么要按模式取清单：接入核心后消息由核心接住，核心只认自己的命令表；拿独立
 * 模式的清单去广告会点出「未知命令」，删掉核心的 `/compact` 更糟。核心模式下清单
 * 直接来自桥契约的 `commands()`，拿不到就不接管面板（不删任何东西）。
 */

import { errorDetail } from './host-context.ts';
import type { LarkLogger } from './lark/connection.ts';
import type { LarkCredentials } from './lark/types.ts';
import { syncSlashPanel } from './slash-panel.ts';
import type { SlashCommandSpec, SyncPanelResult } from './slash-panel.ts';
import type { CommandInfo } from './protocol.ts';

/**
 * 核心命令按功能选图标；同义功能与独立模式保持一致，没列到的用通用键。
 * 核心 `/trace` 是追踪进展，不是独立模式的耗时查询，因此用搜索图标而非时钟。
 * 所有键来自飞书 Slash Command 文档，见 docs/protocol 第 17 节。
 */
const CORE_ICONS: Readonly<Record<string, string>> = {
  help: 'explanation-ai_outlined',
  pair: 'member_outlined',
  new: 'add-chat-ai_outlined',
  sessions: 'folder_outlined',
  send: 'sent_outlined',
  stop: 'clear_outlined',
  compact: 'ai-block_outlined',
  status: 'diagnosis-ai_outlined',
  trace: 'search-ai_outlined',
  quiet: 'ai-notification_outlined',
  intents: 'flag_outlined',
  weekly: 'calendar-line_outlined',
  daily: 'ai-doc_outlined',
};

/**
 * 核心命令表 → 面板条目。
 *
 * 核心只给中文描述，英文就用同一句（面板默认中文）；`help` 挪到最后，它是最低频
 * 的入口。空表返回空数组，调用方据此决定不接管面板。
 */
export function corePanelCommands(commands: readonly CommandInfo[]): SlashCommandSpec[] {
  const mapped = commands.flatMap((entry): SlashCommandSpec[] => {
    const command = entry.name.trim();
    if (command === '') return [];
    const description = entry.description.trim() === '' ? entry.usage.trim() : entry.description.trim();
    return [{
      command,
      zh: description,
      en: description,
      icon: CORE_ICONS[command] ?? 'skill_outlined',
    }];
  });
  const help = mapped.filter((entry) => entry.command === 'help');
  return [...mapped.filter((entry) => entry.command !== 'help'), ...help];
}

export interface SlashPanelRunnerOptions {
  logger?: LarkLogger;
  /** 当前模式下的期望清单；空数组表示这次不接管面板。 */
  commands: () => readonly SlashCommandSpec[];
  fetch?: typeof globalThis.fetch;
  intervalMs?: number;
  deleteIntervalMs?: number;
  /** 测试注入的等待。 */
  delay?: (ms: number) => Promise<void>;
}

/** 一条期望清单的去重键：应用 + 条目顺序 + 文案 + 图标。 */
function keyOf(app: LarkCredentials, commands: readonly SlashCommandSpec[]): string {
  const body = commands.map((entry) => `${entry.command}\u0001${entry.zh}\u0001${entry.en}\u0001${entry.icon}`).join('\u0002');
  return `${app.appId}\u0000${body}`;
}

export class SlashPanelRunner {
  readonly #options: SlashPanelRunnerOptions;
  #app: LarkCredentials | null = null;
  #lastResult: SyncPanelResult | null = null;
  /** 上一次确认对齐成功的清单键；清单没变就不重复读平台。 */
  #aligned = '';
  #inflight: Promise<void> | null = null;
  /** 同步期间来的请求：不排队具体内容，结束后按最新清单再跑一次。 */
  #pending = false;

  constructor(options: SlashPanelRunnerOptions) {
    this.#options = options;
  }

  /** 换应用（或断开）：旧的对齐记录作废，下次会重新读平台。 */
  setApp(app: LarkCredentials | null): void {
    if (this.#app?.appId === app?.appId && this.#app?.domain === app?.domain) return;
    this.#app = app;
    this.#aligned = '';
  }

  /** 请求一次对齐；并发调用合并，清单没变且上次成功时直接返回。 */
  schedule(): void {
    const app = this.#app;
    if (app === null) return;
    const commands = this.#commands();
    if (commands.length === 0) return;
    const key = keyOf(app, commands);
    if (key === this.#aligned) return;
    if (this.#inflight !== null) {
      this.#pending = true;
      return;
    }

    this.#inflight = this.#run(app, commands, key)
      .catch((error: unknown) => {
        // syncSlashPanel 自己吞错误；这里兜住注入实现的意外抛错，别变 unhandled。
        this.#options.logger?.warn?.('指令面板：同步异常', errorDetail(error));
      })
      .finally(() => {
        this.#inflight = null;
        if (!this.#pending) return;
        this.#pending = false;
        this.schedule();
      });
  }

  /** 等当前同步结束（测试与停机用）。 */
  async drain(): Promise<void> {
    while (this.#inflight !== null) await this.#inflight;
  }

  /** 最近一次同步结果（面板展示/排查用）；没跑过为 null。 */
  lastResult(): SyncPanelResult | null {
    return this.#lastResult;
  }

  /** 读清单；宿主回调抛错时退化成「不接管」，不把设置保存或启动流程带崩。 */
  #commands(): readonly SlashCommandSpec[] {
    try {
      return this.#options.commands();
    } catch (error) {
      this.#options.logger?.warn?.('读取指令面板清单失败，本次不同步', errorDetail(error));
      return [];
    }
  }

  async #run(app: LarkCredentials, commands: readonly SlashCommandSpec[], key: string): Promise<void> {
    const result = await syncSlashPanel({
      app,
      commands,
      ...(this.#options.logger === undefined ? {} : { logger: this.#options.logger }),
      ...(this.#options.fetch === undefined ? {} : { fetch: this.#options.fetch }),
      ...(this.#options.intervalMs === undefined ? {} : { intervalMs: this.#options.intervalMs }),
      ...(this.#options.deleteIntervalMs === undefined ? {} : { deleteIntervalMs: this.#options.deleteIntervalMs }),
      ...(this.#options.delay === undefined ? {} : { delay: this.#options.delay }),
    });
    this.#lastResult = result;
    if (result.ok) this.#aligned = key;
  }
}
