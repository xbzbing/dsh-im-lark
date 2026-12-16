/**
 * 注册给模型的工具：给主人发消息/图片，读写飞书文档。
 *
 * 这里用**原始 JSON Schema 的 ToolDefinition 结构**，不 import `@deepseek-ai/dsh-tools`：
 * AGENTS.md 只允许 `@larksuiteoapi/node-sdk` 一个运行时依赖，工具契约用本文件
 * 的最小结构描述即可（宿主注册表接受原始 JSON Schema 工具）。
 *
 * 收件人固定是主人：与 `dsh-lark-send` 同一条安全边界，不提供 `to` 参数。
 */

import { basename, extname, isAbsolute } from 'node:path';

import { MAX_UPLOAD_FILE_BYTES, MAX_UPLOAD_IMAGE_BYTES } from '../shared/limits.ts';
import { IMAGE_EXTENSIONS, IMAGE_EXTENSION_LABEL } from './media.ts';
import {
  appendDocument,
  createDocument,
  deleteDocument,
  describeDocError,
  downloadDocumentImage,
  parseDocTarget,
  readDocument,
  resolveDocumentId,
  updateDocumentBlock,
} from './docs.ts';
import type { DocCreateResult, DocImageResult, DocReadResult } from './docs.ts';
import type { NormalizedConfig } from './config.ts';
import type { AgentToolName } from './permissions.ts';
import type { LarkStack } from './stack.ts';
import type { DocumentStore } from './state/docs.ts';
import type { SentMessageStore } from './state/sent.ts';
import type { PluginLogger } from './host-context.ts';
import { denyOptions, objectSchema, optionalBoolean, optionalString, requireString, stackOf } from './agent-tool-helpers.ts';
import { chatMembersTool, sendGroupMessageTool } from './agent-tool-chat.ts';
import { recallMessageTool } from './agent-tool-recall.ts';
import { inlineLocalImages } from './inline-images.ts';
import { readLocalFile } from './local-file.ts';

/** 工具执行上下文：宿主传入的 ToolRunContext；这里只用到信号与会话工作目录。 */
export interface AgentToolExec {
  signal: AbortSignal;
  agent?: { session?: { header?: { cwd?: string } } };
}

export interface AgentToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: {
    readonly schema: Record<string, unknown>;
    render(args: unknown, value: unknown): Array<{ type: 'text'; text: string }>;
  };
  execute(args: unknown, exec: AgentToolExec): Promise<unknown>;
}

export interface ToolRegistryLike {
  register(tool: AgentToolDefinition): () => void;
}

export interface AgentToolDeps {
  registry: ToolRegistryLike;
  config: NormalizedConfig;
  getStack(): LarkStack | null;
  owners: { peek(): { openId: string; chatId: string } | null };
  docs: DocumentStore;
  /** 已发消息登记表：撤回只动这里登记过的消息。 */
  sent: SentMessageStore;
  logger?: PluginLogger;
  /** 会话工作目录不可用时的文档图片回退目录（通常插件默认工作区）。 */
  docImageDir?: () => string;
  /** 权限允许注册的工具；省略时注册全部（未读取权限的兜底）。 */
  tools?: readonly AgentToolName[];
}

/** 注册允许的工具（省略 tools 时全量）；返回的 disposer 逐个注销。 */
export function registerAgentTools(deps: AgentToolDeps): () => void {
  if (!deps.config.agentTools) return () => {};

  const all: AgentToolDefinition[] = [
    sendMessageTool(deps),
    sendImageTool(deps),
    sendFileTool(deps),
    sendGroupMessageTool(deps),
    recallMessageTool(deps),
    chatMembersTool(deps),
    docReadTool(deps),
    docDownloadImageTool(deps),
    docCreateTool(deps),
    docAppendTool(deps),
    docUpdateTool(deps),
    docDeleteTool(deps),
  ];
  const allowed = deps.tools === undefined ? null : new Set<string>(deps.tools);
  const tools = allowed === null ? all : all.filter((tool) => allowed.has(tool.name));
  const disposers: Array<() => void> = [];
  try {
    for (const tool of tools) disposers.push(deps.registry.register(tool));
  } catch (error) {
    // 注册到一半失败时把已注册的撤掉，别把半个工具表留在宿主里。
    for (const dispose of disposers.reverse()) dispose();
    throw error;
  }
  return () => {
    for (const dispose of disposers.reverse()) dispose();
  };
}

