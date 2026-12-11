import assert from 'node:assert/strict';
import { test } from 'node:test';

import { IMAGE_KEY_CACHE_MAX, PLACEHOLDER, prepareDeliveryImages, safeAlt } from '../../src/host/inline-delivery.ts';
import type { Delivery, DeliveryImage } from '../../src/host/protocol.ts';

/** 一段固定的 base64：内容不同就换首字节，用来验证「按内容去重」。 */
function data(seed: number): string {
  return Buffer.from([seed, 1, 2, 3]).toString('base64');
}

function delivery(body: string, images: DeliveryImage[]): Delivery {
  return { protocol: 'my-superagent/v1', id: 'dlv_1', recipient: 'oc_1', intent: 'result', title: '回答', body, images };
}

/** 假的 upload：记录每次上传的文件名，按顺序给 key。 */
function ports(): { uploads: string[]; upload(bytes: Uint8Array, fileName: string): Promise<string> } {
  const uploads: string[] = [];
  return {
    uploads,
    async upload(_bytes, fileName) {
      uploads.push(fileName);
      return `img_key_${uploads.length}`;
    },
  };
}

test('交付内联：锚点换成 image_key，没有锚点的图片仍然单发', async () => {
  const fake = ports();
  const prepared = await prepareDeliveryImages(
    delivery('上图\n\n{{dsh-image:1}}\n\n下图', [
      { mediaType: 'image/png', data: data(1), name: 'a.png', placeholder: '{{dsh-image:1}}', alt: '架构图' },
      { mediaType: 'image/png', data: data(2), name: 'b.png' },
    ]),
    fake,
    new Map(),
  );

  assert.equal(prepared.inlined, 1);
  assert.equal(prepared.body, '上图\n\n![架构图](img_key_1)\n\n下图');
  assert.deepEqual(fake.uploads, ['a.png']);
  assert.deepEqual(prepared.separate.map((image) => image.name), ['b.png']);
  assert.deepEqual(prepared.all.map((image) => image.name), ['a.png', 'b.png']);
  // 单发的图片不带锚点字段：出站只认字节、类型与文件名。
  assert.equal(prepared.separate[0]!.placeholder, undefined);
});

test('交付内联：替代文字里的方括号与换行不会破坏图片语法', async () => {
  const fake = ports();
  const prepared = await prepareDeliveryImages(
    delivery('{{dsh-image:1}}', [
      {
        mediaType: 'image/png',
        data: data(1),
        placeholder: '{{dsh-image:1}}',
        alt: '截图[1]\n第二行',
      },
    ]),
    fake,
    new Map(),
  );

  assert.equal(prepared.body, '![截图1 第二行](img_key_1)');
  assert.match(prepared.body, /^!\[[^\]\n]*\]\([^)\n]+\)$/);
});

test('交付内联：替代文字缺省时依次退回 name 与「图片」', async () => {
  const withName = await prepareDeliveryImages(
    delivery('{{dsh-image:1}}', [{ mediaType: 'image/png', data: data(1), name: '报表.png', placeholder: '{{dsh-image:1}}' }]),
    ports(),
    new Map(),
  );
  assert.equal(withName.body, '![报表.png](img_key_1)');

  const bare = await prepareDeliveryImages(
    delivery('{{dsh-image:1}}', [{ mediaType: 'image/png', data: data(1), placeholder: '{{dsh-image:1}}' }]),
    ports(),
    new Map(),
  );
  assert.equal(bare.body, '![图片](img_key_1)');
});

test('交付内联：同一份内容只上传一次，不同内容各传一次', async () => {
  const fake = ports();
  const cache = new Map<string, string>();
  const prepared = await prepareDeliveryImages(
    delivery('{{dsh-image:1}}\n\n{{dsh-image:2}}\n\n{{dsh-image:3}}', [
      { mediaType: 'image/png', data: data(1), name: 'a.png', placeholder: '{{dsh-image:1}}' },
      { mediaType: 'image/png', data: data(1), name: 'b.png', placeholder: '{{dsh-image:2}}' },
      { mediaType: 'image/png', data: data(2), name: 'c.png', placeholder: '{{dsh-image:3}}' },
    ]),
    fake,
    cache,
  );

  assert.deepEqual(fake.uploads, ['a.png', 'c.png']);
  assert.equal(prepared.inlined, 3);
  assert.equal(prepared.body, '![a.png](img_key_1)\n\n![b.png](img_key_1)\n\n![c.png](img_key_2)');

  // 流式修订重投同一批图片：全部命中缓存，不再上传。
  const again = await prepareDeliveryImages(
    delivery('{{dsh-image:1}}', [{ mediaType: 'image/png', data: data(1), name: 'a.png', placeholder: '{{dsh-image:1}}' }]),
    fake,
    cache,
  );
  assert.deepEqual(fake.uploads, ['a.png', 'c.png']);
  assert.equal(again.body, '![a.png](img_key_1)');
});

