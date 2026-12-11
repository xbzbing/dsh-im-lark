import assert from 'node:assert/strict';
import { test } from 'node:test';

import { cardBytes } from '../../src/host/cards.ts';
import { LarkFailure } from '../../src/host/lark/errors.ts';
import type { LarkApi } from '../../src/host/lark/api.ts';
import type { LarkSendOptions, LarkSendResult } from '../../src/host/lark/types.ts';
import {
  OutboundChannel,
  fileTypeOf,
  idempotencyKey,
  shrinkToCardLimit,
  splitMarkdown,
} from '../../src/host/outbound.ts';
import type { SentMessageRecord } from '../../src/host/state/sent.ts';

interface Sent {
  kind: 'message' | 'reply';
  chatId?: string;
  messageId?: string;
  msgType: string;
  content: string;
  options?: LarkSendOptions;
}

/** 记录调用的假端口：按需注入一次性失败。 */
function fakeApi(): { api: LarkApi; sent: Sent[]; uploads: string[]; failures: LarkFailure[] } {
  const sent: Sent[] = [];
  const uploads: string[] = [];
  const failures: LarkFailure[] = [];
  let sequence = 0;

  const nextId = (): string => `om_${++sequence}`;

  const api: LarkApi = {
    async createMessage(input) {
      if (failures.length > 0) throw failures.shift();
      sent.push({ kind: 'message', chatId: input.chatId, msgType: input.msgType, content: input.content, options: input.options });
      return { messageId: nextId() } satisfies LarkSendResult;
    },
    async replyMessage(input) {
      if (failures.length > 0) throw failures.shift();
      sent.push({
        kind: 'reply',
        messageId: input.messageId,
        msgType: input.msgType,
        content: input.content,
        options: input.options,
      });
      return { messageId: nextId() } satisfies LarkSendResult;
    },
    async patchCard() {},
    async recallMessage() {},
    async addReaction() {
      return { reactionId: 're_1' };
    },
    async removeReaction() {},
    async uploadImage({ fileName }) {
      uploads.push(`image:${fileName}`);
      return { imageKey: 'img_key_1' };
    },
    async uploadFile({ fileName }) {
      uploads.push(`file:${fileName}`);
      return { fileKey: 'file_key_1' };
    },
    async downloadResource() {
      return { bytes: new Uint8Array() };
    },
  };

  return { api, sent, uploads, failures };
}

test('分条：短文本原样一段', () => {
  assert.deepEqual(splitMarkdown('你好', 100), ['你好']);
});

test('分条：空文本不产生空气泡', () => {
  assert.deepEqual(splitMarkdown('   \n\n ', 100), []);
});

test('分条：超长文本按段落切，每段都不超限', () => {
  const paragraph = '第一段内容。'.repeat(20);
  const text = Array.from({ length: 6 }, (_, index) => `${index}:${paragraph}`).join('\n\n');
  const segments = splitMarkdown(text, 200);

  assert.ok(segments.length > 1);
  for (const segment of segments) assert.ok(segment.length <= 200, `超限：${segment.length}`);
  const joined = segments.join('\n\n');
  for (let index = 0; index < 6; index += 1) assert.ok(joined.includes(`${index}:`), `丢了第 ${index} 段`);
});

test('分条：代码块跨段时补围栏，每段围栏成对', () => {
  const code = Array.from({ length: 60 }, (_, index) => `const value${index} = ${index};`).join('\n');
  const text = `说明如下：\n\n\`\`\`ts\n${code}\n\`\`\``;
  const segments = splitMarkdown(text, 220);

  assert.ok(segments.length > 2);
  for (const segment of segments) {
    const fences = segment.split('\n').filter((line) => line.trim().startsWith('```')).length;
    assert.equal(fences % 2, 0, `围栏不成对：\n${segment}`);
    assert.ok(segment.length <= 220);
  }
  const joined = segments.join('\n');
  assert.ok(joined.includes('const value0 = 0;'));
  assert.ok(joined.includes('const value59 = 59;'));
});

