/**
 * 飞书输入框的 `/` 指令面板：本插件要广告哪些命令，以及把它对齐到平台。
 *
 * 面板是**应用级**服务端状态，不在 DSH 里；平台只按创建时间倒序返回，没有排序
 * 字段，所以「顺序」只能靠删掉重建来拿。平台事实与接口细节见
 * `lark/slash-commands.ts` 的文件头。
 *
 * 清单随模式变：独立模式用 {@link SLASH_COMMANDS}；接入核心后由核心的
 * `commands()` 决定（见 `panel-runner.ts`），因为核心只认它自己那张表，
 * 拿独立模式的清单去广告会点出「未知命令」，还会删掉核心支持的 `/compact`。
 *
 * 同步是尽力而为的：缺权限、网络失败都只记日志，不影响消息收发。
 */

import { errorDetail } from './host-context.ts';
import type { LarkLogger } from './lark/connection.ts';
import type { LarkCredentials } from './lark/types.ts';
import { redactAppId, SlashCommandsClient } from './lark/slash-commands.ts';
import type { RemoteSlashCommand, SlashCommandSpec } from './lark/slash-commands.ts';

export type { SlashCommandSpec } from './lark/slash-commands.ts';

/**
 * 独立模式下本插件实际实现的命令，按使用频率排：会话操作用得最多，状态与说明垫底。
 * 与 `standalone-command.ts` 的解析表一一对应（`test/unit/slash-panel.test.ts` 有契约测试）。
 * 图标按功能区分，只用飞书 Slash Command 文档里的键（见 docs/protocol 第 17 节）。
 */
export const SLASH_COMMANDS: readonly SlashCommandSpec[] = [
  { command: 'new', zh: '开一个新会话', en: 'Start a fresh session', icon: 'add-chat-ai_outlined' },
  { command: 'sessions', zh: '列出会话与序号', en: 'List sessions with numbers', icon: 'folder_outlined' },
  { command: 'switch', zh: '切换当前会话', en: 'Switch the current session', icon: 'ai-trans-switch_outlined' },
  { command: 'send', zh: '发到指定会话', en: 'Send to a session', icon: 'sent_outlined' },
  { command: 'queue', zh: '排队到目标会话', en: 'Queue to a session', icon: 'waiting_outlined' },
  { command: 'stop', zh: '中止正在跑的回合', en: 'Stop the running turn', icon: 'clear_outlined' },
  { command: 'models', zh: '列出可用模型', en: 'List available models', icon: 'database_outlined' },
  { command: 'model', zh: '查看或切换当前模型', en: 'Show or switch the current model', icon: 'robot_outlined' },
  { command: 'status', zh: '会话与运行状态', en: 'Session and runtime status', icon: 'diagnosis-ai_outlined' },
  { command: 'trace', zh: '上一条回答的模型与耗时', en: 'Last answer model and duration', icon: 'ai-reminder_outlined' },
  { command: 'help', zh: '命令说明', en: 'Show help', icon: 'explanation-ai_outlined' },
];

/**
 * 核心模式命令名的**静态快照**（`dsh-my-superagent` 的 `COMMANDS`，2026-12-03 核对）。
 *
 * 只用于「清理另一套清单」的集合，不用于创建：创建始终以 `bridge.commands()` 为准。
 * 核心以后新增命令不会自动进这里（其残留清不掉），删掉命令也不会自动移除（仍会被
 * 接管）；改核心命令表时同步维护这份快照。
 */
const CORE_COMMANDS: readonly string[] = [
  'help', 'pair', 'status', 'sessions', 'new', 'compact', 'send', 'trace',
  'stop', 'quiet', 'intents', 'weekly', 'daily',
];

/**
 * 旧桥 dsh-im 注册过、本插件不实现的指令名（2026-11-21 那批 31 条减去与本插件
 * 同名的 7 条）。留在面板里点了会当普通文本发给模型，所以同步时删掉。
 *
 * 只删名单里的名字：名单之外的条目（包括手动在飞书后台加的）不动；但**同名的**
 * 手工条目会被一起接管——这是名单方案的固有边界，README 已写明。
 */
