/**
 * 「机器人权限」卡片：默认收起，绑定后标题带数量，展开只展示聊天与云文档
 * scope。把它从 1000 行的 panel.ts 里拆出来，避免继续往入口组件堆新逻辑。
 */

import { h } from './platform.ts';
import type { LarkKey, Translate } from './locales.ts';
import { Button, IconChevronDown, Pill } from './ui.ts';

export interface PermissionScope {
  scope: string;
  description: string;
  level: number;
  category: 'chat' | 'doc';
}

export interface PermissionsSnapshot {
  scopes: PermissionScope[];
  tools: string[];
  totalTools: number;
  checkedAt: number | null;
  error?: string;
}

/** 工具名 → 面板文案；顺序与 host 注册顺序一致。 */
export const TOOL_LABELS: Readonly<Record<string, LarkKey>> = Object.freeze({
  lark_send_message: 'permissions.tool.lark_send_message',
  lark_send_image: 'permissions.tool.lark_send_image',
  lark_send_file: 'permissions.tool.lark_send_file',
  lark_send_group_message: 'permissions.tool.lark_send_group_message',
  lark_recall_message: 'permissions.tool.lark_recall_message',
  lark_chat_members: 'permissions.tool.lark_chat_members',
  lark_doc_read: 'permissions.tool.lark_doc_read',
  lark_doc_download_image: 'permissions.tool.lark_doc_download_image',
  lark_doc_create: 'permissions.tool.lark_doc_create',
  lark_doc_append: 'permissions.tool.lark_doc_append',
  lark_doc_update: 'permissions.tool.lark_doc_update',
  lark_doc_delete: 'permissions.tool.lark_doc_delete',
});

export interface PermissionsCardProps {
  permissions: PermissionsSnapshot | undefined;
  credentialsConfigured: boolean;
  expanded: boolean;
  busy: boolean;
  onToggle(): void;
  onRefresh(): void;
  t: Translate;
}

export function PermissionsCard(props: PermissionsCardProps) {
  const { permissions, credentialsConfigured, expanded, busy, onToggle, onRefresh, t } = props;
  const count = permissions !== undefined && permissions.checkedAt !== null ? permissions.scopes.length : null;
  const enabledTools = permissions?.tools ?? [];
  const title = credentialsConfigured && count !== null
    ? t('permissions.titleWithCount', { count })
    : t('permissions.title');
  const hint = !credentialsConfigured
    ? t('permissions.unbound')
    : permissions?.error !== undefined
      ? t('permissions.error', { message: permissions.error })
      : count !== null
        ? t('permissions.summary', { count, tools: enabledTools.length })
        : busy
          ? t('permissions.reading')
          : t('permissions.unread');
  const groups = permissions === undefined
    ? []
    : [
        { key: 'chat', title: t('permissions.category.chat'), scopes: permissions.scopes.filter((scope) => scope.category === 'chat') },
        { key: 'doc', title: t('permissions.category.doc'), scopes: permissions.scopes.filter((scope) => scope.category === 'doc') },
      ].filter((group) => group.scopes.length > 0);

  return h(
    'section',
    { className: 'lark-card' },
    h(
      'div',
      { className: 'lark-card-head' },
      h(
        'div',
        { className: 'lark-card-heading' },
        h('div', { className: 'lark-card-title' }, title),
        !expanded ? h('div', { className: 'lark-card-hint' }, hint) : null,
      ),
      h(
        Button,
        {
          variant: 'ghost',
          className: 'lark-disclosure',
          'aria-expanded': expanded,
          'aria-controls': 'lark-permissions-body',
          onClick: onToggle,
        },
        expanded ? t('common.collapse') : t('common.expand'),
        IconChevronDown === null ? null : h(IconChevronDown, { size: 14 }),
      ),
    ),
    expanded
      ? h(
          'div',
          { id: 'lark-permissions-body', className: 'lark-card-body' },
          h('div', { className: 'lark-card-hint' }, t('permissions.hint')),
          !credentialsConfigured ? h('div', { className: 'lark-card-hint' }, t('permissions.unbound')) : null,
          credentialsConfigured && permissions?.error !== undefined
            ? h('div', { className: 'lark-banner', 'data-tone': 'error' }, t('permissions.error', { message: permissions.error }))
            : null,
          credentialsConfigured
            ? h(
                'div',
                { className: 'lark-group' },
                h('div', { className: 'lark-group-title' }, t('permissions.tools')),
                h(
                  'div',
                  { className: 'lark-card-hint' },
                  t('permissions.toolsValue', { enabled: enabledTools.length, total: permissions?.totalTools ?? Object.keys(TOOL_LABELS).length }),
                ),
                h(
                  'div',
                  { className: 'lark-permission-tools' },
                  enabledTools.map((name) =>
                    h(Pill, { key: name }, TOOL_LABELS[name] === undefined ? name : t(TOOL_LABELS[name])),
                  ),
                ),
                h('div', { className: 'lark-card-hint' }, t('permissions.filtered')),
              )
            : null,
          credentialsConfigured
            ? h(
                'div',
                { className: 'lark-group' },
                h(
                  'div',
                  { className: 'lark-group-title' },
                  count === null ? t('permissions.scopes') : `${t('permissions.scopes')}（${count}）`,
                ),
                count === 0 ? h('div', { className: 'lark-card-hint' }, t('permissions.empty')) : null,
                permissions !== undefined && permissions.scopes.length > 0
                  ? h(
                      'div',
                      { className: 'lark-permissions-list' },
                      groups.map((group) =>
                        h(
                          'div',
                          { className: 'lark-permission-category', key: group.key },
                          h(
                            'div',
                            { className: 'lark-permission-category-title' },
                            `${group.title}（${group.scopes.length}）`,
                          ),
                          group.scopes.map((scope) =>
                            h(
                              'div',
                              { className: 'lark-permission-row', key: scope.scope },
                              h('div', { className: 'lark-permission-scope lark-mono' }, scope.scope),
                              scope.description === '' ? null : h('div', { className: 'lark-permission-desc' }, scope.description),
                            ),
                          ),
                        ),
                      ),
                    )
                  : null,
              )
            : null,
          h(
            'div',
            { className: 'lark-actions' },
            h(
              Button,
              {
                variant: 'outline',
                disabled: !credentialsConfigured || busy,
                onClick: onRefresh,
              },
              busy ? t('permissions.refreshing') : t('permissions.refresh'),
            ),
          ),
        )
      : null,
  );
}