function sendMessageTool(deps: AgentToolDeps): AgentToolDefinition {
  return {
    name: 'lark_send_message',
    description: `把一段 Markdown 渲染成飞书卡片发到主人私聊，支持标题、列表、代码块、引用和表格。正文里用 \`![说明](/本机绝对路径)\` 引用的本地图片会先上传再内嵌到同一张卡片；只支持 ${IMAGE_EXTENSION_LABEL}、单张不超过 10 MB、一条消息最多 4 张，图片读不到会直接报错而不是静默忽略；内嵌图片还要求应用开通 im:resource。适合通知、汇报和把整理好的结果发到飞书；不能发给别人。`,
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '消息正文，支持 Markdown；本地图片用 `![说明](/本机绝对路径)` 写在希望出现的位置' },
        title: { type: 'string', description: '可选卡片标题' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: objectSchema({
        ok: { type: 'boolean' },
        messagesSent: { type: 'number' },
        images: { type: 'number' },
      }, ['ok']),
      render: (_args, value) => {
        const result = value as { messagesSent?: number; images?: number };
        const images = result.images ?? 0;
        const suffix = images > 0 ? `，内嵌 ${images} 张图片` : '';
        return [{ type: 'text', text: `已发送到飞书（${result.messagesSent ?? 0} 条${suffix}）。` }];
      },
    },
    async execute(args, exec) {
      const text = requireString(args, 'text');
      const title = optionalString(args, 'title');
      const stack = stackOf(deps);
      const inline = await inlineLocalImages(text, {
        read: (path) => readLocalFile(path, MAX_UPLOAD_IMAGE_BYTES, '图片', exec.signal, denyOptions(deps)),
        upload: async (bytes, fileName) => (await stack.api.uploadImage({ bytes, fileName })).imageKey,
      });
      const result = await stack.sendOwnerMessage({
        text: inline.text,
        ...(title === undefined ? {} : { title }),
      });
      if (!result.ok) throw new Error(result.error ?? '发送失败');
      return {
        ok: true,
        messageIds: result.messageIds,
        messagesSent: result.messagesSent,
        ...(inline.images === 0 ? {} : { images: inline.images }),
      };
    },
  };
}

function sendImageTool(deps: AgentToolDeps): AgentToolDefinition {
  return {
    name: 'lark_send_image',
    description: `把本机一张图片发到主人的飞书私聊。支持 ${IMAGE_EXTENSION_LABEL}，单张不超过 10 MB。`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '本机图片绝对路径' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: objectSchema({
        ok: { type: 'boolean' },
        fileName: { type: 'string' },
        messagesSent: { type: 'number' },
      }, ['ok']),
      render: (_args, value) => {
        const result = value as { fileName?: string };
        return [{ type: 'text', text: `图片已发送到飞书：${result.fileName ?? ''}` }];
      },
    },
    async execute(args, exec) {
      const path = requireString(args, 'path');
      const extension = extname(path).toLowerCase();
      if (!IMAGE_EXTENSIONS.has(extension)) {
        throw new Error(`只支持 ${IMAGE_EXTENSION_LABEL} 图片`);
      }
      const bytes = await readLocalFile(path, MAX_UPLOAD_IMAGE_BYTES, '图片', exec.signal, denyOptions(deps));
      const stack = stackOf(deps);
      const result = await stack.sendOwnerImage({ bytes, fileName: basename(path) });
      if (!result.ok) throw new Error(result.error ?? '发送失败');
      return { ok: true, fileName: basename(path), messageIds: result.messageIds, messagesSent: result.messagesSent };
    },
  };
}

