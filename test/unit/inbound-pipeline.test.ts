import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { test } from 'node:test';

import { createLarkBridge } from '../../src/host/bridge.ts';
import { InboundPipeline } from '../../src/host/inbound-pipeline.ts';
import type { LarkApi } from '../../src/host/lark/api.ts';
import type { LarkChatMembersApi } from '../../src/host/lark/chat-members.ts';
import type { LarkBridge } from '../../src/host/bridge.ts';
import type { AcceptResult, BridgeHandle, OwnerMessageDraft, SignalDraft, SignalEmitResult } from '../../src/host/protocol.ts';
import { KnownGroupsStore } from '../../src/host/state/known-groups.ts';
import { withTempDir } from './helpers/temp.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

interface SetupOptions {
  features?: string[];
  mediaDir?: () => string | undefined;
  ownerOpenId?: string;
  typing?: boolean;
  botOpenId?: string;
  imageBytes?: Uint8Array;
  downloadFails?: boolean;
  isOwner?: (sender: string) => boolean | undefined;
  onOwner?: (sender: string, chatId: string, chatType: 'p2p' | 'group') => void;
  /** 模拟核心在 receive 返回前完成绑定（配对）等副作用。 */
  onReceive?: () => void;
  receiveResult?: () => AcceptResult;
  claimCard?: (action: { value: Record<string, unknown>; option?: unknown }) => boolean;
  claim?: (draft: OwnerMessageDraft) => 'settled' | 'unsettled' | undefined;
  reactionFails?: boolean;
  now?: () => number;
  onDownload?: () => void;
  /** 让某张图「下载中」挂住：用来验证群与群之间不会互相阻塞。 */
  downloadGate?: (fileKey: string) => Promise<void> | undefined;
  chatMembers?: LarkChatMembersApi;
  knownGroups?: KnownGroupsStore;
  mentionTarget?: { bridgeId?: string; emit?: (draft: SignalDraft) => Promise<SignalEmitResult> } | null;
  logger?: { warn?: (...args: unknown[]) => unknown; debug?: (...args: unknown[]) => unknown };
}

function setup(options: SetupOptions = {}) {
  const received: OwnerMessageDraft[] = [];
  const answers: Array<{ deliveryId: string; answers: Array<{ id: string; selected: readonly string[] }> }> = [];
  const reactions: string[] = [];
  const removed: string[] = [];
  const patches: unknown[] = [];
  const downloads: Array<{ type: 'image' | 'file'; key: string }> = [];
  const emitted: SignalDraft[] = [];

  const api: LarkApi = {
    async createMessage() {
      return { messageId: `om_${patches.length + 1}` };
    },
    async replyMessage() {
      return { messageId: 'om_reply' };
    },
    async patchCard(input) {
      patches.push(input.card);
    },
    async recallMessage() {},
    async addReaction({ emojiType }) {
      if (options.reactionFails === true) throw new Error('表情不可用');
      reactions.push(emojiType);
      return { reactionId: `re_${reactions.length}` };
    },
    async removeReaction({ reactionId }) {
      removed.push(reactionId);
    },
    async uploadImage() {
      return { imageKey: 'img' };
    },
    async uploadFile() {
      return { fileKey: 'file' };
    },
    async downloadResource({ type, fileKey }) {
      downloads.push({ type, key: fileKey });
      options.onDownload?.();
      const gate = options.downloadGate?.(fileKey);
      if (gate !== undefined) await gate;
      if (options.downloadFails === true) throw new Error('下载失败');
      return { bytes: options.imageBytes ?? PNG, contentType: 'image/png' };
    },
  };

  const bridge = createLarkBridge({ account: 'cli_test', api });

  const handle: BridgeHandle = {
    id: 'lark:cli_test',
    protocol: 'my-superagent/v1',
    async receive(message) {
      received.push(message);
      options.onReceive?.();
      return options.receiveResult?.() ?? { accepted: true };
    },
    async answer(answer) {
      answers.push(answer as never);
      return { accepted: true };
    },
    update() {},
    commands: () => [],
    isOwner: () => true,
    dispose() {},
  };
  bridge.attach(handle);

  // 完成标记由栈注入（真实接线里那个闭包负责开关闸门与去重）；这里模拟它。
  const typing = options.typing ?? true;
  const markDone = (): void => {
    if (typing) reactions.push('DONE');
  };

  const pipeline = new InboundPipeline({
    api,
    bridge,
    typing,
    markDone,
    // 既有用例默认「本地已有主人镜像」；测核心判定时传 isOwner、不传 ownerOpenId。
    ...(options.ownerOpenId !== undefined
      ? { ownerOpenId: () => options.ownerOpenId }
      : options.isOwner === undefined
        ? { ownerOpenId: () => 'ou_owner' }
        : {}),
    features: () => options.features ?? [],
    ...(options.mediaDir === undefined ? {} : { mediaDir: options.mediaDir }),
    ...(options.isOwner === undefined ? {} : { isOwner: options.isOwner }),
    ...(options.onOwner === undefined ? {} : { onOwner: options.onOwner }),
    ...(options.claimCard === undefined ? {} : { claimCard: options.claimCard }),
    ...(options.claim === undefined ? {} : { claim: options.claim }),
    ...(options.botOpenId === undefined ? {} : { botOpenId: () => options.botOpenId }),
    ...(options.chatMembers === undefined ? {} : { chatMembers: options.chatMembers }),
    ...(options.knownGroups === undefined ? {} : { knownGroups: options.knownGroups }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  });
  if (options.mentionTarget !== null) {
    pipeline.setMentionTarget({
      bridgeId: options.mentionTarget?.bridgeId ?? 'lark:cli_test',
      emit: options.mentionTarget?.emit ?? (async (draft) => {
        emitted.push(draft);
        return { accepted: true, id: 'sig_1', duplicate: false };
      }),
    });
  }

  return { pipeline, bridge, api, received, answers, reactions, removed, patches, downloads, emitted };
}

let sequence = 0;
function messageEvent(fields: {
  text?: string;
  chatType?: 'p2p' | 'group';
  chatId?: string;
  sender?: string;
  senderType?: string;
  messageType?: string;
  content?: string;
  parentId?: string;
  mentions?: unknown[];
} = {}): unknown {
  sequence += 1;
  return {
    schema: '2.0',
    header: { event_id: `ev_${sequence}`, event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_id: { open_id: fields.sender ?? 'ou_owner' }, sender_type: fields.senderType ?? 'user' },
      message: {
        message_id: `om_${sequence}`,
        chat_id: fields.chatId ?? 'oc_1',
        chat_type: fields.chatType ?? 'p2p',
        message_type: fields.messageType ?? 'text',
        content: fields.content ?? JSON.stringify({ text: fields.text ?? '你好' }),
        create_time: '1760000000000',
        ...(fields.parentId === undefined ? {} : { parent_id: fields.parentId }),
        ...(fields.mentions === undefined ? {} : { mentions: fields.mentions }),
      },
    },
  };
}

