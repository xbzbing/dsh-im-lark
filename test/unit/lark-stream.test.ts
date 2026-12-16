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
