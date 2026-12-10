import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeRecallError, renderRecallList } from '../../src/host/agent-tool-recall.ts';

function withCode(code: number, message = 'platform'): Error {
  return Object.assign(new Error(message), { code });
}

test('撤回错误：按码给文案并标终态', () => {
  const cases: Array<{ code: number; match: RegExp; terminal: boolean }> = [
    { code: 230009, match: /超过撤回时限/, terminal: true },
    { code: 230026, match: /只能撤回机器人自己发出的/, terminal: true },
    { code: 230110, match: /已不存在或已被撤回/, terminal: true },
    { code: 230027, match: /im:message:send_as_bot/, terminal: false },
  ];
  for (const item of cases) {
    const failure = describeRecallError(withCode(item.code));
    assert.match(failure.message, item.match, `code ${item.code}`);
    assert.equal(failure.terminal, item.terminal, `code ${item.code} 终态判定`);
  }
});

test('撤回错误：缺 scope 的文案列出全部任一权限（与官方「任一即可」一致）', () => {
  const failure = describeRecallError(withCode(230027));
  for (const scopeName of ['im:message:recall', 'im:message', 'im:message:send_as_bot']) {
    assert.ok(failure.message.includes(scopeName), `文案缺 ${scopeName}`);
  }
});

test('撤回错误：未特判的码走 default，网络错误不算终态', () => {
  // 230011/230019 不在撤回接口官方错误码表里，不特判、保留平台原文。
  const unlisted = describeRecallError(withCode(230011, 'Message not exist'));
  assert.equal(unlisted.terminal, false);
  assert.match(unlisted.message, /Message not exist/);

  const network = describeRecallError(new Error('ECONNRESET'));
  assert.equal(network.terminal, false);
  assert.match(network.message, /ECONNRESET/);

  const empty = describeRecallError({});
  assert.equal(empty.message, '撤回失败');
  assert.equal(empty.terminal, false);
});

test('撤回列表：空表提示写明只统计本插件进程', () => {
  const text = renderRecallList([]);
  assert.match(text, /还没有登记的已发消息/);
  assert.match(text, /本插件进程/);
  assert.match(text, /dsh-lark-send/);
});

test('撤回列表：带 id、类型、标签与时间，最新在前', () => {
  const text = renderRecallList([
    { messageId: 'om_b', kind: 'image', label: 'a.png', sentAt: 1_700_000_000_000 },
    { messageId: 'om_a', kind: 'card', label: '周报', sentAt: 1_700_000_000_000 },
    { messageId: 'om_c', kind: 'card', label: '', sentAt: 0 },
  ]);
  const lines = text.split('\n');
  assert.ok(lines[1]!.includes('om_b') && lines[1]!.includes('图片') && lines[1]!.includes('a.png'));
  assert.ok(lines[2]!.includes('om_a') && lines[2]!.includes('卡片') && lines[2]!.includes('周报'));
  assert.ok(lines[3]!.includes('om_c'), '缺时间的记录不带时间戳也不崩');
  assert.ok(text.indexOf('om_b') < text.indexOf('om_a'), '保持传入顺序（最新在前）');
});