const LEGACY: readonly string[] = [
  'menu', 'sessionlist', 'ws', 'watch', 'unwatch', 'watchlist', 'archived', 'history',
  'workspace', 'conv', 'session', 'reasoninglist', 'reasoning', 'presetlist', 'preset',
  'permissionlist', 'permission', 'steer', 'batch', 'cancel', 'version', 'repair',
  'compact', 'clear',
];

export interface SyncPanelOptions {
  app: LarkCredentials;
  /** 期望的面板（按显示顺序，高频在前）。 */
  commands: readonly SlashCommandSpec[];
  logger?: LarkLogger;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  /** 相邻两次创建之间的等待；飞书创建时间只到秒。 */
  intervalMs?: number;
  /** 相邻两次删除之间的等待；比创建短，删除不受秒级时间戳影响。 */
  deleteIntervalMs?: number;
  delay?: (ms: number) => Promise<void>;
}

export interface SyncPanelResult {
  /** 同步结束后面板是否已经是期望状态。 */
  ok: boolean;
  /** 这次是否真的写过平台（删或建）。 */
  changed: boolean;
  deleted: number;
  created: number;
  /** 失败摘要（已脱敏），只在日志与返回值里，不进飞书消息。 */
  error?: string;
}

/** 等待；定时器 unref，停机时不让一次面板同步拖住进程退出。 */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

/**
 * 把应用的面板对齐成 `commands`：删掉需要重建的条目与旧桥遗留，再按倒序重建。
 *
 * 幂等：已经对齐时只发一次 GET，不写平台。失败不会抛：返回 `ok:false` 与摘要，
 * 由调用方决定是否记日志；下次触发（启动、开关、模式切换）会重试。
 */
