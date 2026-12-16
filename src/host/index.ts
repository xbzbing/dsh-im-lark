/**
 * Cordis 插件入口：只装配与接线。
 *
 * - 凭据在 `state/credentials.ts`，设置与静态配置在 `config.ts`；
 * - 长连接在 `lark/connection.ts`，OpenAPI 在 `lark/api.ts`（SDK 实现只在 `lark/sdk.ts`）；
 * - 运行期编排在 `runtime.ts`，一次连接的整套对象在 `stack.ts`。
 *
 * `mySuperagent` 不写进顶层 `inject`：缺它的组合里插件仍应照常加载（只能走独立
 * 模式）。所以这里 `inject` 为空，可选服务用 `injectOptional` 接。
 *
 * 注册顺序是硬约束：桥的 `account` 只有拿到凭据才知道，所以**先有连接上下文、
 * 再向核心注册**；核心晚于插件上线时，在注入回调里补注册。
 */

import { LocalConfigStore, normalizePluginConfig } from './config.ts';
import type { ToolRegistryLike } from './agent-tools.ts';
import { startAgentToolSync } from './agent-tool-sync.ts';
import type { PluginConfig } from './config.ts';
import { injectOptional, resolveLogger } from './host-context.ts';
import type { PluginContext } from './host-context.ts';
import { LarkConnection } from './lark/connection.ts';
import { registerLarkCommand } from './command.ts';
import { registerPanelRpc } from './panel-host.ts';
import { registerApp, sdkFactories } from './lark/sdk.ts';
import { AppRegistration } from './registration.ts';
import type { LarkCredentials } from './lark/types.ts';
import type { BridgeHealth, MySuperagentService } from './protocol.ts';
import { LarkRuntime } from './runtime.ts';
import type { RuntimeStatus } from './runtime.ts';
import { createLarkStack } from './stack.ts';
import { BotIdentity } from './bot-identity.ts';
import { SlashPanelRunner, corePanelCommands } from './panel-runner.ts';
import { CoreRouting } from './routing.ts';
import { SLASH_COMMANDS } from './slash-panel.ts';
import type { ModelCatalog } from './standalone-models.ts';
import type { LarkStack } from './stack.ts';
import { PermissionRefresher, PermissionRegistry, shouldRefreshPermissions } from './permissions.ts';
import { CredentialStore } from './state/credentials.ts';
import { DirectBindingStore, OwnerStore } from './state/direct.ts';
import { DocumentStore } from './state/docs.ts';
import { SentMessageStore } from './state/sent.ts';
import { ListingStore } from './state/listing.ts';
import type { StandaloneController } from './standalone.ts';
import { ensurePrivateDir } from './state/files.ts';
import { resolveDefaultWorkspace } from './state/paths.ts';
import { LongTaskNotifier } from './long-tasks.ts';
import { ReminderCenter } from './reminders.ts';
import type { QuestionNext, QuestionRequest } from './questions.ts';
import type { ApprovalNext } from './approvals.ts';
import type { ApprovalRequest } from './reminder-text.ts';
import { Workspaces } from './workspaces.ts';
import { sessionDirectoryOf } from './workspaces.ts';
import type { SessionWorkingDirectoryLike, WorkspaceRegistry } from './workspaces.ts';

export type { PluginConfig, PluginContext };
export type { RuntimeStatus };
export { normalizePluginConfig } from './config.ts';
export { LarkRuntime } from './runtime.ts';

export const name = 'dsh-im-lark';

/** 没有硬依赖：核心、面板连接服务都按需接入。 */
export const inject: string[] = [];

/**
 * 插件入口。
 *
 * **不得返回普通对象。** Cordis 会把 `apply` 的返回值当作 effect 注册：返回一个
 * 普通对象会抛 `Invalid effect`，整个 fiber 直接 failed。异步初始化放在清理函数
 * 登记之后；运行期的启停一律交给 `ctx.effect` 注册的清理函数。
 */
