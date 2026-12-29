/**
 * 面板自带的交互控件。
 *
 * DSH 插件规范要求不加载 `@deepseek-ai/dsh-client-*` 这类 Harness Client 包：
 * 它们随宿主变化，抛错会让整个 slot 空白。这里按宿主控件的结构、主题 token
 * 与交互行为自行实现，类名统一使用 `lark-` 前缀；颜色只引用 `--dsw-alias-*`。
 */

import { forwardRef, useLayoutEffect, useRef } from 'react';
import type { ButtonHTMLAttributes, HTMLAttributes, InputHTMLAttributes, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { h } from './platform.ts';

type ButtonVariant = 'primary' | 'ghost' | 'outline';
type ButtonSize = 'md' | 'sm';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'ghost', size = 'md', className, type = 'button', children, ...rest },
  ref,
) {
  return h(
    'button',
    {
      ref,
      type,
      'data-variant': variant,
      'data-size': size,
      className: ['lark-btn', className].filter(Boolean).join(' '),
      ...rest,
    },
    children,
  );
});

/** 两态开关：用原生 button 承载角色，视觉状态只能由 aria-checked 决定。 */
interface SwitchProps {
  checked: boolean;
  onChange(next: boolean): void;
  label: string;
  disabled?: boolean;
  title?: string;
  className?: string;
  autoFocus?: boolean;
  describedBy?: string;
}

export function Switch({ checked, onChange, label, disabled = false, title, className, autoFocus, describedBy }: SwitchProps) {
  return h(
    'button',
    {
      type: 'button',
      role: 'switch',
      'aria-checked': checked,
      'aria-label': label,
      'aria-describedby': describedBy,
      title,
      disabled,
      autoFocus,
      className: ['lark-switch', className].filter(Boolean).join(' '),
      onClick: () => {
        if (!disabled) onChange(!checked);
      },
    },
    h('span', { className: 'lark-switch-thumb' }),
  );
}

/** 单行文本输入：直接渲染原生 input，属性与事件原样透传。 */
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, ...rest },
  ref,
) {
  return h('input', { ...rest, ref, className: ['lark-input', className].filter(Boolean).join(' ') });
});

interface MenuSurfaceProps extends HTMLAttributes<HTMLDivElement> {
  children?: ReactNode;
}

/** 菜单浮层容器：portal 到 body，避免被槽位容器的包含块与滚动链困住。 */
export const MenuSurface = forwardRef<HTMLDivElement, MenuSurfaceProps>(function MenuSurface(
  { className, children, ...rest },
  ref,
) {
  if (typeof document === 'undefined') return null;
  return createPortal(h('div', { ...rest, ref, className }, children), document.body);
});

interface IconProps {
  size?: number;
  className?: string;
}

function Icon(props: IconProps & { viewBox?: string; children?: ReactNode }) {
  const { size = 16, className, viewBox = '0 0 16 16', children } = props;
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1,
      className,
      'aria-hidden': 'true',
    },
    children,
  );
}

function stroke(path: string, key?: string) {
  return h('path', { key, vectorEffect: 'non-scaling-stroke', d: path, stroke: 'currentColor' });
}

export function IconRefresh({ size = 16, className }: IconProps) {
  return h(
    Icon,
    { size, className },
    stroke(
      'M14.5001 8C14.5 9.28552 14.1188 10.5422 13.4045 11.611C12.6903 12.6799 11.6752 13.5129 10.4875 14.0049C9.29982 14.4968 7.99295 14.6255 6.73212 14.3747C5.4713 14.124 4.31314 13.505 3.4041 12.596C2.49514 11.687 1.87614 10.5288 1.62537 9.26798C1.37459 8.00716 1.50331 6.70028 1.99525 5.51261C2.48719 4.32494 3.32025 3.30981 4.3891 2.59557C5.45795 1.88134 6.71458 1.50008 8.0001 1.5C9.9001 1.5 11.7001 2.3 13.0001 3.6L14.5001 5.1',
      'arc',
    ),
    stroke('M14.4999 1.5V5.1H10.8999', 'arrow'),
  );
}

export function IconCheck({ size = 16, className }: IconProps) {
  return h(
    Icon,
    { size, className },
    stroke('M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4'),
  );
}

export function IconChevronDown({ size = 14, className }: IconProps) {
  return h(Icon, { size, className, viewBox: '1 1 14 14' }, stroke('M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6'));
}

function IconClose({ size = 16, className }: IconProps) {
  return h(
    Icon,
    { size, className },
    stroke('M2.5 2.5L13.5 13.5', 'a'),
    stroke('M13.5 2.5L2.5 13.5', 'b'),
  );
}

function IconWarning({ size = 16, className }: IconProps) {
  return h(
    Icon,
    { size, className },
    stroke('M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z', 'ring'),
    stroke('M8 4.29199V9.79199', 'stem'),
    stroke('M8 10.708V11.708', 'dot'),
  );
}

interface ModalLayer {
  element: HTMLElement;
  close(): void;
}

/** 同一文档里只让最上层对话框响应 Escape 与 Tab。 */
const modalLayers: ModalLayer[] = [];

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]';

const NAVIGATION_KEYS = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);

