import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import { test } from 'node:test';

import { InboundRouteStore } from '../../src/host/state/inbound-routes.ts';
import { KnownGroupsStore } from '../../src/host/state/known-groups.ts';
import { fakeClock, withTempDir } from './helpers/temp.ts';

test('已知群：落盘后新实例可读，按应用隔离', async () => {
  await withTempDir(async (temp) => {
    const first = new KnownGroupsStore({ dataDir: temp.path, appId: 'cli_a' });
    await first.remember('oc_group');
    assert.equal(await first.has('oc_group'), true);

    const reopened = new KnownGroupsStore({ dataDir: temp.path, appId: 'cli_a' });
    assert.equal(await reopened.has('oc_group'), true);
    const otherApp = new KnownGroupsStore({ dataDir: temp.path, appId: 'cli_b' });
    assert.equal(await otherApp.has('oc_group'), false);
    await otherApp.remember('oc_other');
    const switchedBack = new KnownGroupsStore({ dataDir: temp.path, appId: 'cli_a' });
    assert.equal(await switchedBack.has('oc_group'), true, '切回旧应用仍保留它自己的已知群');
    assert.equal(await switchedBack.has('oc_other'), false);
    const otherAgain = new KnownGroupsStore({ dataDir: temp.path, appId: 'cli_b' });
    assert.equal(await otherAgain.has('oc_other'), true);
  });
});

test('已知群：有上限并按最近 @ 淘汰，过期后不再放行', async () => {
  const clock = fakeClock();
  const groups = new KnownGroupsStore({ max: 2, ttlMs: 100, now: clock.now });
  await groups.remember('oc_1');
  await groups.remember('oc_2');
  await groups.remember('oc_3');
  assert.equal(await groups.has('oc_1'), false);
  assert.equal(await groups.has('oc_2'), true);
  assert.equal(await groups.has('oc_3'), true);
  clock.advance(101);
  assert.equal(await groups.has('oc_2'), false);
  assert.equal(await groups.has('oc_3'), false);
});

test('入站路由：落盘后新实例可读，按应用隔离，过期后失效', async () => {
  await withTempDir(async (temp) => {
    const clock = fakeClock();
    const first = new InboundRouteStore({ dataDir: temp.path, appId: 'cli_a', ttlMs: 100, now: clock.now });
    await first.remember('oc_group:om_1', 'oc_group', 'om_1');
    assert.deepEqual(await first.lookup('oc_group:om_1'), { chatId: 'oc_group', platformMessageId: 'om_1' });

    const reopened = new InboundRouteStore({ dataDir: temp.path, appId: 'cli_a', ttlMs: 100, now: clock.now });
    assert.deepEqual(await reopened.lookup('oc_group:om_1'), { chatId: 'oc_group', platformMessageId: 'om_1' });
    const otherApp = new InboundRouteStore({ dataDir: temp.path, appId: 'cli_b', ttlMs: 100, now: clock.now });
    assert.equal(await otherApp.lookup('oc_group:om_1'), undefined);

    clock.advance(101);
    assert.equal(await reopened.lookup('oc_group:om_1'), undefined);
  });
});

test('入站路由：有上限，损坏的状态文件按空处理', async () => {
  await withTempDir(async (temp) => {
    const routes = new InboundRouteStore({ dataDir: temp.path, appId: 'cli_a', max: 2 });
    await routes.remember('k1', 'oc_1', 'om_1');
    await routes.remember('k2', 'oc_2', 'om_2');
    await routes.remember('k3', 'oc_3', 'om_3');
    assert.equal(await routes.lookup('k1'), undefined);
    assert.deepEqual(await routes.lookup('k2'), { chatId: 'oc_2', platformMessageId: 'om_2' });

    await routes.remember('k4', 'oc_4', 'om_4', { persist: true });
    // 未损坏时应当能读回来，否则下面的「读不到」证明不了任何事。
    const readable = new InboundRouteStore({ dataDir: temp.path, appId: 'cli_a' });
    assert.deepEqual(await readable.lookup('k4'), { chatId: 'oc_4', platformMessageId: 'om_4' });

    const file = (await readdir(temp.path)).find((name) => name.startsWith('inbound-routes'));
    assert.ok(file !== undefined, '群路由应当落盘');
    await writeFile(temp.at(file), '{not json');
    const broken = new InboundRouteStore({ dataDir: temp.path, appId: 'cli_a' });
    assert.equal(await broken.lookup('k4'), undefined);
  });
});

test('状态文件：文件名不带完整 App ID，避免路径进日志时泄漏', async () => {
  await withTempDir(async (temp) => {
    const appId = 'cli_aaaabbbbccccddddeeee';
    const groups = new KnownGroupsStore({ dataDir: temp.path, appId });
    await groups.remember('oc_group');
    const routes = new InboundRouteStore({ dataDir: temp.path, appId });
    await routes.remember('oc_group:om_1', 'oc_group', 'om_1', { persist: true });

    const files = await readdir(temp.path);
    assert.equal(files.length, 2);
    for (const file of files) {
      assert.ok(!file.includes(appId), `状态文件名不能带完整 App ID：${file}`);
    }
    // 隔离仍然成立：换一个应用看到的是它自己的文件。
    const otherApp = new KnownGroupsStore({ dataDir: temp.path, appId: 'cli_other' });
    assert.equal(await otherApp.has('oc_group'), false);
  });
});

test('入站路由：单聊路由不落盘，群路由落盘时不顺带写入', async () => {
  await withTempDir(async (temp) => {
    const now = (): number => 1_700_000_000_000;
    const routes = new InboundRouteStore({ dataDir: temp.path, appId: 'cli_a', now });
    await routes.remember('oc_dm:om_dm', 'oc_dm', 'om_dm', { persist: false });
    assert.deepEqual(await routes.lookup('oc_dm:om_dm'), { chatId: 'oc_dm', platformMessageId: 'om_dm' });
    assert.deepEqual(await readdir(temp.path), [], '单聊路由不落盘');

    await routes.remember('oc_group:om_g', 'oc_group', 'om_g', { persist: true });
    const reopened = new InboundRouteStore({ dataDir: temp.path, appId: 'cli_a', now });
    assert.deepEqual(await reopened.lookup('oc_group:om_g'), { chatId: 'oc_group', platformMessageId: 'om_g' });
    assert.equal(await reopened.lookup('oc_dm:om_dm'), undefined, '单聊路由不能被群路由顺带写进磁盘');
  });
});
