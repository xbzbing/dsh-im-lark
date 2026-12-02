import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSdkLarkAppInfoApi, unavailableAppInfoApi } from '../../src/host/lark/app-info.ts';
import { LarkFailure } from '../../src/host/lark/errors.ts';

test('应用信息：查 me 的 scopes，过滤空 scope，保留描述与等级', async () => {
  let payload: unknown;
  const api = createSdkLarkAppInfoApi({
    client: {
      application: {
        v6: {
          application: {
            async get(input) {
              payload = input;
              return {
                code: 0,
                msg: 'success',
                data: {
                  app: {
                    app_id: 'cli_test',
                    scopes: [
                      { scope: 'im:message:send_as_bot', description: '发消息', level: 1, token_types: ['TENANT'] },
                      { scope: '', description: '空', level: 1 },
                      { description: '缺 scope', level: 2 },
                    ],
                  },
                },
              };
            },
          },
        },
      },
    },
  });

  const result = await api.getScopes();
  assert.deepEqual(payload, { path: { app_id: 'me' }, params: { lang: 'zh_cn' } });
  assert.equal(result.appId, 'cli_test');
  assert.deepEqual(result.scopes, [
    { scope: 'im:message:send_as_bot', description: '发消息', level: 1, tokenTypes: ['tenant'] },
  ]);
});

test('应用信息：业务错误码抛 LarkFailure；未装配时明确失败', async () => {
  const api = createSdkLarkAppInfoApi({
    client: {
      application: {
        v6: {
          application: {
            async get() {
              return { code: 210508, msg: 'insufficient permission level' };
            },
          },
        },
      },
    },
  });
  await assert.rejects(api.getScopes(), (error: unknown) => error instanceof LarkFailure && error.code === 210508);
  await assert.rejects(unavailableAppInfoApi('测试未注入').getScopes(), /测试未注入/);
});

test('应用信息：缺少 app 或 scopes 时按失败处理，不伪装成空权限', async () => {
  const make = (data: unknown) => createSdkLarkAppInfoApi({
    client: {
      application: {
        v6: {
          application: {
            async get() {
              return { code: 0, data };
            },
          },
        },
      },
    },
  });

  await assert.rejects(make({}).getScopes(), /缺少 app/);
  await assert.rejects(make({ app: { app_id: 'cli_test' } }).getScopes(), /缺少 scopes/);
});