function cardActionEvent(
  value: Record<string, unknown>,
  operator = 'ou_owner',
  formValues?: Record<string, unknown>,
): unknown {
  return {
    schema: '2.0',
    header: { event_id: `ev_card_${(sequence += 1)}`, event_type: 'card.action.trigger' },
    event: {
      operator: { open_id: operator },
      action: { value, tag: 'button', ...(formValues === undefined ? {} : { form_value: formValues }) },
      context: { open_message_id: 'om_1', open_chat_id: 'oc_1' },
    },
  };
}

/** 真机的表单提交回调：没有 `event_id`，勾选值在 `form_value` 里。 */
function formSubmitEvent(value: Record<string, unknown>, formValues: Record<string, unknown>): unknown {
  return {
    schema: '2.0',
    header: { event_type: 'card.action.trigger' },
    event: {
      operator: { open_id: 'ou_owner' },
      action: { value, tag: 'button', form_value: formValues },
      context: { open_message_id: 'om_1', open_chat_id: 'oc_1' },
    },
  };
}

test('流水线：文本事件转成协议草稿，带平台消息 id 与回复引用', async () => {
  const { pipeline, received } = setup();
  pipeline.handleMessage(messageEvent({ text: '帮我看下', parentId: 'om_parent' }));
  await pipeline.drain();

  assert.equal(received.length, 1);
  const draft = received[0]!;
  assert.equal(draft.messageId, 'oc_1:om_1');
  assert.equal(draft.platformMessageId, 'om_1');
  assert.equal(draft.sender, 'ou_owner');
  assert.equal(draft.text, '帮我看下');
  assert.equal(draft.replyTo, 'om_parent');
  assert.equal(draft.at, 1760000000000);
});

test('流水线：同步返回，真正的处理在队列里', async () => {
  const { pipeline, received } = setup();
  pipeline.handleMessage(messageEvent({ text: '异步' }));
  assert.equal(received.length, 0, 'handleMessage 不应等待核心');
  await pipeline.drain();
  assert.equal(received.length, 1);
});

test('流水线：重复投递只处理一次', async () => {
  const { pipeline, received } = setup();
  const event = messageEvent({ text: '同一条' });
  pipeline.handleMessage(event);
  pipeline.handleMessage(event);
  await pipeline.drain();
  assert.equal(received.length, 1);
});

test('流水线：群里没 @机器人 的消息不进核心', async () => {
  const { pipeline, received } = setup();
  pipeline.handleMessage(messageEvent({ chatType: 'group', mentions: [] }));
  await pipeline.drain();
  assert.equal(received.length, 0);
});

test('流水线：非主人消息被忽略（不解析命令、不驱动会话）', async () => {
  const { pipeline, received } = setup({ ownerOpenId: 'ou_owner' });
  pipeline.handleMessage(messageEvent({ sender: 'ou_stranger', text: '/new' }));
  await pipeline.drain();
  assert.equal(received.length, 0);
});

test('流水线：收到只打 Get，入队不打 DONE（完成标记由交付路径补）', async () => {
  const { pipeline, reactions, removed } = setup();
  pipeline.handleMessage(messageEvent({ text: '打个表情' }));
  await pipeline.drain();

  assert.deepEqual(reactions, ['Get']);
  assert.deepEqual(removed, []);
});

test('流水线：处理抛错只留 Get（不撤销、入队也不追加 DONE）', async () => {
  const reactions: string[] = [];
  const removed: string[] = [];
  const pipeline = new InboundPipeline({
    api: {
      ...setup().api,
      async addReaction({ emojiType }) {
        reactions.push(emojiType);
        return { reactionId: `re_${reactions.length}` };
      },
      async removeReaction({ reactionId }) {
        removed.push(reactionId);
      },
    },
    bridge: {
      receive: async () => {
        throw new Error('核心接收失败');
      },
    } as unknown as LarkBridge,
    typing: true,
  });

  pipeline.handleMessage(messageEvent({ text: '会失败的' }));
  await pipeline.drain();

  assert.deepEqual(reactions, ['Get']);
  assert.deepEqual(removed, []);
});

