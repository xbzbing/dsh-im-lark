import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createLarkBridge } from '../../src/host/bridge.ts';
import type { LarkApi } from '../../src/host/lark/api.ts';
import { InboundRouteStore } from '../../src/host/state/inbound-routes.ts';
import { KnownGroupsStore } from '../../src/host/state/known-groups.ts';
import type { Delivery } from '../../src/host/protocol.ts';
import { withTempDir } from './helpers/temp.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

interface SendCall {
  kind: 'create' | 'reply';
  chatId?: string;
  messageId?: string;
  msgType: string;
  content: string;
}

function fakeApi(options: { uploadFails?: boolean } = {}) {
  const calls: SendCall[] = [];
  let sequence = 0;
  const api: LarkApi = {
    async createMessage(input) {
      sequence += 1;
      calls.push({ kind: 'create', chatId: input.chatId, msgType: input.msgType, content: input.content });
      return { messageId: `om_${sequence}` };
    },
    async replyMessage(input) {
      sequence += 1;
      calls.push({ kind: 'reply', messageId: input.messageId, msgType: input.msgType, content: input.content });
      return { messageId: `om_${sequence}` };
    },
    async patchCard() {},
    async recallMessage() {},
    async addReaction() {
      return { reactionId: 're_1' };
    },
    async removeReaction() {},
    async uploadImage() {
      if (options.uploadFails === true) throw new Error('上传失败');
      return { imageKey: 'img_1' };
    },
    async uploadFile() {
      return { fileKey: 'file_1' };
    },
    async downloadResource() {
      return { bytes: PNG, contentType: 'image/png' };
    },
  };
  return { api, calls };
}

const DELIVERY: Delivery = {
  protocol: 'my-superagent/v1',
  id: 'dlv_base',
  recipient: 'ou_owner',
  intent: 'result',
  title: '',
  body: '群回复正文',
};

test('群交付：能力声明包含群回复与群 @（含其他机器人）', async () => {
  const { api } = fakeApi();
  const bridge = createLarkBridge({ account: 'cli_test', api });
  assert.deepEqual(bridge.provider.capabilities.groupMentions, { bots: true });
  assert.equal(bridge.provider.capabilities.outbound.groupReply, true);
});

test('群交付：只发到已知群并引用平台消息 id', async () => {
  const { api, calls } = fakeApi();
  const knownGroups = new KnownGroupsStore();
  await knownGroups.remember('oc_group');
  const bridge = createLarkBridge({ account: 'cli_test', api, knownGroups });

  const receipt = await bridge.provider.deliver({
    ...DELIVERY,
    id: 'dlv_group',
    group: { chat: 'oc_group', replyTo: 'om_mention' },
  });

  assert.equal(receipt.status, 'sent', JSON.stringify(receipt));
  assert.deepEqual(calls.map((call) => call.chatId ?? call.messageId), ['om_mention']);
  assert.equal(calls[0]!.kind, 'reply');
  assert.match(calls[0]!.content, /群回复正文/u);
});

test('群交付：未知群拒绝且不调用平台', async () => {
  const { api, calls } = fakeApi();
  const bridge = createLarkBridge({ account: 'cli_test', api });
  const receipt = await bridge.provider.deliver({
    ...DELIVERY,
    id: 'dlv_unknown_group',
    group: { chat: 'oc_unknown' },
  });
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.errorCode, 'other');
  assert.match(receipt.error ?? '', /已知群/u);
  assert.equal(calls.length, 0);
});

test('群交付：只有超长标题、卡片装不下时仍以分条文本发出，不返回 0 条消息的成功', async () => {
  const { api, calls } = fakeApi();
  const knownGroups = new KnownGroupsStore();
  await knownGroups.remember('oc_group');
  const bridge = createLarkBridge({ account: 'cli_test', api, knownGroups });
  const receipt = await bridge.provider.deliver({
    ...DELIVERY,
    id: 'dlv_title_only',
    body: '',
    title: '标'.repeat(10_000),
    group: { chat: 'oc_group' },
  });
  assert.equal(receipt.status, 'sent', JSON.stringify(receipt));
  assert.ok((receipt.messagesSent ?? 0) > 0);
  assert.ok(calls.length > 0);
});

test('群交付：图片先图后文，只有第一条引用原消息', async () => {
  const { api, calls } = fakeApi();
  const knownGroups = new KnownGroupsStore();
  await knownGroups.remember('oc_group');
  const bridge = createLarkBridge({ account: 'cli_test', api, knownGroups });
  const images = [
    { mediaType: 'image/png' as const, data: Buffer.from(PNG).toString('base64'), name: '一.png' },
    { mediaType: 'image/png' as const, data: Buffer.from(PNG).toString('base64'), name: '二.png' },
  ];

  const receipt = await bridge.provider.deliver({
    ...DELIVERY,
    id: 'dlv_group_images',
    group: { chat: 'oc_group', replyTo: 'om_mention' },
    images,
  });

  assert.equal(receipt.status, 'sent');
  assert.deepEqual(calls.map((call) => call.msgType), ['image', 'image', 'interactive']);
  assert.equal(calls[0]!.kind, 'reply');
  assert.equal(calls[0]!.messageId, 'om_mention');
  assert.equal(calls[1]!.kind, 'create');
  assert.deepEqual(calls.slice(1).map((call) => call.chatId), ['oc_group', 'oc_group']);
  assert.match(calls[0]!.content, /img_1/u);
});

