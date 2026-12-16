import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { createSdkLarkDocsApi } from '../../src/host/lark/docs.ts';
import type { SdkDocsClientLike } from '../../src/host/lark/docs.ts';
import { LarkFailure } from '../../src/host/lark/errors.ts';

function clientWithDownload(download: (payload: unknown) => Promise<unknown>): SdkDocsClientLike {
  return {
    docx: { v1: {} },
    drive: { v1: { media: { download } } },
    wiki: { v2: {} },
  } as unknown as SdkDocsClientLike;
}

test('文档媒体下载：成功读流并带上 token', async () => {
  let payload: unknown;
  const api = createSdkLarkDocsApi({
    client: clientWithDownload(async (input) => {
      payload = input;
      return {
        headers: { 'content-type': 'image/png' },
        getReadableStream: () => Readable.from([Buffer.from([1, 2]), Buffer.from([3])]),
      };
    }),
  });

  const result = await api.downloadMedia({ token: 'boximg', maxBytes: 10 });

  assert.deepEqual([...result.bytes], [1, 2, 3]);
  assert.equal(result.contentType, 'image/png');
  assert.deepEqual(payload, { path: { file_token: 'boximg' } });
});

test('文档媒体下载：非 2xx 错误收敛成带 status 的 LarkFailure', async () => {
  const api = createSdkLarkDocsApi({
    client: clientWithDownload(async () => {
      throw Object.assign(new Error('forbidden'), {
        response: { status: 403, data: { code: 99991672, msg: 'permission denied' } },
      });
    }),
  });

  await assert.rejects(api.downloadMedia({ token: 'boximg' }), (error: unknown) => {
    assert.ok(error instanceof LarkFailure);
    assert.equal(error.status, 403);
    assert.equal(error.code, 99991672);
    return true;
  });
});

test('文档媒体下载：流读取超过 maxBytes 立即停止，不读完整个响应', async () => {
  let yielded = 0;
  const api = createSdkLarkDocsApi({
    client: clientWithDownload(async () => ({
      getReadableStream: () => Readable.from((function* (): Generator<Buffer> {
        for (let index = 0; index < 100; index += 1) {
          yielded += 1;
          yield Buffer.alloc(4);
        }
      })()),
    })),
  });

  await assert.rejects(api.downloadMedia({ token: 'boximg', maxBytes: 10 }), /超过 10 字节上限/);
  assert.ok(yielded <= 4, `只应读到刚超过上限的那一块，实际产出 ${yielded}`);
});

test('文档媒体下载：超时覆盖流读取，不挂在卡住的响应上', async () => {
  let stuck: Readable | undefined;
  const api = createSdkLarkDocsApi({
    downloadTimeoutMs: 20,
    client: clientWithDownload(async () => ({
      getReadableStream: () => {
        stuck = new Readable({ read() {} });
        return stuck;
      },
    })),
  });

  await assert.rejects(api.downloadMedia({ token: 'boximg', maxBytes: 100 }), /超时/);
  assert.equal(stuck?.destroyed, true, '超时应销毁底层流，而不是留在后台');
});