test('流水线：关掉输入状态时两种表情都不打', async () => {
  const { pipeline, reactions, removed } = setup({ typing: false });
  pipeline.handleMessage(messageEvent({ text: '不打表情' }));
  await pipeline.drain();

  assert.deepEqual(reactions, []);
  assert.deepEqual(removed, []);
});

test('流水线：核心没声明 owner-images 时不下载图片，也不带字节', async () => {
  const { pipeline, received, downloads } = setup();
  pipeline.handleMessage(
    messageEvent({ messageType: 'image', content: JSON.stringify({ image_key: 'img_1' }) }),
  );
  await pipeline.drain();

  assert.deepEqual(downloads, []);
  assert.equal(received.length, 1);
  assert.equal(received[0]!.images, undefined);
});

test('流水线：核心说发送者不是主人时，图片不下载但文字照常上报', async () => {
  const { pipeline, received, downloads } = setup({
    features: ['owner-images'],
    isOwner: () => false,
  });
  pipeline.handleMessage(
    messageEvent({ messageType: 'image', content: JSON.stringify({ image_key: 'img_1' }) }),
  );
  await pipeline.drain();

  assert.deepEqual(downloads, []);
  assert.equal(received.length, 1);
  assert.equal(received[0]!.images, undefined);
  assert.match(received[0]!.text, /非主人消息/);
});

test('流水线：核心在 receive 中完成配对后补写主人映射', async () => {
  let paired = false;
  const mirrored: Array<{ sender: string; chatId: string; chatType: string }> = [];
  const { pipeline } = setup({
    features: ['owner-lookup'],
    isOwner: () => paired,
    onReceive: () => {
      paired = true;
    },
    onOwner: (sender, chatId, chatType) => {
      mirrored.push({ sender, chatId, chatType });
    },
  });
  pipeline.handleMessage(messageEvent({ text: '/pair 123456', chatId: 'oc_dm' }));
  await pipeline.drain();

  assert.deepEqual(mirrored, [{ sender: 'ou_owner', chatId: 'oc_dm', chatType: 'p2p' }]);

  // 配对后的下一条主人消息只在入口回调一次，不因补写逻辑重复触发。
  pipeline.handleMessage(messageEvent({ text: '你好', chatId: 'oc_dm' }));
  await pipeline.drain();
  assert.equal(mirrored.length, 2);
});

test('流水线：核心未接受配对消息时不补写主人映射', async () => {
  let paired = false;
  const mirrored: Array<{ sender: string; chatId: string; chatType: string }> = [];
  const { pipeline } = setup({
    features: ['owner-lookup'],
    isOwner: () => paired,
    onReceive: () => {
      paired = true;
    },
    receiveResult: () => ({ accepted: false, reason: 'invalid' }),
    onOwner: (sender, chatId, chatType) => {
      mirrored.push({ sender, chatId, chatType });
    },
  });
  pipeline.handleMessage(messageEvent({ text: '/pair 000000', chatId: 'oc_dm' }));
  await pipeline.drain();

  assert.deepEqual(mirrored, []);
});

test('流水线：群消息不在 receive 后补写主人映射', async () => {
  let paired = false;
  const mirrored: Array<{ sender: string; chatId: string; chatType: string }> = [];
  const { pipeline, received } = setup({
    features: [],
    botOpenId: 'ou_bot',
    isOwner: () => paired,
    onReceive: () => {
      paired = true;
    },
    onOwner: (sender, chatId, chatType) => {
      mirrored.push({ sender, chatId, chatType });
    },
  });
  pipeline.handleMessage(messageEvent({
    text: '群里说话',
    chatType: 'group',
    chatId: 'oc_group',
    mentions: [BOT_MENTION],
  }));
  await pipeline.drain();

  assert.equal(received.length, 1);
  assert.deepEqual(mirrored, []);
});

test('流水线：receive 后主人判定抛错或无法判定时不补写也不崩', async () => {
  for (const after of ['throw', 'undefined'] as const) {
    let calls = 0;
    const mirrored: Array<{ sender: string; chatId: string; chatType: string }> = [];
    const { pipeline, received } = setup({
      features: ['owner-lookup'],
      isOwner: () => {
        calls += 1;
        // 入口判定、媒体准入、附件落盘判定共 3 次；receive 返回后才是第 4 次。
        if (calls <= 3) return false;
        if (after === 'throw') throw new Error('判定失败');
        return undefined;
      },
      onOwner: (sender, chatId, chatType) => {
        mirrored.push({ sender, chatId, chatType });
      },
    });
    pipeline.handleMessage(messageEvent({ text: '你好', chatId: 'oc_dm' }));
    await pipeline.drain();

    assert.equal(received.length, 1, after);
    assert.deepEqual(mirrored, [], after);
  }
});

test('流水线：核心声明 owner-images 时下载并按 base64 上报', async () => {
  const { pipeline, received, downloads } = setup({ features: ['owner-images'] });
  pipeline.handleMessage(
    messageEvent({ messageType: 'image', content: JSON.stringify({ image_key: 'img_1' }) }),
  );
  await pipeline.drain();

  assert.deepEqual(downloads, [{ type: 'image', key: 'img_1' }]);
  const image = received[0]!.images![0]!;
  assert.equal(image.mediaType, 'image/png');
  assert.equal(image.data, Buffer.from(PNG).toString('base64'));
  assert.equal(image.name, '图片.png');
});

