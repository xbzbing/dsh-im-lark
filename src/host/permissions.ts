/**
 * 机器人权限：读取应用已开通的 scope，并据此决定注册哪些模型工具。
 *
 * 权限来源是 `application/v6/applications/me` 的 `data.app.scopes`。应用需要有
 * `application:application:self_manage`（或 `admin:app.info:readonly`）才能读；
 * 读不到时**退回全量工具**，让已有的消息/文档能力不会因为一次权限查询失败而消失，
 * 面板同时把失败原因显示出来。
 *
 * 权限读取成功但列表为空时按「没有权限」处理，不退回全量：那说明应用确实没有
 * 开通任何 scope，继续注册工具只会让模型反复撞 403。
 */

import type { LarkAppScope, LarkAppInfoApi } from './lark/app-info.ts';
import { LarkFailure } from './lark/errors.ts';

export const AGENT_TOOL_NAMES = [
  'lark_send_message',
  'lark_send_image',
  'lark_send_file',
  'lark_send_group_message',
  'lark_recall_message',
  'lark_chat_members',
  'lark_doc_read',
  'lark_doc_download_image',
  'lark_doc_create',
  'lark_doc_append',
  'lark_doc_update',
  'lark_doc_delete',
] as const;

export type AgentToolName = (typeof AGENT_TOOL_NAMES)[number];

/** 面板只展示这两类权限；工具判定仍看应用返回的完整 scope 列表。 */
export type PermissionCategory = 'chat' | 'doc';

export interface PermissionScope extends LarkAppScope {
  category: PermissionCategory;
}

const DOC_SCOPE_PREFIXES = ['docx:', 'docs:', 'drive:', 'wiki:', 'space:'] as const;

/** scope → 面板分类；不属于聊天/文档的返回 null。 */
export function permissionCategoryOf(scope: string): PermissionCategory | null {
  if (scope.startsWith('im:')) return 'chat';
  if (DOC_SCOPE_PREFIXES.some((prefix) => scope.startsWith(prefix))) return 'doc';
  return null;
}

/** 过滤出聊天与云文档相关 scope，并按分类、scope 名稳定排序。 */
export function relevantPermissionScopes(scopes: readonly LarkAppScope[]): PermissionScope[] {
  return scopes
    .flatMap((item) => {
      const category = permissionCategoryOf(item.scope);
      return category === null ? [] : [{ ...item, category }];
    })
    .sort((left, right) => {
      if (left.category !== right.category) return left.category === 'chat' ? -1 : 1;
      return left.scope.localeCompare(right.scope);
    });
}

/**
 * 每个工具需要的 scope。外层数组是「与」，内层数组是「或」：
 * `[['a', 'b'], ['c']]` 表示 a/b 任一 + c。
 */