test('交付内联：上传失败时正文留说明文字，图片不再冒险重发', async () => {
  const prepared = await prepareDeliveryImages(
    delivery('上图\n\n{{dsh-image:1}}\n\n下图', [
      { mediaType: 'image/png', data: data(1), name: 'a.png', placeholder: '{{dsh-image:1}}', alt: '架构图' },
    ]),
    { upload: async () => Promise.reject(new Error('上传失败')) },
    new Map(),
  );

  assert.equal(prepared.inlined, 0);
  assert.equal(prepared.body, '上图\n\n（架构图：图片没能发送）\n\n下图');
  assert.doesNotMatch(prepared.body, /\{\{dsh-image:/);
  // 同一个上传接口刚失败过：再单发一次只会把整条交付拖成失败，所以只留说明文字。
  assert.deepEqual(prepared.separate, []);
  assert.deepEqual(prepared.all, []);
});

test('交付内联：锚点不在正文里时不丢图，只留说明文字', async () => {
  const prepared = await prepareDeliveryImages(
    delivery('正文里没有锚点', [
      { mediaType: 'image/png', data: data(1), name: 'a.png', placeholder: '{{dsh-image:1}}' },
    ]),
    ports(),
    new Map(),
  );

  assert.equal(prepared.inlined, 0);
  assert.equal(prepared.body, '正文里没有锚点');
  assert.deepEqual(prepared.separate.map((image) => image.name), ['a.png']);
});

test('交付内联：正文里未列出的裸锚点也换成说明文字，不漏给用户', async () => {
  const prepared = await prepareDeliveryImages(
    delivery('模型自己写的 {{dsh-image:9}} 占位', [
      { mediaType: 'image/png', data: data(1), name: 'a.png', placeholder: '{{dsh-image:1}}' },
    ]),
    ports(),
    new Map(),
  );

  assert.doesNotMatch(prepared.body, /\{\{dsh-image:/);
  assert.match(prepared.body, /（图片占位没有对应的图片，已忽略）/);
  assert.doesNotMatch(prepared.noteBody, /\{\{dsh-image:/);
});

test('交付内联：noteBody 全是说明文字，供卡片装不下时降级', async () => {
  const prepared = await prepareDeliveryImages(
    delivery('前\n\n{{dsh-image:1}}\n\n后', [
      { mediaType: 'image/png', data: data(1), name: 'a.png', placeholder: '{{dsh-image:1}}', alt: '架构图' },
    ]),
    ports(),
    new Map(),
  );

  assert.equal(prepared.body, '前\n\n![架构图](img_key_1)\n\n后');
  assert.equal(prepared.noteBody, '前\n\n（架构图：图片单独发送）\n\n后');
  assert.doesNotMatch(prepared.noteBody, /img_key_/);
});

test('交付内联：编号允许两位，不被单数字规则漏掉', () => {
  const matches = [...'{{dsh-image:1}} {{dsh-image:10}} {{dsh-image:99}} {{dsh-image:100}}'.matchAll(PLACEHOLDER)].map(
    (match) => match[0],
  );
  assert.deepEqual(matches, ['{{dsh-image:1}}', '{{dsh-image:10}}', '{{dsh-image:99}}']);
});

test('交付内联：没有图片的交付原样返回，不碰正文', async () => {
  const prepared = await prepareDeliveryImages(delivery('纯文字，含 {{dsh-image:1}} 字样', []), ports(), new Map());
  assert.equal(prepared.inlined, 0);
  assert.deepEqual(prepared.separate, []);
  assert.deepEqual(prepared.all, []);
  assert.equal(prepared.body, '纯文字，含 {{dsh-image:1}} 字样');
});

test('交付内联：缓存有界，超出上限淘汰最旧的一条', async () => {
  const cache = new Map<string, string>();
  const fake = ports();
  const total = IMAGE_KEY_CACHE_MAX + 2;
  for (let index = 0; index < total; index += 1) {
    await prepareDeliveryImages(
      delivery('{{dsh-image:1}}', [
        { mediaType: 'image/png', data: data(index), name: `img-${index}.png`, placeholder: '{{dsh-image:1}}' },
      ]),
      fake,
      cache,
    );
  }
  assert.equal(cache.size, IMAGE_KEY_CACHE_MAX);
  assert.equal(fake.uploads.length, total);
});

test('替代文字：压成一行、去掉会破坏语法的字符、超长截断', () => {
  assert.equal(safeAlt('正常文案'), '正常文案');
  assert.equal(safeAlt('a]b[c\\d'), 'abcd');
  assert.equal(safeAlt('第一行\n第二行\t第三行'), '第一行 第二行 第三行');
  assert.equal(safeAlt('   '), '');
  assert.equal(safeAlt(undefined), '');
  const long = safeAlt('长'.repeat(200));
  assert.ok(long.length <= 80);
  assert.ok(long.endsWith('…'));
});