test('流水线：图片超过上限或格式不认时降级成文字说明', async () => {
  const big = new Uint8Array(10 * 1024 * 1024 + 1);
  const { pipeline, received } = setup({ features: ['owner-images'], imageBytes: big });
  pipeline.handleMessage(messageEvent({ messageType: 'image', content: JSON.stringify({ image_key: 'img_big' }) }));
  await pipeline.drain();

  assert.equal(received[0]!.images, undefined);
  assert.match(received[0]!.text, /超过 10 MB/);
});

test('流水线：下载失败不让消息消失，转成文字说明', async () => {
  const { pipeline, received } = setup({ features: ['owner-images'], downloadFails: true });
  pipeline.handleMessage(messageEvent({ messageType: 'image', content: JSON.stringify({ image_key: 'img_x' }) }));
  await pipeline.drain();

  assert.equal(received.length, 1);
  assert.equal(received[0]!.images, undefined);
  assert.match(received[0]!.text, /未能下载/);
});

test('流水线：文件保留叶子名与可选的 media-type', async () => {
  const { pipeline, received } = setup({ features: ['owner-files'] });
  pipeline.handleMessage(
    messageEvent({
      messageType: 'file',
      content: JSON.stringify({ file_key: 'file_1', file_name: '../../日志.txt' }),
    }),
  );
  await pipeline.drain();

  const file = received[0]!.files![0]!;
  assert.equal(file.name, '日志.txt');
  assert.equal(file.mediaType, 'text/plain');
});

test('流水线：图片保存到工作区，草稿里带上可读路径', async () => {
  await withTempDir(async (dir) => {
    const { pipeline, received } = setup({
      features: ['owner-images'],
      mediaDir: () => dir.path,
      // 主人还没确认：本地没有镜像。
      ownerOpenId: '',
    });
    pipeline.handleMessage(
      messageEvent({ messageType: 'image', content: JSON.stringify({ image_key: 'img_1' }) }),
    );
    await pipeline.drain();

    const draft = received[0]!;
    assert.match(draft.text, /附件已保存到工作区/);
    const path = draft.text.match(/图片：(.+)/)?.[1]?.trim();
    assert.notEqual(path, undefined);
    assert.equal(path!.startsWith(`${dir.path}/inbox/`), true);
    assert.notEqual(draft.platformMessageId, undefined);
    assert.equal(path!.includes(draft.platformMessageId!), true);
    assert.deepEqual(await readFile(path!), Buffer.from(PNG));
    assert.equal(draft.images?.length, 1, '协议字段仍然保留，模型能看图时优先用字节');
  });
});

test('流水线：文件保存到工作区，草稿里带上路径', async () => {
  await withTempDir(async (dir) => {
    const { pipeline, received } = setup({
      features: ['owner-files'],
      mediaDir: () => dir.path,
    });
    pipeline.handleMessage(
      messageEvent({
        messageType: 'file',
        content: JSON.stringify({ file_key: 'file_1', file_name: '报告.txt' }),
      }),
    );
    await pipeline.drain();

    const draft = received[0]!;
    const path = draft.text.match(/文件：(.+)/)?.[1]?.trim();
    assert.notEqual(path, undefined);
    assert.equal(path!.endsWith('/报告.txt'), true);
    assert.deepEqual(await readFile(path!), Buffer.from(PNG));
  });
});

test('流水线：落盘目录不可写时补一句说明，消息照常交付', async () => {
  await withTempDir(async (dir) => {
    const blocked = dir.at('blocked');
    await writeFile(blocked, 'not a directory');

    const { pipeline, received } = setup({
      features: ['owner-images'],
      mediaDir: () => blocked,
    });
    pipeline.handleMessage(
      messageEvent({ messageType: 'image', content: JSON.stringify({ image_key: 'img_1' }) }),
    );
    await pipeline.drain();

    assert.equal(received.length, 1);
    assert.match(received[0]!.text, /保存到工作区失败/);
    assert.equal(received[0]!.images?.length, 1);
  });
});

test('流水线：还没确认主人时，群消息的附件不落盘', async () => {
  await withTempDir(async (dir) => {
    const { pipeline, received } = setup({
      features: ['owner-images'],
      mediaDir: () => dir.path,
      // 主人还没确认：本地没有镜像。
      ownerOpenId: '',
    });
    pipeline.handleMessage(
      messageEvent({
        chatType: 'group',
        messageType: 'image',
        content: JSON.stringify({ image_key: 'img_1' }),
        mentions: [{ key: '@_user_1', name: '机器人', id: { open_id: 'ou_bot' }, mentioned_type: 'bot' }],
      }),
    );
    await pipeline.drain();

    assert.equal(received.length, 1);
    assert.match(received[0]!.text, /未保存到工作区/);
    assert.equal(received[0]!.images?.length, 1, '协议字段照常交给核心');
    await assert.rejects(stat(dir.at('inbox', 'om_1')), /ENOENT/);
  });
});

test('流水线：暂不支持的消息变成一句可回复的提示', async () => {
  const { pipeline, received } = setup();
  pipeline.handleMessage(messageEvent({ messageType: 'audio', content: '{}' }));
  await pipeline.drain();

  assert.match(received[0]!.text, /暂不支持的消息类型：audio/);
});

