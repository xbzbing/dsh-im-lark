import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { SentMessageStore } from '../../src/host/state/sent.ts';
import { withTempDir } from './helpers/temp.ts';

function record(messageId: string, sentAt: number) {
  return { messageId, chatId: 'oc_1', kind: 'card' as const, label: `标题 ${messageId}`, deliveryId: `dlv_${messageId}`, sentAt };
}

test('登记表：最新在前，同 id 只留最新，forget 后消失', async () => {
  await withTempDir(async (dir) => {
    const store = new SentMessageStore({ dataDir: dir.path });
    await store.record(record('om_1', 1));
    await store.record(record('om_2', 2));
    await store.record({ ...record('om_1', 3), label: '更新过' });

    const list = await store.list(10);
    assert.deepEqual(list.map((item) => item.messageId), ['om_1', 'om_2']);
    assert.equal(list[0]!.label, '更新过');
    assert.equal(await store.has('om_2'), true);

    await store.forget('om_1');
    assert.equal(await store.has('om_1'), false);
    assert.deepEqual((await store.list(10)).map((item) => item.messageId), ['om_2']);
  });
});

test('登记表：有界 300 条，重启后还能读到', async () => {
  await withTempDir(async (dir) => {
    const store = new SentMessageStore({ dataDir: dir.path });
    for (let index = 0; index < 320; index += 1) {
      await store.record(record(`om_${index}`, index));
    }
    const list = await store.list(1_000);
    assert.equal(list.length, 300, '超出上限要截断');
    assert.equal(list[0]!.messageId, 'om_319', '最新的排最前');

    const reopened = new SentMessageStore({ dataDir: dir.path });
    assert.equal((await reopened.load()).length, 300, '重启后从文件恢复');
  });
});

test('登记表：文件缺失时按空表处理', async () => {
  await withTempDir(async (dir) => {
    const store = new SentMessageStore({ dataDir: dir.path });
    assert.deepEqual(await store.load(), []);
    assert.equal(await store.has('om_x'), false);
    assert.deepEqual(await store.list(5), []);
  });
});

test('登记表：损坏的 JSON 按空表处理，不抛错', async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir.path, 'sent-messages.json'), '{ 这不是 json');
    const store = new SentMessageStore({ dataDir: dir.path });
    assert.deepEqual(await store.load(), []);
    // 之后的写入照常工作。
    await store.record(record('om_after', 1));
    assert.equal(await store.has('om_after'), true);
  });
});

test('登记表：写入在途时 has/list 读到的是写入后的状态', async () => {
  await withTempDir(async (dir) => {
    const store = new SentMessageStore({ dataDir: dir.path });
    // 模拟出站 fire-and-forget：record 不 await，立刻查表也要能看到。
    const pending = store.record(record('om_hot', 7));
    assert.equal(await store.has('om_hot'), true);
    await pending;
    assert.deepEqual((await store.list(1)).map((item) => item.messageId), ['om_hot']);
  });
});
