/**
 * 飞书输入框的 `/` 指令面板。
 *
 * 平台事实（2026-12-02 用应用凭据调接口核对）：
 * - 面板按**应用**存服务端，接口是 `application/v7/app_slash_commands`；
 * - 列表按创建时间倒序返回（新的在上），没有排序字段，改顺序只能删掉再按相反
 *   顺序重建；创建时间精确到秒，所以相邻两条之间要留间隔，否则会并列。
 * 文档：https://open.feishu.cn/document/mcp_open_tools/agent-best-practices/agent-supports-slash-commands
 *
 * 面板只影响输入框里能点什么；手打命令与面板无关。同步是尽力而为的：权限缺、
 * 网络失败都只记日志，不影响消息收发。
 */

import { baseUrlOf } from './lark/api.ts';
import type { LarkLogger } from './lark/connection.ts';
import type { LarkCredentials } from './lark/types.ts';

/** 面板里的一条指令；数组顺序就是面板顺序（高频在前）。 */
export interface SlashCommandSpec {
  command: string;
  /** 中文描述（飞书默认展示）。 */
  zh: string;
  /** 英文描述。 */
  en: string;
  /** 飞书文档里的图标键。 */
  icon: string;
}

/**
 * 本插件实际实现的命令，按使用频率排：会话操作用得最多，状态与说明垫底。
 * 这里多一条、少一条都会和 `standalone-command.ts` 的解析表对不上，改的时候两边一起改。
 */
export const SLASH_COMMANDS: readonly SlashCommandSpec[] = [
  { command: 'new', zh: '开一个新会话', en: 'Start a fresh session', icon: 'chat-ai_outlined' },
  { command: 'sessions', zh: '列出会话与序号', en: 'List sessions with numbers', icon: 'chat-ai_outlined' },
  { command: 'switch', zh: '切换当前会话', en: 'Switch the current session', icon: 'folder_outlined' },
  { command: 'send', zh: '发到指定会话', en: 'Send to a session', icon: 'promptword_outlined' },
  { command: 'queue', zh: '排队到目标会话', en: 'Queue to a session', icon: 'promptword_outlined' },
  { command: 'stop', zh: '中止正在跑的回合', en: 'Stop the running turn', icon: 'clear_outlined' },
  { command: 'models', zh: '列出可用模型', en: 'List available models', icon: 'ai-functions_outlined' },
  { command: 'model', zh: '查看或切换当前模型', en: 'Show or switch the current model', icon: 'ai-functions_outlined' },
  { command: 'status', zh: '连接与会话状态', en: 'Connection and session status', icon: 'ai-functions_outlined' },
  { command: 'trace', zh: '上一条回答的模型与耗时', en: 'Last answer model and duration', icon: 'ai-functions_outlined' },
  { command: 'help', zh: '命令说明', en: 'Show help', icon: 'promptword_outlined' },
];

/**
 * 旧桥 dsh-im 注册过、本插件不实现的指令名（2026-11-21 那批 31 条减去重叠的）。
 *
 * 留在面板里点了会当普通文本发给模型，所以同步时删掉。只删这份名单里的，手工在
 * 飞书后台加的条目不动；与本插件同名的条目由重建流程自己处理。
 */
const LEGACY: readonly string[] = [
  'menu', 'sessionlist', 'ws', 'watch', 'unwatch', 'watchlist', 'archived', 'history',
  'workspace', 'conv', 'session', 'model', 'reasoninglist', 'reasoning', 'presetlist',
  'preset', 'permissionlist', 'permission', 'steer', 'batch', 'cancel', 'version',
  'repair', 'compact', 'clear',
].filter((name) => !SLASH_COMMANDS.some((entry) => entry.command === name));

export interface SlashPanelOptions {
  app: LarkCredentials;
  logger?: LarkLogger;
  /** 测试注入；默认全局 fetch。 */
  fetch?: typeof globalThis.fetch;
  /** 单次请求超时（毫秒）。 */
  timeoutMs?: number;
  /** 相邻两条创建之间的等待；飞书创建时间只到秒，太短会并列。 */
  intervalMs?: number;
  /** 测试注入的等待；默认真实定时器。 */
  delay?: (ms: number) => Promise<void>;
}

export interface SlashPanelResult {
  ok: boolean;
  /** 是否真的写了平台（false 表示已对齐，没有调用）。 */
  changed: boolean;
  deleted: number;
  created: number;
  error?: string;
}

