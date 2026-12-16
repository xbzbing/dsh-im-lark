import assert from 'node:assert/strict';
import { truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { registerAgentTools } from '../../src/host/agent-tools.ts';
import type { AgentToolDefinition } from '../../src/host/agent-tools.ts';
import { normalizePluginConfig } from '../../src/host/config.ts';
import type { LarkDocsApi } from '../../src/host/lark/docs.ts';
import { unavailableDocsApi } from '../../src/host/lark/docs.ts';
import { LarkFailure } from '../../src/host/lark/errors.ts';
import type { LarkStack } from '../../src/host/stack.ts';
import { DocumentStore } from '../../src/host/state/docs.ts';
import { SentMessageStore } from '../../src/host/state/sent.ts';
import { withTempDir } from './helpers/temp.ts';

function captureRegistry(): { tools: AgentToolDefinition[]; register(tool: AgentToolDefinition): () => void } {
  const tools: AgentToolDefinition[] = [];
  return {
    tools,
    register(tool) {
      tools.push(tool);
      return () => {};
    },
  };
}

function fakeStack(docs: LarkDocsApi, overrides: Partial<LarkStack> = {}): LarkStack {
  return {
    app: { appId: 'cli_test', appSecret: 'secret', domain: 'feishu' },
    api: {} as never,
    docs,
    bridge: {} as never,
    pipeline: {} as never,
    standalone: {} as never,
    sink: {} as never,
    notify: async () => true,
    sendOwnerMessage: async () => ({ ok: true, messageIds: ['om_1'], messagesSent: 1 }),
    sendOwnerImage: async () => ({ ok: true, messageIds: ['om_2'], messagesSent: 1 }),
    sendOwnerFile: async () => ({ ok: true, messageIds: ['om_3'], messagesSent: 1 }),
    sendCard: async () => null,
    patchCard: async () => {},
    dispose: () => {},
    ...overrides,
  } as LarkStack;
}

function docsApi(overrides: Partial<LarkDocsApi> = {}): LarkDocsApi {
  return { ...unavailableDocsApi('测试未注入'), ...overrides };
}

/** 撤回走 `stack.api` 端口；只注入这一个方法的假栈。 */
function fakeStackWithRecall(recall: (input: { messageId: string }) => Promise<void>): LarkStack {
  return fakeStack(docsApi(), { api: { recallMessage: recall } as never });
}

function deps(input: {
  registry: ReturnType<typeof captureRegistry>;
  stack: LarkStack;
  docs: DocumentStore;
  sent?: SentMessageStore;
  config?: ReturnType<typeof normalizePluginConfig>;
  tools?: Parameters<typeof registerAgentTools>[0]['tools'];
  docImageDir?: () => string;
  sessionWorkspace?: (agent: unknown) => string | undefined;
}) {
  return {
    registry: input.registry,
    config: input.config ?? normalizePluginConfig({}),
    getStack: () => input.stack,
    owners: { peek: () => ({ openId: 'ou_owner', chatId: 'oc_1' }) },
    docs: input.docs,
    // 不传时给一个不会被写到的登记表：只有撤回用例会写，且都会显式传入自己的。
    sent: input.sent ?? new SentMessageStore({ dataDir: join(tmpdir(), `dsh-im-lark-sent-${process.pid}-${Math.random().toString(36).slice(2)}`) }),
    ...(input.docImageDir === undefined ? {} : { docImageDir: input.docImageDir }),
    ...(input.sessionWorkspace === undefined ? {} : { sessionWorkspace: input.sessionWorkspace }),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
  };
}

test('工具：默认注册 12 个；agentTools=false 时不注册', async () => {
  await withTempDir(async (dir) => {
    const registry = captureRegistry();
    const docs = new DocumentStore({ dataDir: dir.path });
    const dispose = registerAgentTools(deps({
      registry,
      stack: fakeStack(docsApi()),
      docs,
    }));
    assert.deepEqual(registry.tools.map((tool) => tool.name), [
      'lark_send_message',
      'lark_send_image',
      'lark_send_file',
      'lark_send_group_message',
      'lark_recall_message',
      'lark_chat_members',
      'lark_doc_read',
      'lark_doc_download_image',
      'lark_doc_create',
      'lark_doc_append',
      'lark_doc_update',
      'lark_doc_delete',
    ]);
    dispose();

    const offRegistry = captureRegistry();
    registerAgentTools(deps({
      registry: offRegistry,
      stack: fakeStack(docsApi()),
      docs,
      config: normalizePluginConfig({ agentTools: false }),
    }));
    assert.deepEqual(offRegistry.tools, []);
  });
});

test('工具：按权限只注册允许的子集，顺序保持稳定', async () => {
  await withTempDir(async (dir) => {
    const registry = captureRegistry();
    const docs = new DocumentStore({ dataDir: dir.path });
    const dispose = registerAgentTools(deps({
      registry,
      stack: fakeStack(docsApi()),
      docs,
      tools: ['lark_doc_read', 'lark_send_message'],
    }));
    assert.deepEqual(registry.tools.map((tool) => tool.name), ['lark_send_message', 'lark_doc_read']);
    dispose();

    const empty = captureRegistry();
    registerAgentTools(deps({
      registry: empty,
      stack: fakeStack(docsApi()),
      docs,
      tools: [],
    }));
    assert.deepEqual(empty.tools, []);
  });
});

test('发消息：把参数交给栈，返回消息 id', async () => {
  await withTempDir(async (dir) => {
    const registry = captureRegistry();
    const docs = new DocumentStore({ dataDir: dir.path });
    let sent: { text: string; title?: string } | undefined;
    registerAgentTools(deps({
      registry,
      stack: fakeStack(docsApi(), {
        async sendOwnerMessage(input) {
          sent = input;
          return { ok: true, messageIds: ['om_1'], messagesSent: 1 };
        },
      }),
      docs,
    }));
    const tool = registry.tools.find((item) => item.name === 'lark_send_message')!;
    const result = await tool.execute({ text: '你好', title: '标题' }, { signal: new AbortController().signal });
    assert.deepEqual(sent, { text: '你好', title: '标题' });
    assert.deepEqual(result, { ok: true, messageIds: ['om_1'], messagesSent: 1 });
  });
});

test('发消息：正文里的本地图片先上传再内嵌，失败时不发送', async () => {
  await withTempDir(async (dir) => {
    const image = dir.at('shot.png');
    await writeFile(image, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

    const registry = captureRegistry();
    const docs = new DocumentStore({ dataDir: dir.path });
    const sent: Array<{ text: string; title?: string }> = [];
    const uploads: string[] = [];
    const stack = fakeStack(docsApi(), {
      api: {
        async uploadImage({ bytes, fileName }: { bytes: Uint8Array; fileName: string }) {
          uploads.push(fileName);
          assert.equal(bytes.byteLength, 4);
          return { imageKey: 'img_key_1' };
        },
      } as never,
      async sendOwnerMessage(input) {
        sent.push(input);
        return { ok: true, messageIds: ['om_inline'], messagesSent: 1 };
      },
    });
    registerAgentTools(deps({ registry, stack, docs }));
    const tool = registry.tools.find((item) => item.name === 'lark_send_message')!;
    const result = await tool.execute(
      { text: `看图：\n\n![截图](<${image}>)` },
      { signal: new AbortController().signal },
    );

    assert.deepEqual(uploads, ['shot.png']);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.text, /!\[截图\]\(img_key_1\)/);
    assert.doesNotMatch(sent[0]!.text, /shot\.png/);
    assert.deepEqual(result, { ok: true, messageIds: ['om_inline'], messagesSent: 1, images: 1 });

    await assert.rejects(
      tool.execute(
        { text: `![x](${dir.at('missing.png')})` },
        { signal: new AbortController().signal },
      ),
      /ENOENT|no such file/i,
    );
    assert.equal(sent.length, 1, '读图失败时不应调用发送');
  });
});

test('发消息：第二张图失败时一张消息都不发', async () => {
  await withTempDir(async (dir) => {
    const first = dir.at('a.png');
    const second = dir.at('b.png');
    await writeFile(first, new Uint8Array([1]));
    await writeFile(second, new Uint8Array([1]));

    const registry = captureRegistry();
    const docs = new DocumentStore({ dataDir: dir.path });
    let sends = 0;
    const stack = fakeStack(docsApi(), {
      api: {
        async uploadImage({ fileName }: { fileName: string }) {
          if (fileName === 'b.png') throw new Error('上传图片失败');
          return { imageKey: 'img_key_1' };
        },
      } as never,
      async sendOwnerMessage() {
        sends += 1;
        return { ok: true, messageIds: ['om_1'], messagesSent: 1 };
      },
    });
    registerAgentTools(deps({ registry, stack, docs }));
    const tool = registry.tools.find((item) => item.name === 'lark_send_message')!;

    await assert.rejects(
      tool.execute(
        { text: `![a](<${first}>)\n\n![b](<${second}>)` },
        { signal: new AbortController().signal },
      ),
      /上传图片失败/,
    );
    assert.equal(sends, 0, '内联失败时不应调用发送');
  });
});

test('发消息：内嵌单张图超过 10 MB 时拒绝', async () => {
  await withTempDir(async (dir) => {
    const huge = dir.at('huge.png');
    await writeFile(huge, new Uint8Array([1]));
    await truncate(huge, 10 * 1024 * 1024 + 1);

    const registry = captureRegistry();
    const docs = new DocumentStore({ dataDir: dir.path });
    let sends = 0;
    registerAgentTools(deps({
      registry,
      stack: fakeStack(docsApi(), {
        api: { uploadImage: async () => ({ imageKey: 'img_key_1' }) } as never,
        async sendOwnerMessage() {
          sends += 1;
          return { ok: true, messageIds: ['om_1'], messagesSent: 1 };
        },
      }),
      docs,
    }));
    const tool = registry.tools.find((item) => item.name === 'lark_send_message')!;
    await assert.rejects(
      tool.execute({ text: `![x](<${huge}>)` }, { signal: new AbortController().signal }),
      /图片超过 10 MB/,
    );
    assert.equal(sends, 0);
  });
});

test('发图片：读本机文件并交给栈；扩展名不对时拒绝', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir.path, 'a.png');
    await writeFile(path, new Uint8Array([1, 2, 3]));

    const registry = captureRegistry();
    const docs = new DocumentStore({ dataDir: dir.path });
    let sentName = '';
    registerAgentTools(deps({
      registry,
      stack: fakeStack(docsApi(), {
        async sendOwnerImage(input) {
          sentName = input.fileName;
          return { ok: true, messageIds: ['om_2'], messagesSent: 1 };
        },
      }),
      docs,
    }));
    const tool = registry.tools.find((item) => item.name === 'lark_send_image')!;
    await tool.execute({ path }, { signal: new AbortController().signal });
    assert.equal(sentName, 'a.png');

    await assert.rejects(
      tool.execute({ path: join(dir.path, 'a.txt') }, { signal: new AbortController().signal }),
      /只支持 png/,
    );

    const huge = join(dir.path, 'huge.png');
    await writeFile(huge, new Uint8Array([1]));
    await truncate(huge, 10 * 1024 * 1024 + 1);
    await assert.rejects(
      tool.execute({ path: huge }, { signal: new AbortController().signal }),
      /图片超过 10 MB/,
    );
  });
});

