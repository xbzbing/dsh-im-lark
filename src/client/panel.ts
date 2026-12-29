/**
 * 飞书机器人设置面板。
 *
 * 状态一律来自 host（面板不推断）：连接状态、核心是否可用、App ID 尾号都由
 * `status` 端点给；每个开关是显式动作，做完再用返回值刷新快照。
 *
 * 两条错误通道互不覆盖：`error` 属于动作失败，`notice` 属于成功回执；轮询失败
 * 只写 `error` 且不清掉 `notice`。
 */

import iconUrl from '../../assets/icon.svg';
import { ConfirmDialog } from './confirm.ts';
import { ENDPOINTS, REFRESH_INTERVAL_MS, REGISTER_POLL_MS } from './constants.ts';
import { dotOf, errorText, isContractMismatch } from './logic.ts';
import type { Translate } from './locales.ts';
import { h, useCallback, useEffect, useRef, useState } from './platform.ts';
import { PermissionsCard } from './panel-permissions.ts';
import type { PermissionsSnapshot } from './panel-permissions.ts';
import { RegisterDialog, RegisterEntry } from './register.ts';
import type { RegistrationSnapshot } from './register.ts';
import { MenuSelect } from './select.ts';
import { ensureStyles } from './styles.ts';
import { Button, IconChevronDown, IconRefresh, Input, Pill, Switch } from './ui.ts';

interface Snapshot {
  contract: number;
  pluginVersion: string;
  status: {
    appId: string | null;
    appIdTail: string | null;
    boundAt: number | null;
    domain: string;
    enabled: boolean;
    superagent: boolean;
    connection: { state: string; reconnectAttempts?: number };
    coreAvailable: boolean;
    lastError?: string;
  };
  settings: {
    enabled: boolean;
    superagent: boolean;
    typingIndicator: boolean;
    replyStatus: boolean;
    directBusyMode: 'queue' | 'steer';
    directWorkspaceId: string;
    questionReminders: boolean;
    questionDelayMinutes: number;
    longTaskReminders: boolean;
    longTaskMinutes: number;
    failureReminders: boolean;
  };
  reminders: {
    pendingQuestions: number;
    pendingApprovals: number;
    lastError?: { at: number; message: string };
  };
  config: { domain: string; maxText: number };
  permissions: PermissionsSnapshot;
}

/** 面板的工作区候选；宿主没有这个服务时 available=false。 */
interface WorkspaceCatalog {
  items: { id: string; title: string; path: string }[];
  available: boolean;
  reason?: string;
  defaultId: string;
}

