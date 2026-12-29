import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';

const root = new URL('../../', import.meta.url);

test('客户端：源码不加载任何 Harness Client 包', async () => {
  const dir = new URL('src/client/', root);
  const files = await readdir(dir, { recursive: true });
  const load = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"]@deepseek-ai\//;
  for (const file of files) {
    if (!file.endsWith('.ts')) continue;
    const text = await readFile(new URL(file, dir), 'utf8');
    assert.equal(load.test(text), false, `${file} 不得加载 @deepseek-ai/* 客户端包`);
  }
});

test('客户端：构建产物不向宿主请求 Harness Client 包', async () => {
  const bundle = await readFile(new URL('lib/client.js', root), 'utf8');
  assert.equal(bundle.includes('@deepseek-ai/'), false);
  assert.match(bundle, /require\(["']react-dom["']\)/);
});