test('流水线：卡片回调转成作答，并改写终态卡', async () => {
  const { pipeline, bridge, answers, patches, api } = setup();

  // 先发一张带交互的卡，才有待作答记录。
  await bridge.provider.deliver({
    protocol: 'my-superagent/v1',
    id: 'dlv_ask',
    recipient: 'oc_1',
    intent: 'action',
    title: '选择',
    body: '请选',
    interaction: { questions: [{ id: 'q1', question: '选一个', options: [{ label: '甲' }, { label: '乙' }] }] },
  });

  pipeline.handleCardAction(cardActionEvent({ d: 'dlv_ask' }, 'ou_owner', { answer_0_0: true }));
  await pipeline.drain();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(answers.length, 1);
  assert.deepEqual(answers[0]!.answers, [{ id: 'q1', selected: ['甲'] }]);
  assert.equal(patches.length, 1);
  void api;
});

test('流水线：提醒先认领卡片回调，认领后不再交给核心桥', async () => {
  const claimed: Array<{ value: Record<string, unknown>; option?: unknown }> = [];
  const { pipeline, bridge, answers } = setup({
    claimCard: (action) => {
      claimed.push(action);
      return true;
    },
  });
  await bridge.provider.deliver({
    protocol: 'my-superagent/v1',
    id: 'dlv_ask',
    recipient: 'oc_1',
    intent: 'action',
    title: '选择',
    body: '请选',
    interaction: { questions: [{ id: 'q1', question: '选一个', options: [{ label: '甲' }] }] },
  });

  pipeline.handleCardAction(cardActionEvent({ r: 'lark-q-1', q: 'q1', o: 0 }));
  await pipeline.drain();

  assert.equal(claimed.length, 1);
  assert.deepEqual(claimed[0]!.value, { r: 'lark-q-1', q: 'q1', o: 0 });
  assert.equal(answers.length, 0);
});

test('流水线：提醒认不出卡片回调时仍交给核心桥', async () => {
  const { pipeline, bridge, answers } = setup({ claimCard: () => false });
  await bridge.provider.deliver({
    protocol: 'my-superagent/v1',
    id: 'dlv_ask',
    recipient: 'oc_1',
    intent: 'action',
    title: '选择',
    body: '请选',
    interaction: { questions: [{ id: 'q1', question: '选一个', options: [{ label: '甲' }] }] },
  });

  pipeline.handleCardAction(cardActionEvent({ d: 'dlv_ask' }, 'ou_owner', { answer_0_0: true }));
  await pipeline.drain();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(answers.length, 1);
});

test('流水线：非主人的卡片回调被忽略', async () => {
  const { pipeline, bridge, answers } = setup({ ownerOpenId: 'ou_owner' });
  await bridge.provider.deliver({
    protocol: 'my-superagent/v1',
    id: 'dlv_ask',
    recipient: 'oc_1',
    intent: 'action',
    title: '选择',
    body: '请选',
    interaction: { questions: [{ id: 'q1', question: '选一个', options: [{ label: '甲' }] }] },
  });

  pipeline.handleCardAction(cardActionEvent({ d: 'dlv_ask' }, 'ou_stranger', { answer_0_0: true }));
  await pipeline.drain();
  assert.equal(answers.length, 0);
});

test('流水线：同一张卡改选项再提交仍会被处理', async () => {
  const { pipeline, bridge, answers } = setup();
  await bridge.provider.deliver({
    protocol: 'my-superagent/v1',
    id: 'dlv_form',
    recipient: 'oc_1',
    intent: 'action',
    title: '选择',
    body: '请选',
    interaction: { questions: [{ id: 'q1', question: '选一个', options: [{ label: '甲' }, { label: '乙' }] }] },
  });

  // 第一次提交勾了两项：被拒（单选只能一项），但待作答要保留。
  pipeline.handleCardAction(formSubmitEvent({ d: 'dlv_form' }, { answer_0_0: true, answer_0_1: true }));
  await pipeline.drain();
  assert.equal(answers.length, 0);

  // 改勾一项再提交：同样的 value、同样的消息 id，只有 form_value 变了。
  // 去重键如果只看 value，这次会被当成平台重推丢掉——真机上的「此后不能再答」。
  pipeline.handleCardAction(formSubmitEvent({ d: 'dlv_form' }, { answer_0_0: true }));
  await pipeline.drain();

  assert.equal(answers.length, 1);
  assert.deepEqual(answers[0]!.answers, [{ id: 'q1', selected: ['甲'] }]);
});

test('流水线：同一份表单回调在重推窗口内只处理一次', async () => {
  const { pipeline, bridge, answers } = setup();
  await bridge.provider.deliver({
    protocol: 'my-superagent/v1',
    id: 'dlv_form',
    recipient: 'oc_1',
    intent: 'action',
    title: '选择',
    body: '请选',
    interaction: { questions: [{ id: 'q1', question: '选一个', options: [{ label: '甲' }, { label: '乙' }] }] },
  });

  const event = formSubmitEvent({ d: 'dlv_form' }, { answer_0_0: true });
  pipeline.handleCardAction(event);
  pipeline.handleCardAction(event);
  await pipeline.drain();

  assert.equal(answers.length, 1);
});

test('流水线：队列按到达顺序处理', async () => {
  const { pipeline, received } = setup();
  pipeline.handleMessage(messageEvent({ text: '第一条' }));
  pipeline.handleMessage(messageEvent({ text: '第二条' }));
  pipeline.handleMessage(messageEvent({ text: '第三条' }));
  await pipeline.drain();

  assert.deepEqual(
    received.map((draft) => draft.text),
    ['第一条', '第二条', '第三条'],
  );
});

