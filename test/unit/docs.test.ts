import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import {
  appendDocument,
  createDocument,
  describeDocError,
  documentUrl,
  parseDocTarget,
  prepareDescendants,
  readDocument,
  simplifyBlock,
} from '../../src/host/docs.ts';
import { downloadDocumentImage } from '../../src/host/doc-images.ts';
import type { LarkDocBlock, LarkDocsApi, SdkDocsClientLike } from '../../src/host/lark/docs.ts';
import { createSdkLarkDocsApi, unavailableDocsApi } from '../../src/host/lark/docs.ts';
import { LarkFailure } from '../../src/host/lark/errors.ts';
import { withTempDir } from './helpers/temp.ts';

function fakeApi(overrides: Partial<LarkDocsApi>): LarkDocsApi {
  return { ...unavailableDocsApi('测试未注入'), ...overrides };
}

test('文档 URL：识别 docx 与 wiki，拒绝表格等不支持的类型', () => {
  assert.deepEqual(parseDocTarget('https://x.feishu.cn/docx/doxcnABC?from=share'), {
    kind: 'docx',
    token: 'doxcnABC',
  });
  assert.deepEqual(parseDocTarget('https://x.feishu.cn/wiki/wikcnABC'), {
    kind: 'wiki',
    token: 'wikcnABC',
  });
  assert.deepEqual(parseDocTarget('doxcnABC'), { kind: 'docx', token: 'doxcnABC' });
  assert.deepEqual(parseDocTarget('wikcnABC'), { kind: 'wiki', token: 'wikcnABC' });
  assert.throws(() => parseDocTarget('https://x.feishu.cn/sheets/shtABC'), /不支持/);
  assert.throws(() => parseDocTarget(''), /不能为空/);
});

test('链接：配了 docBaseUrl 才拼；末尾斜杠重复不产生双斜杠', () => {
  assert.equal(documentUrl(undefined, 'doxcnA'), undefined);
  assert.equal(documentUrl('https://x.feishu.cn/', 'doxcnA'), 'https://x.feishu.cn/docx/doxcnA');
  assert.equal(documentUrl('https://x.feishu.cn', 'doxcnA'), 'https://x.feishu.cn/docx/doxcnA');
});

test('转块：去掉只读字段、保留父子关系、生成临时 id', () => {
  const blocks: LarkDocBlock[] = [
    {
      block_id: 'a',
      block_type: 2,
      parent_id: 'doc',
      children: ['b', 'missing'],
      text: {
        elements: [{ text_run: { content: '正文', text_element_style: { comment_ids: ['c1'] } } }],
      },
      merge_info: { row_span: 1 },
    },
    {
      block_id: 'b',
      block_type: 12,
      parent_id: 'a',
      children: [],
      bullet: { elements: [{ text_run: { content: '列表' } }] },
    },
  ];

  const prepared = prepareDescendants({ blocks, firstLevelBlockIds: ['a'] });
  assert.deepEqual(prepared.childrenId, ['a']);
  assert.equal(prepared.descendants.length, 2);
  assert.equal('merge_info' in prepared.descendants[0]!, false);
  assert.equal('parent_id' in prepared.descendants[0]!, false);
  assert.deepEqual(prepared.descendants[0]!.children, ['b'], '不存在的子块被过滤');
  const text = prepared.descendants[0]!.text as { elements: Array<{ text_run: Record<string, unknown> }> };
  assert.equal('comment_ids' in text.elements[0]!.text_run, false);
});

test('转块：没有顶层块或超过 1000 块时拒绝', () => {
  assert.throws(
    () => prepareDescendants({ blocks: [{ block_id: 'a', block_type: 2 }], firstLevelBlockIds: [] }),
    /缺少顶层块/,
  );

  const blocks: LarkDocBlock[] = Array.from({ length: 1001 }, (_, index) => ({
    block_id: `b${index}`,
    block_type: 2,
  }));
  assert.throws(
    () => prepareDescendants({ blocks, firstLevelBlockIds: ['b0'] }),
    /1000/,
  );
});

test('块摘要：标题、列表、待办带前缀，文本元素拼起来', () => {
  assert.equal(
    simplifyBlock({
      block_id: 'h',
      block_type: 3,
      heading1: { elements: [{ text_run: { content: '标题' } }] },
    }).text,
    '# 标题',
  );
  assert.equal(
    simplifyBlock({
      block_id: 'b',
      block_type: 12,
      bullet: { elements: [{ text_run: { content: '条目' } }] },
    }).text,
    '- 条目',
  );
  assert.equal(
    simplifyBlock({
      block_id: 't',
      block_type: 17,
      todo: { style: { done: true }, elements: [{ text_run: { content: '完成' } }] },
    }).text,
    '- [x] 完成',
  );
});

