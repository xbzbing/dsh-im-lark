import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { DocumentStore } from '../../src/host/state/docs.ts';
import { withTempDir } from './helpers/temp.ts';

test('文档登记：记住、判断、删除，落盘 0600', async () => {
  await withTempDir(async (dir) => {
    const store = new DocumentStore({ dataDir: dir.path });
    assert.equal(await store.has('doxcnA'), false);

    await store.remember({
      documentId: 'doxcnA',
      title: 'A',
      url: 'https://x.feishu.cn/docx/doxcnA',
      ownerOpenId: 'ou_owner',
      createdAt: 1,
    });
    assert.equal(await store.has('doxcnA'), true);

    const file = join(dir.path, 'documents.json');
    const raw = JSON.parse(await readFile(file, 'utf8')) as Array<{ documentId: string }>;
    assert.deepEqual(raw.map((item) => item.documentId), ['doxcnA']);
    assert.equal((await stat(file)).mode & 0o777, 0o600);

    await store.forget('doxcnA');
    assert.equal(await store.has('doxcnA'), false);
  });
});

test('文档登记：同 id 去重，新的在前，最多 200 条', async () => {
  await withTempDir(async (dir) => {
    const store = new DocumentStore({ dataDir: dir.path });
    for (let index = 0; index < 205; index += 1) {
      await store.remember({ documentId: `doxcn${index}`, title: `${index}`, createdAt: index });
    }
    await store.remember({ documentId: 'doxcn204', title: '更新', createdAt: 999 });

    const docs = await store.load();
    assert.equal(docs.length, 200);
    assert.equal(docs[0]?.documentId, 'doxcn204');
    assert.equal(docs[0]?.title, '更新');
    assert.equal(docs.filter((item) => item.documentId === 'doxcn204').length, 1);
  });
});

test('文档登记：损坏的 JSON 按空处理，不抛错', async () => {
  await withTempDir(async (dir) => {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(dir.path, 'documents.json'), '{not json', 'utf8');
    const store = new DocumentStore({ dataDir: dir.path });
    assert.deepEqual(await store.load(), []);
  });
});