test('发文件：读本机文件并交给栈；空文件拒绝', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir.path, '报告.pdf');
    await writeFile(path, new Uint8Array([1, 2, 3]));

    const registry = captureRegistry();
    const docs = new DocumentStore({ dataDir: dir.path });
    let sentName = '';
    registerAgentTools(deps({
      registry,
      stack: fakeStack(docsApi(), {
        async sendOwnerFile(input) {
          sentName = input.fileName;
          return { ok: true, messageIds: ['om_3'], messagesSent: 1 };
        },
      }),
      docs,
    }));
    const tool = registry.tools.find((item) => item.name === 'lark_send_file')!;
    const result = await tool.execute({ path }, { signal: new AbortController().signal }) as { fileName: string };
    assert.equal(sentName, '报告.pdf');
    assert.equal(result.fileName, '报告.pdf');

    const empty = join(dir.path, 'empty.txt');
    await writeFile(empty, new Uint8Array());
    await assert.rejects(
      tool.execute({ path: empty }, { signal: new AbortController().signal }),
      /不能发送空文件/,
    );

    const huge = join(dir.path, 'huge.bin');
    await writeFile(huge, new Uint8Array([1]));
    await truncate(huge, 30 * 1024 * 1024 + 1);
    await assert.rejects(
      tool.execute({ path: huge }, { signal: new AbortController().signal }),
      /文件超过 30 MB/,
    );
  });
});

