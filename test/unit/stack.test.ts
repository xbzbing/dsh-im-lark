import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defaultSettings, normalizePluginConfig } from '../../src/host/config.ts';
import type { LarkApi } from '../../src/host/lark/api.ts';
import { createLarkStack } from '../../src/host/stack.ts';
import { DirectBindingStore, OwnerStore } from '../../src/host/state/direct.ts';
import { ListingStore } from '../../src/host/state/listing.ts';
import { KnownGroupsStore } from '../../src/host/state/known-groups.ts';
import { SentMessageStore } from '../../src/host/state/sent.ts';
import { withTempDir } from './helpers/temp.ts';

/** 只记录表情回应：栈的职责是「什么时候打、打给谁」，其余能力不参与本用例。 */
function fakeApi(reactions: Array<{ messageId: string; emojiType: string }>): LarkApi {
  return {
    async createMessage() {
      return { messageId: 'om_sent' };
    },
    async replyMessage() {
      return { messageId: 'om_sent' };
    },
    async patchCard() {},
    async recallMessage() {},
    async addReaction({ messageId, emojiType }) {
      reactions.push({ messageId, emojiType });
      return { reactionId: `re_${reactions.length}` };
    },
    async removeReaction() {},
    async uploadImage() {
      return { imageKey: 'img' };
    },
    async uploadFile() {
      return { fileKey: 'file' };
    },
    async downloadResource() {
      return { bytes: new Uint8Array() };
    },
  };
}

async function withStack(
  options: { typing?: boolean },
  run: (context: {
    stack: ReturnType<typeof createLarkStack>;
    reactions: Array<{ messageId: string; emojiType: string }>;
  }) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dir) => {
    const reactions: Array<{ messageId: string; emojiType: string }> = [];
    const config = normalizePluginConfig({});
    const stack = createLarkStack({
      app: { appId: 'cli_test', appSecret: 'secret', domain: 'feishu' },
      config,
      logger: {},
      settings: () => defaultSettings(config),
      bindings: new DirectBindingStore({ dataDir: dir.path }),
      owners: new OwnerStore({ dataDir: dir.path }),
      listing: new ListingStore({ dataDir: dir.path }),
      controller: () => null,
      createApi: () => fakeApi(reactions),
      ...(options.typing === undefined ? {} : { typing: options.typing }),
    });
    try {
      await run({ stack, reactions });
    } finally {
      await stack.dispose();
    }
  });
}

test('栈：「处理状态表情」打开时收到打 Get，回答送达后按原消息补一次 DONE', async () => {
  await withStack({ typing: true }, async ({ stack, reactions }) => {
    stack.pipeline.handleMessage({
      schema: '2.0',
      header: { event_id: 'ev_1', event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_src',
          chat_id: 'oc_1',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '你好' }),
          create_time: '1760000000000',
        },
      },
    });
    await stack.pipeline.drain();
    assert.deepEqual(reactions, [{ messageId: 'om_src', emojiType: 'Get' }], '入队只打收到');

    // 核心回一条正常收尾（流式终稿）：给原消息补 DONE。
    const receipt = await stack.bridge.provider.deliver({
      protocol: 'my-superagent/v1',
      id: 'dlv_1',
      recipient: 'ou_owner',
      intent: 'result',
      title: '回答',
      body: '正文',
      inReplyTo: 'oc_1:om_src',
      completes: ['oc_1:om_src'],
      stream: { id: 's1', revision: 1, final: true },
    });
    assert.equal(receipt.status, 'sent');
    assert.deepEqual(reactions, [
      { messageId: 'om_src', emojiType: 'Get' },
      { messageId: 'om_src', emojiType: 'DONE' },
    ]);

    // 同一条消息再来一次收尾（重投/多条 result）：不重复加表情。
    await stack.bridge.provider.deliver({
      protocol: 'my-superagent/v1',
      id: 'dlv_1_retry',
      recipient: 'ou_owner',
      intent: 'result',
      title: '回答',
      body: '正文',
      inReplyTo: 'oc_1:om_src',
      completes: ['oc_1:om_src'],
      stream: { id: 's2', revision: 1, final: true },
    });
    assert.equal(reactions.filter((item) => item.emojiType === 'DONE').length, 1, '同一原消息只补一次');
  });
});