/** 自动聚焦不画焦点环；用户按下导航键后恢复正常焦点样式。 */
function focusWithoutRing(element: HTMLElement, options?: FocusOptions): void {
  const release = () => {
    element.removeAttribute('data-lark-automatic-focus');
    element.removeEventListener('blur', release);
    element.removeEventListener('keydown', releaseOnKey, true);
  };
  function releaseOnKey(event: KeyboardEvent): void {
    if (!event.isComposing && !event.ctrlKey && !event.altKey && !event.metaKey && NAVIGATION_KEYS.has(event.key)) {
      release();
    }
  }
  element.setAttribute('data-lark-automatic-focus', '');
  element.addEventListener('blur', release);
  element.addEventListener('keydown', releaseOnKey, true);
  element.focus(options);
  if (!element.matches(':focus')) release();
}

function useModalLayer(dialogRef: { current: HTMLElement | null }, open: boolean, onClose: () => void): void {
  const close = useRef(onClose);
  close.current = onClose;
  const restore = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const element = dialogRef.current;
    if (element === null) return;
    const doc = element.ownerDocument;
    restore.current = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;

    const layer: ModalLayer = { element, close: () => close.current() };
    modalLayers.push(layer);

    const initial = element.querySelector<HTMLElement>('[data-modal-autofocus]')
      ?? element.querySelector<HTMLElement>(FOCUSABLE)
      ?? element;
    if (!element.contains(doc.activeElement)) focusWithoutRing(initial);

    const onKeyDown = (event: KeyboardEvent) => {
      if (modalLayers[modalLayers.length - 1] !== layer) return;
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
      if (event.key === 'Escape' && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) close.current();
        return;
      }
      if (event.key !== 'Tab') return;
      // 宿主 Settings 也在 document 冒泡阶段监听 Tab / Escape：在 capture 阶段
      // 消费掉本层自己的键盘导航，避免 Settings 抢先关闭或把焦点抢回宿主层。
      event.stopPropagation();
      const items = [...element.querySelectorAll<HTMLElement>(FOCUSABLE)]
        .filter((item) => item.closest('[inert], [hidden]') === null);
      const first = items[0] ?? element;
      const last = items[items.length - 1] ?? element;
      const active = doc.activeElement;
      const atEdge = event.shiftKey ? active === first : active === last;
      if (active === element || !element.contains(active) || atEdge) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    doc.addEventListener('keydown', onKeyDown, true);

    return () => {
      doc.removeEventListener('keydown', onKeyDown, true);
      const wasTop = modalLayers[modalLayers.length - 1] === layer;
      const index = modalLayers.indexOf(layer);
      if (index !== -1) modalLayers.splice(index, 1);
      const previous = restore.current;
      restore.current = null;
      if (!wasTop) return;
      const active = doc.activeElement;
      // 关闭时焦点仍在弹窗内（或随弹窗卸载落回 body）才回焦；用户主动把焦点
      // 移到别处时不抢回来。
      if (active !== null && active !== doc.body && !element.contains(active)) return;
      const fallback = modalLayers[modalLayers.length - 1]?.element ?? null;
      const target = previous !== null && previous.isConnected && previous.closest('[inert], [hidden]') === null
        ? previous
        : fallback;
      if (target !== null) focusWithoutRing(target, { preventScroll: true });
    };
  }, [open, dialogRef]);
}

interface ModalProps {
  open: boolean;
  onClose(): void;
  title: string;
  closeLabel: string;
  tone?: 'warning';
  children?: ReactNode;
  footer?: ReactNode;
}

/** 居中对话框：遮罩点击关闭，Escape 关闭，Tab 在层内循环，关闭后还原焦点。 */
export function Modal({ open, onClose, title, closeLabel, tone, children, footer }: ModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalLayer(dialogRef, open, onClose);
  if (!open) return null;

  const root = h(
    'div',
    { className: 'lark-modal-root', role: 'presentation' },
    h('div', { className: 'lark-modal-mask', 'aria-hidden': 'true', onClick: onClose }),
    h(
      'div',
      {
        ref: dialogRef,
        tabIndex: -1,
        className: 'lark-modal-dialog',
        'data-tone': tone,
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': title,
      },
      h(
        'div',
        { className: 'lark-modal-content' },
        h(
          'div',
          { className: 'lark-modal-header' },
          h(
            'h2',
            { className: 'lark-modal-title' },
            tone === 'warning' ? h(IconWarning, { size: 18, className: 'lark-modal-warning-icon' }) : null,
            title,
          ),
          h(
            'button',
            { type: 'button', className: 'lark-modal-close', 'aria-label': closeLabel, onClick: onClose },
            h(IconClose, { size: 14 }),
          ),
        ),
        children !== undefined && children !== null ? h('div', { className: 'lark-modal-body' }, children) : null,
      ),
      footer !== undefined && footer !== null ? h('div', { className: 'lark-modal-footer' }, footer) : null,
    ),
  );
  return typeof document === 'undefined' ? null : createPortal(root, document.body);
}

/** 面板里的小状态胶囊；权限工具名与连接状态共用。 */
export function Pill(props: { tone?: string; dot?: boolean; children?: unknown }) {
  return h(
    'span',
    { className: 'lark-pill', 'data-tone': props.tone },
    props.dot === true ? h('span', { className: 'lark-dot', 'aria-hidden': 'true' }) : null,
    props.children,
  );
}