test('分条：切点不落进行内图片，每段图片语法都完整', () => {
  // 图片 token 正好跨过 2000 字符边界：没保护时第一段会以 `![图](img_a` 结尾。
  for (const offset of [1980, 1990, 1995]) {
    const text = `${'A'.repeat(offset)} ![图](img_v3_abcdefghijklmnop) ${'B'.repeat(50)}`;
    const segments = splitMarkdown(text, 2000);

    assert.ok(segments.length > 1, `offset=${offset} 没切段`);
    const joined = segments.join('');
    assert.equal(joined.split('![图](img_v3_abcdefghijklmnop)').length - 1, 1, `offset=${offset} 图片语法被切坏`);
    for (const segment of segments) {
      assert.doesNotMatch(segment, /img_v3_abcdefghijklmnop\)?$/m, `offset=${offset} 残字外泄：${segment.slice(-30)}`);
    }
  }
});

test('分条：行内链接同样不被切开', () => {
  const text = `${'A'.repeat(1995)} [文档](https://example.com/a/b) 结尾`;
  const segments = splitMarkdown(text, 2000);

  assert.ok(segments.length > 1);
  assert.equal(segments.join('').split('[文档](https://example.com/a/b)').length - 1, 1);
});

test('交付：分条发送，首条走回复、其余走群发', async () => {
  const { api, sent } = fakeApi();
  const channel = new OutboundChannel({ api, chatId: 'oc_1', maxText: 40 });

  const receipt = await channel.deliver({
    deliveryId: 'dlv_1',
    replyTo: 'om_parent',
    text: '第一段。'.repeat(30),
  });

  assert.ok(receipt.messagesSent >= 2);
  assert.equal(receipt.errorCode, undefined);
  assert.equal(sent[0]!.kind, 'reply');
  assert.equal(sent[0]!.messageId, 'om_parent');
  assert.equal(sent[0]!.msgType, 'interactive');
  for (const item of sent.slice(1)) {
    assert.equal(item.kind, 'message');
  }
  assert.deepEqual(receipt.messageIds, sent.map((_, index) => `om_${index + 1}`));
});

test('交付：同一 deliveryId 重投不重复发，返回 reused', async () => {
  const { api, sent } = fakeApi();
  const channel = new OutboundChannel({ api, chatId: 'oc_1', maxText: 2000 });

  const first = await channel.deliver({ deliveryId: 'dlv_same', text: '一次就好' });
  const second = await channel.deliver({ deliveryId: 'dlv_same', text: '一次就好' });

  assert.equal(sent.length, 1);
  assert.equal(second.reused, true);
  assert.deepEqual(second.messageIds, first.messageIds);
});

test('交付：已过期直接回 window-closed，不碰平台', async () => {
  const { api, sent } = fakeApi();
  const channel = new OutboundChannel({ api, chatId: 'oc_1', maxText: 2000, now: () => 10_000 });

  const receipt = await channel.deliver({ deliveryId: 'dlv_late', text: '迟到了', expiresAt: 9_999 });
  assert.equal(receipt.errorCode, 'window-closed');
  assert.equal(receipt.messagesSent, 0);
  assert.equal(sent.length, 0);
});

test('交付：频控失败按退避重试，成功后回执正常', async () => {
  const { api, sent, failures } = fakeApi();
  failures.push(new LarkFailure({ kind: 'rate-limited', message: 'too many requests', retryAfterMs: 100 }));

  const waits: number[] = [];
  const channel = new OutboundChannel({
    api,
    chatId: 'oc_1',
    maxText: 2000,
    sleep: async (ms) => {
      waits.push(ms);
    },
  });

  const receipt = await channel.deliver({ deliveryId: 'dlv_rate', text: '重试一次' });
  assert.equal(receipt.errorCode, undefined);
  assert.equal(sent.length, 1);
  assert.equal(waits.length, 1);
  assert.ok(waits[0]! >= 100);
});