test('读文档：docx 返回标题、文本与 baseUrl 链接；wiki 解析到实际 docx', async () => {
  const api = fakeApi({
    async getDocument({ documentId }) {
      return { documentId, title: '测试文档' };
    },
    async rawContent() {
      return '正文内容';
    },
  });

  const doc = await readDocument({
    api,
    target: { kind: 'docx', token: 'doxcnA' },
    baseUrl: 'https://x.feishu.cn/',
  });
  assert.equal(doc.documentId, 'doxcnA');
  assert.equal(doc.title, '测试文档');
  assert.equal(doc.text, '正文内容');
  assert.equal(doc.url, 'https://x.feishu.cn/docx/doxcnA');

  const wikiApi = fakeApi({
    async resolveWikiNode() {
      return { objType: 'docx', objToken: 'doxcnB', url: 'https://x.feishu.cn/wiki/wikcnA' };
    },
    async getDocument({ documentId }) {
      return { documentId, title: '知识库文档' };
    },
    async rawContent() {
      return 'wiki 正文';
    },
  });
  const wiki = await readDocument({ api: wikiApi, target: { kind: 'wiki', token: 'wikcnA' } });
  assert.equal(wiki.documentId, 'doxcnB');
  assert.equal(wiki.url, 'https://x.feishu.cn/wiki/wikcnA');
});

test('读文档：include_blocks 返回块列表；wiki 非 docx 拒绝', async () => {
  const api = fakeApi({
    async getDocument({ documentId }) {
      return { documentId, title: '块文档' };
    },
    async rawContent() {
      return '正文';
    },
    async listBlocks() {
      return {
        blocks: [{ block_id: 'b1', block_type: 2, text: { elements: [{ text_run: { content: '一段' } }] } }],
        hasMore: false,
      };
    },
  });
  const doc = await readDocument({
    api,
    target: { kind: 'docx', token: 'doxcnA' },
    includeBlocks: true,
  });
  assert.deepEqual(doc.blocks, [{ blockId: 'b1', blockType: 2, text: '一段' }]);

  const sheetApi = fakeApi({
    async resolveWikiNode() {
      return { objType: 'sheet', objToken: 'shtA' };
    },
  });
  await assert.rejects(
    readDocument({ api: sheetApi, target: { kind: 'wiki', token: 'wikcnA' } }),
    /只支持新版文档/,
  );
});

test('读文档：块列表按字符预算截断，不把整篇塞进上下文', async () => {
  const longText = 'x'.repeat(2_000);
  const api = fakeApi({
    async getDocument({ documentId }) {
      return { documentId, title: '大文档' };
    },
    async rawContent() {
      return '正文';
    },
    async listBlocks() {
      return {
        blocks: Array.from({ length: 40 }, (_, index) => ({
          block_id: `b${index}`,
          block_type: 2,
          text: { elements: [{ text_run: { content: longText } }] },
        })),
        hasMore: false,
      };
    },
  });
  const doc = await readDocument({ api, target: { kind: 'docx', token: 'doxcnBig' }, includeBlocks: true });

  assert.equal(doc.truncated, true);
  assert.equal(doc.blocks!.length < 40, true);
  const chars = doc.blocks!.reduce((sum, block) => sum + JSON.stringify(block).length + 1, 0);
  assert.equal(chars <= 20_000, true);
});

test('创建文档：写块、加协作者、从文件列表补链接', async () => {
  let inserted = 0;
  let shared = 0;
  const api = fakeApi({
    async createDocument({ title }) {
      return { documentId: 'doxcnNew', title };
    },
    async convertMarkdown() {
      return {
        firstLevelBlockIds: ['b1'],
        blocks: [{ block_id: 'b1', block_type: 2, text: { elements: [{ text_run: { content: 'hi' } }] } }],
      };
    },
    async createDescendant(input) {
      inserted += 1;
      assert.equal(input.parentBlockId, 'doxcnNew');
      assert.equal(input.index, -1);
    },
    async addCollaborator(input) {
      shared += 1;
      assert.equal(input.openId, 'ou_owner');
    },
    async listFiles() {
      return {
        files: [{ token: 'doxcnNew', name: 'T', type: 'docx', url: 'https://x.feishu.cn/docx/doxcnNew' }],
        hasMore: false,
      };
    },
  });

  const result = await createDocument({
    api,
    title: 'T',
    markdown: '# Hi',
    shareOpenId: 'ou_owner',
  });
  assert.equal(result.documentId, 'doxcnNew');
  assert.equal(result.blocksInserted, 1);
  assert.equal(result.shared, true);
  assert.equal(result.url, 'https://x.feishu.cn/docx/doxcnNew');
  assert.equal(inserted, 1);
  assert.equal(shared, 1);
});