test('群交付：不接受交互卡、流式与替代旧卡', async () => {
  const { api, calls } = fakeApi();
  const knownGroups = new KnownGroupsStore();
  await knownGroups.remember('oc_group');
  const bridge = createLarkBridge({ account: 'cli_test', api, knownGroups });

  const variants: Array<Partial<Delivery>> = [
    { interaction: { questions: [{ id: 'q1', question: '甲？', options: [{ label: '一' }] }] } },
    { stream: { id: 's1', revision: 1, final: true } },
    { supersedes: 'dlv_old' },
    { detail: '详情' },
  ];
  for (const [index, variant] of variants.entries()) {
    const receipt = await bridge.provider.deliver({
      ...DELIVERY,
      id: `dlv_bad_${index}`,
      group: { chat: 'oc_group' },
      ...variant,
    });
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.errorCode, 'other');
  }
  assert.equal(calls.length, 0);
});

test('群交付：不把 refs 里的会话标题带进群，空内容不发送', async () => {
  const { api, calls } = fakeApi();
  const knownGroups = new KnownGroupsStore();
  await knownGroups.remember('oc_group');
  const bridge = createLarkBridge({ account: 'cli_test', api, knownGroups });

  await bridge.provider.deliver({
    ...DELIVERY,
    id: 'dlv_refs',
    group: { chat: 'oc_group' },
    refs: [{ kind: 'session', id: 's_1', title: '内部会话标题' }],
  });
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0]!.content, /内部会话标题/u);

  const empty = await bridge.provider.deliver({
    ...DELIVERY,
    id: 'dlv_empty',
    body: '',
    group: { chat: 'oc_group' },
  });
  assert.equal(empty.status, 'failed');
  assert.equal(calls.length, 1);
});

test('群交付：正文或标题里手写 <at> 一律拒绝，不发任何消息', async () => {
  const { api, calls } = fakeApi();
  const knownGroups = new KnownGroupsStore();
  await knownGroups.remember('oc_group');
  const bridge = createLarkBridge({ account: 'cli_test', api, knownGroups });

  const bodies = ['看这个 <at id=all></at>', '点名 <at id=ou_other></at> 看下'];
  for (const [index, body] of bodies.entries()) {
    const receipt = await bridge.provider.deliver({
      ...DELIVERY,
      id: `dlv_at_${index}`,
      body,
      group: { chat: 'oc_group' },
    });
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.errorCode, 'other');
    assert.match(String(receipt.error), /<at>/u);
  }

  // 标题会并进分条文本，同样是注入面。
  const titled = await bridge.provider.deliver({
    ...DELIVERY,
    id: 'dlv_at_title',
    body: '正文',
    title: '提醒 <at id=all></at>',
    group: { chat: 'oc_group' },
  });
  assert.equal(titled.status, 'failed');
  assert.equal(calls.length, 0, '拒绝时不能有任何平台调用');

  // 代码块里的示例不算（讲解语法时要能说清楚），与群发工具保持一致。
  const quoted = await bridge.provider.deliver({
    ...DELIVERY,
    id: 'dlv_at_code',
    body: '在卡片里写 `<at id=ou_xxx></at>` 才会点名',
    group: { chat: 'oc_group' },
  });
  assert.equal(quoted.status, 'sent');
  assert.ok(calls.length > 0);
});