const TOOL_SCOPES: Readonly<Record<AgentToolName, readonly (readonly string[])[]>> = Object.freeze({
  // 正文内嵌本地图片还要 `im:resource`（走 `/im/v1/images` 上传），但那条只在调用期
  // 才需要：写进「与」会让只有发送权限的应用连纯文字都发不了（ADR-0012、ADR-0013）。
  // 缺 scope 时由调用期报错，图片在发送前上传，属 fail-closed。
  lark_send_message: [['im:message:send_as_bot']],
  lark_send_image: [['im:message:send_as_bot'], ['im:resource']],
  lark_send_file: [['im:message:send_as_bot'], ['im:resource']],
  // 群发必须同时能读群与成员：发送前的「主人在群、@ 对象是群成员」校验
  // 是安全边界，不能因为缺群读权限就跳过（ADR-0012 补充）。
  lark_send_group_message: [
    ['im:message:send_as_bot'],
    ['im:chat:readonly', 'im:chat', 'im:chat.members:read', 'im:chat.group_info:readonly'],
  ],
  // 群成员接口本身只需要群读权限；不要求发送权限，查成员与发送是两件事。
  lark_chat_members: [['im:chat:readonly', 'im:chat', 'im:chat.members:read', 'im:chat.group_info:readonly']],
  // 撤回接口官方写明「开启任一权限即可」：im:message / im:message:recall /
  // im:message:send_as_bot（docs/protocol/00 §3）。真机仅 send_as_bot 的表现待验证。
  lark_recall_message: [['im:message', 'im:message:recall', 'im:message:send_as_bot']],
  // wiki scope 只在解析 `/wiki/` 链接时用得到，而注册期不知道模型会传什么链接：
  // 把它写进「与」会让只有 docx 读权限的应用永远注册不到这个工具（ADR-0013）。
  // 缺 wiki scope 时由调用期的错误文案提示。
  lark_doc_read: [['docx:document:readonly', 'docx:document']],
  // 下载图片要先读块拿素材 token（docx 读），再调 drive 素材下载（任一即可）。
  // 下载 scope 不写进 lark_doc_read 的判定：只有读权限时读工具照常可用，
  // 只是不注册下载工具（ADR-0013）。
  lark_doc_download_image: [
    ['docx:document:readonly', 'docx:document'],
    ['docs:document.media:download', 'docs:doc', 'docs:doc:readonly', 'drive:drive', 'drive:drive:readonly'],
  ],
  lark_doc_create: [['docx:document', 'docx:document:create'], ['docx:document.block:convert']],
  lark_doc_append: [['docx:document:write_only', 'docx:document'], ['docx:document.block:convert']],
  lark_doc_update: [['docx:document:write_only', 'docx:document']],
  lark_doc_delete: [['drive:drive', 'space:document:delete']],
});

/**
 * 只保留应用身份能用的 scope。
 *
 * 本插件全程 `tenant_access_token`；`token_types` 只含 `user` 的 scope 出现在列表里
 * 也调不通，算进「已授权」会让工具一调就 403。字段缺失时按未知处理、不拦。
 */
export function tenantUsableScopes(scopes: readonly LarkAppScope[]): LarkAppScope[] {
  return scopes.filter((item) => {
    const types = item.tokenTypes;
    if (types === undefined || types.length === 0) return true;
    return types.includes('tenant');
  });
}

/** 当前 scope 集合能支撑的工具；保持固定顺序，面板与注册表都稳定。 */
export function allowedTools(scopes: Iterable<string>): AgentToolName[] {
  const granted = new Set(scopes);
  return AGENT_TOOL_NAMES.filter((tool) =>
    TOOL_SCOPES[tool].every((group) => group.some((scope) => granted.has(scope))),
  );
}

export interface PermissionState {
  /** 只含聊天与云文档相关 scope；面板直接展示这一份。 */
  scopes: PermissionScope[];
  /** 当前应注册的工具；读取失败时是全量兜底。 */
  tools: AgentToolName[];
  /** 成功读取的时间；null 表示还没读到。 */
  checkedAt: number | null;
  /** 读取失败的可读原因；成功后清空。 */
  error?: string;
}

export const INITIAL_PERMISSION_STATE: PermissionState = Object.freeze({
  scopes: [],
  tools: [...AGENT_TOOL_NAMES],
  checkedAt: null,
});

/**
 * 接入开关由关变开时是否要补读权限。
 *
 * 纯设置变化不会触发连接重建（`onChange`），而权限只在建 stack 时读过一次，
 * 不补读就会一直停在「未读取、工具全量兜底」。
 */
export function shouldRefreshPermissions(previous: boolean | null, next: boolean): boolean {
  return previous === false && next;
}

/** 平台错误 → 面板文案；不把 App ID / Secret / 堆栈带出去。 */
export function describePermissionError(error: unknown): string {
  if (error instanceof LarkFailure) {
    if (error.code !== undefined && [210503, 210504, 210505, 210506, 210508].includes(error.code)) {
      return '应用没有读取自身信息的权限：需要 application:application:self_manage，并在开发者后台发布版本';
    }
    if (error.code !== undefined && [99991672, 99991679].includes(error.code)) {
      return '应用缺少 application:application:self_manage，或版本尚未发布';
    }
    if (error.kind === 'network') return '网络错误，稍后重试';
    if (error.kind === 'rate-limited') return '接口触发频控，稍后重试';
    return error.message === '' ? '读取权限失败' : error.message;
  }
  return '读取权限失败';
}

