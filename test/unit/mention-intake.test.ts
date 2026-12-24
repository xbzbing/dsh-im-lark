import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { InboundBody } from '../../src/host/inbound.ts';
import type { LarkInboundMessage } from '../../src/host/lark/types.ts';
import { MentionIntake } from '../../src/host/mention-intake.ts';

function message(chatId: string, messageId: string): LarkInboundMessage {
  return {
    messageId,
    chatId,
    chatType: 'group',
    messageType: 'post',
    content: '{}',
    createTime: 1_760_000_000_000,
    senderOpenId: 'ou_member',
    senderType: 'user',
    mentions: [],
  };
}

function body(): InboundBody {
  return { text: '看这几张图', images: [{ imageKey: 'img_1' }], files: [] };
}

function intakeWith(options: { maxConcurrent?: number; onDownload: () => Promise<void> }): MentionIntake {
  const intake = new MentionIntake({
    now: () => 1_700_000_000_000,
    ...(options.maxConcurrent === undefined ? {} : { maxConcurrent: options.maxConcurrent }),
    downloadImages: async () => {
      await options.onDownload();
      return [];
    },
  });
  intake.setTarget({
    bridgeId: 'lark:cli_test',
    emit: async () => ({ accepted: true, id: 'sig_1', duplicate: false }),
  });
  return intake;
}

test('群 @ 下载：全局并发有上限，超出的按群排队等待', async () => {
  let active = 0;
  let peak = 0;
  const intake = intakeWith({
    maxConcurrent: 2,
    onDownload: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    },
  });

  // 六个不同的群：按群队列挡不住它们，只有全局闸门能。
  for (let index = 0; index < 6; index += 1) {
    intake.enqueue(message(`oc_${index}`, `om_${index}`), body(), () => {});
  }
  await intake.drain();

  assert.equal(peak, 2, '同时最多 2 条在下载图片');
  assert.equal(active, 0, '全部结束后没有残留占用');
});

test('群 @ 下载：闸门放宽后同群仍按到达顺序上报', async () => {
  const order: string[] = [];
  const intake = new MentionIntake({
    now: () => 1_700_000_000_000,
    maxConcurrent: 4,
    downloadImages: async () => [],
  });
  intake.setTarget({
    bridgeId: 'lark:cli_test',
    emit: async (draft) => {
      order.push(draft.group?.message ?? '');
      return { accepted: true, id: 'sig_1', duplicate: false };
    },
  });

  for (const id of ['om_1', 'om_2', 'om_3']) {
    intake.enqueue(message('oc_same', id), { text: 'x', images: [], files: [] }, () => {});
  }
  await intake.drain();
  assert.deepEqual(order, ['om_1', 'om_2', 'om_3'], '同一个群里按到达顺序上报');
});
