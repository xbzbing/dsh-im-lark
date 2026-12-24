import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildMentionDraft } from '../../src/host/mention-source.ts';
import type { LarkInboundMessage } from '../../src/host/lark/types.ts';

function message(overrides: Partial<LarkInboundMessage> = {}): LarkInboundMessage {
  return {
    messageId: 'om_1',
    chatId: 'oc_group',
    chatType: 'group',
    messageType: 'text',
    content: '{}',
    createTime: 1_760_000_000_000,
    senderOpenId: 'ou_member',
    senderType: 'user',
    mentions: [],
    ...overrides,
  };
}

test('群 @ 信号：字段、正文、摘要与 payload', () => {
  const draft = buildMentionDraft({
    message: message({ parentId: 'om_parent', senderType: 'bot', senderOpenId: 'ou_other_bot' }),
    body: { text: '@小明 帮我看下这个 PR', images: [], files: [] },
    bridgeId: 'lark:cli_test',
    images: [{ mediaType: 'image/png', data: 'iVBORw0KGgo=', name: '图片.png' }],
    senderName: '小鲸鱼',
    chatName: '工作区',
    notes: [],
    now: 1,
  });

  assert.equal(draft.sourceEventId, 'om_1');
  assert.equal(draft.kind, 'im.mention');
  assert.equal(draft.occurredAt, 1_760_000_000_000);
  assert.equal(draft.subject, 'mention:lark:cli_test/oc_group/om_1');
  assert.equal(draft.summary, '@小明 帮我看下这个 PR');
  assert.deepEqual(draft.actor, { id: 'ou_other_bot', name: '小鲸鱼' });
  assert.equal(draft.group?.bridge, 'lark:cli_test');
  assert.equal(draft.group?.chat, 'oc_group');
  assert.equal(draft.group?.chatName, '工作区');
  assert.equal(draft.group?.message, 'om_1');
  assert.equal(draft.group?.senderKind, 'bot');
  assert.equal(draft.group?.senderName, '小鲸鱼');
  assert.equal(draft.group?.quoted, 'om_parent');
  assert.equal(draft.group?.text, '@小明 帮我看下这个 PR');
  assert.equal(draft.group?.images?.length, 1);
  assert.equal(draft.payload?.text, '@小明 帮我看下这个 PR');
});

test('群 @ 信号：纯文件与不支持类型仍上报，文件名只留占位', () => {
  const file = buildMentionDraft({
    message: message({ messageType: 'file' }),
    body: { text: '', images: [], files: [{ fileKey: 'file_1', fileName: '报价单.pdf' }] },
    bridgeId: 'lark:cli_test',
    images: [],
    now: 1,
  });
  assert.match(file.group?.text ?? '', /\[文件\] 报价单\.pdf（群文件暂不支持）/u);
  assert.equal(file.group?.images, undefined);

  const unsupported = buildMentionDraft({
    message: message({ messageType: 'audio' }),
    body: { text: '', images: [], files: [], unsupported: 'audio' },
    bridgeId: 'lark:cli_test',
    images: [],
    now: 1,
  });
  assert.match(unsupported.summary, /暂不支持的消息类型：audio/u);
  assert.equal(unsupported.group?.text, '（收到一条暂不支持的消息类型：audio）');
});

test('群 @ 信号：纯图片给占位正文，超长摘要截断', () => {
  const image = buildMentionDraft({
    message: message({ messageType: 'image' }),
    body: { text: '', images: [{ imageKey: 'img_1' }], files: [] },
    bridgeId: 'lark:cli_test',
    images: [{ mediaType: 'image/png', data: 'iVBORw0KGgo=' }],
    notes: [],
    now: 1,
  });
  assert.equal(image.group?.text, '[图片]');
  assert.equal(image.summary, '[图片]');

  const long = buildMentionDraft({
    message: message(),
    body: { text: '字'.repeat(2_500), images: [], files: [] },
    bridgeId: 'lark:cli_test',
    images: [],
    now: 1,
  });
  assert.equal(long.summary.length, 2_000);
  assert.equal(long.group?.text?.length, 2_500, '正文不能被摘要上限截断');
});

test('群 @ 信号：payload 按 JSON 字节收紧，名字按核心上限截断', () => {
  const draft = buildMentionDraft({
    message: message(),
    body: { text: '\u0001'.repeat(20_000), images: [], files: [] },
    bridgeId: 'lark:cli_test',
    images: [],
    senderName: '名'.repeat(500),
    chatName: '群'.repeat(500),
    now: 1,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(draft.payload)) <= 64 * 1024, '序列化后的 payload 必须在核心限额内');
  assert.ok((draft.payload?.text as string).length < 20_000, 'payload.text 为限额让出空间');
  assert.equal(draft.group?.text?.length, 20_000, 'group.text 不受 payload 限额影响');
  assert.equal(draft.group?.senderName?.length, 128);
  assert.equal(draft.actor?.name?.length, 128);
  assert.equal(draft.group?.chatName?.length, 200);
});
