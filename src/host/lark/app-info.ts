/**
 * 应用信息端口：只取「应用已开通的权限」。
 *
 * 平台接口是 `GET /open-apis/application/v6/applications/:app_id`，查自己可以
 * 把 app_id 填 `me`。它同时是权限读取的前置条件：应用需要有
 * `application:application:self_manage`（或 `admin:app.info:readonly`）。
 *
 * 与 `docs.ts` 一样，这里只描述插件用到的动作，SDK 类型收在结构类型里，
 * 不把 `@larksuiteoapi/node-sdk` 泄漏到 `lark/` 之外。
 */

import { LarkFailure, failureOfCode } from './errors.ts';

/** SDK 的应用客户端只用到这一个动作。 */
export interface SdkAppInfoClientLike {
  application: {
    v6: {
      application: {
        get(payload: unknown): Promise<unknown>;
      };
    };
  };
}

export interface LarkAppScope {
  scope: string;
  description: string;
  /** 1 普通、2 高级、3 超敏感；0 未知。 */
  level: number;
  /**
   * 这个 scope 能用哪种 token 调用：`tenant` / `user`。
   *
   * 本插件只有应用身份（tenant token），`user` 专属 scope 即使出现在列表里也调不通；
   * 平台不返回该字段时保留 undefined，调用方按「未知，不拦」处理。
   */
  tokenTypes?: string[];
}

export interface LarkAppScopes {
  appId?: string;
  scopes: LarkAppScope[];
}

export interface LarkAppInfoApi {
  getScopes(input?: { lang?: 'zh_cn' | 'en_us' | 'ja_jp' }): Promise<LarkAppScopes>;
}

interface RawEnvelope {
  code?: number;
  msg?: string;
  data?: unknown;
}

function unwrap(raw: unknown): Record<string, unknown> {
  if (raw === null || raw === undefined) {
    throw new LarkFailure({ kind: 'other', message: '获取应用信息: 平台返回空响应' });
  }
  const value = raw as RawEnvelope;
  if (typeof value.code === 'number' && value.code !== 0) {
    throw failureOfCode(value.code, `获取应用信息: ${value.msg ?? '未知错误'}`);
  }
  if (value.data !== null && typeof value.data === 'object') {
    return value.data as Record<string, unknown>;
  }
  return value as Record<string, unknown>;
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function createSdkLarkAppInfoApi(input: { client: SdkAppInfoClientLike }): LarkAppInfoApi {
  const { client } = input;
  return {
    async getScopes({ lang = 'zh_cn' } = {}) {
      const data = unwrap(
        await client.application.v6.application.get({
          path: { app_id: 'me' },
          params: { lang },
        }),
      );
      const app = objectOf(data.app);
      if (app === undefined) {
        throw new LarkFailure({ kind: 'other', message: '获取应用信息: 响应缺少 app' });
      }
      const appId = typeof app.app_id === 'string' && app.app_id !== '' ? app.app_id : undefined;
      if (!Array.isArray(app.scopes)) {
        throw new LarkFailure({ kind: 'other', message: '获取应用信息: 响应缺少 scopes' });
      }
      const scopes = app.scopes
        .map((item) => objectOf(item))
        .filter((item): item is Record<string, unknown> => item !== undefined)
        .map((item) => ({
          scope: typeof item.scope === 'string' ? item.scope : '',
          description: typeof item.description === 'string' ? item.description : '',
          level: typeof item.level === 'number' ? item.level : 0,
          ...(Array.isArray(item.token_types)
            ? {
                tokenTypes: item.token_types
                  .filter((token): token is string => typeof token === 'string' && token !== '')
                  .map((token) => token.toLowerCase()),
              }
            : {}),
        }))
        .filter((item) => item.scope !== '');
      return { ...(appId === undefined ? {} : { appId }), scopes };
    },
  };
}

export function unavailableAppInfoApi(reason = '应用信息 API 未装配'): LarkAppInfoApi {
  return {
    async getScopes(): Promise<never> {
      throw new LarkFailure({ kind: 'other', message: reason });
    },
  };
}
