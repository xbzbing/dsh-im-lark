import assert from 'node:assert/strict';
import { test } from 'node:test';

import { computeMenuBox, menuAriaLabel, nextActive } from '../../src/client/menu-logic.ts';

test('下拉键盘：方向键循环，Home/End 到首尾', () => {
  assert.equal(nextActive(0, 'ArrowDown', 3), 1);
  assert.equal(nextActive(2, 'ArrowDown', 3), 0);
  assert.equal(nextActive(0, 'ArrowUp', 3), 2);
  assert.equal(nextActive(1, 'Home', 3), 0);
  assert.equal(nextActive(1, 'End', 3), 2);
  assert.equal(nextActive(1, 'Enter', 3), 1);
  assert.equal(nextActive(0, 'ArrowDown', 0), 0);
});

test('下拉定位：下方空间足够时向下展开并按内容限高', () => {
  const box = computeMenuBox({ left: 100, width: 200, top: 100, bottom: 132 }, 2, 800);
  assert.equal(box.left, 100);
  assert.equal(box.width, 200);
  assert.equal(box.top, 136);
  assert.equal(box.bottom, null);
  assert.equal(box.maxHeight, 280);
});

test('下拉定位：下方不足且上方更宽裕时向上展开', () => {
  const box = computeMenuBox({ left: 100, width: 200, top: 500, bottom: 532 }, 10, 600);
  assert.equal(box.top, null);
  assert.equal(box.bottom, 104);
  assert.equal(box.maxHeight, 280);
});

test('下拉定位：上下空间都窄时选择更大的一侧并保留最小高度', () => {
  const down = computeMenuBox({ left: 10, width: 120, top: 80, bottom: 112 }, 10, 200);
  assert.equal(down.top, 116);
  assert.equal(down.bottom, null);
  assert.equal(down.maxHeight, 76);

  const up = computeMenuBox({ left: 10, width: 120, top: 150, bottom: 182 }, 10, 200);
  assert.equal(up.top, null);
  assert.equal(up.bottom, 54);
  assert.equal(up.maxHeight, 138);

  const tiny = computeMenuBox({ left: 10, width: 120, top: 45, bottom: 75 }, 5, 100);
  assert.equal(tiny.top, null);
  assert.equal(tiny.maxHeight, 60);
});

test('下拉名称：包含字段名与当前值，无字段名时退回当前值', () => {
  assert.equal(menuAriaLabel('工作区', '项目 A'), '工作区: 项目 A');
  assert.equal(menuAriaLabel(undefined, '默认工作区'), '默认工作区');
  assert.equal(menuAriaLabel('', '默认工作区'), '默认工作区');
});
