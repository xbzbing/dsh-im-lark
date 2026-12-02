/**
 * 飞书「应用级指令」平台适配：`/open-apis/application/v7/app_slash_commands`。
 *
 * 这几条平台事实决定了下面为什么这么写（2026-12-02 用真实应用核对）：
 * - 列表按创建时间**倒序**返回（新的在上），没有排序字段，改顺序只能删掉重建；
 * - 创建时间只到**秒**，所以相邻两条创建要留间隔，否则并列后顺序不稳；
 * - 一次返回全部条目，没有分页参数；
 * - 同一应用最多 100 条。
 * 文档：https://open.feishu.cn/document/mcp_open_tools/agent-best-practices/agent-supports-slash-commands
 *
 * HTTP 层与飞书信封分开判：网关 401/403 返回的是 `{"message":...}`，没有 `code`，
 * 不判就会把「一条都没建成」当成功（评审发现的缺陷，见 `call()`）。
 */

import { baseUrlOf, fetchTenantAccessToken } from './api.ts';

const ENDPOINT = '/open-apis/application/v7/app_slash_commands';

/** 面板里的一条指令；`description` 的值与 `icon` 都会参与「是否已对齐」的比较。 */
export interface RemoteSlashCommand {
  command: string;
  commandId: string;
  /** 默认描述（中文），平台没给时为空串。 */
  description: string;
  /** 图标键，平台没给时为空串。 */
  icon: string;
}

/** 建一条指令时提交的内容。 */
export interface SlashCommandSpec {
  command: string;
  zh: string;
  en: string;
  icon: string;
}

/** 平台返回的错误；`code` 是飞书业务码，`status` 是 HTTP 状态。 */
export class SlashCommandError extends Error {
  readonly code: number | undefined;
  readonly status: number | undefined;

  constructor(message: string, options: { code?: number; status?: number } = {}) {
    super(message);
    this.name = 'SlashCommandError';
    this.code = options.code;
    this.status = options.status;
  }
}

export interface SlashClientOptions {
  app: { appId: string; appSecret: string; domain: 'feishu' | 'lark' };
  fetch?: typeof globalThis.fetch;
  /** 单次请求超时（毫秒），默认 10 秒。 */
  timeoutMs?: number;
  /** 日志里把完整 App ID 换成尾号（AGENTS：只允许尾号六位）。 */
  appIdTail?: string;
  /** 退避等待；测试注入零等待。 */
  delay?: (ms: number) => Promise<void>;
}

/** 一个应用的面板客户端：一次同步内复用同一个访问凭证。 */
export class SlashCommandsClient {
  readonly #options: SlashClientOptions;
  readonly #doFetch: typeof globalThis.fetch;
  readonly #timeoutMs: number;
  #token: string | null = null;

  constructor(options: SlashClientOptions) {
    this.#options = options;
    this.#doFetch = options.fetch ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
  }

  /** 读取应用当前注册的全部指令（平台顺序：新的在前）。 */
  async list(): Promise<RemoteSlashCommand[]> {
    const body = await this.#call('GET', '', undefined);
    const data = asRecord(asRecord(body)?.data);
    if (data === null) throw new SlashCommandError('指令接口响应缺少 data');
    const items = data.items;
    // 空面板是 `[]`；`items` 缺失说明响应形状变了，不能当空面板去盲建。
    if (items === undefined) throw new SlashCommandError('指令接口响应缺少 data.items');
    if (!Array.isArray(items)) throw new SlashCommandError('指令接口响应的 data.items 不是数组');
    const result: RemoteSlashCommand[] = [];
    for (const item of items) {
      const entry = asRecord(item);
      const command = textOf(entry?.command);
      const commandId = textOf(entry?.command_id);
      if (command === '' || commandId === '') continue;
      const description = asRecord(entry?.description);
      const icon = asRecord(entry?.icon);
      result.push({
        command,
        commandId,
        description: textOf(description?.default_value),
        icon: textOf(icon?.icon_key),
      });
    }
    return result;
  }