test('创建文档：分享失败只给警告，不把已创建的文档报成失败', async () => {
  const api = fakeApi({
    async createDocument({ title }) {
      return { documentId: 'doxcnNew', title };
    },
    async addCollaborator() {
      throw new LarkFailure({ kind: 'forbidden', status: 403 });
    },
  });
  const result = await createDocument({
    api,
    title: 'T',
    markdown: '',
    shareOpenId: 'ou_owner',
  });
  assert.equal(result.shared, false);
  assert.match(result.warning ?? '', /分享给主人失败/);
});

test('创建文档：正文写入失败时尽力删掉空文档，并在错误里带 id', async () => {
  let deleted = '';
  const api = fakeApi({
    async createDocument({ title }) {
      return { documentId: 'doxcnNew', title };
    },
    async convertMarkdown() {
      throw new Error('转块失败');
    },
    async deleteDocument({ documentId }) {
      deleted = documentId;
    },
  });

  await assert.rejects(
    createDocument({ api, title: 'T', markdown: '# Hi' }),
    /正文写入失败：转块失败；已删除这篇空文档/,
  );
  assert.equal(deleted, 'doxcnNew');
});

test('创建文档：正文失败且清理也失败时，错误里留 document_id', async () => {
  const api = fakeApi({
    async createDocument({ title }) {
      return { documentId: 'doxcnNew', title };
    },
    async convertMarkdown() {
      throw new Error('转块失败');
    },
    async deleteDocument() {
      throw new LarkFailure({ kind: 'forbidden', status: 403 });
    },
  });

  await assert.rejects(
    createDocument({ api, title: 'T', markdown: '# Hi' }),
    /文档留空未删除（document_id: doxcnNew）/,
  );
});

test('追加：空内容拒绝；正常内容插入到根节点', async () => {
  let parent = '';
  const api = fakeApi({
    async convertMarkdown() {
      return {
        firstLevelBlockIds: ['b1'],
        blocks: [{ block_id: 'b1', block_type: 2 }],
      };
    },
    async createDescendant(input) {
      parent = input.parentBlockId;
    },
  });
  await assert.rejects(appendDocument({ api, documentId: 'doxcnA', markdown: '   ' }), /不能为空/);
  const result = await appendDocument({ api, documentId: 'doxcnA', markdown: '内容' });
  assert.equal(result.blocksInserted, 1);
  assert.equal(parent, 'doxcnA');
});

test('错误文案：文档权限、创建/删除/分享 scope 说清楚', () => {
  assert.match(
    describeDocError(new LarkFailure({ kind: 'other', code: 1770032 }), 'read'),
    /添加文档应用/,
  );
  assert.match(
    describeDocError(new LarkFailure({ kind: 'forbidden', status: 403 }), 'create'),
    /docx:document:create/,
  );
  assert.match(
    describeDocError(new LarkFailure({ kind: 'forbidden', status: 403 }), 'delete'),
    /space:document:delete/,
  );
  assert.match(
    describeDocError(new LarkFailure({ kind: 'forbidden', status: 403 }), 'share'),
    /docs:permission.member:create/,
  );
});

test('块摘要：图片块显示为 [图片]', () => {
  assert.deepEqual(
    simplifyBlock({ block_id: 'img', block_type: 27, image: { token: 'boximg' } }),
    { blockId: 'img', blockType: 27, text: '[图片]' },
  );
});

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

test('下载文档图片：按 block_id 找图片块，下载后写到工作区 doc-images', async () => {
  await withTempDir(async (dir) => {
    let requestedToken = '';
    const api = fakeApi({
      async listBlocks() {
        return {
          blocks: [
            { block_id: 'b1', block_type: 2, text: { elements: [{ text_run: { content: '正文' } }] } },
            { block_id: 'img1', block_type: 27, image: { token: 'boximg' } },
          ],
          hasMore: false,
        };
      },
      async downloadMedia({ token }) {
        requestedToken = token;
        return { bytes: PNG_BYTES, contentType: 'image/png' };
      },
    });

    const result = await downloadDocumentImage({ api, documentId: 'doxcnA', blockId: 'img1', dir: dir.path });

    assert.equal(requestedToken, 'boximg');
    assert.equal(result.documentId, 'doxcnA');
    assert.equal(result.blockId, 'img1');
    assert.equal(result.mediaType, 'image/png');
    assert.equal(result.bytes, PNG_BYTES.byteLength);
    assert.equal(result.path, join(dir.path, 'doc-images', 'doxcnA', 'img1.png'));
    assert.deepEqual(new Uint8Array(await readFile(result.path)), PNG_BYTES);
  });
});

