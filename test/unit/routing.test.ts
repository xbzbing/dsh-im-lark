import assert from 'node:assert/strict';
import { test } from 'node:test';

import { LARK_CAPABILITIES } from '../../src/host/bridge.ts';
import { CoreRouting } from '../../src/host/routing.ts';
import type { MentionTarget } from '../../src/host/mention-source.ts';
import type { BridgeHandle, BridgeProvider, MySuperagentService, SignalDraft, SourceProvider } from '../../src/host/protocol.ts';
import type { LarkStack } from '../../src/host/stack.ts';

const DRAFT: SignalDraft = {
  sourceEventId: 'om_1',
  kind: 'im.mention',
  occurredAt: 1,
  subject: 'mention:lark:cli_test/oc_group/om_1',
  summary: 'hi',
};

function harness(options: { features?: string[]; registerFails?: boolean; noSources?: boolean } = {}) {
  let target: MentionTarget | undefined;
  let attached: BridgeHandle | undefined;
  let disposed = 0;
  let sourceDisposed = 0;
  let registered: SourceProvider | undefined;
  const emitted: SignalDraft[] = [];

  const handle: BridgeHandle = {
    id: 'lark:cli_test',
    protocol: 'my-superagent/v1',
    async receive() {
      return { accepted: true };
    },
    async answer() {
      return { accepted: true };
    },
    update() {},
    commands: () => [],
    isOwner: () => true,
    dispose() {},
  };
  const provider: BridgeProvider = {
    platform: 'lark',
    account: 'cli_test',
    protocol: ['my-superagent/v1'],
    capabilities: LARK_CAPABILITIES,
    async deliver() {
      return { deliveryId: 'd', status: 'failed', errorCode: 'other' };
    },
    health: () => ({ state: 'ok' }),
  };
  const stack = {
    bridge: {
      provider,
      attach: (value: BridgeHandle) => {
        attached = value;
      },
      detach: () => {
        disposed += 1;
        attached = undefined;
      },
    },
    pipeline: {
      setMentionTarget: (value: MentionTarget | undefined) => {
        target = value;
      },
    },
  } as unknown as LarkStack;
  const service: MySuperagentService = {
    protocol: { versions: ['my-superagent/v1'], features: options.features ?? [] },
    bridges: {
      register: () => {
        attached = handle;
        return handle;
      },
    },
    ...(options.noSources === true
      ? {}
      : {
          sources: {
            register: (definition: SourceProvider) => {
              if (options.registerFails === true) throw new Error('来源已存在');
              registered = definition;
              return {
                id: definition.id,
                emit: async (draft: SignalDraft) => {
                  emitted.push(draft);
                  return { accepted: true as const, id: 'sig_1', duplicate: false };
                },
                dispose: () => {
                  sourceDisposed += 1;
                },
              };
            },
          },
        }),
  };
  const routing = new CoreRouting({
    coreEnabled: () => true,
    service: () => service,
    stack: () => stack,
    logger: {},
    cancelReminders: () => {},
    onChanged: () => {},
  });
  return {
    routing,
    target: () => target,
    attached: () => attached,
    registered: () => registered,
    emitted,
    sourceDisposed: () => sourceDisposed,
    attachedCount: () => (attached === undefined ? 0 : 1),
    detachCount: () => disposed,
  };
}

test('接线：核心声明 group-mentions 时注册 lark 来源并接到入站流水线', async () => {
  const h = harness({ features: ['group-mentions', 'owner-lookup'] });
  h.routing.apply();
  assert.equal(h.attachedCount(), 1);
  assert.deepEqual(h.registered(), { id: 'lark', protocol: ['my-superagent/v1'], kinds: ['im.mention'] });
  assert.equal(h.target()?.bridgeId, 'lark:cli_test');
  const result = await h.target()!.emit(DRAFT);
  assert.deepEqual(result, { accepted: true, id: 'sig_1', duplicate: false });
  assert.deepEqual(h.emitted, [DRAFT]);

  h.routing.dispose();
  assert.equal(h.sourceDisposed(), 1);
  assert.equal(h.attachedCount(), 0);
  assert.equal(h.target(), undefined);
});

test('接线：核心未声明 group-mentions 时不注册来源', () => {
  const h = harness({ features: ['owner-lookup'] });
  h.routing.apply();
  assert.equal(h.attachedCount(), 1);
  assert.equal(h.registered(), undefined);
  assert.equal(h.target(), undefined);
});

test('接线：来源注册失败只让群 @ 不可用，桥仍保持连接', () => {
  const h = harness({ features: ['group-mentions'], registerFails: true });
  h.routing.apply();
  assert.equal(h.attachedCount(), 1);
  assert.equal(h.target(), undefined);
  h.routing.dispose();
  assert.equal(h.attachedCount(), 0);
});

test('接线：旧核心没有 sources 入口时不报错，群 @ 不启用', () => {
  const h = harness({ features: ['group-mentions'], noSources: true });
  h.routing.apply();
  assert.equal(h.attachedCount(), 1);
  assert.equal(h.target(), undefined);
});
