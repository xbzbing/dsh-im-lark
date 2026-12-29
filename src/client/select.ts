/**
 * 浮层选择器。
 *
 * 菜单 portal 到 body，避免槽位容器的包含块影响 fixed 定位；trigger 使用
 * select-only combobox 语义，键盘高亮通过 aria-activedescendant 暴露。
 */

import { computeMenuBox, menuAriaLabel, nextActive } from './menu-logic.ts';
import type { MenuBox } from './menu-logic.ts';
import { h, useEffect, useId, useRef, useState } from './platform.ts';
import { IconCheck, IconChevronDown, MenuSurface } from './ui.ts';

export interface SelectOption {
  value: string;
  label: string;
}

export interface MenuSelectProps {
  value: string;
  options: readonly SelectOption[];
  onChange(next: string): void;
  label?: string;
  disabled?: boolean;
  placeholder?: string;
}

export function MenuSelect({ value, options, onChange, label, disabled = false, placeholder = '' }: MenuSelectProps) {
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [box, setBox] = useState<MenuBox | null>(null);
  const triggerRef = useRef<any>(null);
  const menuRef = useRef<any>(null);

  const labelOf = (next: string) => options.find((option) => option.value === next)?.label ?? placeholder;

  const show = () => {
    if (disabled) return;
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect === undefined) return;
    setBox(computeMenuBox(rect, options.length, window.innerHeight));
    setActive(Math.max(0, options.findIndex((option) => option.value === value)));
    setOpen(true);
  };

  const pick = (next: string) => {
    setOpen(false);
    onChange(next);
    triggerRef.current?.focus?.();
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: any) => {
      if (triggerRef.current?.contains(event.target) === true) return;
      if (menuRef.current?.contains(event.target) === true) return;
      setOpen(false);
    };
    const onKeyDown = (event: any) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus?.();
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        setActive((index) => nextActive(index, event.key, options.length));
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        const option = options[active];
        if (option !== undefined) pick(option.value);
      } else if (event.key === 'Tab') {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, active, value, onChange, options, disabled]);

  useEffect(() => {
    if (!open) return;
    menuRef.current?.children?.[active]?.scrollIntoView?.({ block: 'nearest' });
  }, [open, active]);

  const selected = labelOf(value);

  return h(
    'div',
    { className: 'lark-select' },
    h(
      'button',
      {
        ref: triggerRef,
        type: 'button',
        role: 'combobox',
        className: 'lark-input lark-select-trigger',
        disabled,
        'aria-haspopup': 'listbox',
        'aria-expanded': open,
        'aria-controls': open ? menuId : undefined,
        'aria-activedescendant': open ? `${menuId}-option-${active}` : undefined,
        'aria-label': menuAriaLabel(label, selected),
        onClick: () => (open ? setOpen(false) : show()),
      },
      h('span', { className: 'lark-select-value' }, selected),
      h(IconChevronDown, { size: 14 }),
    ),
    open && box !== null
      ? h(
          MenuSurface,
          {
            ref: menuRef,
            id: menuId,
            className: 'lark-select-menu',
            role: 'listbox',
            tabIndex: -1,
            'aria-label': label,
            style: {
              position: 'fixed',
              left: `${box.left}px`,
              width: `${box.width}px`,
              ...(box.top !== null ? { top: `${box.top}px` } : { bottom: `${box.bottom ?? 0}px` }),
              maxHeight: `${box.maxHeight}px`,
              overflowY: 'auto',
            },
          },
          options.map((option, index) =>
            h(
              'div',
              {
                key: option.value,
                id: `${menuId}-option-${index}`,
                className: 'lark-select-option',
                role: 'option',
                'aria-selected': option.value === value,
                'data-active': index === active,
                onPointerEnter: () => setActive(index),
                onClick: () => pick(option.value),
              },
              h('span', null, option.label),
              option.value === value ? h(IconCheck, { size: 14 }) : null,
            ),
          ),
        )
      : null,
  );
}
