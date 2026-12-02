import assert from 'node:assert/strict';
import { mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { test } from 'node:test';

import { pruneInbox, saveInboundMedia } from '../../src/host/inbound-media.ts';
import { withTempDir } from './helpers/temp.ts';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

test('入站附件：图片与文件落到 inbox/<messageId>，文件名只留叶子名', async () => {
  await withTempDir(async (dir) => {
    const saved = await saveInboundMedia({
      dir: dir.path,
      messageId: 'om_1',
      images: [{ mediaType: 'image/png', data: PNG.toString('base64'), name: '截图.png' }],
      files: [
        {
          name: '../../报告.pdf',
          mediaType: 'application/pdf',
          data: Buffer.from('pdf-bytes').toString('base64'),
        },
      ],
    });

    assert.equal(saved.failed, 0);
    assert.deepEqual(saved.images, [dir.at('inbox', 'om_1', '截图.png')]);
    assert.deepEqual(saved.files, [dir.at('inbox', 'om_1', '报告.pdf')]);
    assert.deepEqual(await readFile(saved.images[0]!), PNG);
    assert.equal(await readFile(saved.files[0]!, 'utf8'), 'pdf-bytes');

    const fileMode = (await stat(saved.images[0]!)).mode & 0o777;
    assert.equal(fileMode, 0o600);
  });
});

test('入站附件：同名附件加序号，不互相覆盖', async () => {
  await withTempDir(async (dir) => {
    const saved = await saveInboundMedia({
      dir: dir.path,
      messageId: 'om_dup',
      images: [
        { mediaType: 'image/png', data: PNG.toString('base64'), name: '图片.png' },
        { mediaType: 'image/png', data: Buffer.from([1, 2, 3]).toString('base64'), name: '图片.png' },
      ],
    });

    assert.deepEqual(
      saved.images.map((path) => path.slice(path.lastIndexOf('/') + 1)),
      ['图片.png', '图片-2.png'],
    );
  });
});

test('入站附件：大小写不同的同名附件也加序号（大小写不敏感文件系统）', async () => {
  await withTempDir(async (dir) => {
    const saved = await saveInboundMedia({
      dir: dir.path,
      messageId: 'om_case',
      images: [
        { mediaType: 'image/png', data: Buffer.from([1]).toString('base64'), name: 'Image.png' },
        { mediaType: 'image/png', data: Buffer.from([2]).toString('base64'), name: 'image.png' },
      ],
    });

    assert.equal(saved.failed, 0);
    assert.notEqual(saved.images[0], saved.images[1]);
    assert.deepEqual(await readFile(saved.images[0]!), Buffer.from([1]));
    assert.deepEqual(await readFile(saved.images[1]!), Buffer.from([2]));
  });
});

test('入站附件：清理过保留期与超出条数上限的旧目录', async () => {
  await withTempDir(async (dir) => {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const make = async (name: string, ageMs: number) => {
      const path = dir.at('inbox', name);
      await mkdir(path, { recursive: true });
      await writeFile(`${path}/a.png`, 'x');
      const stamp = new Date(now - ageMs);
      await utimes(path, stamp, stamp);
      return path;
    };

    const old = await make('om_old', 10 * day);
    const recent = await make('om_recent', day);
    const middle = await make('om_middle', 3 * day);

    assert.equal(await pruneInbox(dir.path, { now }), 1, '超过 7 天的目录被删');
    await assert.rejects(stat(old));
    assert.equal((await stat(recent)).isDirectory(), true);

    assert.equal(await pruneInbox(dir.path, { now, keepMax: 1 }), 1, '超出台数上限的按时间淘汰');
    assert.equal((await stat(recent)).isDirectory(), true);
    await assert.rejects(stat(middle));
  });
});

test('入站附件：没有名字时按媒体类型补默认名', async () => {
  await withTempDir(async (dir) => {
    const saved = await saveInboundMedia({
      dir: dir.path,
      messageId: 'om_noname',
      images: [{ mediaType: 'image/jpeg', data: PNG.toString('base64') }],
    });

    assert.equal(saved.images[0]!.endsWith('图片-1.jpg'), true);
  });
});

test('入站附件：单个写失败不影响其他附件', async () => {
  await withTempDir(async (dir) => {
    // 先占住目标名（目录不能当文件覆盖），让第一张图写失败。
    await mkdir(dir.at('inbox', 'om_bad', '坏图.png'), { recursive: true });

    const warnings: string[] = [];
    const saved = await saveInboundMedia({
      dir: dir.path,
      messageId: 'om_bad',
      images: [{ mediaType: 'image/png', data: PNG.toString('base64'), name: '坏图.png' }],
      files: [{ name: '好文件.txt', data: Buffer.from('ok').toString('base64') }],
      logger: { warn: (...args) => warnings.push(args.join(' ')) },
    });

    assert.equal(saved.failed, 1);
    assert.deepEqual(saved.images, []);
    assert.equal(saved.files.length, 1);
    assert.equal(await readFile(saved.files[0]!, 'utf8'), 'ok');
    assert.equal(warnings.length, 1);
  });
});

test('入站附件：messageId 里的路径字符不会改变落点', async () => {
  await withTempDir(async (dir) => {
    const saved = await saveInboundMedia({
      dir: dir.path,
      messageId: '../../om/escape',
      images: [{ mediaType: 'image/png', data: PNG.toString('base64'), name: 'a.png' }],
    });

    const path = saved.images[0]!;
    const folder = path.slice(0, path.lastIndexOf('/'));
    assert.equal(folder.startsWith(`${dir.path}/inbox/`), true);
    assert.equal(folder.slice(`${dir.path}/inbox/`.length).includes('/'), false);
  });
});