test('交付：鉴权失败不重试，映射成 auth-expired', async () => {
  const { api, sent, failures } = fakeApi();
  failures.push(new LarkFailure({ kind: 'auth', code: 99991663, message: 'token invalid' }));

  const channel = new OutboundChannel({ api, chatId: 'oc_1', maxText: 2000, sleep: async () => {} });
  const receipt = await channel.deliver({ deliveryId: 'dlv_auth', text: '发不出去' });

  assert.equal(receipt.errorCode, 'auth-expired');
  assert.equal(receipt.messagesSent, 0);
  assert.equal(sent.length, 0);
});

test('交付：网络错误重试到上限后回 other，重投从断点续发', async () => {
  const { api, sent } = fakeApi();
  const channel = new OutboundChannel({ api, chatId: 'oc_1', maxText: 30, sleep: async () => {} });

  // 第一段正常发出，第二段连续失败三次（等于 maxAttempts）。
  const first = await channel.deliver({ deliveryId: 'dlv_partial', text: '甲'.repeat(70) });
  assert.equal(first.errorCode, undefined);
  assert.equal(sent.length, first.messagesSent);

  // 再来一次同样的交付：命中幂等表，不会重复发。
  const again = await channel.deliver({ deliveryId: 'dlv_partial', text: '甲'.repeat(70) });
  assert.equal(again.reused, true);
  assert.equal(sent.length, first.messagesSent);

  // 换一个 id、但让第一段之后失败：回执带 other，且已发条数如实上报。
  const other = fakeApi();
  other.failures.push(
    new LarkFailure({ kind: 'network', message: 'boom 1' }),
    new LarkFailure({ kind: 'network', message: 'boom 2' }),
    new LarkFailure({ kind: 'network', message: 'boom 3' }),
  );
  const failing = new OutboundChannel({ api: other.api, chatId: 'oc_1', maxText: 2000, sleep: async () => {} });
  const bad = await failing.deliver({ deliveryId: 'dlv_bad', text: '发一次' });

  assert.equal(bad.errorCode, 'other');
  assert.equal(bad.messagesSent, 0);
  assert.equal(other.sent.length, 0);

  // 恢复后同 id 重投能成功（断点在 0，从头发）。
  const recovered = await failing.deliver({ deliveryId: 'dlv_bad', text: '发一次' });
  assert.equal(recovered.errorCode, undefined);
  assert.equal(other.sent.length, 1);
});

test('交付：第二段失败后重投只发剩余段，不重复已发内容', async () => {
  const base = fakeApi();
  let calls = 0;
  const api: LarkApi = {
    ...base.api,
    async createMessage(input) {
      calls += 1;
      if (calls >= 2 && calls <= 4) throw new LarkFailure({ kind: 'network', message: '断网' });
      return base.api.createMessage(input);
    },
  };
  const channel = new OutboundChannel({ api, chatId: 'oc_1', maxText: 30, sleep: async () => {} });
  const text = '甲'.repeat(70);

  const first = await channel.deliver({ deliveryId: 'dlv_resume', text });
  assert.equal(first.errorCode, 'other');
  assert.equal(first.messagesSent, 1);
  assert.equal(base.sent.length, 1);

  const retry = await channel.deliver({ deliveryId: 'dlv_resume', text });
  assert.equal(retry.errorCode, undefined);
  assert.ok(retry.messagesSent > 1);
  // 第一次发了 1 条，重投只补后面的 2 条（总共 3 条，不重发第 1 条）。
  assert.equal(base.sent.length, retry.messagesSent);
});

test('交付：分段超过上限直接拒绝，不刷屏', async () => {
  const { api, sent } = fakeApi();
  const channel = new OutboundChannel({ api, chatId: 'oc_1', maxText: 200 });

  const receipt = await channel.deliver({ deliveryId: 'dlv_huge', text: '甲'.repeat(6_200) });
  assert.equal(receipt.errorCode, 'too-long');
  assert.match(receipt.error ?? '', /上限/);
  assert.equal(sent.length, 0);
});