export async function apply(ctx: PluginContext, config: PluginConfig | unknown = {}): Promise<void> {
  const logger = resolveLogger(ctx.logger, name);
  const normalized = normalizePluginConfig(config);

  const credentials = new CredentialStore({ dataDir: normalized.dataDir, logger });
  const settings = new LocalConfigStore({ dataDir: normalized.dataDir, config: normalized, logger });
  const bindings = new DirectBindingStore({ dataDir: normalized.dataDir, logger });
  const owners = new OwnerStore({ dataDir: normalized.dataDir, logger });
  const documents = new DocumentStore({ dataDir: normalized.dataDir, logger });
  const listing = new ListingStore({ dataDir: normalized.dataDir, logger });
  // 已发消息登记表：撤回只动这里登记过的消息（与 documents.json 同一条边界）。
  const sentMessages = new SentMessageStore({ dataDir: normalized.dataDir, logger });
  // 默认工作区目录与状态目录分开：会话的 cwd 不该能读到 App Secret。
  const workspaces = new Workspaces({ dir: resolveDefaultWorkspace(), logger });

  /** 当前连接的整套对象；凭据变化时整套重建。 */
  let stack: LarkStack | null = null;
  /** 应用权限缓存：面板展示与工具注册共用。 */
  const permissions = new PermissionRegistry((error) => {
    logger.error?.('权限监听器失败', error instanceof Error ? error.message : String(error));
  });
  const permissionRefresh = new PermissionRefresher(permissions, () =>
    stack === null ? null : { appInfo: stack.appInfo, appId: stack.app.appId },
  );
  let service: MySuperagentService | undefined;
  let controller: StandaloneController | null = null;
  /** 宿主模型目录：`/models` 与 `/model` 用；宿主没有 `llm` 服务时为 null。 */
  let llmCatalog: ModelCatalog | null = null;
  /** 宿主工作目录服务：取会话当前目录，宿主移动过工作区时也以它为准。 */
  let sessionWorkingDirectory: SessionWorkingDirectoryLike | null = null;
  /** 机器人自己的 open_id：@ 提及要靠它区分「@机器人」与「@别人」。 */
  const botIdentity = new BotIdentity();
  /** 上一次「接入飞书」开关；null = 还没收到设置（load 前读 current 会抛错）。 */
  let lastEnabled: boolean | null = null;
  /** 上一次「接入超级助理」开关：模式切换要重排指令面板。 */
  let lastSuperagent: boolean | null = null;

  /** 当前是否应该把消息交给核心（面板开关开 + 服务在）。 */
  const coreEnabled = (): boolean => service !== undefined && settings.current.superagent;

  /**
   * 输入框 `/` 面板：清单随模式变。核心模式读核心的命令表（桥契约），拿不到就不
   * 接管；独立模式用本插件自己的命令表。同步由 runner 去重、单飞、失败可重试。
   */
  const panel = new SlashPanelRunner({
    logger,
    commands: () => {
      if (!coreEnabled()) return SLASH_COMMANDS;
      return corePanelCommands(routing.handle?.commands?.() ?? []);
    },
  });

  const teardown = (): void => {
    routing.dispose();
    panel.setApp(null);
    // 连接要重建：在等的提醒先交回 Web，别让主人对着一条不会再被接收的提醒作答。
    reminders.cancelAll('飞书连接已重建');
    longTasks.clear();
    runtime.setSink(undefined);
    stack?.dispose();
    stack = null;
    permissions.reset();
  };

  /** 两种模式互斥：开关开着且核心服务在场才把消息交给核心，否则走独立模式。 */
  const routing = new CoreRouting({
    coreEnabled,
    service: () => service,
    stack: () => stack,
    logger,
    cancelReminders: (reason) => reminders.cancelAll(reason),
    onChanged: () => panel.schedule(),
  });

  /** 读一次当前应用的权限；失败由注册表记成可读原因，不把连接带崩。 */
  const refreshPermissions = (): Promise<void> => permissionRefresh.run();

  const sync = (app: LarkCredentials | null): void => {
    if (app === null) {
      teardown();
      return;
    }
    if (stack !== null && sameApp(stack.app, app)) return;

    teardown();
    botIdentity.setApp(app.appId);
    stack = createLarkStack({
      app,
      config: normalized,
      logger,
      typing: settings.current.typingIndicator,
      // 独立模式也要下载媒体：核心的 features 只在核心模式下有意义。
      features: () => (coreEnabled() ? service?.protocol.features ?? [] : ['owner-images', 'owner-files']),
      // 核心声明 owner-lookup 时，非主人消息不下载媒体；没有核心/没有该能力时交给独立模式自己判。
      onOwner: (sender, chatId, chatType) => {
        // 主动发送（三个工具、提醒、`/lark`）只该落到主人单聊：群会话的 chatId 一旦
        // 写进 owner.json，模型产出、本机文件和提醒就会发到群里。回复路由另有
        // `senderChats`，不依赖这里，所以非单聊一律不记。
        if (chatType !== 'p2p') return;
        void owners.remember(sender, chatId).catch((error: unknown) => {
          logger.debug?.('镜像主人身份失败', error instanceof Error ? error.message : String(error));
        });
      },
      isOwner: (sender) => {
        if (!coreEnabled() || service?.protocol.features?.includes('owner-lookup') !== true) return undefined;
        try {
          return routing.handle?.isOwner(sender);
        } catch {
          // 核心判定失败时退回「先收下」，别让一条消息卡死整条队列。
          return undefined;
        }
      },
      botOpenId: () => botIdentity.get(),
      ownerOpenId: () => owners.peek()?.openId,
      mediaDir: () => workspaces.pathOf(settings.current.directWorkspaceId),
      chatFor: (sender) => {
        const owner = owners.peek();
        return owner !== null && owner.openId === sender ? owner.chatId : undefined;
      },
      settings: () => settings.current,
      bindings,
      owners,
      listing,
      sent: sentMessages,
      controller: () => controller,
      workspaceId: () => workspaces.defaultId,
      models: () => llmCatalog,
      // 提醒的作答先于普通消息：主人回「批准」「2」时不该把它当聊天送进会话。
      // 带媒体的草稿不当作答（那是发给模型的内容）。
      claim: (draft) => {
        if (coreEnabled()) return undefined;
        if ((draft.images?.length ?? 0) > 0) return undefined;
        if ((draft.files?.length ?? 0) > 0) return undefined;
        return reminders.reply(draft.text);
      },
      // 独立模式的提问卡不是核心交付：先给提醒认领，认不出再交给桥。
      claimCard: (action) => !coreEnabled() && reminders.applyCardAction(action),
      ownerLabel: () => tailOf(app.appId),
      health: () => bridgeHealth(runtime.status().connection.state),
    });
    runtime.setSink(stack.sink);
    panel.setApp(app);
    routing.apply();
    // 连接关着的时候不查：测试与纯离线环境不该因为一次自检去联网。
    if (settings.current.enabled) {
      void botIdentity.learn(app, logger);
      void refreshPermissions();
      panel.schedule();
    }
  };

  /** 查一次机器人身份：@ 提及要靠它区分「@机器人」与「@别人」；失败只降级不报错。 */
  const runtime = new LarkRuntime({
    config: normalized,
    logger,
    credentials,
    settings,
    createConnection: (app) =>
      new LarkConnection({
        app,
        logger,
        createWsClient: sdkFactories.createWsClient,
        createDispatcher: sdkFactories.createDispatcher,
      }),
    onChange: ({ app }) => sync(app),
    onSettings: (saved) => {
      // 纯设置改动不会触发 onChange（sync），所以「先绑凭据、后开接入」时权限
      // 一直是未读取、工具退回全量。这里补一次重读；重复开关由刷新去重兜住。
      const reopened = shouldRefreshPermissions(lastEnabled, saved.enabled);
      const wasEnabled = lastEnabled;
      const wasSuperagent = lastSuperagent;
      lastEnabled = saved.enabled;
      lastSuperagent = saved.superagent;
      routing.apply();
      if (reopened) void refreshPermissions();
      // 打开「接入飞书」或切换接入核心都不会走 onChange：这里补一次面板同步，
      // 否则「先绑凭据、后开开关」的用户永远看不到对齐后的面板。
      if ((saved.enabled && wasEnabled === false) || saved.superagent !== wasSuperagent) {
        if (saved.enabled && stack !== null) panel.setApp(stack.app);
        panel.schedule();
      }
      reminders.configure({ enabled: saved.questionReminders, delayMinutes: saved.questionDelayMinutes });
      longTasks.configure({
        enabled: saved.longTaskReminders,
        failureReminders: saved.failureReminders,
        thresholdMinutes: saved.longTaskMinutes,
      });
    },
  });

  /**
   * 问题与审批提醒。
   *
   * 只在独立模式接管：接入核心后由核心发卡片，再提醒一次会打扰两遍。发送目标只认
   * 主人单聊（`owners` 里记的 chatId 只来自单聊），没有主人时 broker 会原样 `next()`。
   */
  const reminders = new ReminderCenter({
    send: async (text) => (stack === null ? false : stack.notify(text)),
    sendCard: async (card) => (stack === null ? null : stack.sendCard(card)),
    patchCard: async (messageId, card) => {
      if (stack !== null) await stack.patchCard(messageId, card);
    },
    recipient: () => owners.peek()?.openId ?? null,
    isActive: () => !coreEnabled() && runtime.active && stack !== null,
    enabled: normalized.questionReminders,
    delayMinutes: normalized.questionDelayMinutes,
    logger,
  });

  /**
   * 长程任务与失败任务的提醒。
   *
   * 与问题/审批提醒同样的生效条件：只有独立模式才发，接入核心后由核心负责，避免
   * 同一件事两遍。绑定的那个会话在回合结束时已经把回答发回飞书，完成提醒跳过它，
   * 失败提醒不跳——失败时回答通常是空的，那条提醒才是唯一的信号。
   */
  const longTasks = new LongTaskNotifier({
    send: async (text) => (stack === null ? false : stack.notify(text)),
    recipient: () => owners.peek()?.openId ?? null,
    isActive: () => !coreEnabled() && runtime.active && stack !== null,
    titleOf: (sessionId) => {
      const status = stack?.standalone.status();
      if (status === undefined || !status.bound || status.sessionId !== sessionId) return null;
      return bindings.peek()?.title ?? null;
    },
    suppressCompletion: (sessionId) => {
      const status = stack?.standalone.status();
      return status !== undefined && status.bound && status.sessionId === sessionId;
    },
    enabled: normalized.longTaskReminders,
    failureReminders: normalized.failureReminders,
    thresholdMinutes: normalized.longTaskMinutes,
    logger,
  });

  // 扫码创建应用：凭据只在 SDK 授权成功后才落盘，再让运行期按新凭据重连。
  const registration = new AppRegistration({
    start: (input) => registerApp(input),
    save: async (app) => {
      await credentials.save(app);
    },
    reload: () => runtime.reloadCredentials(),
    logger,
  });

  // 先登记清理，再跑异步初始化：启动失败或宿主提前卸载都不会留下半截运行期。
  ctx.effect?.(
    () => () => {
      reminders.close();
      longTasks.clear();
      runtime.stop();
      teardown();
    },
    'dsh-im-lark: 停止运行期',
  );

  // 注入回调可能在 apply 返回前同步触发（宿主里服务已就绪），而路由要读设置；
  // 先读一次。读失败只记日志，runtime.start() 还会再读，面板也能看到默认值。
  await settings.load().catch((error: unknown) => {
    logger.warn?.('读取本地设置失败，先按默认值运行', error instanceof Error ? error.message : String(error));
  });

  // 宿主里没有 mySuperagent 时不报错：只是「核心不可用」，面板据此禁用开关。
  injectOptional(ctx, 'mySuperagent', (scope) => {
    const injected = scope.mySuperagent as MySuperagentService | undefined;
    if (injected === undefined) return;

    service = injected;
    runtime.setCoreAvailable(true);
    routing.apply();

    scope.effect?.(
      () => () => {
        if (service === injected) service = undefined;
        runtime.setCoreAvailable(false);
        // 核心卸载后独立模式已生效：按当前模式重排面板（dispose 不碰面板）。
        routing.apply();
      },
      'dsh-im-lark: 核心撤销',
    );
  });

  // 独立模式的会话控制器：宿主没有它时独立模式整体不可用（面板上看不到开关）。
  injectOptional(ctx, 'sessionController', (scope) => {
    controller = (scope.sessionController as StandaloneController | undefined) ?? null;
    scope.effect?.(() => () => {
      controller = null;
    }, 'dsh-im-lark: 解挂会话控制器');
  });

  // 模型目录：独立模式的 `/models`、`/model` 读它；没有就明确报不可用。
  injectOptional(ctx, 'llm', (scope) => {
    llmCatalog = (scope.llm as ModelCatalog | undefined) ?? null;
    scope.effect?.(() => () => {
      llmCatalog = null;
    }, 'dsh-im-lark: 解挂模型目录');
  });

  // 独立模式的默认工作区：宿主工作区服务在时自动建一个「飞书会话」目录。
  injectOptional(ctx, 'workspaceRegistry', (scope) => {
    workspaces.attach((scope.workspaceRegistry as WorkspaceRegistry | undefined) ?? null);
    scope.effect?.(() => () => {
      workspaces.attach(null);
    }, 'dsh-im-lark: 解挂工作区');
  });

  // 会话当前目录：宿主可能把会话从创建目录移走，优先读工作目录服务。
  injectOptional(ctx, 'workingDirectory', (scope) => {
    const injected = (scope.workingDirectory as SessionWorkingDirectoryLike | undefined) ?? null;
    sessionWorkingDirectory = injected;
    scope.effect?.(() => () => {
      if (sessionWorkingDirectory === injected) sessionWorkingDirectory = null;
    }, 'dsh-im-lark: 解挂工作目录');
  });

  // 所有会话的事件都要收到：独立模式只处理自己绑定的那个，其余忽略。
  if (typeof ctx.on === 'function') {
    ctx.on(
      'session/event',
      ((session: unknown, event: unknown) => {
        longTasks.handleEvent(session, event);
        const id = typeof session === 'string' ? session : ((session as { id?: unknown } | null)?.id ?? '');
        if (typeof id === 'string' && id !== '') stack?.standalone.handleEvent(id, event);
      }) as unknown as (...args: unknown[]) => void,
      { global: true },
    );

    // 提问与审批必须 prepend：Web 端的转发监听器在 Host 启动时就注册了，排在它
    // 后面永远轮不到我们。不接管时原样 next()，行为与没装插件一致。
    ctx.on(
      'user-questions/request',
      ((request: unknown, next: () => Promise<unknown>) =>
        reminders.handleQuestion(
          request as QuestionRequest,
          next as QuestionNext,
          !coreEnabled() && runtime.active && stack !== null,
        )) as unknown as (...args: unknown[]) => void,
      { prepend: true },
    );
    ctx.on(
      'approval/request',
      ((request: unknown, next: () => Promise<unknown>) =>
        reminders.handleApproval(
          request as ApprovalRequest,
          next as ApprovalNext,
          !coreEnabled() && runtime.active && stack !== null,
        )) as unknown as (...args: unknown[]) => void,
      { prepend: true },
    );
  }

  registerPanelRpc(ctx, {
    runtime,
    credentials,
    settings,
    config: normalized,
    registration,
    workspaces,
    reminders,
    permissions,
    refreshPermissions,
    logger,
    onProbe: (check, app) => {
      if (check.ok && check.botOpenId !== undefined && check.botOpenId !== '') {
        botIdentity.remember(app.appId, check.botOpenId);
      }
    },
  });

  registerLarkCommand(ctx, {
    logger,
    sendText: async (text) => {
      if (stack === null) return { ok: false, error: '先在插件面板里配置飞书应用凭据。' };
      return stack.standalone.sendText(text);
    },
    statusText: () => {
      const status = runtime.status();
      const app = status.appIdTail === null ? '未配置' : `…${status.appIdTail}`;
      const owner = owners.peek();
      return [
        `应用：${app}（${status.domain === 'lark' ? 'Lark' : '飞书'}）`,
        `连接：${status.connection.state}`,
        `收件人：${owner === null ? '还没有主人（先在飞书里私聊机器人）' : '已绑定'}`,
      ].join('\n');
    },
  });

  // 模型工具：发消息、图片、文档读写。tools 服务不在时静默跳过，插件仍可只做 IM 桥。
  injectOptional(ctx, 'tools', (scope) => {
    const registry = scope.tools as ToolRegistryLike | undefined;
    if (registry === undefined || typeof registry.register !== 'function') return;
    const dispose = startAgentToolSync({
      registry,
      config: normalized,
      getStack: () => stack,
      owners,
      docs: documents,
      sent: sentMessages,
      sessionWorkspace: (agent) => sessionDirectoryOf(sessionWorkingDirectory, agent),
      docImageDir: () => workspaces.pathOf(settings.current.directWorkspaceId),
      logger,
      permissions,
    });
    scope.effect?.(() => dispose, 'dsh-im-lark: 模型工具');
  });

  try {
    await ensurePrivateDir(normalized.dataDir);
    // 提前读一次主人身份：重启后核心可能在下一条入站消息之前就回交付。
    await owners.get();
    // 文档登记表同理：删除守卫要能在第一轮工具调用前回答。
    await documents.load();
    // 撤回登记表同理：撤回守卫与「最近发出」列表要能立刻应答。
    await sentMessages.load();
  } catch (error) {
    logger.error?.('初始化状态目录失败', error instanceof Error ? error.message : String(error));
  }

  // start 内部会走 onChange 建出第一份 stack 并接上事件去向。
  await runtime.start().catch((error: unknown) => {
    logger.error?.('运行期启动失败', error instanceof Error ? error.message : String(error));
  });

  logger.info?.(`飞书桥已加载（连接状态：${runtime.status().connection.state}）`);
}

/** App ID 尾号：建会话标题用，避免把完整 id 写进会话名。 */
function tailOf(appId: string): string {
  return appId.length > 6 ? appId.slice(-6) : appId;
}

function sameApp(a: LarkCredentials, b: LarkCredentials): boolean {
  return a.appId === b.appId && a.appSecret === b.appSecret && a.domain === b.domain;
}

/** 连接状态 → 核心可理解的健康度：断线时别让核心继续排队。 */
function bridgeHealth(state: string): BridgeHealth {
  switch (state) {
    case 'connected':
      return { state: 'ok' };
    case 'failed':
      return { state: 'down', code: 'network', reason: '飞书长连接已断开' };
    case 'connecting':
    case 'reconnecting':
      return { state: 'degraded', code: 'network', reason: '飞书长连接正在重连' };
    default:
      return { state: 'down', code: 'other', reason: '飞书长连接未启动' };
  }
}