export async function syncSlashPanel(options: SyncPanelOptions): Promise<SyncPanelResult> {
  const result: SyncPanelResult = { ok: false, changed: false, deleted: 0, created: 0 };
  const logger = options.logger ?? {};
  const intervalMs = options.intervalMs ?? 1_100;
  const deleteIntervalMs = options.deleteIntervalMs ?? 300;
  const wait = options.delay ?? sleep;
  const appIdTail = options.app.appId.length > 6 ? options.app.appId.slice(-6) : options.app.appId;
  const redact = (text: string): string => redactAppId(text, options.app.appId, appIdTail);

  const client = new SlashCommandsClient({
    app: options.app,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.delay === undefined ? {} : { delay: options.delay }),
    appIdTail,
  });

  let current: RemoteSlashCommand[];
  try {
    current = await client.list();
  } catch (error) {
    const text = redact(errorDetail(error));
    result.error = text;
    // 读不到多半是缺应用指令读权限；每次启动都会发生，用 debug 免得刷屏。
    logger.debug?.('指令面板：读取失败（可能缺少应用指令权限）', text);
    return result;
  }

  const wanted = options.commands;
  const wantedName = new Set(wanted.map((entry) => entry.command));
  // 名字同时出现在「期望清单」与其它名单时以期望清单为准：核心模式要保留核心自己的
  // `/compact`，独立模式要保留 `/models`。
  const legacyName = new Set(LEGACY.filter((name) => !wantedName.has(name)));
  // 「可管理集合」要覆盖两套模式与旧桥：否则从独立模式切到核心后，`/switch`、
  // `/queue`、`/models`、`/model` 会留在面板里（核心不认），反向也会留下核心专属
  // 命令。这里不依赖进程内记忆，重启后同样能清掉。
  const ownedName = new Set([
    ...wantedName,
    ...SLASH_COMMANDS.map((entry) => entry.command),
    ...CORE_COMMANDS,
    ...legacyName,
  ]);
  const managed = (item: RemoteSlashCommand): boolean => ownedName.has(item.command);

  /**
   * 是否必须重建。面板只有「按创建时间倒序」一种顺序，改顺序/改文案/清遗留都只能
   * 删掉重来，所以这里先判要不要动，再一次性删掉所有可管理的条目：
   * - 有旧桥遗留（点错会当普通文本发模型）；
   * - 同名重复（平台残留会让每次启动都重建）；
   * - 描述或图标与清单不符（文案改了同步不到）；
   * - 本插件条目的顺序与清单不符。
   */
  const managedItems = current.filter(managed);
  const firstSeen: string[] = [];
  let duplicate = false;
  let stale = false;
  for (const item of managedItems) {
    if (firstSeen.includes(item.command)) {
      duplicate = true;
      continue;
    }
    firstSeen.push(item.command);
    if (legacyName.has(item.command)) continue;
    const target = wanted.find((entry) => entry.command === item.command);
    if (target === undefined) continue;
    if (item.description !== '' && item.description !== target.zh) stale = true;
    if (item.icon !== '' && item.icon !== target.icon) stale = true;
  }
  const legacy = managedItems.some((item) => legacyName.has(item.command));
  const inOrder = firstSeen.every((name, index) => name === wanted[index]?.command)
    && firstSeen.length === wanted.length;
  if (!legacy && !duplicate && !stale && inOrder) {
    return { ...result, ok: true };
  }
  const removals = managedItems;

  const failures: string[] = [];

  for (const [index, item] of removals.entries()) {
    if (index > 0 && deleteIntervalMs > 0) await wait(deleteIntervalMs);
    try {
      const outcome = await client.remove(item.commandId);
      if (outcome === 'deleted') result.deleted += 1;
    } catch (error) {
      failures.push(`删除 /${item.command}：${redact(errorDetail(error))}`);
    }
  }

  // 面板新的在上：按目标顺序的倒序创建。已经存在同名的（删除失败/并发实例刚建）
  // 会在失败后重新 list 复核，避免把「已存在」当失败。
  for (const [index, spec] of [...wanted].reverse().entries()) {
    if (index > 0 && intervalMs > 0) await wait(intervalMs);
    try {
      await client.create(spec);
      result.created += 1;
    } catch (error) {
      const text = redact(errorDetail(error));
      if (await alreadyPresent(client, spec.command)) continue;
      failures.push(`创建 /${spec.command}：${text}`);
    }
  }

  result.changed = result.deleted + result.created > 0;
  if (failures.length > 0) {
    result.error = failures.join('；');
    logger.warn?.('指令面板：同步未完全成功，下次触发会重试', result.error);
    return result;
  }

  // 最后一次复核：并发的另一个实例可能刚删/建过，以平台现状为准。
  try {
    const final = await client.list();
    result.ok = matches(final, wanted, ownedName);
    if (!result.ok) {
      result.error = '复核后面板仍未对齐（可能有并发实例或平台拒绝）';
      logger.warn?.('指令面板：复核未对齐，下次触发会重试', result.error);
    }
  } catch (error) {
    const text = redact(errorDetail(error));
    result.error = text;
    logger.debug?.('指令面板：复核失败', text);
    return result;
  }
  if (result.ok && result.changed) {
    logger.info?.(`指令面板：已重建 ${wanted.length} 条（删除 ${result.deleted} 条）`);
  }
  return result;
}

/** 平台现状是否恰好是期望：本插件条目顺序、描述、图标都对，且没有另一套清单/遗留。 */
function matches(current: readonly RemoteSlashCommand[], wanted: readonly SlashCommandSpec[], owned: ReadonlySet<string>): boolean {
  if (current.some((item) => owned.has(item.command) && !wanted.some((entry) => entry.command === item.command))) {
    return false;
  }
  const ours = current.filter((item) => wanted.some((entry) => entry.command === item.command));
  if (ours.length !== wanted.length) return false;
  return ours.every((item, index) => {
    const target = wanted[index]!;
    if (item.command !== target.command) return false;
    if (item.description !== '' && item.description !== target.zh) return false;
    if (item.icon !== '' && item.icon !== target.icon) return false;
    return true;
  });
}

/** 创建失败后复核：同名条目已经存在就算这次成功（并发实例或上一次已建）。 */
async function alreadyPresent(client: SlashCommandsClient, command: string): Promise<boolean> {
  try {
    return (await client.list()).some((item) => item.command === command);
  } catch {
    return false;
  }
}
