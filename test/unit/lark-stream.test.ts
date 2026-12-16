import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { readDownloadStream } from '../../src/host/lark/stream.ts';

test('下载流：句柄按流读出、直接给字节也能读，空响应报错', async () => {
  const fromHandle = await readDownloadStream({
    headers: { 'content-type': 'image/png' },
    getReadableStream: () => Readable.from([Buffer.from([1, 2]), Buffer.from([3])]),
  }, '下载素材');
  assert.deepEqual([...fromHandle.bytes], [1, 2, 3]);
  assert.equal(fromHandle.contentType, 'image/png');

  const direct = await readDownloadStream(Uint8Array.from([9, 8]), '下载素材');
  assert.deepEqual([...direct.bytes], [9, 8]);
  assert.equal(direct.contentType, undefined);

  await assert.rejects(() => readDownloadStream(null, '下载素材'), /平台返回空响应/);
});

test('下载流：给了上限时在读取过程中就截断', async () => {
  let yielded = 0;
  const stream = Readable.from((function* (): Generator<Buffer> {
    for (let index = 0; index < 20; index += 1) {
      yielded += 1;
      yield Buffer.alloc(3);
    }
  })());
  await assert.rejects(
    () => readDownloadStream({ getReadableStream: () => stream }, '下载素材', { maxBytes: 8 }),
    /超过 8 字节上限/,
  );
  assert.ok(yielded <= 3);

  await assert.rejects(
    () => readDownloadStream(Uint8Array.from([1, 2, 3, 4]), '下载素材', { maxBytes: 3 }),
    /超过 3 字节上限/,
  );
});

test('下载流：预中止 signal 只停流，不触发未捕获 error', async () => {
  const controller = new AbortController();
  controller.abort();
  let stream: Readable | undefined;
  await assert.rejects(
    () => readDownloadStream({
      getReadableStream: () => (stream = new Readable({ read() {} })),
    }, '下载素材', { signal: controller.signal }),
    /已中止/,
  );
  assert.equal(stream?.destroyed, true);
});

test('下载流：读取中途中止时停止读取并报已中止', async () => {
  const controller = new AbortController();
  let stream: Readable | undefined;
  const pending = readDownloadStream({
    getReadableStream: () => (stream = new Readable({ read() {} })),
  }, '下载素材', { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /已中止/);
  assert.equal(stream?.destroyed, true);
});