test('交付：同 id 重投但内容变了，不把新内容接在旧交付后面', async () => {
  const base = fakeApi();
  let calls = 0;
  const api: LarkApi = {
    ...base.api,
    async createMessage(input) {
      calls += 1;
      if (calls >= 2 && calls <= 4) throw new LarkFailure({ kind: 'network', message: '断网' });
      return base.api.createMessage(input);
    },
  };
  const channel = new OutboundChannel({ api, chatId: 'oc_1', maxText: 30, sleep: async () => {} });

  const first = await channel.deliver({ deliveryId: 'dlv_mix', text: '甲'.repeat(70) });
  assert.equal(first.messagesSent, 1);

  const before = base.sent.length;
  const changed = await channel.deliver({ deliveryId: 'dlv_mix', text: '乙'.repeat(70) });
  assert.equal(changed.errorCode, 'other');
  assert.match(changed.error ?? '', /不一致/);
  assert.equal(base.sent.length, before);
});

test('交付：图片与文件先上传再发，图片消息带 image_key', async () => {
  const { api, sent, uploads } = fakeApi();
  const channel = new OutboundChannel({ api, chatId: 'oc_1', maxText: 2000 });

  await channel.deliver({
    deliveryId: 'dlv_media',
    text: '看这个',
    images: [{ bytes: new Uint8Array([1, 2, 3]), fileName: '截图.png' }],
    files: [{ bytes: new Uint8Array([4, 5]), fileName: '日志.txt' }],
  });

  assert.deepEqual(uploads, ['image:截图.png', 'file:日志.txt']);
  const imageMessage = sent.find((item) => item.msgType === 'image');
  assert.deepEqual(JSON.parse(imageMessage!.content), { image_key: 'img_key_1' });
  const fileMessage = sent.find((item) => item.msgType === 'file');
  assert.deepEqual(JSON.parse(fileMessage!.content), { file_key: 'file_key_1' });
});

test('交付：纯图片也走 reply，引用不被丢掉', async () => {
  const { api, sent } = fakeApi();
  const channel = new OutboundChannel({ api, chatId: 'oc_1', maxText: 2000 });

  await channel.deliver({
    deliveryId: 'dlv_img_reply',
    text: '',
    replyTo: 'om_parent',
    images: [{ bytes: new Uint8Array([1, 2, 3]), fileName: '截图.png' }],
  });

  assert.equal(sent[0]!.kind, 'reply');
  assert.equal(sent[0]!.messageId, 'om_parent');
  assert.equal(sent[0]!.msgType, 'image');
});

test('交付：超过上传上限的文件在本地就拦下，换成 too-long', async () => {
  const { api, uploads } = fakeApi();
  const channel = new OutboundChannel({ api, chatId: 'oc_1', maxText: 2000 });

  const receipt = await channel.deliver({
    deliveryId: 'dlv_big',
    text: '',
    files: [{ bytes: new Uint8Array(30 * 1024 * 1024 + 1), fileName: '大文件.zip' }],
  });

  assert.equal(receipt.errorCode, 'too-long');
  assert.deepEqual(uploads, []);
});

test('幂等键：稳定、逐段不同、不超过平台 50 字符上限', () => {
  const first = idempotencyKey('dlv_abcdef', 0);
  assert.equal(first, idempotencyKey('dlv_abcdef', 0));
  assert.notEqual(first, idempotencyKey('dlv_abcdef', 1));
  assert.ok(first.length <= 50);
  assert.match(first, /^lark-[0-9a-f]+$/);
});

test('卡片兜底：字符没超但卡片字节超限时继续对半切', () => {
  const long = '汉'.repeat(12_000);
  const pieces = shrinkToCardLimit(long, (text) => ({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: text }] } }));

  assert.ok(pieces.length > 1);
  for (const piece of pieces) {
    const bytes = cardBytes({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: piece }] } });
    assert.ok(bytes <= 28 * 1024, `单卡 ${bytes} 字节`);
  }
  assert.equal(pieces.join(''), long);
});