export function LarkSettingsPanel(props: any) {
  ensureStyles();

  const t = props.t as Translate;
  const rpcCall = props.rpcCall as <T = Snapshot>(endpoint: string, payload?: unknown) => Promise<T>;

  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [appId, setAppId] = useState('');
  /** App ID 只预填一次：用户之后清空或改写输入框，轮询不再覆盖。 */
  const appIdPrefilled = useRef(false);
  const [appSecret, setAppSecret] = useState('');
  const [domain, setDomain] = useState('feishu');
  const [registration, setRegistration] = useState<RegistrationSnapshot | null>(null);
  const [registerOpen, setRegisterOpen] = useState(false);
  /** 清除凭据的确认框：原生 confirm 是系统外观，和面板主题不一致。 */
  const [clearOpen, setClearOpen] = useState(false);
  /** 凭据卡片是否展开：null 跟随「是否已配置」自动决定，用户点过就以手动为准。 */
  const [credentialsExpanded, setCredentialsExpanded] = useState<boolean | null>(null);
  /** 独立模式卡片是否展开：null 跟随「是否接入超级助理」自动决定。 */
  const [directExpanded, setDirectExpanded] = useState<boolean | null>(null);
  /** 机器人权限卡片：默认收起，不跟随绑定状态自动展开。 */
  const [permissionsExpanded, setPermissionsExpanded] = useState(false);
  /** 对话框是否还开着：发起授权是异步的，关掉之后回来的结果要自己取消。 */
  const registerOpenRef = useRef(false);
  const [workspaces, setWorkspaces] = useState<WorkspaceCatalog | null>(null);
  /** 提醒延迟的草稿：首次读到设置时填一次，之后不覆盖用户输入。 */
  const [delay, setDelay] = useState<string | null>(null);
  const [longMinutes, setLongMinutes] = useState<string | null>(null);

  const applySnapshot = useCallback((next: Snapshot) => {
    setSnapshot(next);
    setDomain((current) => (current === '' ? next.status.domain : current));
    // 已绑定时把 App ID 预填进输入框，省得改 Secret 还要重输一遍。
    const bound = next.status.appId;
    if (!appIdPrefilled.current && bound !== null && bound !== '') {
      appIdPrefilled.current = true;
      setAppId((current) => (current === '' ? bound : current));
    }
  }, []);

  const refresh = useCallback(async (quiet = false) => {
    try {
      const next = await rpcCall<Snapshot>(ENDPOINTS.status);
      applySnapshot(next);
      if (!quiet) setError('');
    } catch (cause) {
      setError(errorText(t, cause));
    } finally {
      setLoading(false);
    }
  }, [applySnapshot, rpcCall, t]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      void refresh(true);
    }, REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const loadWorkspaces = useCallback(async () => {
    try {
      setWorkspaces(await rpcCall<WorkspaceCatalog>(ENDPOINTS.workspacesList));
    } catch {
      // 工作区列表读不到只影响选择器；面板其它部分照常可用。
    }
  }, [rpcCall]);

  useEffect(() => {
    void loadWorkspaces();
  }, [loadWorkspaces]);

  const delayValue = snapshot?.settings.questionDelayMinutes;
  useEffect(() => {
    if (delayValue === undefined) return;
    setDelay((current) => current ?? String(delayValue));
  }, [delayValue]);

  const longValue = snapshot?.settings.longTaskMinutes;
  useEffect(() => {
    if (longValue === undefined) return;
    setLongMinutes((current) => current ?? String(longValue));
  }, [longValue]);

  const run = async (name: string, work: () => Promise<Snapshot | void>, success?: string): Promise<boolean> => {
    setBusy(name);
    setError('');
    setNotice('');
    try {
      const result = await work();
      if (result !== undefined) applySnapshot(result);
      if (success !== undefined) setNotice(success);
      return true;
    } catch (cause) {
      setError(errorText(t, cause));
      return false;
    } finally {
      setBusy('');
    }
  };

  const startRegistration = () => {
    registerOpenRef.current = true;
    setRegisterOpen(true);
    void run('register', async () => {
      const result = await rpcCall<{ registration: RegistrationSnapshot }>(ENDPOINTS.registerStart, { domain });
      setRegistration(result.registration);
      // 生成期间对话框已被关掉：别把二维码留在 host 上等它过期。
      if (!registerOpenRef.current) cancelRegistration();
    });
  };

  const cancelRegistration = () => {
    void run('register-cancel', async () => {
      const result = await rpcCall<{ registration: RegistrationSnapshot }>(ENDPOINTS.registerCancel);
      setRegistration(result.registration);
    });
  };

  /** 关对话框就结束这次授权：二维码不该在后台继续有效。 */
  const closeRegistration = () => {
    registerOpenRef.current = false;
    setRegisterOpen(false);
    if (registration?.state === 'waiting') cancelRegistration();
  };

  const registrationState = registration?.state;
  useEffect(() => {
    if (registrationState !== 'waiting') return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async (): Promise<void> => {
      try {
        const result = await rpcCall<{ registration: RegistrationSnapshot }>(ENDPOINTS.registerPoll);
        if (disposed) return;
        setRegistration((current) =>
          current === null ? current : { ...current, ...result.registration, qr: result.registration.qr ?? current.qr },
        );
        if (result.registration.state === 'done') {
          registerOpenRef.current = false;
          setRegisterOpen(false);
          setNotice(t('register.done', { appId: result.registration.appIdTail ?? '' }));
          await refresh(true);
        } else if (result.registration.state === 'error') {
          setError(result.registration.error ?? t('register.failed'));
        }
      } catch (cause) {
        if (!disposed) setError(errorText(t, cause));
      } finally {
        if (!disposed) timer = setTimeout(tick, REGISTER_POLL_MS);
      }
    };

    timer = setTimeout(tick, REGISTER_POLL_MS);
    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [registrationState, rpcCall, refresh, t]);

  const saveSettings = (patch: Record<string, unknown>) =>
    run('settings', async () => rpcCall<Snapshot>(ENDPOINTS.setSettings, patch));

  const toggle = (
    key: 'enabled' | 'superagent' | 'typingIndicator' | 'replyStatus' | 'questionReminders' | 'longTaskReminders' | 'failureReminders',
    value: boolean,
  ) => {
    void saveSettings({ [key]: value });
  };

  /** 独立模式的设置（插话 / 工作区）：保存后立即用返回值刷新。 */
  const saveDirect = (patch: { directBusyMode?: 'steer' | 'queue'; directWorkspaceId?: string }) => {
    void run('direct', async () => rpcCall<Snapshot>(ENDPOINTS.setSettings, patch), t('common.saved'));
  };

  const delayText = (delay ?? '').trim();
  const delayNumber = Number(delayText);
  const delayValid = /^\d+$/u.test(delayText) && delayNumber >= 0 && delayNumber <= 120;

  const saveDelay = () => {
    if (!delayValid) return;
    void run(
      'delay',
      async () => {
        const result = await rpcCall<Snapshot>(ENDPOINTS.setSettings, { questionDelayMinutes: delayNumber });
        setDelay(String(delayNumber));
        return result;
      },
      t('common.saved'),
    );
  };

  const longText = (longMinutes ?? '').trim();
  const longNumber = Number(longText);
  const longValid = /^\d+$/u.test(longText) && longNumber >= 1 && longNumber <= 1440;

  const saveLongMinutes = () => {
    if (!longValid) return;
    void run(
      'longTask',
      async () => {
        const result = await rpcCall<Snapshot>(ENDPOINTS.setSettings, { longTaskMinutes: longNumber });
        setLongMinutes(String(longNumber));
        return result;
      },
      t('common.saved'),
    );
  };

  const saveCredentials = () => {
    if (appId.trim() === '') {
      setError(t('credentials.appIdRequired'));
      return;
    }
    const firstSetup = snapshot?.status.appIdTail === null;
    if (appSecret.trim() === '' && firstSetup) {
      setError(t('credentials.appSecretRequired'));
      return;
    }
    void run(
      'credentials',
      async () =>
        rpcCall<Snapshot>(ENDPOINTS.saveCredentials, {
          appId: appId.trim(),
          ...(appSecret.trim() === '' ? {} : { appSecret: appSecret.trim() }),
          domain,
        }),
      t('credentials.saved'),
    ).then((ok) => {
      setAppSecret('');
      if (ok) setCredentialsExpanded(null);
    });
  };

  const probe = () => {
    if (appId.trim() === '') {
      setError(t('credentials.appIdRequired'));
      return;
    }
    void run('probe', async () => {
      const result = await rpcCall<{ check: { ok: boolean; botName?: string; error?: string } }>(ENDPOINTS.probe, {
        appId: appId.trim(),
        ...(appSecret.trim() === '' ? {} : { appSecret: appSecret.trim() }),
        domain,
      });
      if (!result.check.ok) throw new Error(result.check.error ?? t('error.generic'));
      setNotice(
        result.check.botName === undefined
          ? t('credentials.probeOkNoName')
          : t('credentials.probeOk', { name: result.check.botName }),
      );
    });
  };

  const refreshPermissions = () => {
    if (snapshot === null || snapshot.status.appIdTail === null) return;
    void run('permissions', async () => rpcCall<Snapshot>(ENDPOINTS.permissionsRefresh), t('permissions.refreshed'));
  };

  const clearCredentials = () => {
    if (snapshot === null || snapshot.status.appIdTail === null) return;
    setClearOpen(true);
  };

  const confirmClearCredentials = () => {
    setClearOpen(false);
    void run('clear', async () => rpcCall<Snapshot>(ENDPOINTS.clearCredentials), t('credentials.cleared')).then((ok) => {
      if (ok) setCredentialsExpanded(null);
    });
  };

  if (loading) {
    return h('div', { className: 'lark-root' }, h('div', { className: 'lark-loading' }, h('span', { className: 'lark-spinner' }), t('panel.loading')));
  }

  if (isContractMismatch(snapshot)) {
    return h('div', { className: 'lark-root' }, h('div', { className: 'lark-banner', 'data-tone': 'error' }, t('error.contract')));
  }

  const settings = snapshot?.settings;
  const status = snapshot?.status;
  const state = status?.connection.state ?? 'idle';
  const domainLabel = (snapshot?.config.domain ?? 'feishu') === 'lark' ? t('credentials.domainLark') : t('credentials.domainFeishu');
  const busySave =
    busy === 'credentials' || busy === 'probe' || busy === 'clear' || busy === 'register' || busy === 'register-cancel';
  const credentialsConfigured = status !== undefined && status.appIdTail !== null;
  const credentialsOpen = credentialsExpanded ?? !credentialsConfigured;
  /** 接入超级助理后，独立模式的会话与两处提醒都交给核心，卡片默认收起。 */
  const coreActive = settings?.superagent === true;
  const directOpen = directExpanded ?? !coreActive;
  const permissionsBusy = busy === 'permissions';

  return h(
    'div',
    { className: 'lark-root' },
    h(
      'div',
      { className: 'lark-hero' },
      h('img', { className: 'lark-hero-icon', src: iconUrl, alt: '' }),
      h(
        'div',
        { className: 'lark-hero-text' },
        h(
          'div',
          { className: 'lark-hero-title' },
          t('panel.title'),
          snapshot === null ? null : h('span', { className: 'lark-version' }, `v${snapshot.pluginVersion}`),
        ),
        h('div', { className: 'lark-hero-sub' }, t('panel.subtitle')),
      ),
      h(
        'div',
        { className: 'lark-actions', style: { marginLeft: 'auto' } },
        h(Pill, { tone: toneOf(state), dot: true }, t(stateKey(state))),
        h(Button, { variant: 'ghost', onClick: () => void refresh(), disabled: busy !== '', title: t('panel.refresh') }, h(IconRefresh, null)),
      ),
    ),

    error === '' ? null : h('div', { className: 'lark-banner', 'data-tone': 'error' }, error),
    notice === '' ? null : h('div', { className: 'lark-banner', 'data-tone': 'ok' }, notice),
    status?.lastError === undefined ? null : h('div', { className: 'lark-banner' }, status.lastError),

    h(
      'section',
      { className: 'lark-card' },
      h(
        'div',
        { className: 'lark-card-head' },
        h('div', { className: 'lark-card-title' }, t('status.title')),
        h(
          Button,
          {
            variant: 'outline',
            onClick: () => void run('reconnect', async () => rpcCall<Snapshot>(ENDPOINTS.reconnect)),
            disabled: busy !== '',
          },
          busy === 'reconnect' ? t('status.reconnecting') : t('status.reconnect'),
        ),
      ),
      h(
        'div',
        { className: 'lark-rows' },
        row(
          t('status.appId'),
          status?.appId === null || status?.appId === undefined
            ? t('status.notConfigured')
            : h('span', { className: 'lark-mono' }, status.appId),
        ),
        row(t('status.domain'), domainLabel),
      ),
      toggleRow(h(Switch, { checked: settings?.enabled === true, onChange: (value: boolean) => toggle('enabled', value), label: t('status.enabled') }), t('status.enabled'), t('status.enabledHint')),
      // 核心不可用时没有可接入的对象，直接不显示这个开关，避免一个永远打不开的控件。
      status?.coreAvailable === true
        ? toggleRow(
            h(Switch, {
              checked: settings?.superagent === true,
              onChange: (value: boolean) => toggle('superagent', value),
              label: t('status.superagent'),
            }),
            t('status.superagent'),
            t('status.superagentHint'),
          )
        : null,
    ),

    h(
      'section',
      { className: 'lark-card' },
      h(
        'div',
        { className: 'lark-card-head' },
        h(
          'div',
          { className: 'lark-card-heading' },
          h('div', { className: 'lark-card-title' }, t('credentials.title')),
          !credentialsOpen && credentialsConfigured
            ? h('div', { className: 'lark-card-hint' }, t('credentials.configured', { appId: status?.appId ?? '', domain: domainLabel }))
            : null,
          !credentialsOpen && credentialsConfigured
            ? h('div', { className: 'lark-card-hint' }, t('credentials.boundAt', { boundAt: formatBoundAt(status?.boundAt) }))
            : null,
        ),
        h(
          Button,
          {
            variant: 'ghost',
            className: 'lark-disclosure',
            'aria-expanded': credentialsOpen,
            'aria-controls': 'lark-credentials-body',
            onClick: () => setCredentialsExpanded(!credentialsOpen),
          },
          credentialsOpen ? t('common.collapse') : t('common.expand'),
          h(IconChevronDown, { size: 14 }),
        ),
      ),
      h(RegisterDialog, {
        open: registerOpen,
        registration,
        busy,
        t,
        onClose: closeRegistration,
        onCancel: cancelRegistration,
        onRetry: startRegistration,
      }),
      h(ConfirmDialog, {
        open: clearOpen,
        title: t('credentials.clearTitle'),
        lines: [t('credentials.clearHint', { appId: status?.appId ?? '' }), t('credentials.clearWarning')],
        cancelLabel: t('common.cancel'),
        confirmLabel: t('credentials.clearConfirm'),
        closeLabel: t('common.close'),
        onCancel: () => setClearOpen(false),
        onConfirm: confirmClearCredentials,
      }),
      credentialsOpen
        ? h(
            'div',
            { id: 'lark-credentials-body', className: 'lark-card-body' },
            credentialsConfigured
              ? h('div', { className: 'lark-card-hint' }, t('credentials.configured', { appId: status?.appId ?? '', domain: domainLabel }))
              : null,
            credentialsConfigured
              ? h('div', { className: 'lark-card-hint' }, t('credentials.boundAt', { boundAt: formatBoundAt(status?.boundAt) }))
              : null,
            h('div', { className: 'lark-card-hint' }, t('credentials.hint')),
            h(
              'div',
              { className: 'lark-credentials' },
              h(
                'div',
                { className: 'lark-credentials-main' },
                h('div', { className: 'lark-credentials-label' }, t('credentials.manual')),
                fieldRow(
                  t('credentials.appId'),
                  h(Input, {
                    'aria-label': t('credentials.appId'),
                    value: appId,
                    placeholder: 'cli_…',
                    spellCheck: false,
                    autoComplete: 'off',
                    onChange: (event: any) => setAppId(event.target.value),
                  }),
                ),
                fieldRow(
                  t('credentials.appSecret'),
                  h(Input, {
                    'aria-label': t('credentials.appSecret'),
                    type: 'password',
                    value: appSecret,
                    placeholder: snapshot?.status.appIdTail === null ? '' : t('credentials.appSecretPlaceholder'),
                    autoComplete: 'new-password',
                    onChange: (event: any) => setAppSecret(event.target.value),
                  }),
                ),
                fieldRow(
                  t('credentials.domain'),
                  h(PlatformSelect, { value: domain, onChange: (next: string) => setDomain(next), label: t('credentials.domain'), t }),
                ),
                h(
                  'div',
                  { className: 'lark-actions' },
                  h(Button, { variant: 'primary', disabled: busySave, onClick: saveCredentials }, busy === 'credentials' ? t('credentials.saving') : t('credentials.save')),
                  h(Button, { variant: 'outline', disabled: busySave, onClick: probe }, busy === 'probe' ? t('credentials.probing') : t('credentials.probe')),
                  h(Button, { variant: 'outline', className: 'lark-danger', disabled: busySave || status?.appIdTail === null, onClick: clearCredentials }, t('credentials.clear')),
                ),
              ),
              h(RegisterEntry, { busy, t, onOpen: startRegistration }),
            ),
          )
        : null,
    ),

    h(
      'section',
      { className: 'lark-card' },
      h('div', { className: 'lark-card-title' }, t('behavior.title')),
      // 表情是平台层的回执，两种模式都打；回复状态行只在独立模式的回复里拼。
      toggleRow(
        h(Switch, { checked: settings?.typingIndicator === true, onChange: (value: boolean) => toggle('typingIndicator', value), label: t('behavior.typing') }),
        t('behavior.typing'),
        t('behavior.typingHint'),
      ),
    ),

    h(PermissionsCard, {
      permissions: snapshot?.permissions,
      credentialsConfigured,
      expanded: permissionsExpanded,
      busy: permissionsBusy,
      onToggle: () => setPermissionsExpanded(!permissionsExpanded),
      onRefresh: refreshPermissions,
      t,
    }),

    h(
      'section',
      { className: 'lark-card' },
      h(
        'div',
        { className: 'lark-card-head' },
        h(
          'div',
          { className: 'lark-card-heading' },
          h('div', { className: 'lark-card-title' }, t('direct.title')),
          directOpen
            ? null
            : h('div', { className: 'lark-card-hint' }, coreActive ? t('direct.summaryCore') : t('direct.hint')),
        ),
        h(
          Button,
          {
            variant: 'ghost',
            className: 'lark-disclosure',
            'aria-expanded': directOpen,
            'aria-controls': 'lark-direct-body',
            onClick: () => setDirectExpanded(!directOpen),
          },
          directOpen ? t('common.collapse') : t('common.expand'),
          h(IconChevronDown, { size: 14 }),
        ),
      ),
      directOpen
        ? h(
            'div',
            { id: 'lark-direct-body', className: 'lark-card-body' },
            h('div', { className: 'lark-card-hint' }, t('direct.coreNotice')),
            h(
              'div',
              { className: 'lark-group' },
              h('div', { className: 'lark-group-title' }, t('direct.groupSession')),
              toggleRow(
                h(Switch, {
                  checked: settings?.directBusyMode === 'steer',
                  disabled: coreActive || busy !== '',
                  onChange: (value: boolean) => saveDirect({ directBusyMode: value ? 'steer' : 'queue' }),
                  label: t('direct.steer'),
                }),
                t('direct.steer'),
                t('direct.steerHint'),
              ),
              fieldRow(
                t('direct.workspace'),
                h(MenuSelect, {
                  value: settings?.directWorkspaceId ?? '',
                  options: workspaceOptions(workspaces, settings?.directWorkspaceId ?? '', t),
                  label: t('direct.workspace'),
                  disabled: coreActive || workspaces?.available !== true || busy !== '',
                  onChange: (next: string) => {
                    saveDirect({ directWorkspaceId: next });
                    void loadWorkspaces();
                  },
                }),
              ),
              h(
                'div',
                { className: 'lark-card-hint' },
                workspaces?.available === false
                  ? workspaces.reason ?? t('direct.workspaceUnavailable')
                  : t('direct.workspaceHint'),
              ),
              // 状态行只在独立模式的回复里拼，核心模式下回复由核心发出。
              toggleRow(
                h(Switch, {
                  checked: settings?.replyStatus === true,
                  disabled: coreActive || busy !== '',
                  onChange: (value: boolean) => toggle('replyStatus', value),
                  label: t('behavior.replyStatus'),
                }),
                t('behavior.replyStatus'),
                coreActive ? t('reminder.coreHint') : t('behavior.replyStatusHint'),
              ),
            ),
            h(
              'div',
              { className: 'lark-group' },
              h('div', { className: 'lark-group-title' }, t('longTask.title')),
              h('div', { className: 'lark-card-hint' }, t('longTask.hint')),
              toggleRow(
                h(Switch, {
                  checked: settings?.longTaskReminders === true,
                  disabled: coreActive || busy !== '',
                  onChange: (value: boolean) => toggle('longTaskReminders', value),
                  label: t('longTask.enabled'),
                }),
                t('longTask.enabled'),
                coreActive ? t('reminder.coreHint') : t('longTask.enabledHint'),
              ),
              fieldRow(
                t('longTask.threshold'),
                h(
                  'div',
                  { className: 'lark-inline-save' },
                  h(Input, {
                    className: 'lark-input-narrow',
                    'aria-label': t('longTask.threshold'),
                    value: longMinutes ?? '',
                    inputMode: 'numeric',
                    disabled: coreActive || settings?.longTaskReminders !== true,
                    onChange: (event: any) => setLongMinutes(event.target.value),
                  }),
                  h('span', { className: 'lark-unit' }, t('common.minutes')),
                  h(
                    Button,
                    {
                      variant: 'outline',
                      disabled: busy !== '' || coreActive || settings?.longTaskReminders !== true || !longValid,
                      onClick: saveLongMinutes,
                    },
                    t('common.save'),
                  ),
                ),
              ),
              longText !== '' && !longValid
                ? h('div', { className: 'lark-banner', 'data-tone': 'error' }, t('longTask.thresholdInvalid'))
                : null,
              toggleRow(
                h(Switch, {
                  checked: settings?.failureReminders === true,
                  disabled: coreActive || busy !== '',
                  onChange: (value: boolean) => toggle('failureReminders', value),
                  label: t('longTask.failure'),
                }),
                t('longTask.failure'),
                coreActive ? t('reminder.coreHint') : t('longTask.failureHint'),
              ),
            ),
            h(
              'div',
              { className: 'lark-group' },
              h('div', { className: 'lark-group-title' }, t('reminder.title')),
              h('div', { className: 'lark-card-hint' }, t('reminder.hint')),
              toggleRow(
                h(Switch, {
                  checked: settings?.questionReminders === true,
                  disabled: coreActive || busy !== '',
                  onChange: (value: boolean) => toggle('questionReminders', value),
                  label: t('reminder.enabled'),
                }),
                t('reminder.enabled'),
                coreActive ? t('reminder.coreHint') : t('reminder.enabledHint'),
              ),
              fieldRow(
                t('reminder.delay'),
                h(
                  'div',
                  { className: 'lark-inline-save' },
                  h(Input, {
                    className: 'lark-input-narrow',
                    'aria-label': t('reminder.delay'),
                    value: delay ?? '',
                    inputMode: 'numeric',
                    disabled: coreActive || settings?.questionReminders !== true,
                    onChange: (event: any) => setDelay(event.target.value),
                  }),
                  h('span', { className: 'lark-unit' }, t('common.minutes')),
                  h(
                    Button,
                    {
                      variant: 'outline',
                      disabled: busy !== '' || coreActive || settings?.questionReminders !== true || !delayValid,
                      onClick: saveDelay,
                    },
                    t('common.save'),
                  ),
                ),
              ),
              delayText !== '' && !delayValid
                ? h('div', { className: 'lark-banner', 'data-tone': 'error' }, t('reminder.delayInvalid'))
                : null,
              (snapshot?.reminders.pendingQuestions ?? 0) + (snapshot?.reminders.pendingApprovals ?? 0) > 0
                ? h(
                    'div',
                    { className: 'lark-card-hint' },
                    t('reminder.pending', {
                      questions: snapshot?.reminders.pendingQuestions ?? 0,
                      approvals: snapshot?.reminders.pendingApprovals ?? 0,
                    }),
                  )
                : null,
              snapshot?.reminders.lastError === undefined
                ? null
                : h('div', { className: 'lark-card-hint' }, snapshot.reminders.lastError.message),
            ),
          )
        : null,
    ),
  );
}

/** 工作区下拉的候选：默认项固定在最前；已选但已被删掉的工作区仍然显示。 */
function workspaceOptions(catalog: WorkspaceCatalog | null, current: string, t: Translate) {
  const options: { value: string; label: string }[] = [{ value: '', label: t('direct.workspaceDefault') }];
  for (const item of catalog?.items ?? []) options.push({ value: item.id, label: item.title });
  if (current !== '' && !options.some((option) => option.value === current)) {
    options.push({ value: current, label: t('direct.workspaceMissing') });
  }
  return options;
}

function row(label: string, value: unknown) {
  return h('div', { className: 'lark-row' }, h('span', { className: 'lark-row-label' }, label), h('span', { className: 'lark-row-value' }, value));
}

/** 绑定时间：本地时区，YYYY-MM-DD HH:mm:ss；没有时间返回「—」。 */
function formatBoundAt(boundAt: number | null | undefined): string {
  if (boundAt === undefined || boundAt === null) return '—';
  const at = new Date(boundAt);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

/** 一行一个字段：label 定宽在左，控件吃满剩余宽度。 */
function fieldRow(label: string, control: unknown) {
  return h(
    'div',
    { className: 'lark-field-row' },
    h('span', { className: 'lark-field-row-label' }, label),
    h('div', { className: 'lark-field-row-control' }, control),
  );
}

const DOMAIN_OPTIONS = ['feishu', 'lark'] as const;

/** 平台选择：飞书（中国）/ Lark（国际）。 */
function PlatformSelect(props: { value: string; onChange(next: string): void; label?: string; t: Translate }) {
  const options = DOMAIN_OPTIONS.map((domain) => ({
    value: domain,
    label: props.t(domain === 'lark' ? 'credentials.domainLark' : 'credentials.domainFeishu'),
  }));
  return h(MenuSelect, { value: props.value, options, onChange: props.onChange, label: props.label });
}

function toggleRow(control: unknown, title: string, hint: string) {
  return h(
    'div',
    { className: 'lark-toggle' },
    h('div', { className: 'lark-toggle-text' }, h('span', null, title), h('span', { className: 'lark-toggle-hint' }, hint)),
    control,
  );
}

function toneOf(state: string): string | undefined {
  const dot = dotOf(state);
  if (dot === 'done') return 'ok';
  if (dot === 'error') return 'bad';
  if (dot === 'ongoing') return 'warn';
  return undefined;
}

function stateKey(state: string): 'state.idle' | 'state.connecting' | 'state.connected' | 'state.reconnecting' | 'state.failed' {
  switch (state) {
    case 'connected':
      return 'state.connected';
    case 'connecting':
      return 'state.connecting';
    case 'reconnecting':
      return 'state.reconnecting';
    case 'failed':
      return 'state.failed';
    default:
      return 'state.idle';
  }
}