test('流水线：提醒作答已结算时当场补 DONE，不进会话', async () => {
  const { pipeline, reactions, received } = setup({ claim: () => 'settled' });
  pipeline.handleMessage(messageEvent({ text: '批准' }));
  await pipeline.drain();

  assert.deepEqual(received, [], '作答不进会话');
  assert.deepEqual(reactions, ['Get', 'DONE']);
});

test('流水线：作答只答一半（还在等）不盖 DONE', async () => {
  const { pipeline, reactions, received } = setup({ claim: () => 'unsettled' });
  pipeline.handleMessage(messageEvent({ text: '只答一题' }));
  await pipeline.drain();

  assert.deepEqual(received, [], '仍在提醒里消化，不进会话');
  assert.deepEqual(reactions, ['Get'], '提醒还在等，不能显示已完成');
});

test('流水线：表情接口不可用时静默降级，消息照常处理', async () => {
  const { pipeline, reactions, received } = setup({ reactionFails: true });
  pipeline.handleMessage(messageEvent({ text: '表情挂了也要处理' }));
  await pipeline.drain();

  assert.deepEqual(reactions, []);
  assert.equal(received.length, 1, '表情失败不影响交付');
});

const BOT_MENTION = { key: '@_user_1', id: { open_id: 'ou_bot' }, name: '机器人', mentioned_type: 'bot' };
const GROUP_FEATURES = ['group-mentions', 'owner-lookup'];

test('流水线：群 @ 按核心 isOwner 分流，非主人生成 im.mention 信号且不打表情', async () => {
  const knownGroups = new KnownGroupsStore();
  const { pipeline, received, emitted, reactions } = setup({
    features: GROUP_FEATURES,
    botOpenId: 'ou_bot',
    ownerOpenId: 'ou_owner',
    isOwner: (sender) => sender === 'ou_owner',
    knownGroups,
  });
  pipeline.handleMessage(messageEvent({
    chatType: 'group',
    chatId: 'oc_group',
    sender: 'ou_member',
    mentions: [BOT_MENTION],
    parentId: 'om_parent',
    text: '帮我看下这个 PR',
  }));
  await pipeline.drain();

  assert.deepEqual(received, []);
  assert.deepEqual(reactions, [], '群 @ 不对消息打 Get，也不会有 DONE');
  assert.equal(emitted.length, 1);
  const draft = emitted[0]!;
  assert.equal(draft.kind, 'im.mention');
  assert.equal(draft.sourceEventId, draft.group?.message);
  assert.equal(draft.subject, `mention:lark:cli_test/oc_group/${draft.group?.message}`);
  assert.equal(draft.summary, '帮我看下这个 PR');
  assert.deepEqual(draft.actor, { id: 'ou_member' });
  assert.equal(draft.group?.bridge, 'lark:cli_test');
  assert.equal(draft.group?.chat, 'oc_group');
  assert.equal(draft.group?.senderKind, 'user');
  assert.equal(draft.group?.quoted, 'om_parent');
  assert.equal(draft.group?.text, '帮我看下这个 PR');
  assert.equal(draft.payload?.text, '帮我看下这个 PR');
  assert.equal(await knownGroups.has('oc_group'), true);
});

test('流水线：主人群 @ 即使本地 owner 缓存为空仍进前台，非主人不会因缓存缺失被放行', async () => {
  const features = GROUP_FEATURES;
  const owner = setup({
    features,
    botOpenId: 'ou_bot',
    isOwner: (sender) => sender === 'ou_owner',
  });
  owner.pipeline.handleMessage(messageEvent({
    chatType: 'group',
    chatId: 'oc_group',
    sender: 'ou_owner',
    mentions: [BOT_MENTION],
    text: '主人的 @',
  }));
  await owner.pipeline.drain();
  assert.equal(owner.received.length, 1);
  assert.equal(owner.received[0]!.chatType, 'group');
  assert.equal(owner.emitted.length, 0);
  assert.deepEqual(owner.reactions, ['Get']);

  const member = setup({
    features,
    botOpenId: 'ou_bot',
    isOwner: (sender) => sender === 'ou_owner',
  });
  member.pipeline.handleMessage(messageEvent({
    chatType: 'group',
    chatId: 'oc_group',
    sender: 'ou_member',
    mentions: [BOT_MENTION],
    text: '非主人的 @',
  }));
  await member.pipeline.drain();
  assert.equal(member.received.length, 0);
  assert.equal(member.emitted.length, 1);
});

test('流水线：群 @ 无法判定主人身份时整条忽略，不退回本地 owner 缓存', async () => {
  const { pipeline, received, emitted, reactions } = setup({
    features: GROUP_FEATURES,
    botOpenId: 'ou_bot',
    ownerOpenId: 'ou_owner',
    isOwner: () => undefined,
  });
  pipeline.handleMessage(messageEvent({
    chatType: 'group',
    chatId: 'oc_group',
    sender: 'ou_owner',
    mentions: [BOT_MENTION],
    text: '无法判定',
  }));
  await pipeline.drain();
  assert.deepEqual(received, []);
  assert.deepEqual(emitted, []);
  assert.deepEqual(reactions, []);
});

test('流水线：旧核心没有 group-mentions 时不放行其他机器人的群 @', async () => {
  const { pipeline, received, emitted } = setup({
    botOpenId: 'ou_bot',
    isOwner: () => false,
  });
  pipeline.handleMessage(messageEvent({
    chatType: 'group',
    chatId: 'oc_group',
    sender: 'ou_other_bot',
    senderType: 'bot',
    mentions: [BOT_MENTION],
    text: '别的机器人 @ 我',
  }));
  await pipeline.drain();
  assert.deepEqual(received, []);
  assert.deepEqual(emitted, []);
});

