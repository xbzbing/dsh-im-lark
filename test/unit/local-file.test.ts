import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { test } from 'node:test';

import { readLocalFile } from '../../src/host/local-file.ts';
import { withTempDir } from './helpers/temp.ts';

const signal = () => new AbortController().signal;

test('本机文件：正常读普通文件，按大小上限拦', async () => {
  await withTempDir(async (dir) => {
    const path = dir.at('a.txt');
    await writeFile(path, 'hello');
    assert.equal(new TextDecoder().decode(await readLocalFile(path, 1024, '文件', signal())), 'hello');
    await assert.rejects(readLocalFile(path, 2, '文件', signal()), /超过/);
  });
});

test('本机文件：状态目录（含子目录）里的文件不能发送', async () => {
  await withTempDir(async (dir) => {
    const state = dir.at('state');
    await mkdir(state, { recursive: true });
    const secret = dir.at('state', 'credentials.json');
    await writeFile(secret, '{"appSecret":"x"}');

    await assert.rejects(
      readLocalFile(secret, 1_000, '文件', signal(), { denyDirs: [state] }),
      /状态目录/,
    );
  });
});

test('本机文件：符号链接指到状态目录时也能拦住', async () => {
  await withTempDir(async (dir) => {
    const state = dir.at('state');
    await mkdir(state, { recursive: true });
    const secret = dir.at('state', 'credentials.json');
    await writeFile(secret, '{"appSecret":"x"}');
    const link = dir.at('innocent.txt');
    await symlink(secret, link);

    await assert.rejects(
      readLocalFile(link, 1_000, '文件', signal(), { denyDirs: [state] }),
      /状态目录/,
    );
  });
});

test('本机文件：同名前缀的兄弟目录不算状态目录', async () => {
  await withTempDir(async (dir) => {
    const state = dir.at('state');
    await mkdir(state, { recursive: true });
    const sibling = dir.at('state-backup');
    await mkdir(sibling);
    const path = dir.at('state-backup', 'notes.txt');
    await writeFile(path, 'ok');

    const bytes = await readLocalFile(path, 1_000, '文件', signal(), { denyDirs: [state] });
    assert.equal(new TextDecoder().decode(bytes), 'ok');
  });
});
