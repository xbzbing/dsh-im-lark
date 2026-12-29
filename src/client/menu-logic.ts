/**
 * 下拉菜单的纯计算：键盘高亮移动、视口定位与可访问名称。
 *
 * 不依赖 DOM，便于在 Node 单测里覆盖边界。
 */

export interface MenuTriggerRect {
  left: number;
  width: number;
  top: number;
  bottom: number;
}

export interface MenuBox {
  left: number;
  width: number;
  top: number | null;
  bottom: number | null;
  maxHeight: number;
}

export const MENU_ITEM_HEIGHT = 32;

/** 方向键、Home/End 在选项间移动；其它按键保持当前项。 */
export function nextActive(current: number, key: string, count: number): number {
  if (count <= 0) return 0;
  switch (key) {
    case 'ArrowDown':
      return (current + 1) % count;
    case 'ArrowUp':
      return (current - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return current;
  }
}

/** 计算菜单相对视口的固定定位；下方放不下且上方更宽裕时向上展开。 */
export function computeMenuBox(rect: MenuTriggerRect, optionCount: number, viewportHeight: number): MenuBox {
  const gap = 4;
  const edge = 8;
  const maxMenuHeight = 280;
  const minMenuHeight = 60;
  const estimated = Math.min(maxMenuHeight, optionCount * MENU_ITEM_HEIGHT + 8);
  const below = viewportHeight - rect.bottom - gap - edge;
  const above = rect.top - gap - edge;
  const openUp = below < estimated && above > below;
  const available = openUp ? above : below;
  const maxHeight = Math.max(minMenuHeight, Math.min(maxMenuHeight, available));
  return openUp
    ? { left: rect.left, width: rect.width, top: null, bottom: viewportHeight - rect.top + gap, maxHeight }
    : { left: rect.left, width: rect.width, top: rect.bottom + gap, bottom: null, maxHeight };
}

/** 下拉 trigger 的可访问名称必须同时带上字段名与当前值。 */
export function menuAriaLabel(label: string | undefined, selected: string): string {
  return label === undefined || label === '' ? selected : `${label}: ${selected}`;
}