test('流水线：群 @ 图片下载进 group.images，不落盘、不打表情；下载失败仍上报', async () => {
  const image = messageEvent({
    chatType: 'group',
    chatId: 'oc_group',
    sender: 'ou_member',
    messageType: 'image',
    content: JSON.stringify({ image_key: 'img_1' }),
    mentions: [BOT_MENTION],
  });
  const ok = setup({
    features: GROUP_FEATURES,
    botOpenId: 'ou_bot',
    isOwner: () => false,
    typing: true,
  });
  ok.pipeline.handleMessage(image);
  await ok.pipeline.drain();
  assert.equal(ok.emitted.length, 1);
  assert.equal(ok.emitted[0]!.group?.images?.length, 1);
  assert.equal(ok.emitted[0]!.group?.images?.[0]!.mediaType, 'image/png');
  assert.equal(ok.emitted[0]!.group?.text, '[图片]');
  assert.deepEqual(ok.reactions, []);
  assert.deepEqual(ok.downloads, [{ type: 'image', key: 'img_1' }]);

  const failed = setup({
    features: GROUP_FEATURES,
    botOpenId: 'ou_bot',
    isOwner: () => false,
    downloadFails: true,
  });
  failed.pipeline.handleMessage(image);
  await failed.pipeline.drain();
  assert.equal(failed.emitted.length, 1);
  assert.equal(failed.emitted[0]!.group?.images, undefined);
  assert.match(failed.emitted[0]!.group?.text ?? '', /图片未能下载/u);
});

test('流水线：纯文件群 @ 不下载文件字节，但仍生成带占位正文的 im.mention', async () => {
  const { pipeline, emitted, downloads } = setup({
    features: GROUP_FEATURES,
    botOpenId: 'ou_bot',
    isOwner: () => false,
  });
  pipeline.handleMessage(messageEvent({
    chatType: 'group',
    chatId: 'oc_group',
    sender: 'ou_member',
    messageType: 'file',
    content: JSON.stringify({ file_key: 'file_1', file_name: '报价单.pdf' }),
    mentions: [BOT_MENTION],
  }));
  await pipeline.drain();
  assert.equal(emitted.length, 1);
  assert.deepEqual(downloads, []);
  assert.match(emitted[0]!.group?.text ?? '', /\[文件\] 报价单\.pdf（群文件暂不支持）/u);
  assert.equal(emitted[0]!.group?.images, undefined);
});

test('流水线：群 @ 图片下载有总预算，超预算后带已得图片继续上报', async () => {
  let time = 0;
  const content = JSON.stringify({
    content: [[
      { tag: 'text', text: '看这三张图' },
      { tag: 'img', image_key: 'img_1' },
      { tag: 'img', image_key: 'img_2' },
      { tag: 'img', image_key: 'img_3' },
    ]],
  });
  const { pipeline, emitted, downloads } = setup({
    features: GROUP_FEATURES,
    botOpenId: 'ou_bot',
    isOwner: () => false,
    now: () => time,
    onDownload: () => {
      time += 20_000;
    },
  });
  pipeline.handleMessage(messageEvent({
    chatType: 'group',
    chatId: 'oc_group',
    sender: 'ou_member',
    messageType: 'post',
    content,
    mentions: [BOT_MENTION],
  }));
  await pipeline.drain();

  assert.equal(emitted.length, 1);
  assert.equal(downloads.length, 2, '第三张图开始时已超 30 秒预算，不再继续下载');
  assert.equal(emitted[0]!.group?.images?.length, 2);
  assert.match(emitted[0]!.group?.text ?? '', /图片下载总时长超出预算/u);
});

test('流水线：群 @ 来源未注册时不发信号，也不影响主人消息', async () => {
  const { pipeline, received, emitted, reactions } = setup({
    features: GROUP_FEATURES,
    botOpenId: 'ou_bot',
    isOwner: () => false,
    mentionTarget: null,
  });
  pipeline.handleMessage(messageEvent({
    chatType: 'group',
    chatId: 'oc_group',
    sender: 'ou_member',
    mentions: [BOT_MENTION],
    text: '来源不可用',
  }));
  await pipeline.drain();
  assert.deepEqual(received, []);
  assert.deepEqual(emitted, []);
  assert.deepEqual(reactions, []);
});

test('流水线：同群群 @ 按到达顺序处理，前一条失败不影响后一条', async () => {
  const order: string[] = [];
  const { pipeline, emitted } = setup({
    features: GROUP_FEATURES,
    botOpenId: 'ou_bot',
    isOwner: () => false,
    mentionTarget: {
      emit: async (draft) => {
        order.push(draft.summary);
        if (order.length === 1) throw new Error('核心暂时不可用');
        emitted.push(draft);
        return { accepted: true, id: 'sig_1', duplicate: false };
      },
    },
  });
  for (const text of ['第一条', '第二条']) {
    pipeline.handleMessage(messageEvent({
      chatType: 'group',
      chatId: 'oc_group',
      sender: 'ou_member',
      mentions: [BOT_MENTION],
      text,
    }));
  }
  await pipeline.drain();

  assert.deepEqual(order, ['第一条', '第二条'], '同群必须保序，且前一条抛错不能卡住后一条');
  assert.deepEqual(emitted.map((draft) => draft.summary), ['第二条']);
});

