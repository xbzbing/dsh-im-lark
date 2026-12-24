import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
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
    const routes = new InboundRouteStore({ max: 2 });
    await routes.remember('k1', 'oc_1', 'om_1');
    await routes.remember('k2', 'oc_2', 'om_2');
    await routes.remember('k3', 'oc_3', 'om_3');
    assert.equal(await routes.lookup('k1'), undefined);
    assert.deepEqual(await routes.lookup('k2'), { chatId: 'oc_2', platformMessageId: 'om_2' });

    await writeFile(temp.at('inbound-routes-cli_a.json'), '{not json');
    const broken = new InboundRouteStore({ dataDir: temp.path, appId: 'cli_a' });
    assert.equal(await broken.lookup('k2'), undefined);
  });
});