test('读文档：URL 解析后走文档端口', async () => {
  await withTempDir(async (dir) => {
    const registry = captureRegistry();
    const docs = new DocumentStore({ dataDir: dir.path });
    registerAgentTools(deps({
      registry,
      stack: fakeStack(docsApi({
        async getDocument({ documentId }) {
          return { documentId, title: '文档' };
        },
        async rawContent() {
          return '正文';
        },
      })),
      docs,
      config: normalizePluginConfig({ docBaseUrl: 'https://x.feishu.cn/' }),
    }));
    const tool = registry.tools.find((item) => item.name === 'lark_doc_read')!;
    const result = await tool.execute(
      { document: 'https://x.feishu.cn/docx/doxcnA' },
      { signal: new AbortController().signal },
    ) as { documentId: string; url: string; text: string };
    assert.equal(result.documentId, 'doxcnA');
    assert.equal(result.url, 'https://x.feishu.cn/docx/doxcnA');
    assert.equal(result.text, '正文');
  });
});

test('下载文档图片：优先落到会话工作区，没有会话目录时退回插件工作区', async () => {
  await withTempDir(async (dir) => {
    const registry = captureRegistry();
    const docs = new DocumentStore({ dataDir: dir.at('state') });
    let downloadCalls = 0;
    registerAgentTools(deps({
      registry,
      stack: fakeStack(docsApi({
        async listBlocks() {
          return { blocks: [{ block_id: 'img1', block_type: 27, image: { token: 'boximg' } }], hasMore: false };
        },
        async downloadMedia() {
          downloadCalls += 1;
          return { bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1]), contentType: 'image/png' };
        },
      })),
      docs,
      docImageDir: () => dir.at('fallback'),
    }));
    const tool = registry.tools.find((item) => item.name === 'lark_doc_download_image')!;

    const fromSession = await tool.execute(
      { document: 'doxcnA', block_id: 'img1' },
      { signal: new AbortController().signal, agent: { session: { header: { cwd: dir.at('session') } } } },
    ) as { documentId: string; path: string; mediaType: string; bytes: number };
    assert.equal(fromSession.documentId, 'doxcnA');
    assert.equal(fromSession.path, join(dir.at('session'), 'doc-images', 'doxcnA', 'img1.png'));
    assert.equal(fromSession.mediaType, 'image/png');
    assert.equal(fromSession.bytes, 5);

    const fromFallback = await tool.execute(
      { document: 'https://x.feishu.cn/docx/doxcnA', block_id: 'img1' },
      { signal: new AbortController().signal },
    ) as { path: string };
    assert.equal(fromFallback.path, join(dir.at('fallback'), 'doc-images', 'doxcnA', 'img1.png'));
    assert.equal(downloadCalls, 2);
  });
});