test('流水线：一个群的慢下载不拖住其他群的群 @，drain 等所有群结束', async () => {
  let releaseSlow: () => void = () => {};
  const slow = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  let reportedAt: string[] = [];
  let markB: () => void = () => {};
  const bReported = new Promise<void>((resolve) => {
    markB = resolve;
  });
  const content = JSON.stringify({
    content: [[{ tag: 'text', text: '看这张图' }, { tag: 'img', image_key: 'img_slow' }]],
  });

  const { pipeline, emitted } = setup({
    features: GROUP_FEATURES,
    botOpenId: 'ou_bot',
    isOwner: () => false,
    downloadGate: (fileKey) => (fileKey === 'img_slow' ? slow : undefined),
    mentionTarget: {
      emit: async (draft) => {
        reportedAt.push(draft.group?.chat ?? '');
        if (draft.group?.chat === 'oc_b') markB();
        emitted.push(draft);
        return { accepted: true, id: 'sig_1', duplicate: false };
      },
    },
  });

  pipeline.handleMessage(messageEvent({
    chatType: 'group',
    chatId: 'oc_a',
    sender: 'ou_member',
    messageType: 'post',
    content,
    mentions: [BOT_MENTION],
  }));
  pipeline.handleMessage(messageEvent({
    chatType: 'group',
    chatId: 'oc_b',
    sender: 'ou_member',
    mentions: [BOT_MENTION],
    text: 'B 群的问题',
  }));

  await bReported;
  assert.deepEqual(reportedAt, ['oc_b'], 'B 群不能等 A 群的图片下载');

  releaseSlow();
  await pipeline.drain();
  assert.deepEqual(reportedAt, ['oc_b', 'oc_a'], 'drain 要等两条链都结束');
  assert.equal(emitted.length, 2);
});

test('流水线：群 @ 在下载途中来源被撤销时，不再调用旧来源的 emit', async () => {
  let releaseSlow: () => void = () => {};
  const slow = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  const emitted: SignalDraft[] = [];
  const content = JSON.stringify({
    content: [[{ tag: 'text', text: '撤销中的问题' }, { tag: 'img', image_key: 'img_slow' }]],
  });
  const { pipeline } = setup({
    features: GROUP_FEATURES,
    botOpenId: 'ou_bot',
    isOwner: () => false,
    downloadGate: (fileKey) => (fileKey === 'img_slow' ? slow : undefined),
    mentionTarget: {
      emit: async (draft) => {
        emitted.push(draft);
        return { accepted: true, id: 'sig_1', duplicate: false };
      },
    },
  });

  pipeline.handleMessage(messageEvent({
    chatType: 'group',
    chatId: 'oc_group',
    sender: 'ou_member',
    messageType: 'post',
    content,
    mentions: [BOT_MENTION],
  }));
  // 图片还在下载：此时核心断开、来源被摘掉。
  await Promise.resolve();
  pipeline.setMentionTarget(undefined);
  releaseSlow();
  await pipeline.drain();

  assert.deepEqual(emitted, [], '来源撤销后不能再把信号塞进旧句柄');
});

test('流水线：无法判定主人身份只警告一次，用户能看见 @ 为什么没反应', async () => {
  const warns: unknown[][] = [];
  const { pipeline, received, emitted } = setup({
    features: ['group-mentions'],
    botOpenId: 'ou_bot',
    logger: {
      warn: (...args: unknown[]) => {
        warns.push(args);
        return undefined;
      },
    },
    // 故意不给 isOwner：核心声明了 group-mentions 却拿不出判定。
  });
  for (const text of ['第一条', '第二条']) {
    pipeline.handleMessage(messageEvent({
      chatType: 'group',
      chatId: 'oc_group',
      sender: 'ou_owner',
      mentions: [BOT_MENTION],
      text,
    }));
  }
  await pipeline.drain();

  assert.deepEqual(received, []);
  assert.deepEqual(emitted, []);
  assert.equal(warns.length, 1, '首条警告后不再刷屏');
  assert.match(String(warns[0]![0]), /无法判定主人身份/u);
});

test('流水线：本地没有主人镜像时，群里的卡片只有核心认定的主人能作答', async () => {
  const { pipeline, bridge, answers } = setup({
    features: GROUP_FEATURES,
    botOpenId: 'ou_bot',
    // 主人从没私聊过机器人：本地 owner.json 为空。
    ownerOpenId: '',
    isOwner: (sender) => sender === 'ou_real_owner',
  });

  await bridge.provider.deliver({
    protocol: 'my-superagent/v1',
    id: 'dlv_group_ask',
    // 交付按会话落地：这里直接用会话 id，模拟核心已经解析好收件人。
    recipient: 'oc_group',
    intent: 'action',
    title: '选择',
    body: '请选',
    interaction: { questions: [{ id: 'q1', question: '选一个', options: [{ label: '甲' }, { label: '乙' }] }] },
  });

  // 群成员点了这张卡：不能当成主人在作答。
  pipeline.handleCardAction(cardActionEvent({ d: 'dlv_group_ask' }, 'ou_intruder', { answer_0_0: true }));
  await pipeline.drain();
  assert.equal(answers.length, 0, '本地没有主人镜像时不能默认放行任何人');

  // 主人自己点：核心认定通过后才作答。
  pipeline.handleCardAction(cardActionEvent({ d: 'dlv_group_ask' }, 'ou_real_owner', { answer_0_0: true }));
  await pipeline.drain();
  assert.equal(answers.length, 1);
  assert.deepEqual(answers[0]!.answers, [{ id: 'q1', selected: ['甲'] }]);
});
