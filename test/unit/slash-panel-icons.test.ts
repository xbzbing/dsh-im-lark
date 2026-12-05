import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SLASH_COMMANDS } from '../../src/host/slash-panel.ts';
import { corePanelCommands } from '../../src/host/panel-runner.ts';

// 这些键均来自飞书 Slash Command 专用枚举，不是卡片的通用图标库。
// 来源：https://open.feishu.cn/document/mcp_open_tools/agent-best-practices/agent-supports-slash-commands.md
const STANDALONE_ICONS = {
  new: 'add-chat-ai_outlined',
  sessions: 'folder_outlined',
  switch: 'ai-trans-switch_outlined',
  send: 'sent_outlined',
  queue: 'waiting_outlined',
  stop: 'clear_outlined',
  models: 'database_outlined',
  model: 'robot_outlined',
  status: 'diagnosis-ai_outlined',
  trace: 'ai-reminder_outlined',
  help: 'explanation-ai_outlined',
};

const CORE_ICONS = {
  help: 'explanation-ai_outlined',
  pair: 'member_outlined',
  status: 'diagnosis-ai_outlined',
  sessions: 'folder_outlined',
  new: 'add-chat-ai_outlined',
  compact: 'ai-block_outlined',
  send: 'sent_outlined',
  trace: 'search-ai_outlined',
  stop: 'clear_outlined',
  quiet: 'ai-notification_outlined',
  intents: 'flag_outlined',
  weekly: 'calendar-line_outlined',
  daily: 'ai-doc_outlined',
};

test('指令图标：独立模式按功能区分，发送/排队、模型列表/选择、状态/耗时/帮助不混用', () => {
  assert.deepEqual(
    Object.fromEntries(SLASH_COMMANDS.map((entry) => [entry.command, entry.icon])),
    STANDALONE_ICONS,
  );
  assert.equal(new Set(SLASH_COMMANDS.map((entry) => entry.icon)).size, SLASH_COMMANDS.length);
});

test('指令图标：核心模式覆盖现有命令，追踪进展与独立模式的耗时语义不同', () => {
  const mapped = corePanelCommands(Object.keys(CORE_ICONS).map((name) => ({
    name, usage: `/${name}`, description: name,
  })));
  assert.deepEqual(Object.fromEntries(mapped.map((entry) => [entry.command, entry.icon])), CORE_ICONS);
  assert.equal(new Set(mapped.map((entry) => entry.icon)).size, mapped.length);
  assert.notEqual(CORE_ICONS.trace, STANDALONE_ICONS.trace);

  for (const command of ['new', 'sessions', 'send', 'stop', 'status', 'help'] as const) {
    assert.equal(CORE_ICONS[command], STANDALONE_ICONS[command], `/${command} 的同义功能应保持图标一致`);
  }
});

test('指令图标：未识别的核心命令仍用官方通用图标，不改变命令或文案', () => {
  assert.deepEqual(corePanelCommands([
    { name: 'future-command', usage: '/future-command', description: '后续核心能力' },
  ]), [{
    command: 'future-command', zh: '后续核心能力', en: '后续核心能力', icon: 'skill_outlined',
  }]);
});