interface RemoteCommand {
  command?: unknown;
  command_id?: unknown;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 把应用的面板对齐成 {@link SLASH_COMMANDS}：删掉本插件要重建的条目与旧桥遗留，
 * 再按相反顺序重建（最后创建的排最上）。
 */
export async function syncSlashPanel(options: SlashPanelOptions): Promise<SlashPanelResult> {
  const result: SlashPanelResult = { ok: false, changed: false, deleted: 0, created: 0 };
  const doFetch = options.fetch ?? globalThis.fetch;
  const base = baseUrlOf(options.app.domain);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const intervalMs = options.intervalMs ?? 1_100;
  const wait = options.delay ?? sleep;
  const endpoint = `${base}/open-apis/application/v7/app_slash_commands`;

  let token: string;
  try {
    token = await tenantToken(options.app, doFetch, timeoutMs);
  } catch (error) {
    result.error = errorText(error);
    options.logger?.debug?.('指令面板：换取访问凭证失败', result.error);
    return result;
  }

  let current: string[];
  let ids: Map<string, string>;
  try {
    ({ current, ids } = await listCommands(endpoint, token, doFetch, timeoutMs));
  } catch (error) {
    result.error = errorText(error);
    options.logger?.debug?.('指令面板：读取失败（可能缺少应用指令权限）', result.error);
    return result;
  }

  const wanted = SLASH_COMMANDS.map((entry) => entry.command);
  const ours = new Set(wanted);
  const legacy = new Set(LEGACY);
  const managed = current.filter((name) => ours.has(name) || legacy.has(name));
  const currentOurs = current.filter((name) => ours.has(name));
  const inOrder = currentOurs.length === wanted.length && currentOurs.every((name, index) => name === wanted[index]);
  const hasLegacy = current.some((name) => legacy.has(name));
  if (inOrder && !hasLegacy) {
    return { ...result, ok: true };
  }

  try {
    for (const name of managed) {
      const id = ids.get(name);
      if (id === undefined) continue;
      await call(endpoint, token, doFetch, timeoutMs, 'DELETE', `/${encodeURIComponent(id)}`);
      result.deleted += 1;
    }
    // 面板新的在上：按目标顺序的倒序创建。
    for (const spec of [...SLASH_COMMANDS].reverse()) {
      await call(endpoint, token, doFetch, timeoutMs, 'POST', '', bodyOf(spec));
      result.created += 1;
      await wait(intervalMs);
    }
  } catch (error) {
    result.error = errorText(error);
    options.logger?.warn?.('指令面板：同步失败（已改动的条目保持删除后的样子，下次启动重试）', result.error);
    return result;
  }

  result.ok = true;
  result.changed = true;
  if (result.deleted > 0 || result.created > 0) {
    options.logger?.info?.(`指令面板：已重建 ${result.created} 条（删除 ${result.deleted} 条）`);
  }
  return result;
}

function bodyOf(spec: SlashCommandSpec): Record<string, unknown> {
  return {
    command: spec.command,
    description: {
      default_value: spec.zh,
      i18n: { zh_cn: spec.zh, en_us: spec.en },
    },
    icon: { icon_key: spec.icon },
  };
}

async function tenantToken(app: LarkCredentials, doFetch: typeof globalThis.fetch, timeoutMs: number): Promise<string> {
  const response = await doFetch(`${baseUrlOf(app.domain)}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: app.appId, app_secret: app.appSecret }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = (await response.json()) as { code?: number; msg?: string; tenant_access_token?: string; access_token?: string };
  if (typeof body.code === 'number' && body.code !== 0) throw new Error(`换取访问凭证失败：${body.code} ${body.msg ?? ''}`.trim());
  const token = body.tenant_access_token ?? body.access_token ?? '';
  if (token === '') throw new Error('换取访问凭证失败：响应里没有凭证');
  return token;
}

async function listCommands(
  endpoint: string,
  token: string,
  doFetch: typeof globalThis.fetch,
  timeoutMs: number,
): Promise<{ current: string[]; ids: Map<string, string> }> {
  const body = await call(endpoint, token, doFetch, timeoutMs, 'GET', '') as {
    data?: { items?: RemoteCommand[] };
  };
  const items = body.data?.items ?? [];
  const current: string[] = [];
  const ids = new Map<string, string>();
  for (const item of items) {
    const name = typeof item.command === 'string' ? item.command : '';
    const id = typeof item.command_id === 'string' ? item.command_id : '';
    if (name === '' || id === '') continue;
    current.push(name);
    ids.set(name, id);
  }
  return { current, ids };
}

async function call(
  endpoint: string,
  token: string,
  doFetch: typeof globalThis.fetch,
  timeoutMs: number,
  method: 'GET' | 'POST' | 'DELETE',
  suffix: string,
  body?: Record<string, unknown>,
): Promise<unknown> {
  const response = await doFetch(`${endpoint}${suffix}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json; charset=utf-8',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const payload = (await response.json()) as { code?: number; msg?: string };
  if (typeof payload.code === 'number' && payload.code !== 0) {
    throw new Error(`${method} ${endpoint}${suffix} 失败：${payload.code} ${payload.msg ?? ''}`.trim());
  }
  return payload;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
