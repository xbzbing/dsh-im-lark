/**
 * 面板样式（一次性注入）。
 *
 * 颜色、圆角、层级全部取自 DSH 设计令牌；品牌感只靠图标，不把整页染色。层次
 * 用边框、间距和字号建立，避免一屏灰色大卡片。
 */

const STYLE_ID = 'dsh-im-lark-styles';

export const STYLES = `
.lark-root {
  box-sizing: border-box;
  width: min(100%, 720px);
  margin: 0 auto;
  padding: 4px 0 32px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family, inherit);
  font-size: 13px;
  line-height: 20px;
}
.lark-root *, .lark-root *:before, .lark-root *:after { box-sizing: border-box; }
[data-lark-automatic-focus]:focus, [data-lark-automatic-focus]:focus-visible { outline: none; }

.lark-hero { display: flex; align-items: center; gap: 12px; }
.lark-hero-icon { width: 36px; height: 36px; flex: none; }
.lark-hero-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.lark-hero-title { font-size: 16px; font-weight: 600; line-height: 24px; }
.lark-version { margin-left: 8px; color: var(--dsw-alias-label-tertiary); font-size: 12px; font-weight: 400; letter-spacing: 0; vertical-align: middle; }
.lark-hero-sub { color: var(--dsw-alias-label-tertiary); }

.lark-card {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-l1, transparent);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.lark-card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.lark-card-title { font-weight: 600; font-size: 13px; }
.lark-card-hint { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.lark-card-heading { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.lark-btn.lark-disclosure { flex: none; color: var(--dsw-alias-label-secondary); }
.lark-disclosure svg { transition: transform .15s ease; }
.lark-disclosure[aria-expanded="true"] svg { transform: rotate(180deg); }
.lark-card-body { display: flex; flex-direction: column; gap: 12px; }
.lark-group { display: flex; flex-direction: column; gap: 12px; }
.lark-group + .lark-group { padding-top: 14px; border-top: 1px solid var(--dsw-alias-border-l1); }
.lark-group-title { color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 600; line-height: 18px; }

.lark-permission-tools { display: flex; flex-wrap: wrap; gap: 6px; }
.lark-permissions-list {
  display: flex; flex-direction: column;
  max-height: 280px; overflow-y: auto;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.lark-permission-category { display: flex; flex-direction: column; }
.lark-permission-category + .lark-permission-category { border-top: 1px solid var(--dsw-alias-border-l1); }
.lark-permission-category-title {
  position: sticky; top: 0; z-index: 1;
  padding: 8px 0 4px;
  background: var(--dsw-alias-bg-l1, var(--dsw-alias-bg-base, #fff));
  box-shadow: 0 1px 0 var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px; font-weight: 600; line-height: 18px;
}
.lark-permission-row {
  display: flex; flex-direction: column; gap: 2px;
  padding: 8px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.lark-permission-row:last-child { border-bottom: 0; }
.lark-permission-scope { font-size: 12px; line-height: 18px; word-break: break-all; }
.lark-permission-desc { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }

.lark-rows { display: flex; flex-direction: column; gap: 8px; }
.lark-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.lark-row-label { color: var(--dsw-alias-label-secondary); }
.lark-row-value { display: inline-flex; align-items: center; gap: 6px; font-variant-numeric: tabular-nums; }
.lark-mono { font-family: var(--dsw-font-family-mono, ui-monospace, SFMono-Regular, Menlo, monospace); }

.lark-pill {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 1px 8px; border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px; line-height: 18px;
}
.lark-pill[data-tone="ok"] { color: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary)); }
.lark-pill[data-tone="warn"] { color: var(--dsw-alias-state-warning-primary, var(--dsw-alias-label-secondary)); }
.lark-pill[data-tone="bad"] { color: var(--dsw-alias-state-error-primary, var(--dsw-alias-label-secondary)); }
.lark-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }

.lark-field-row { display: grid; grid-template-columns: 96px minmax(0, 1fr); align-items: center; gap: 12px; }
.lark-field-row-label { color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; }
.lark-field-row-control { min-width: 0; }
.lark-input {
  box-sizing: border-box;
  width: 100%;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--dsw-radius-md, 12px);
  border: 0.5px solid var(--dsw-alias-border-l4);
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 14px;
  line-height: 22px;
  outline: none;
}
.lark-input::placeholder { color: var(--dsw-alias-label-tertiary); }
.lark-input:focus { border-color: var(--dsw-alias-state-business-primary); }
.lark-input[data-invalid="true"] { border-color: var(--dsw-alias-state-error-primary); }
@media (pointer: coarse) { .lark-input { font-size: 16px; } }
.lark-inline-save { display: flex; align-items: center; gap: 8px; }
.lark-input-narrow { width: 88px; flex: none; }
.lark-unit { color: var(--dsw-alias-label-tertiary); font-size: 12px; }

@media (max-width: 560px) { .lark-field-row { grid-template-columns: 1fr; gap: 6px; } }

.lark-select { position: relative; min-width: 0; }
.lark-select-trigger {
  display: flex; justify-content: space-between; align-items: center; gap: 8px;
  cursor: pointer; text-align: left;
}
.lark-select-trigger:disabled { cursor: default; }
.lark-select-trigger:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.lark-select-value { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lark-select-menu {
  box-sizing: border-box;
  z-index: 1000;
  display: flex; flex-direction: column;
  max-height: 280px; overflow-y: auto;
  padding: 4px;
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family, inherit);
  font-size: 13px;
  line-height: 20px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: var(--dsw-elevation-panel);
  border: 1px solid var(--dsw-alias-border-l1);
}
.lark-select-menu * { box-sizing: border-box; }
.lark-select-option {
  flex: none;
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  height: 32px; padding: 0 8px;
  border-radius: var(--dsw-radius-sm);
  cursor: pointer;
}
.lark-select-option:hover, .lark-select-option[data-active="true"] { background: var(--dsw-alias-interactive-bg-hover); }
.lark-select-option[aria-selected="true"] { font-weight: 600; }

.lark-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.lark-btn {
  box-sizing: border-box;
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  height: 36px;
  padding: 0 14px;
  border: none;
  border-radius: var(--dsw-radius-md, 12px);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-family: inherit; font-size: 14px; line-height: 22px;
  cursor: pointer;
}
.lark-btn[data-size="sm"] {
  height: 28px; padding: 0 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  font-size: 12px; line-height: 18px;
}
.lark-btn:disabled { opacity: .4; cursor: not-allowed; }
.lark-btn[data-variant="primary"] {
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-button-info-fill));
  color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-label-on-color));
}
.lark-btn[data-variant="outline"] { box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3); }
@media (hover: hover) {
  .lark-btn[data-variant="primary"]:hover:not(:disabled) {
    background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-info-hover, var(--dsw-alias-interactive-bg-hover)));
  }
  .lark-btn[data-variant="outline"]:hover:not(:disabled),
  .lark-btn[data-variant="ghost"]:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
}
.lark-btn[data-variant="ghost"]:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active); }
.lark-danger { color: var(--dsw-alias-state-error-primary); }

.lark-credentials { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(220px, .65fr); gap: 16px; align-items: stretch; }
.lark-credentials-main { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.lark-credentials-label { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.lark-register { display: flex; flex-direction: column; gap: 8px; height: 100%; box-sizing: border-box; border: 1px dashed var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); padding: 14px; background: var(--dsw-alias-interactive-bg-hover); }
.lark-register-title { font-weight: 600; }
.lark-register-action { margin-top: auto; }
@media (max-width: 720px) { .lark-credentials { grid-template-columns: 1fr; } }
.lark-register-modal { display: flex; flex-direction: column; align-items: center; gap: 18px; padding: 4px 0 8px; text-align: center; }
.lark-register-info { display: flex; flex-direction: column; align-items: center; gap: 6px; max-width: 340px; }
.lark-register-waiting { font-weight: 600; font-size: 15px; line-height: 22px; }
.lark-register-modal .lark-card-hint { text-align: center; }
.lark-qr { width: 216px; height: 216px; flex: none; border-radius: 12px; background: #fff; padding: 10px; box-shadow: 0 0 0 1px var(--dsw-alias-border-l2), 0 1px 2px rgba(0, 0, 0, .06); }
.lark-modal-actions { display: flex; gap: 8px; justify-content: flex-end; }
.lark-confirm-copy { color: var(--dsw-alias-label-secondary); font-size: 14px; line-height: 22px; }
.lark-confirm-copy p { margin: 0; }
.lark-confirm-copy p + p { margin-top: 12px; }
.lark-modal-root {
  box-sizing: border-box;
  position: fixed; inset: 0; z-index: 1000;
  display: flex; align-items: center; justify-content: center;
  padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px;
}
.lark-modal-root *, .lark-modal-root *::before, .lark-modal-root *::after { box-sizing: border-box; }
.lark-modal-mask {
  position: absolute;
  inset: var(--dsh-frame-chrome-top, 0px) 0 0;
  backdrop-filter: var(--dsw-mask-blur, none);
}
.lark-modal-mask::after {
  content: '';
  position: absolute; inset: 0;
  background: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, .4));
  animation: lark-modal-enter var(--ds-transition-duration, .2s) ease-in-out;
}
.lark-modal-dialog {
  box-sizing: border-box;
  position: relative; z-index: 1;
  display: flex; flex-direction: column; gap: 20px;
  width: min(380px, 100%); max-height: 100%;
  padding: 0 0 24px;
  overflow: hidden;
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family, inherit);
  font-size: 13px;
  line-height: 20px;
  border-radius: var(--dsw-radius-panel, 24px);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1));
  box-shadow: var(--dsw-elevation-prominent, var(--dsw-elevation-panel, 0 8px 24px rgba(0, 0, 0, .16)));
  animation: lark-modal-enter var(--ds-transition-duration, .2s) ease-in-out;
}
@keyframes lark-modal-enter { from { opacity: 0; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .lark-modal-mask::after, .lark-modal-dialog { animation: none; } }
.lark-modal-dialog:focus { outline: none; }
.lark-modal-content { display: flex; flex-direction: column; width: 100%; min-height: 0; overflow-y: auto; }
.lark-modal-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 22px 24px 12px; }
.lark-modal-title { margin: 0; display: flex; align-items: flex-start; gap: 8px; font-size: 16px; line-height: 24px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.lark-modal-warning-icon { flex: none; margin-top: 3px; color: var(--dsw-alias-state-warn-primary); }
.lark-modal-close {
  flex: none; display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px; padding: 0;
  border: none; border-radius: var(--dsw-radius-sm, 8px);
  background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer;
}
@media (hover: hover) { .lark-modal-close:hover { background: var(--dsw-alias-interactive-bg-hover); } }
.lark-modal-body { display: flex; flex-direction: column; min-width: 0; margin-top: 8px; padding: 0 24px; }
.lark-modal-dialog[data-tone="warning"] .lark-modal-header + .lark-modal-body { margin-top: 0; }
.lark-modal-footer { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 0 24px; }

.lark-toggle { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.lark-toggle-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.lark-toggle-hint { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.lark-switch {
  box-sizing: border-box; position: relative; flex: 0 0 auto;
  width: 36px; height: 20px; padding: 2px;
  border: 0; border-radius: 999px; corner-shape: round;
  background: var(--dsw-alias-border-l3); cursor: pointer;
}
.lark-switch[aria-checked="true"] { background: var(--dsw-alias-brand-primary); }
.lark-switch:disabled { cursor: default; opacity: .5; }
.lark-switch:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.lark-switch-thumb {
  display: block; width: 16px; height: 16px; border-radius: 50%; corner-shape: round;
  background: var(--dsw-alias-label-primary-foreground);
  transition: transform 120ms ease;
}
.lark-switch[aria-checked="false"] .lark-switch-thumb { background: var(--dsw-alias-switch-thumb); }
.lark-switch[aria-checked="true"] .lark-switch-thumb { transform: translateX(16px); }
@media (prefers-reduced-motion: reduce) { .lark-switch-thumb { transition: none; } }

.lark-banner {
  border-radius: var(--dsw-radius-md);
  padding: 8px 12px;
  font-size: 12px;
  line-height: 18px;
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
}
.lark-banner[data-tone="error"] {
  color: var(--dsw-alias-state-error-primary, var(--dsw-alias-label-primary));
  background: var(--dsw-alias-state-error-bg, var(--dsw-alias-interactive-bg-hover));
}
.lark-banner[data-tone="ok"] { color: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary)); }

.lark-loading { display: flex; align-items: center; gap: 10px; color: var(--dsw-alias-label-tertiary); padding: 24px 0; }
.lark-spinner {
  width: 16px; height: 16px; border-radius: 50%;
  border: 2px solid var(--dsw-alias-border-l2);
  border-top-color: var(--dsw-alias-state-business-primary);
  animation: lark-spin .8s linear infinite;
}
@keyframes lark-spin { to { transform: rotate(360deg); } }
`;

/** 注入一次样式；HMR 重放时按 id 去重。 */
export function ensureStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`) !== null) return;
  const tag = document.createElement('style');
  tag.dataset.plugin = 'dsh-im-lark';
  tag.dataset.pluginCss = STYLE_ID;
  tag.textContent = STYLES;
  document.head.appendChild(tag);
}
