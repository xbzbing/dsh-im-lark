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

test('工作区：DSH 0.4 从默认环境主目录取路径', () => {
  const workspaces = new Workspaces({ dir: '/tmp/dsh-im-lark-default' });
  workspaces.attach({
    list: () => [
      { id: 'ws_env_1', title: '项目一', defaultEnvironmentId: 'env_1' },
      { id: 'ws_env_2', title: '项目二', defaultEnvironmentId: 'env_2' },
    ],
    environments: {
      mainDirectory: (id) => id === 'env_1' ? '/tmp/project-env-1' : '/tmp/project-env-2',
    },
  });

  assert.deepEqual(workspaces.catalog().items, [
    { id: 'ws_env_1', title: '项目一', path: '/tmp/project-env-1' },
    { id: 'ws_env_2', title: '项目二', path: '/tmp/project-env-2' },
  ]);
  assert.equal(workspaces.pathOf('ws_env_2'), '/tmp/project-env-2');
  assert.equal(workspaces.pathOf('ws_missing'), '/tmp/dsh-im-lark-default');
});

test('工作区：环境读取失败时回退旧字段，不拖垮整张列表', () => {
  const workspaces = new Workspaces({ dir: '/tmp/dsh-im-lark-default' });
  workspaces.attach({
    list: () => [
      { id: 'ws_env', title: '环境优先', path: '/tmp/legacy-shadowed', defaultEnvironmentId: 'env_good' },
      { id: 'ws_legacy', title: '旧宿主', path: '/tmp/legacy' },
      { id: 'ws_missing_env', title: '环境丢失', path: '/tmp/fallback', defaultEnvironmentId: 'env_missing' },
      { id: 'ws_empty_env', title: '空目录', defaultEnvironmentId: 'env_empty' },
    ],
    environments: {
      mainDirectory: (id) => {
        if (id === 'env_good') return '/tmp/env-main';
        if (id === 'env_missing') throw new Error('EnvironmentUnknownError');
        return '';
      },
    },
  });

  assert.deepEqual(workspaces.catalog().items, [
    { id: 'ws_env', title: '环境优先', path: '/tmp/env-main' },
    { id: 'ws_legacy', title: '旧宿主', path: '/tmp/legacy' },
    { id: 'ws_missing_env', title: '环境丢失', path: '/tmp/fallback' },
    { id: 'ws_empty_env', title: '空目录', path: '' },
  ]);
  assert.equal(workspaces.pathOf('ws_env'), '/tmp/env-main');
  assert.equal(workspaces.pathOf('ws_legacy'), '/tmp/legacy');
  assert.equal(workspaces.pathOf('ws_missing_env'), '/tmp/fallback');
  assert.equal(workspaces.pathOf('ws_empty_env'), '/tmp/dsh-im-lark-default');
});

test('工作目录服务：按会话取当前目录，服务缺失/形状不符/抛错时回退', () => {
  const session = { id: 's1' };
  assert.equal(sessionDirectoryOf(null, { session }), undefined);
  assert.equal(sessionDirectoryOf({ get: () => '/workspace/current' }, { session }), '/workspace/current');
  assert.equal(sessionDirectoryOf({ get: () => 'relative/path' }, { session }), undefined);
  assert.equal(sessionDirectoryOf({ get: () => { throw new Error('boom'); } }, { session }), undefined);
  assert.equal(sessionDirectoryOf({ get: () => '/workspace/current' }, {}), undefined);
});