test('下载文档图片：宿主工作目录服务优先于 session.header.cwd', async () => {
  await withTempDir(async (dir) => {
    const registry = captureRegistry();
    const docs = new DocumentStore({ dataDir: dir.at('state') });
    registerAgentTools(deps({
      registry,
      stack: fakeStack(docsApi({
        async listBlocks() {
          return { blocks: [{ block_id: 'img1', block_type: 27, image: { token: 'boximg' } }], hasMore: false };
        },
        async downloadMedia() {
          return { bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1]), contentType: 'image/png' };
        },
      })),
      docs,
      sessionWorkspace: () => dir.at('service'),
      docImageDir: () => dir.at('fallback'),
    }));
    const tool = registry.tools.find((item) => item.name === 'lark_doc_download_image')!;
    const result = await tool.execute(
      { document: 'doxcnA', block_id: 'img1' },
      { signal: new AbortController().signal, agent: { session: { header: { cwd: dir.at('session') } } } },
    ) as { path: string };
    assert.equal(result.path, join(dir.at('service'), 'doc-images', 'doxcnA', 'img1.png'));
  });
});

test('下载文档图片：平台权限错误翻成带 scope 的提示', async () => {
  await withTempDir(async (dir) => {
    const registry = captureRegistry();
    const docs = new DocumentStore({ dataDir: dir.at('state') });
    registerAgentTools(deps({
      registry,
      stack: fakeStack(docsApi({
        async listBlocks() {
          return { blocks: [{ block_id: 'img1', block_type: 27, image: { token: 'boximg' } }], hasMore: false };
        },
        async downloadMedia() {
          throw new LarkFailure({ kind: 'other', status: 403 });
        },
      })),
      docs,
      docImageDir: () => dir.path,
    }));
    const tool = registry.tools.find((item) => item.name === 'lark_doc_download_image')!;
    await assert.rejects(
      () => tool.execute(
        { document: 'doxcnA', block_id: 'img1' },
        { signal: new AbortController().signal },
      ),
      /docs:document\.media:download/,
    );
  });
});