function sendFileTool(deps: AgentToolDeps): AgentToolDefinition {
  return {
    name: 'lark_send_file',
    description: '把本机一个文件发到主人的飞书私聊。文件不超过 30 MB；文件名按路径最后一段显示，类型按扩展名推断。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '本机文件绝对路径' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: objectSchema({
        ok: { type: 'boolean' },
        fileName: { type: 'string' },
        messagesSent: { type: 'number' },
      }, ['ok']),
      render: (_args, value) => {
        const result = value as { fileName?: string };
        return [{ type: 'text', text: `文件已发送到飞书：${result.fileName ?? ''}` }];
      },
    },
    async execute(args, exec) {
      const path = requireString(args, 'path');
      const bytes = await readLocalFile(path, MAX_UPLOAD_FILE_BYTES, '文件', exec.signal, denyOptions(deps));
      const fileName = basename(path);
      const stack = stackOf(deps);
      const result = await stack.sendOwnerFile({ bytes, fileName });
      if (!result.ok) throw new Error(result.error ?? '发送失败');
      return { ok: true, fileName, messageIds: result.messageIds, messagesSent: result.messagesSent };
    },
  };
}

function docReadTool(deps: AgentToolDeps): AgentToolDefinition {
  return {
    name: 'lark_doc_read',
    description: '读取飞书 docx 或 wiki 文档。输入文档 URL 或 document_id，返回标题、纯文本；include_blocks 为 true 时返回块列表（含 block_id）。图片块在块列表里显示为 [图片]。',
    parameters: {
      type: 'object',
      properties: {
        document: { type: 'string', description: '飞书文档 URL 或 document_id，支持 /docx/ 与 /wiki/ 链接' },
        include_blocks: { type: 'boolean', description: '是否返回块列表；需要改块时设为 true' },
      },
      required: ['document'],
      additionalProperties: false,
    },
    output: {
      schema: objectSchema({
        documentId: { type: 'string' },
        title: { type: 'string' },
        url: { type: 'string' },
        text: { type: 'string' },
        truncated: { type: 'boolean' },
      }, ['documentId', 'title', 'text']),
      render: (_args, value) => [{ type: 'text', text: renderDocRead(value as DocReadResult) }],
    },
    async execute(args) {
      const document = requireString(args, 'document');
      const includeBlocks = optionalBoolean(args, 'include_blocks') === true;
      const stack = stackOf(deps);
      try {
        return await readDocument({
          api: stack.docs,
          target: parseDocTarget(document),
          includeBlocks,
          baseUrl: deps.config.docBaseUrl,
        });
      } catch (error) {
        throw new Error(describeDocError(error, 'read'));
      }
    },
  };
}

function docDownloadImageTool(deps: AgentToolDeps): AgentToolDefinition {
  return {
    name: 'lark_doc_download_image',
    description: '下载飞书云文档里的一张内嵌图片（图片块）到工作区文件，返回本地绝对路径。先用 lark_doc_read 且 include_blocks=true 取图片块的 block_id（图片块在块列表里显示为 [图片]）。支持 png/jpg/webp/gif，单张不超过 10 MB；图片保存在工作区的 inbox/doc-<document_id>/ 下。',
    parameters: {
      type: 'object',
      properties: {
        document: { type: 'string', description: '飞书文档 URL 或 document_id，支持 /docx/ 与 /wiki/ 链接' },
        block_id: { type: 'string', description: '要下载的图片块 block_id；从 lark_doc_read 的块列表里取（显示为 [图片]）' },
      },
      required: ['document', 'block_id'],
      additionalProperties: false,
    },
    output: {
      schema: objectSchema({
        documentId: { type: 'string' },
        blockId: { type: 'string' },
        path: { type: 'string' },
        mediaType: { type: 'string' },
        bytes: { type: 'number' },
      }, ['documentId', 'blockId', 'path', 'mediaType', 'bytes']),
      render: (_args, value) => {
        const result = value as DocImageResult;
        return [{ type: 'text', text: `已下载文档图片到 ${result.path}（${result.mediaType}，${result.bytes} 字节）` }];
      },
    },
    async execute(args, exec) {
      const document = requireString(args, 'document');
      const blockId = requireString(args, 'block_id');
      const stack = stackOf(deps);
      try {
        const resolved = await resolveDocumentId(stack.docs, document);
        const dir = sessionCwdOf(exec) ?? deps.docImageDir?.();
        if (dir === undefined || dir.trim() === '') {
          throw new Error('无法确定文档图片保存目录：当前会话没有工作区，且插件未提供默认目录');
        }
        return await downloadDocumentImage({
          api: stack.docs,
          documentId: resolved.documentId,
          blockId,
          dir,
        });
      } catch (error) {
        throw new Error(describeDocError(error, 'image'));
      }
    },
  };
}