  /** 注册一条指令；已存在时由调用方用 `list` 复核，不在这一层猜错误码。 */
  async create(spec: SlashCommandSpec): Promise<void> {
    await this.#call('POST', '', {
      command: spec.command,
      description: {
        default_value: spec.zh,
        i18n: { zh_cn: spec.zh, en_us: spec.en },
      },
      // 飞书官方示例把 icon 放在 description 里，但那是文档错误；实测在顶层生效。
      icon: { icon_key: spec.icon },
    });
  }

  /**
   * 删除一条指令。
   * @returns `deleted` 表示确实删掉；`missing` 表示平台已无此条（并发/上次已删）。
   * @throws {SlashCommandError} 其它失败。
   */
  async remove(commandId: string): Promise<'deleted' | 'missing'> {
    // id 来自平台，但它是拼进 URL 路径的：只挡路径分隔符与空段，不猜平台 id 的字符集。
    if (commandId === '' || commandId === '.' || /[/\\?#\s]/u.test(commandId) || commandId.includes('..')) {
      throw new SlashCommandError('指令 id 形状不认识，跳过删除');
    }
    try {
      await this.#call('DELETE', `/${encodeURIComponent(commandId)}`, undefined);
      return 'deleted';
    } catch (error) {
      if (error instanceof SlashCommandError) {
        if (error.status === 404) return 'missing';
        // 平台对「已经不存在」可能回业务码而不是 404；文案容错（未验证具体码值）。
        if (/not\s*exist|不存在|已删除/iu.test(error.message)) return 'missing';
      }
      throw error;
    }
  }

  async #call(method: 'GET' | 'POST' | 'DELETE', suffix: string, body: object | undefined): Promise<unknown> {
    try {
      return await this.#request(method, suffix, body);
    } catch (error) {
      // 429/5xx/网络抖动退避后重试一次：删除与创建都幂等，编排层还会复核。
      const status = error instanceof SlashCommandError ? error.status : undefined;
      if (status === undefined || status === 429 || status >= 500) {
        await (this.#options.delay ?? sleep)(1_000);
        return this.#request(method, suffix, body);
      }
      throw error;
    }
  }

  async #request(method: 'GET' | 'POST' | 'DELETE', suffix: string, body: object | undefined): Promise<unknown> {
    const token = await this.#accessToken();
    let response: Response;
    try {
      response = await this.#doFetch(`${baseUrlOf(this.#options.app.domain)}${ENDPOINT}${suffix}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json; charset=utf-8',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      throw new SlashCommandError(`请求指令接口失败（${method}）：${errorText(error)}`);
    }

    const status = response.status;
    if (method === 'DELETE' && status === 404) {
      throw new SlashCommandError('指令不存在', { status });
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new SlashCommandError(`指令接口返回的不是 JSON（HTTP ${status}）`, { status });
    }
    const envelope = asRecord(payload);
    const code = typeof envelope?.code === 'number' ? envelope.code : undefined;
    const reason = this.#redact(textOf(envelope?.msg));
    if (!response.ok) {
      throw new SlashCommandError(
        `指令接口失败（${method}，HTTP ${status}${code === undefined ? '' : `，业务码 ${code}`}${reason === '' ? '' : `：${reason}`}）`,
        { status, ...(code === undefined ? {} : { code }) },
      );
    }
    // 2xx 但没有业务码：网关改写了响应，不能当成功。
    if (code === undefined) {
      throw new SlashCommandError(`指令接口响应缺少业务码（HTTP ${status}）`, { status });
    }
    if (code !== 0) {
      throw new SlashCommandError(
        `指令接口拒绝（${method}，业务码 ${code}${reason === '' ? '' : `：${reason}`}）`,
        { code, status },
      );
    }
    return payload;
  }

  /** 错误文案里把完整 App ID 换成尾号：平台回显也不让它进日志。 */
  #redact(text: string): string {
    return redactAppId(text, this.#options.app.appId, this.#options.appIdTail);
  }

  async #accessToken(): Promise<string> {
    if (this.#token !== null) return this.#token;
    const token = await fetchTenantAccessToken(this.#options.app, {
      ...(this.#options.fetch === undefined ? {} : { fetch: this.#options.fetch }),
      timeoutMs: this.#timeoutMs,
    });
    this.#token = token;
    return token;
  }
}

/** 日志前抹掉完整 App ID：平台文案里若回显，也只留尾号。 */
export function redactAppId(text: string, appId: string, tail?: string): string {
  if (appId === '') return text;
  const replacement = tail === undefined || tail === '' ? '…' : `…${tail}`;
  return text.split(appId).join(replacement);
}

function asRecord(value: unknown): Record<string, any> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : null;
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 重试退避；unref 不阻止进程退出。 */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