test('栈：关掉「处理状态表情」时 Get 与 DONE 都不打', async () => {
  await withStack({ typing: false }, async ({ stack, reactions }) => {
    stack.pipeline.handleMessage({
      schema: '2.0',
      header: { event_id: 'ev_1', event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_src',
          chat_id: 'oc_1',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '你好' }),
          create_time: '1760000000000',
        },
      },
    });
    await stack.pipeline.drain();
    await stack.bridge.provider.deliver({
      protocol: 'my-superagent/v1',
      id: 'dlv_1',
      recipient: 'ou_owner',
      intent: 'result',
      title: '回答',
      body: '正文',
      inReplyTo: 'oc_1:om_src',
      completes: ['oc_1:om_src'],
      stream: { id: 's1', revision: 1, final: true },
    });
    assert.deepEqual(reactions, []);
  });
});

test('栈：主动发消息、图片与文件都给主人；没有主人时返回可读原因', async () => {
  await withTempDir(async (dir) => {
    const reactions: Array<{ messageId: string; emojiType: string }> = [];
    const config = normalizePluginConfig({});
    const owners = new OwnerStore({ dataDir: dir.path });
    const stack = createLarkStack({
      app: { appId: 'cli_test', appSecret: 'secret', domain: 'feishu' },
      config,
      logger: {},
      settings: () => defaultSettings(config),
      bindings: new DirectBindingStore({ dataDir: dir.path }),
      owners,
      listing: new ListingStore({ dataDir: dir.path }),
      controller: () => null,
      createApi: () => fakeApi(reactions),
    });
    try {
      const missing = await stack.sendOwnerMessage({ text: 'hi' });
      assert.equal(missing.ok, false);
      assert.match(missing.error ?? '', /还没有主人/);

      await owners.remember('ou_owner', 'oc_1');
      const message = await stack.sendOwnerMessage({ text: 'hi' });
      assert.equal(message.ok, true);
      assert.equal(message.messagesSent, 1);
      assert.deepEqual(message.messageIds, ['om_sent']);

      const image = await stack.sendOwnerImage({ bytes: new Uint8Array([1, 2]), fileName: 'a.png' });
      assert.equal(image.ok, true);
      assert.equal(image.messagesSent, 1);

      const file = await stack.sendOwnerFile({ bytes: new Uint8Array([1, 2]), fileName: 'a.pdf' });
      assert.equal(file.ok, true);
      assert.equal(file.messagesSent, 1);
    } finally {
      await stack.dispose();
    }
  });
});