/**
 * 权限缓存：绑定应用后刷新一次，面板读快照，工具注册订阅变化。
 *
 * 刷新带代次：换应用或连续刷新时，旧请求的结果不会覆盖新状态。
 */
export class PermissionRegistry {
  #state: PermissionState = INITIAL_PERMISSION_STATE;
  #listeners = new Set<(state: PermissionState) => void>();
  #appId: string | null = null;
  #generation = 0;
  readonly #onListenerError: ((error: unknown) => void) | undefined;

  constructor(onListenerError?: (error: unknown) => void) {
    this.#onListenerError = onListenerError;
  }

  get current(): PermissionState {
    return this.#state;
  }

  subscribe(listener: (state: PermissionState) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** 解绑或换应用：回到「未读取」并重新用全量工具兜底。 */
  reset(appId: string | null = null): void {
    this.#appId = appId;
    this.#generation += 1;
    this.#set(INITIAL_PERMISSION_STATE);
  }

  async refresh(api: LarkAppInfoApi, appId: string): Promise<PermissionState> {
    if (this.#appId !== appId) {
      this.#appId = appId;
      this.#generation += 1;
      this.#set(INITIAL_PERMISSION_STATE);
    }
    const generation = ++this.#generation;
    const previous = this.#state;
    try {
      const result = await api.getScopes();
      if (generation !== this.#generation) return this.#state;
      if (result.appId !== undefined && result.appId !== appId) {
        throw new LarkFailure({ kind: 'other', message: '应用信息与当前绑定不一致' });
      }
      // 工具判定与面板都只看应用身份能用的部分。
      const usable = tenantUsableScopes(result.scopes);
      const scopes = relevantPermissionScopes(usable);
      const next: PermissionState = {
        scopes,
        tools: allowedTools(usable.map((item) => item.scope)),
        checkedAt: Date.now(),
      };
      this.#set(next);
      return next;
    } catch (error) {
      if (generation !== this.#generation) return this.#state;
      const next: PermissionState = {
        // 一次刷新失败不清掉上一次成功列表：面板继续展示旧快照并标错误，
        // 工具仍退回全量，避免网络抖动让「已有权限」突然消失。
        scopes: previous.scopes,
        tools: [...AGENT_TOOL_NAMES],
        checkedAt: previous.checkedAt,
        error: describePermissionError(error),
      };
      this.#set(next);
      return next;
    }
  }

  #set(next: PermissionState): void {
    this.#state = next;
    for (const listener of [...this.#listeners]) {
      try {
        listener(next);
      } catch (error) {
        // 监听器负责注册工具；单个监听器失败不能把权限读取本身判成失败。
        this.#onListenerError?.(error);
      }
    }
  }
}

export interface PermissionTarget {
  appInfo: LarkAppInfoApi;
  appId: string;
}

/**
 * 权限读取的并发去重。
 *
 * 启用开关与连接建立都会触发一次读取；共用同一份在途请求，避免把
 * `application/v6/applications/me` 打成并发高峰。目标随时可空（未绑凭据/已拆除）。
 */
export class PermissionRefresher {
  readonly #registry: PermissionRegistry;
  readonly #target: () => PermissionTarget | null;
  #pending: Promise<void> | null = null;

  constructor(registry: PermissionRegistry, target: () => PermissionTarget | null) {
    this.#registry = registry;
    this.#target = target;
  }

  run(): Promise<void> {
    if (this.#pending !== null) return this.#pending;
    const target = this.#target();
    if (target === null) return Promise.resolve();
    const task = (async () => {
      try {
        await this.#registry.refresh(target.appInfo, target.appId);
      } finally {
        this.#pending = null;
      }
    })();
    this.#pending = task;
    return task;
  }
}