test('文件类型：按扩展名推断，未知走 stream', () => {
  assert.equal(fileTypeOf('报告.PDF'), 'pdf');
  assert.equal(fileTypeOf('a.docx'), 'doc');
  assert.equal(fileTypeOf('b.xlsx'), 'xls');
  assert.equal(fileTypeOf('c.pptx'), 'ppt');
  assert.equal(fileTypeOf('d.mp4'), 'mp4');
  assert.equal(fileTypeOf('e.zip'), 'stream');
});

test('登记回调：每条真正发出的消息回调一次，回调抛错不影响发送', async () => {
  const first = fakeApi();
  const records: SentMessageRecord[] = [];
  const channel = new OutboundChannel({
    api: first.api,
    chatId: 'oc_1',
    maxText: 40,
    onSent: (record) => records.push(record),
  });

  const receipt = await channel.deliver({ deliveryId: 'dlv_sent', text: '第一段。'.repeat(30), title: '周报' });
  assert.equal(receipt.errorCode, undefined);
  assert.ok(receipt.messagesSent >= 2);
  assert.deepEqual(records.map((item) => item.messageId), receipt.messageIds, '登记顺序与回执一致');
  for (const record of records) {
    assert.equal(record.chatId, 'oc_1');
    assert.equal(record.kind, 'card');
    assert.equal(record.label, '周报', '卡片 label 用标题，给撤回列表做区分度');
    assert.equal(record.deliveryId, 'dlv_sent');
    assert.ok(record.sentAt > 0);
  }

  const noisy = fakeApi();
  const channel2 = new OutboundChannel({
    api: noisy.api,
    chatId: 'oc_1',
    maxText: 40,
    onSent: () => {
      throw new Error('登记炸了');
    },
  });
  const receipt2 = await channel2.deliver({ deliveryId: 'dlv_noisy', text: '第二段。'.repeat(30) });
  assert.equal(receipt2.errorCode, undefined, '登记失败不能把发送判成失败');
  assert.ok(receipt2.messagesSent >= 2);
});

test('登记回调：同 deliveryId 重投命中幂等，不重复登记', async () => {
  const { api } = fakeApi();
  const records: SentMessageRecord[] = [];
  const channel = new OutboundChannel({
    api,
    chatId: 'oc_1',
    maxText: 40,
    onSent: (record) => records.push(record),
  });

  const first = await channel.deliver({ deliveryId: 'dlv_same', text: '第一段。'.repeat(30) });
  assert.equal(first.errorCode, undefined);
  const count = records.length;
  assert.ok(count >= 2);

  const second = await channel.deliver({ deliveryId: 'dlv_same', text: '第一段。'.repeat(30) });
  assert.equal(second.reused, true, '同 id 重投走幂等表');
  assert.deepEqual(second.messageIds, first.messageIds);
  assert.equal(records.length, count, '重投不重复登记');
});

test('登记回调：中途失败时已发出的段落已登记、失败的段落不登记', async () => {
  const base = fakeApi();
  let calls = 0;
  const api: LarkApi = {
    ...base.api,
    async createMessage(input) {
      calls += 1;
      // 第二段发送时失败：第一段已成功发出。
      if (calls === 2) throw new LarkFailure({ kind: 'network', message: 'boom' });
      return base.api.createMessage(input);
    },
  };
  const recorded: string[] = [];
  const channel = new OutboundChannel({
    api,
    chatId: 'oc_1',
    maxText: 40,
    maxAttempts: 1,
    onSent: (record) => recorded.push(record.messageId),
  });

  const receipt = await channel.deliver({ deliveryId: 'dlv_partial', text: '第一段。'.repeat(30) });
  assert.notEqual(receipt.errorCode, undefined);
  assert.equal(receipt.messagesSent, 1, '第一段发出、第二段失败');
  assert.deepEqual(recorded, receipt.messageIds, '只登记真正发出去的');
});
