import assert from 'node:assert/strict';
import { test } from 'node:test';

import { inlineLocalImages } from '../../src/host/inline-images.ts';
import type { InlineImagePorts } from '../../src/host/inline-images.ts';

function ports(options: {
  bytes?: Uint8Array;
  upload?: (bytes: Uint8Array, fileName: string) => Promise<string>;
  read?: (path: string) => Promise<Uint8Array>;
} = {}): InlineImagePorts & { uploaded: string[]; read: (path: string) => Promise<Uint8Array> } {
  const uploaded: string[] = [];
  return {
    uploaded,
    read: options.read ?? (async () => options.bytes ?? new Uint8Array([1, 2, 3])),
    async upload(bytes, fileName) {
      uploaded.push(fileName);
      if (options.upload !== undefined) return options.upload(bytes, fileName);
      return `img_key_${uploaded.length}`;
    },
  };
}

test('内联：按原位置替换本地图片，并保留说明文字', async () => {
  const fake = ports();
  const result = await inlineLocalImages(
    '第一段\n\n![截图](/tmp/a.png)\n\n中间\n\n![第二张](</tmp/b b.jpg>)\n\n结尾',
    fake,
  );
  assert.equal(result.images, 2);
  assert.equal(
    result.text,
    '第一段\n\n![截图](img_key_1)\n\n中间\n\n![第二张](img_key_2)\n\n结尾',
  );
  assert.deepEqual(fake.uploaded, ['a.png', 'b b.jpg']);
});

test('内联：同一路径只上传一次，重复引用复用同一个 key', async () => {
  const fake = ports({ bytes: new Uint8Array([1]) });
  const result = await inlineLocalImages('![A](/tmp/a.png) 与 ![B](/tmp/a.png)', fake);
  assert.equal(result.images, 1);
  assert.deepEqual(fake.uploaded, ['a.png']);
  assert.equal(result.text, '![A](img_key_1) 与 ![B](img_key_1)');
});

test('内联：跳过代码块、行内代码与转义写法', async () => {
  const fake = ports();
  const result = await inlineLocalImages(
    [
      '示例：',
      '```md',
      '![不处理](/tmp/code.png)',
      '```',
      '行内 `![也不处理](/tmp/inline.png)` 结束。',
      '转义 \\![不处理](/tmp/escape.png)',
      '![处理](/tmp/real.png)',
    ].join('\n'),
    fake,
  );
  assert.equal(result.images, 1);
  assert.deepEqual(fake.uploaded, ['real.png']);
  assert.match(result.text, /!\[不处理\]\(\/tmp\/code\.png\)/);
  assert.match(result.text, /`!\[也不处理\]\(\/tmp\/inline\.png\)`/);
  assert.match(result.text, /\\!\[不处理\]\(\/tmp\/escape\.png\)/);
  assert.match(result.text, /!\[处理\]\(img_key_1\)/);
});

test('内联：没有语言标记的代码块也跳过', async () => {
  const fake = ports();
  const result = await inlineLocalImages(
    ['```', '![不处理](/tmp/fence.png)', '```', '![处理](/tmp/real.png)'].join('\n'),
    fake,
  );
  assert.equal(result.images, 1);
  assert.deepEqual(fake.uploaded, ['real.png']);
  assert.match(result.text, /!\[不处理\]\(\/tmp\/fence\.png\)/);
  assert.match(result.text, /!\[处理\]\(img_key_1\)/);
});

test('内联：并发调用互不影响', async () => {
  const make = (key: string): InlineImagePorts => ({
    read: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Uint8Array([1]);
    },
    upload: async () => key,
  });
  const [first, second] = await Promise.all([
    inlineLocalImages('![a](/tmp/a.png) ![b](/tmp/b.png)', make('k1')),
    inlineLocalImages('![c](/tmp/c.png) ![d](/tmp/d.png)', make('k2')),
  ]);
  assert.equal(first.text, '![a](k1) ![b](k1)');
  assert.equal(second.text, '![c](k2) ![d](k2)');
});

test('内联：file:// 路径解码后按本地文件处理', async () => {
  const fake = ports();
  const result = await inlineLocalImages('![x](file:///tmp/a%20b.png)', fake);
  assert.deepEqual(fake.uploaded, ['a b.png']);
  assert.equal(result.text, '![x](img_key_1)');
});

test('内联：远程地址与普通文本原样保留', async () => {
  const fake = ports();
  const text = '看图 ![x](https://example.com/a.png) 与 https://example.com/b.png';
  const result = await inlineLocalImages(text, fake);
  assert.equal(result.text, text);
  assert.equal(result.images, 0);
  assert.deepEqual(fake.uploaded, []);
});

test('内联：相对路径直接报错，避免图片被静默忽略', async () => {
  const fake = ports();
  await assert.rejects(
    inlineLocalImages('![x](image.png)', fake),
    /图片路径必须是本机绝对路径/,
  );
});

test('内联：不支持的扩展名报错', async () => {
  const fake = ports();
  await assert.rejects(
    inlineLocalImages('![x](/tmp/a.txt)', fake),
    /只支持 png\/jpg\/jpeg\/webp\/gif/,
  );
});

test('内联：超过单条图片数量上限时报错', async () => {
  const fake = ports();
  const text = [0, 1, 2, 3, 4].map((index) => `![x](/tmp/${index}.png)`).join('\n');
  await assert.rejects(inlineLocalImages(text, fake), /最多内嵌 4 张图片/);
});

test('内联：总字节超预算时报错', async () => {
  const fake = ports({ bytes: new Uint8Array(6 * 1024 * 1024) });
  const text = [0, 1, 2, 3].map((index) => `![x](/tmp/${index}.png)`).join('\n');
  await assert.rejects(inlineLocalImages(text, fake), /图片总大小超过 20 MB/);
});

test('内联：上传失败向上抛出，调用方不会继续发送', async () => {
  const fake = ports({
    upload: async () => {
      throw new Error('上传图片失败');
    },
  });
  await assert.rejects(inlineLocalImages('![x](/tmp/a.png)', fake), /上传图片失败/);
});