test('下载文档图片：块不存在、不是图片块、没有 token 都直接拒绝', async () => {
  const cases: Array<{ blocks: LarkDocBlock[]; pattern: RegExp }> = [
    { blocks: [{ block_id: 'b1', block_type: 2 }], pattern: /没有找到块 img1/ },
    { blocks: [{ block_id: 'img1', block_type: 2 }], pattern: /不是图片块/ },
    { blocks: [{ block_id: 'img1', block_type: 27, image: {} }], pattern: /没有素材 token/ },
  ];
  for (const item of cases) {
    let downloaded = 0;
    const api = fakeApi({
      async listBlocks() {
        return { blocks: item.blocks, hasMore: false };
      },
      async downloadMedia() {
        downloaded += 1;
        return { bytes: PNG_BYTES };
      },
    });
    await assert.rejects(
      () => downloadDocumentImage({ api, documentId: 'doxcnA', blockId: 'img1', dir: '/tmp/dsh-test-doc-image' }),
      item.pattern,
    );
    assert.equal(downloaded, 0, '块校验不过时不应调下载接口');
  }
});

test('下载文档图片：超过 10 MB 或不是图片格式时拒绝且不落盘', async () => {
  await withTempDir(async (dir) => {
    const oversized = fakeApi({
      async listBlocks() {
        return { blocks: [{ block_id: 'img1', block_type: 27, image: { token: 't' } }], hasMore: false };
      },
      async downloadMedia() {
        return { bytes: new Uint8Array(10 * 1024 * 1024 + 1), contentType: 'image/png' };
      },
    });
    await assert.rejects(
      () => downloadDocumentImage({ api: oversized, documentId: 'doxcnA', blockId: 'img1', dir: dir.path }),
      /超过 10 MB/,
    );

    const notImage = fakeApi({
      async listBlocks() {
        return { blocks: [{ block_id: 'img1', block_type: 27, image: { token: 't' } }], hasMore: false };
      },
      async downloadMedia() {
        return { bytes: Buffer.from('not an image'), contentType: 'text/plain' };
      },
    });
    await assert.rejects(
      () => downloadDocumentImage({ api: notImage, documentId: 'doxcnA', blockId: 'img1', dir: dir.path }),
      /不是受支持的图片格式/,
    );
  });
});

test('下载文档图片：真实端口流式超限时给出 10 MB 友好文案并提前停止', async () => {
  await withTempDir(async (dir) => {
    let chunks = 0;
    const realApi = createSdkLarkDocsApi({
      client: {
        docx: { v1: {} },
        wiki: { v2: {} },
        drive: {
          v1: {
            media: {
              download: async () => ({
                getReadableStream: () => Readable.from((function* (): Generator<Buffer> {
                  for (let index = 0; index < 20; index += 1) {
                    chunks += 1;
                    yield Buffer.alloc(1024 * 1024);
                  }
                })()),
              }),
            },
          },
        },
      } as unknown as SdkDocsClientLike,
    });
    const api: LarkDocsApi = {
      ...realApi,
      async listBlocks() {
        return { blocks: [{ block_id: 'img1', block_type: 27, image: { token: 'boximg' } }], hasMore: false };
      },
    };
    await assert.rejects(
      () => downloadDocumentImage({ api, documentId: 'doxcnA', blockId: 'img1', dir: dir.path }),
      /图片超过 10 MB，未能下载/,
    );
    assert.ok(chunks <= 11, `超限即停，不应读完 20 MB（实际 ${chunks} 块）`);
  });
});

test('错误文案：图片下载的权限与失效分开说', () => {
  assert.match(
    describeDocError(new LarkFailure({ kind: 'other', status: 403 }), 'image'),
    /docs:document\.media:download/,
  );
  assert.match(
    describeDocError(new LarkFailure({ kind: 'auth', code: 99991672 }), 'image'),
    /docs:document\.media:download/,
  );
  assert.match(
    describeDocError(new LarkFailure({ kind: 'other', status: 404 }), 'image'),
    /下载权限/,
  );
});