test('群交付：形状不规范的图片锚点也不会原样发进群', async () => {
  const { api, calls } = fakeApi();
  const knownGroups = new KnownGroupsStore();
  await knownGroups.remember('oc_group');
  const bridge = createLarkBridge({ account: 'cli_test', api, knownGroups });

  const receipt = await bridge.provider.deliver({
    ...DELIVERY,
    id: 'dlv_stray_anchor',
    body: '图：{{dsh-image:0}} 与 {{dsh-image : 2}} 与 {{dsh-image:1}}',
    images: [{ mediaType: 'image/png', data: Buffer.from(PNG).toString('base64'), placeholder: '{{dsh-image:1}}' }],
    group: { chat: 'oc_group' },
  });
  assert.equal(receipt.status, 'sent');
  const payload = calls.map((call) => call.content).join('\n');
  assert.doesNotMatch(payload, /\{\{dsh-image/u);
});

test('群交付：经 inReplyTo 进群的普通交付同样拒绝手写 <at>', async () => {
  const { api, calls } = fakeApi();
  const knownGroups = new KnownGroupsStore();
  await knownGroups.remember('oc_group');
  const routes = new InboundRouteStore();
  await routes.remember('oc_group:om_src', 'oc_group', 'om_src', { persist: false });
  const bridge = createLarkBridge({ account: 'cli_test', api, knownGroups, routes });

  const receipt = await bridge.provider.deliver({
    ...DELIVERY,
    id: 'dlv_reply_at',
    body: '回应 <at id=all></at>',
    inReplyTo: 'oc_group:om_src',
  });
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.errorCode, 'other');
  assert.equal(calls.length, 0);
});

test('群交付：已知群与主人群 @ 的回复路由跨重启保留', async () => {
  await withTempDir(async (temp) => {
    const dir = temp.path;
    const appId = 'cli_test';
    const first = fakeApi();
    const firstGroups = new KnownGroupsStore({ dataDir: dir, appId });
    const firstRoutes = new InboundRouteStore({ dataDir: dir, appId });
    const bridgeA = createLarkBridge({
      account: appId,
      api: first.api,
      knownGroups: firstGroups,
      routes: firstRoutes,
    });
    await firstGroups.remember('oc_group');
    await bridgeA.receive({
      messageId: 'oc_group:om_1',
      sender: 'ou_owner',
      chatId: 'oc_group',
      chatType: 'group',
      platformMessageId: 'om_1',
      text: '@机器人',
      at: 1,
    });

    const second = fakeApi();
    const marked: string[] = [];
    const bridgeB = createLarkBridge({
      account: appId,
      api: second.api,
      knownGroups: new KnownGroupsStore({ dataDir: dir, appId }),
      routes: new InboundRouteStore({ dataDir: dir, appId }),
      markDone: (id) => marked.push(id),
    });

    const quoted = await bridgeB.provider.deliver({
      ...DELIVERY,
      id: 'dlv_restart_group',
      inReplyTo: 'oc_group:om_1',
      completes: ['oc_group:om_1'],
    });
    assert.equal(quoted.status, 'sent');
    assert.deepEqual(second.calls.map((call) => call.messageId), ['om_1']);
    assert.deepEqual(marked, ['om_1']);

    const group = await bridgeB.provider.deliver({
      ...DELIVERY,
      id: 'dlv_restart_known_group',
      group: { chat: 'oc_group' },
    });
    assert.equal(group.status, 'sent');
    assert.deepEqual(second.calls.slice(1).map((call) => call.chatId), ['oc_group']);
  });
});

test('群交付：主人群 @ 不再覆盖默认单聊，无 inReplyTo 的交付不会发进群', async () => {
  const { api, calls } = fakeApi();
  const bridge = createLarkBridge({ account: 'cli_test', api });
  await bridge.receive({
    messageId: 'oc_dm:om_1',
    sender: 'ou_owner',
    chatId: 'oc_dm',
    chatType: 'p2p',
    platformMessageId: 'om_1',
    text: '私聊',
    at: 1,
  });
  await bridge.receive({
    messageId: 'oc_group:om_2',
    sender: 'ou_owner',
    chatId: 'oc_group',
    chatType: 'group',
    platformMessageId: 'om_2',
    text: '群聊',
    at: 2,
  });

  const proactive = await bridge.provider.deliver({ ...DELIVERY, id: 'dlv_proactive' });
  assert.equal(proactive.status, 'sent');
  assert.deepEqual(calls.map((call) => call.chatId), ['oc_dm']);

  const quoted = await bridge.provider.deliver({
    ...DELIVERY,
    id: 'dlv_group_quote',
    inReplyTo: 'oc_group:om_2',
  });
  assert.equal(quoted.status, 'sent');
  assert.deepEqual(calls.slice(1).map((call) => call.chatId ?? call.messageId), ['om_2']);
});

test('群交付：引用消息属于别的群时拒绝，同群时正常发', async () => {
  const { api, calls } = fakeApi();
  const knownGroups = new KnownGroupsStore();
  await knownGroups.remember('oc_group');
  await knownGroups.remember('oc_other');
  const routes = new InboundRouteStore();
  // 飞书的回复接口只有 message_id：消息真正落到哪个群由被引用消息决定，
  // 所以「发到已知群」必须在引用目标上再校验一次。
  await routes.remember('oc_other:om_elsewhere', 'oc_other', 'om_elsewhere', { persist: false });
  await routes.remember('oc_group:om_here', 'oc_group', 'om_here', { persist: false });
  const bridge = createLarkBridge({ account: 'cli_test', api, knownGroups, routes });

  const crossed = await bridge.provider.deliver({
    ...DELIVERY,
    id: 'dlv_reply_cross',
    group: { chat: 'oc_group', replyTo: 'om_elsewhere' },
  });
  assert.equal(crossed.status, 'failed');
  assert.equal(crossed.errorCode, 'other');
  assert.match(String(crossed.error), /不在目标群/u);
  assert.equal(calls.length, 0, '拒绝时不能有平台调用');

  const same = await bridge.provider.deliver({
    ...DELIVERY,
    id: 'dlv_reply_same',
    group: { chat: 'oc_group', replyTo: 'om_here' },
  });
  assert.equal(same.status, 'sent');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.kind, 'reply');
  assert.equal(calls[0]!.messageId, 'om_here');
});