test('创建文档：写入后登记；分享失败只警告', async () => {
  await withTempDir(async (dir) => {
    const registry = captureRegistry();
    const store = new DocumentStore({ dataDir: dir.path });
    registerAgentTools(deps({
      registry,
      stack: fakeStack(docsApi({
        async createDocument({ title }) {
          return { documentId: 'doxcnNew', title };
        },
        async convertMarkdown() {
          return { firstLevelBlockIds: ['b1'], blocks: [{ block_id: 'b1', block_type: 2 }] };
        },
        async createDescendant() {},
        async addCollaborator() {},
      })),
      docs: store,
      config: normalizePluginConfig({ docBaseUrl: 'https://x.feishu.cn' }),
    }));
    const tool = registry.tools.find((item) => item.name === 'lark_doc_create')!;
    const result = await tool.execute(
      { title: 'T', markdown: '# Hi' },
      { signal: new AbortController().signal },
    ) as { documentId: string; url: string; shared: boolean };
    assert.equal(result.documentId, 'doxcnNew');
    assert.equal(result.url, 'https://x.feishu.cn/docx/doxcnNew');
    assert.equal(result.shared, true);
    assert.equal(await store.has('doxcnNew'), true);
  });
});

test('删除文档：只允许登记表里的文档，删完从登记表移除', async () => {
  await withTempDir(async (dir) => {
    const registry = captureRegistry();
    const store = new DocumentStore({ dataDir: dir.path });
    let deleted = '';
    registerAgentTools(deps({
      registry,
      stack: fakeStack(docsApi({
        async deleteDocument({ documentId }) {
          deleted = documentId;
        },
      })),
      docs: store,
    }));
    const tool = registry.tools.find((item) => item.name === 'lark_doc_delete')!;

    await assert.rejects(
      tool.execute({ document: 'doxcnUser' }, { signal: new AbortController().signal }),
      /只允许删除本插件创建的文档/,
    );

    await store.remember({ documentId: 'doxcnOwn', title: '自己的', createdAt: 1 });
    const result = await tool.execute(
      { document: 'doxcnOwn' },
      { signal: new AbortController().signal },
    ) as { deleted: boolean };
    assert.equal(result.deleted, true);
    assert.equal(deleted, 'doxcnOwn');
    assert.equal(await store.has('doxcnOwn'), false);
  });
});

test('撤回：不传 messageId 只列出最近发出的消息，不调用撤回接口', async () => {
  await withTempDir(async (dir) => {
    const registry = captureRegistry();
    const docs = new DocumentStore({ dataDir: dir.path });
    const sent = new SentMessageStore({ dataDir: dir.path });
    let recalled = 0;
    registerAgentTools(deps({
      registry,
      stack: fakeStackWithRecall(async () => {
        recalled += 1;
      }),
      docs,
      sent,
    }));
    await sent.record({ messageId: 'om_a', chatId: 'oc_1', kind: 'image', label: 'a.png', deliveryId: 'd1', sentAt: 1 });
    await sent.record({ messageId: 'om_b', chatId: 'oc_1', kind: 'card', label: '标题', deliveryId: 'd2', sentAt: 2 });

    const tool = registry.tools.find((item) => item.name === 'lark_recall_message')!;
    const result = await tool.execute({}, { signal: new AbortController().signal }) as {
      ok: boolean;
      recent: Array<{ messageId: string }>;
    };
    assert.equal(result.ok, true);
    assert.deepEqual(result.recent.map((item) => item.messageId), ['om_b', 'om_a']);
    assert.equal(recalled, 0);
  });
});