test('栈：工具发送与核心交付登记进同一份登记表（onSent 接线）', async () => {
  await withTempDir(async (dir) => {
    const reactions: Array<{ messageId: string; emojiType: string }> = [];
    const config = normalizePluginConfig({});
    const owners = new OwnerStore({ dataDir: dir.path });
    const sent = new SentMessageStore({ dataDir: dir.path });
    // 假 API 的消息 id 递增：两条链路要能区分开。
    const base = fakeApi(reactions);
    let sequence = 0;
    const api: LarkApi = {
      ...base,
      async createMessage() {
        sequence += 1;
        return { messageId: `om_${sequence}` };
      },
      async replyMessage() {
        sequence += 1;
        return { messageId: `om_${sequence}` };
      },
    };
    const stack = createLarkStack({
      app: { appId: 'cli_test', appSecret: 'secret', domain: 'feishu' },
      config,
      logger: {},
      settings: () => defaultSettings(config),
      bindings: new DirectBindingStore({ dataDir: dir.path }),
      owners,
      listing: new ListingStore({ dataDir: dir.path }),
      controller: () => null,
      createApi: () => api,
      sent,
    });
    try {
      await owners.remember('ou_owner', 'oc_1');

      // 工具发送走 stack 的 standaloneOutbound。
      const message = await stack.sendOwnerMessage({ text: 'hi', title: '通知' });
      assert.equal(message.ok, true);

      // 核心交付走 bridge 内部的 OutboundChannel：两条链路共用一个 store。
      const receipt = await stack.bridge.provider.deliver({
        protocol: 'my-superagent/v1',
        id: 'dlv_wiring',
        recipient: 'oc_1',
        intent: 'result',
        title: '回答',
        body: '正文',
      });
      assert.equal(receipt.status, 'sent');

      const list = await sent.list(10);
      assert.equal(list.length, 2, '两条出站链路都登记进同一份表');
      assert.deepEqual(list.map((item) => item.messageId), ['om_2', 'om_1']);
      for (const item of list) assert.equal(item.chatId, 'oc_1');
      assert.equal(list[1]!.label, '通知', '工具发送的标题进 label');

      // 群发走同一条出站链路：必须也进登记表，否则撤销链路会静默失效。
      const group = await stack.groupSender.send({ chatId: 'oc_group', text: '群里的话' });
      assert.equal(group.ok, true);
      const afterGroup = await sent.list(10);
      assert.equal(afterGroup.length, 3);
      assert.equal(afterGroup[0]!.chatId, 'oc_group', '群发登记的是群 chatId，不是主人的单聊');
      assert.equal(afterGroup[0]!.messageId, `om_${sequence}`);
    } finally {
      await stack.dispose();
    }
  });
});

test('栈：dispose 会等状态写入排空，旧实例不会覆盖新实例', async () => {
  await withTempDir(async (dir) => {
    const config = normalizePluginConfig({});
    const reactions: Array<{ messageId: string; emojiType: string }> = [];
    const make = () => createLarkStack({
      app: { appId: 'cli_test', appSecret: 'secret', domain: 'feishu' },
      config,
      logger: {},
      dataDir: dir.path,
      settings: () => defaultSettings(config),
      bindings: new DirectBindingStore({ dataDir: dir.path }),
      owners: new OwnerStore({ dataDir: dir.path }),
      listing: new ListingStore({ dataDir: dir.path }),
      controller: () => null,
      createApi: () => fakeApi(reactions),
      // 只有声明了群 @ 才会记录已知群；这里不给来源，信号会被丢掉，但写入照旧发生。
      features: () => ['group-mentions'],
      isOwner: () => false,
    });

    const mentionIn = (chatId: string, messageId: string): unknown => ({
      schema: '2.0',
      header: { event_id: `ev_${messageId}`, event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_id: { open_id: 'ou_member' }, sender_type: 'user' },
        message: {
          message_id: messageId,
          chat_id: chatId,
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '群里 @ 机器人' }),
          create_time: '1760000000000',
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: '机器人', mentioned_type: 'bot' }],
        },
      },
    });

    // 旧实例收到一条群 @ 后立刻停机：remember 是 fire-and-forget，dispose 必须等它落盘。
    const oldStack = make();
    oldStack.pipeline.handleMessage(mentionIn('oc_old', 'om_old'));
    await oldStack.dispose();

    // 新实例复用同一个 App ID，也就是同一个状态文件。
    const newStack = make();
    newStack.pipeline.handleMessage(mentionIn('oc_new', 'om_new'));
    await newStack.dispose();

    const groups = new KnownGroupsStore({ dataDir: dir.path, appId: 'cli_test' });
    assert.equal(await groups.has('oc_old'), true, '旧实例排空后写入的群要留下');
    assert.equal(await groups.has('oc_new'), true, '新实例的写入不能被旧实例覆盖');
  });
});
