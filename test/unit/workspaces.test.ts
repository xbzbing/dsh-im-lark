import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Workspaces, sessionDirectoryOf } from '../../src/host/workspaces.ts';

test('工作区：按 id 找路径，找不到时退回插件默认目录', () => {
  const workspaces = new Workspaces({ dir: '/tmp/dsh-im-lark-default' });
  workspaces.attach({
    list: () => [
      { id: 'ws_1', title: '项目一', path: '/tmp/project-1' },
      { id: 'ws_2', title: '项目二', path: '/tmp/project-2' },
    ],
  });

  assert.equal(workspaces.pathOf('ws_1'), '/tmp/project-1');
  assert.equal(workspaces.pathOf('ws_2'), '/tmp/project-2');
  assert.equal(workspaces.pathOf('ws_missing'), '/tmp/dsh-im-lark-default');
  assert.equal(workspaces.pathOf(''), '/tmp/dsh-im-lark-default');
});

test('工作区：宿主不提供列表时用默认目录，不抛错', () => {
  const workspaces = new Workspaces({ dir: '/tmp/dsh-im-lark-default' });
  workspaces.attach(null);

  assert.equal(workspaces.pathOf('ws_1'), '/tmp/dsh-im-lark-default');
  assert.equal(workspaces.dir, '/tmp/dsh-im-lark-default');
});

test('工作目录服务：按会话取当前目录，服务缺失/形状不符/抛错时回退', () => {
  const session = { id: 's1' };
  assert.equal(sessionDirectoryOf(null, { session }), undefined);
  assert.equal(sessionDirectoryOf({ get: () => '/workspace/current' }, { session }), '/workspace/current');
  assert.equal(sessionDirectoryOf({ get: () => 'relative/path' }, { session }), undefined);
  assert.equal(sessionDirectoryOf({ get: () => { throw new Error('boom'); } }, { session }), undefined);
  assert.equal(sessionDirectoryOf({ get: () => '/workspace/current' }, {}), undefined);
});