test('撤回：只动登记表里的消息，撤成功后从登记表移除', async () => {
  await withTempDir(async (dir) => {
    const registry = captureRegistry();
    const docs = new DocumentStore({ dataDir: dir.path });
    const sent = new SentMessageStore({ dataDir: dir.path });
    const recalled: string[] = [];
    registerAgentTools(deps({
      registry,
      stack: fakeStackWithRecall(async ({ messageId }) => {
        recalled.push(messageId);
      }),
      docs,
      sent,
    }));
    const tool = registry.tools.find((item) => item.name === 'lark_recall_message')!;

    await assert.rejects(
      tool.execute({ messageId: 'om_stranger' }, { signal: new AbortController().signal }),
      /只允许撤回本插件发出的消息/,
    );
    assert.deepEqual(recalled, []);

    await sent.record({ messageId: 'om_own', chatId: 'oc_1', kind: 'card', label: '标题', deliveryId: 'd1', sentAt: 1 });
    const result = await tool.execute(
      { messageId: 'om_own' },
      { signal: new AbortController().signal },
    ) as { ok: boolean; messageId: string };
    assert.deepEqual(result, { ok: true, messageId: 'om_own' });
    assert.deepEqual(recalled, ['om_own']);
    assert.equal(await sent.has('om_own'), false);
  });
});

test('撤回：终态失败清理登记，非终态保留以便重试', async () => {
  await withTempDir(async (dir) => {
    const registry = captureRegistry();
    const docs = new DocumentStore({ dataDir: dir.path });
    const sent = new SentMessageStore({ dataDir: dir.path });
    registerAgentTools(deps({
      registry,
      stack: fakeStackWithRecall(async ({ messageId }) => {
        if (messageId === 'om_old') {
          throw Object.assign(new Error('Message can only be recalled within one days'), { code: 230009 });
        }
        throw new Error('ECONNRESET');
      }),
      docs,
      sent,
    }));
    await sent.record({ messageId: 'om_old', chatId: 'oc_1', kind: 'card', label: '', deliveryId: 'd1', sentAt: 1 });
    await sent.record({ messageId: 'om_net', chatId: 'oc_1', kind: 'card', label: '', deliveryId: 'd2', sentAt: 2 });
    const tool = registry.tools.find((item) => item.name === 'lark_recall_message')!;

    await assert.rejects(
      tool.execute({ messageId: 'om_old' }, { signal: new AbortController().signal }),
      /超过撤回时限/,
    );
    assert.equal(await sent.has('om_old'), false, '终态失败清掉登记，别在列表里诱导重试');

    await assert.rejects(
      tool.execute({ messageId: 'om_net' }, { signal: new AbortController().signal }),
      /ECONNRESET/,
    );
    assert.equal(await sent.has('om_net'), true, '网络失败保留登记，允许重试');
  });
});

test('撤回：登记清理失败不把成功报成失败', async () => {
  await withTempDir(async (dir) => {
    class ForgetFails extends SentMessageStore {
      override async forget(): Promise<void> {
        throw new Error('disk full');
      }
    }
    const registry = captureRegistry();
    const docs = new DocumentStore({ dataDir: dir.path });
    const sent = new ForgetFails({ dataDir: dir.path });
    let recalled = 0;
    registerAgentTools(deps({
      registry,
      stack: fakeStackWithRecall(async () => {
        recalled += 1;
      }),
      docs,
      sent,
    }));
    await sent.record({ messageId: 'om_ok', chatId: 'oc_1', kind: 'card', label: '', deliveryId: 'd1', sentAt: 1 });

    const tool = registry.tools.find((item) => item.name === 'lark_recall_message')!;
    const result = await tool.execute(
      { messageId: 'om_ok' },
      { signal: new AbortController().signal },
    ) as { ok: boolean };
    assert.equal(result.ok, true, '平台已撤回成功，清理失败只是留一条死记录');
    assert.equal(recalled, 1);
  });
});

test('撤回：不传 messageId 时栈未就绪也能列出（纯本地列表）', async () => {
  await withTempDir(async (dir) => {
    const registry = captureRegistry();
    registerAgentTools({
      registry,
      config: normalizePluginConfig({}),
      getStack: () => null,
      owners: { peek: () => null },
      docs: new DocumentStore({ dataDir: dir.path }),
      sent: new SentMessageStore({ dataDir: dir.path }),
    });
    const tool = registry.tools.find((item) => item.name === 'lark_recall_message')!;
    const result = await tool.execute({}, { signal: new AbortController().signal }) as { ok: boolean };
    assert.equal(result.ok, true);
  });
});