/** 会话工作目录：宿主给了就用它，拿不到再退回插件默认工作区。 */
function sessionCwdOf(exec: AgentToolExec): string | undefined {
  const cwd = exec.agent?.session?.header?.cwd;
  return typeof cwd === 'string' && isAbsolute(cwd) ? cwd : undefined;
}

function docCreateTool(deps: AgentToolDeps): AgentToolDefinition {
  return {
    name: 'lark_doc_create',
    description: '创建一篇飞书 docx 文档并写入 Markdown，然后把主人加为协作者。适合把长回答、报告沉淀成文档。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '文档标题' },
        markdown: { type: 'string', description: '可选 Markdown 正文；支持标题、列表、代码块、引用、表格' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    output: {
      schema: objectSchema({
        documentId: { type: 'string' },
        title: { type: 'string' },
        url: { type: 'string' },
        blocksInserted: { type: 'number' },
        shared: { type: 'boolean' },
        warning: { type: 'string' },
      }, ['documentId', 'title', 'blocksInserted', 'shared']),
      render: (_args, value) => [{ type: 'text', text: renderDocCreate(value as DocCreateResult) }],
    },
    async execute(args) {
      const title = requireString(args, 'title');
      const markdown = optionalString(args, 'markdown') ?? '';
      const stack = stackOf(deps);
      const owner = deps.owners.peek();
      let result: DocCreateResult;
      try {
        result = await createDocument({
          api: stack.docs,
          title,
          markdown,
          ...(deps.config.docFolderToken === undefined ? {} : { folderToken: deps.config.docFolderToken }),
          ...(owner === null ? {} : { shareOpenId: owner.openId }),
          ...(deps.config.docBaseUrl === undefined ? {} : { baseUrl: deps.config.docBaseUrl }),
        });
      } catch (error) {
        throw new Error(describeDocError(error, 'create'));
      }
      await deps.docs.remember({
        documentId: result.documentId,
        title: result.title,
        ...(result.url === undefined ? {} : { url: result.url }),
        ...(owner === null ? {} : { ownerOpenId: owner.openId }),
        createdAt: Date.now(),
      });
      return result;
    },
  };
}

function docAppendTool(deps: AgentToolDeps): AgentToolDefinition {
  return {
    name: 'lark_doc_append',
    description: '向一篇已存在的飞书 docx 末尾追加 Markdown。文档必须已对应用可见。',
    parameters: {
      type: 'object',
      properties: {
        document: { type: 'string', description: '飞书文档 URL 或 document_id' },
        markdown: { type: 'string', description: '要追加的 Markdown' },
      },
      required: ['document', 'markdown'],
      additionalProperties: false,
    },
    output: {
      schema: objectSchema({
        documentId: { type: 'string' },
        blocksInserted: { type: 'number' },
      }, ['documentId', 'blocksInserted']),
      render: (_args, value) => {
        const result = value as { documentId: string; blocksInserted: number };
        return [{ type: 'text', text: `已向 ${result.documentId} 追加 ${result.blocksInserted} 个块。` }];
      },
    },
    async execute(args) {
      const document = requireString(args, 'document');
      const markdown = requireString(args, 'markdown');
      const stack = stackOf(deps);
      try {
        const resolved = await resolveDocumentId(stack.docs, document);
        const result = await appendDocument({ api: stack.docs, documentId: resolved.documentId, markdown });
        return { documentId: resolved.documentId, ...result };
      } catch (error) {
        throw new Error(describeDocError(error, 'append'));
      }
    },
  };
}

function docUpdateTool(deps: AgentToolDeps): AgentToolDefinition {
  return {
    name: 'lark_doc_update',
    description: '替换飞书 docx 中一个文本块的文字。先用 lark_doc_read 的 include_blocks 取 block_id。',
    parameters: {
      type: 'object',
      properties: {
        document: { type: 'string', description: '飞书文档 URL 或 document_id' },
        block_id: { type: 'string', description: '要修改的文本块 block_id' },
        text: { type: 'string', description: '替换后的纯文本' },
      },
      required: ['document', 'block_id', 'text'],
      additionalProperties: false,
    },
    output: {
      schema: objectSchema({
        documentId: { type: 'string' },
        blockId: { type: 'string' },
      }, ['documentId', 'blockId']),
      render: (_args, value) => {
        const result = value as { blockId: string };
        return [{ type: 'text', text: `已更新块 ${result.blockId}。` }];
      },
    },
    async execute(args) {
      const document = requireString(args, 'document');
      const blockId = requireString(args, 'block_id');
      const text = requireString(args, 'text');
      const stack = stackOf(deps);
      try {
        const resolved = await resolveDocumentId(stack.docs, document);
        await updateDocumentBlock({
          api: stack.docs,
          documentId: resolved.documentId,
          blockId,
          text,
        });
        return { documentId: resolved.documentId, blockId };
      } catch (error) {
        throw new Error(describeDocError(error, 'update'));
      }
    },
  };
}

function docDeleteTool(deps: AgentToolDeps): AgentToolDefinition {
  return {
    name: 'lark_doc_delete',
    description: '删除本插件创建的飞书 docx（移入回收站）。只允许删登记表里的文档，防止误删用户已有文档。',
    parameters: {
      type: 'object',
      properties: {
        document: { type: 'string', description: '飞书文档 URL 或 document_id' },
      },
      required: ['document'],
      additionalProperties: false,
    },
    output: {
      schema: objectSchema({
        documentId: { type: 'string' },
        deleted: { type: 'boolean' },
      }, ['documentId', 'deleted']),
      render: (_args, value) => {
        const result = value as { documentId: string };
        return [{ type: 'text', text: `已删除 ${result.documentId}（移入回收站）。` }];
      },
    },
    async execute(args) {
      const document = requireString(args, 'document');
      const stack = stackOf(deps);
      try {
        const resolved = await resolveDocumentId(stack.docs, document);
        if (!(await deps.docs.has(resolved.documentId))) {
          throw new Error('只允许删除本插件创建的文档；其他文档请在飞书里手动删除');
        }
        await deleteDocument({ api: stack.docs, documentId: resolved.documentId });
        await deps.docs.forget(resolved.documentId);
        return { documentId: resolved.documentId, deleted: true };
      } catch (error) {
        throw new Error(describeDocError(error, 'delete'));
      }
    },
  };
}

function renderDocRead(result: DocReadResult): string {
  const lines = [`# ${result.title}`, ...(result.url === undefined ? [] : [result.url]), '', result.text];
  if (result.blocks !== undefined) {
    lines.push('', '块列表：');
    for (const block of result.blocks) {
      lines.push(`- ${block.blockId} [${block.blockType}] ${block.text}`);
    }
    if (result.truncated === true) lines.push('', '（块列表已截断）');
  }
  return lines.join('\n');
}

function renderDocCreate(result: DocCreateResult): string {
  const lines = [`已创建飞书文档《${result.title}》`];
  if (result.url !== undefined) lines.push(result.url);
  lines.push(`写入块数：${result.blocksInserted}`);
  lines.push(`已分享给主人：${result.shared ? '是' : '否'}`);
  if (result.warning !== undefined) lines.push(result.warning);
  return lines.join('\n');
}
