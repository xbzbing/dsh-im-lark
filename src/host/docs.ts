/**
 * 文档编排：URL 解析、Markdown 转块、分批、读取结果简化、错误文案。
 *
 * 平台端口在 `lark/docs.ts`；这里不认识 SDK，只面向 `LarkDocsApi`。工具层
 * (`agent-tools.ts`) 再把这里的能力包成模型可调用的工具。
 *
 * 身份边界：当前只用应用身份（tenant_access_token）。应用能读的是自己创建的、
 * 或被作者加为协作者的文档；普通用户文档默认 403，错误文案要把这个原因说清楚。
 */

import { join } from 'node:path';

import { MAX_IMAGE_BYTES } from '../shared/limits.ts';
import type { LarkDocBlock, LarkDocsApi } from './lark/docs.ts';
import { LarkFailure } from './lark/errors.ts';
import { extensionOf, sniffImageType } from './media.ts';
import { writePrivateFile } from './state/files.ts';

export type DocTarget = { kind: 'docx'; token: string } | { kind: 'wiki'; token: string };

export interface DocReadResult {
  documentId: string;
  title: string;
  url?: string;
  text: string;
  blocks?: Array<{ blockId: string; blockType: number; text: string }>;
  truncated?: boolean;
}

export interface DocCreateResult {
  documentId: string;
  title: string;
  url?: string;
  blocksInserted: number;
  shared: boolean;
  warning?: string;
}

export interface DocImageResult {
  documentId: string;
  blockId: string;
  /** 图片落盘后的绝对路径。 */
  path: string;
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  bytes: number;
}

export interface ResolvedDocTarget {
  documentId: string;
  url?: string;
}

/** 单次读回给模型的正文上限：再长就截断，避免一次工具结果撑爆上下文。 */
const MAX_READ_CHARS = 20_000;

/** 块列表同样要有预算：500 个块可能比正文大好几倍，只限条数挡不住。 */
const MAX_BLOCK_CHARS = 20_000;

/** 解析用户给的文档 URL 或 token；URL 只认 `/docx/` 与 `/wiki/`。 */
export function parseDocTarget(input: string): DocTarget {
  const value = input.trim();
  if (value === '') throw new Error('文档不能为空：传文档 URL 或 document_id');

  if (/^https?:\/\//iu.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error('文档 URL 格式不正确');
    }
    const parts = url.pathname.split('/').filter((part) => part !== '');
    const index = parts.findIndex((part) => part === 'docx' || part === 'wiki');
    if (index < 0) {
      const kind = parts[0] ?? '';
      throw new Error(kind === ''
        ? 'URL 里没有文档 token'
        : `不支持的飞书链接类型：${kind}；目前只支持 docx 与 wiki`);
    }
    const token = parts[index + 1];
    if (token === undefined || token === '') throw new Error('URL 里没有文档 token');
    return { kind: parts[index] === 'wiki' ? 'wiki' : 'docx', token };
  }

  return /^wik/iu.test(value) ? { kind: 'wiki', token: value } : { kind: 'docx', token: value };
}

/** 解析 wiki 节点到实际 docx；知识库里的表格/多维表格明确拒绝。 */
export async function resolveDocTarget(api: LarkDocsApi, target: DocTarget): Promise<ResolvedDocTarget> {
  if (target.kind === 'docx') return { documentId: target.token };

  let node;
  try {
    node = await api.resolveWikiNode({ token: target.token });
  } catch (error) {
    // 只有解析 /wiki/ 链接才需要 wiki scope，注册期无法预知，所以在这里补一句可操作提示。
    if (error instanceof LarkFailure && (error.kind === 'forbidden' || error.status === 403)) {
      throw new Error('解析 wiki 节点需要 wiki:node:read（或 wiki:wiki:readonly），并在开发者后台发布版本');
    }
    throw error;
  }
  if (node.objType !== 'docx') {
    throw new Error(`只支持新版文档（docx），这个知识库节点是 ${node.objType}`);
  }
  return { documentId: node.objToken, ...(node.url === undefined ? {} : { url: node.url }) };
}

/** 从输入直接拿到 document_id；append/update/delete 复用。 */
export async function resolveDocumentId(api: LarkDocsApi, input: string): Promise<ResolvedDocTarget> {
  return resolveDocTarget(api, parseDocTarget(input));
}

/** 配了 `docBaseUrl` 才能拼出稳定链接；否则由 create 尝试从文件列表里找。 */
export function documentUrl(baseUrl: string | undefined, documentId: string): string | undefined {
  if (baseUrl === undefined || baseUrl === '') return undefined;
  return `${baseUrl.replace(/\/+$/u, '')}/docx/${documentId}`;
}

export async function readDocument(input: {
  api: LarkDocsApi;
  target: DocTarget;
  includeBlocks?: boolean;
  baseUrl?: string;
}): Promise<DocReadResult> {
  const resolved = await resolveDocTarget(input.api, input.target);
  const info = await input.api.getDocument({ documentId: resolved.documentId });
  const raw = await input.api.rawContent({ documentId: resolved.documentId });
  const text = raw.length > MAX_READ_CHARS
    ? `${raw.slice(0, MAX_READ_CHARS)}\n\n…（已截断，原文 ${raw.length} 字符）`
    : raw;
  const url = resolved.url ?? documentUrl(input.baseUrl, resolved.documentId);

  const result: DocReadResult = {
    documentId: resolved.documentId,
    title: info.title,
    text,
    ...(url === undefined ? {} : { url }),
  };

  if (input.includeBlocks === true) {
    const listed = await listAllBlocks(input.api, resolved.documentId);
    // 按序列化后的字符数累计；第一条无论多大都保留，别返回空列表。
    const blocks: Array<ReturnType<typeof simplifyBlock>> = [];
    let chars = 0;
    for (const block of listed.blocks.map(simplifyBlock)) {
      const size = JSON.stringify(block).length + 1;
      if (blocks.length > 0 && chars + size > MAX_BLOCK_CHARS) {
        result.truncated = true;
        break;
      }
      chars += size;
      blocks.push(block);
    }
    result.blocks = blocks;
    if (listed.truncated) result.truncated = true;
  }
  return result;
}

export interface PreparedDescendants {
  childrenId: string[];
  descendants: LarkDocBlock[];
}

/**
 * 把 convert 返回的块整理成 descendant create 需要的形状。
 *
 * - 去掉 `merge_info`（只读，表格块带上会报错）、`parent_id`、`comment_ids`；
 * - 块没有 id 时补临时 id，并据此过滤 children；
 * - 单次超过 1000 块直接拒绝，让模型把内容拆短，而不是分批搞坏父子关系。
 */
export function prepareDescendants(input: {
  blocks: LarkDocBlock[];
  firstLevelBlockIds: string[];
}): PreparedDescendants {
  const descendants = input.blocks.map((block) => cleanValue(block) as LarkDocBlock);
  const ids = new Set<string>();
  descendants.forEach((block, index) => {
    if (block.block_id === undefined || block.block_id === '') block.block_id = `tmp_${index}`;
    ids.add(block.block_id);
  });

  for (const block of descendants) {
    if (!Array.isArray(block.children)) continue;
    block.children = block.children.filter((id) => ids.has(id));
  }

  const childrenId = input.firstLevelBlockIds.filter((id) => ids.has(id));
  if (childrenId.length === 0) {
    throw new Error('Markdown 转换结果缺少顶层块，未写入文档');
  }
  if (descendants.length > 1000) {
    throw new Error('单次最多插入 1000 个块，请把 Markdown 拆短后分次追加');
  }
  return { childrenId, descendants };
}

export async function createDocument(input: {
  api: LarkDocsApi;
  title: string;
  markdown: string;
  folderToken?: string;
  shareOpenId?: string;
  baseUrl?: string;
}): Promise<DocCreateResult> {
  const info = await input.api.createDocument({
    title: input.title,
    ...(input.folderToken === undefined ? {} : { folderToken: input.folderToken }),
  });

  let blocksInserted = 0;
  if (input.markdown.trim() !== '') {
    try {
      const converted = await input.api.convertMarkdown({ content: input.markdown });
      const prepared = prepareDescendants(converted);
      await input.api.createDescendant({
        documentId: info.documentId,
        parentBlockId: info.documentId,
        childrenId: prepared.childrenId,
        descendants: prepared.descendants,
        index: -1,
      });
      blocksInserted = prepared.descendants.length;
    } catch (error) {
      // 正文失败时文档已经建出来了；尽力删掉，别在应用云空间留一篇空文档。
      // 删除也可能因缺 scope 失败，这时把 id 写进错误，至少还能人工处理。
      let cleanup = `文档留空未删除（document_id: ${info.documentId}）`;
      try {
        await input.api.deleteDocument({ documentId: info.documentId });
        cleanup = '已删除这篇空文档';
      } catch {
        // 保留上面的提示
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`文档已创建，但正文写入失败：${reason}；${cleanup}`);
    }
  }

  let shared = false;
  let warning: string | undefined;
  if (input.shareOpenId !== undefined && input.shareOpenId !== '') {
    try {
      await input.api.addCollaborator({ documentId: info.documentId, openId: input.shareOpenId });
      shared = true;
    } catch (error) {
      warning = `文档已创建，但分享给主人失败：${describeDocError(error, 'share')}`;
    }
  }

  const url = documentUrl(input.baseUrl, info.documentId)
    ?? await findFileUrl(input.api, info.documentId, input.folderToken);

  return {
    documentId: info.documentId,
    title: info.title === '' ? input.title : info.title,
    ...(url === undefined ? {} : { url }),
    blocksInserted,
    shared,
    ...(warning === undefined ? {} : { warning }),
  };
}

export async function appendDocument(input: {
  api: LarkDocsApi;
  documentId: string;
  markdown: string;
}): Promise<{ blocksInserted: number }> {
  if (input.markdown.trim() === '') throw new Error('追加内容不能为空');
  const converted = await input.api.convertMarkdown({ content: input.markdown });
  const prepared = prepareDescendants(converted);
  await input.api.createDescendant({
    documentId: input.documentId,
    parentBlockId: input.documentId,
    childrenId: prepared.childrenId,
    descendants: prepared.descendants,
    index: -1,
  });
  return { blocksInserted: prepared.descendants.length };
}

export async function updateDocumentBlock(input: {
  api: LarkDocsApi;
  documentId: string;
  blockId: string;
  text: string;
}): Promise<void> {
  if (input.text === '') throw new Error('替换后的文本不能为空');
  await input.api.patchTextBlock(input);
}

export async function deleteDocument(input: { api: LarkDocsApi; documentId: string }): Promise<void> {
  await input.api.deleteDocument({ documentId: input.documentId });
}

/** 图片块（`block_type=27`）里的素材 token；不是图片块或没有 token 时返回 undefined。 */
export function imageTokenOf(block: LarkDocBlock): string | undefined {
  if (block.block_type !== 27) return undefined;
  const image = objectOf(block.image);
  const token = image?.token;
  return typeof token === 'string' && token !== '' ? token : undefined;
}

/**
 * 下载文档里的一张内嵌图片：按 `block_id` 现查块拿 token，校验后写到工作区。
 *
 * 落盘位置与入站附件共用 `<工作区>/inbox/` 的命名习惯：每篇文档一个
 * `doc-<document_id>` 目录，文件名用 `block_id`，扩展名按嗅探到的图片类型补。
 * 同一张图片重复下载覆盖原文件；入站管线的清理只作用于它自己的默认工作区，
 * Web 会话目录里的 `doc-*` 目录不会自动清理。
 */
export async function downloadDocumentImage(input: {
  api: LarkDocsApi;
  documentId: string;
  blockId: string;
  dir: string;
}): Promise<DocImageResult> {
  if (input.dir.trim() === '') throw new Error('没有可用的工作区目录，无法保存文档图片');
  const listed = await listAllBlocks(input.api, input.documentId);
  const block = listed.blocks.find((item) => item.block_id === input.blockId);
  if (block === undefined) {
    const scope = listed.truncated ? '只检查了前 500 个块' : '文档块里';
    throw new Error(`没有找到块 ${input.blockId}：${scope}没有这个 id，先用 lark_doc_read 的 include_blocks 确认`);
  }
  if (block.block_type !== 27) {
    throw new Error(`块 ${input.blockId} 不是图片块（类型 ${block.block_type}）`);
  }
  const token = imageTokenOf(block);
  if (token === undefined) {
    throw new Error(`图片块 ${input.blockId} 里没有素材 token，可能已被删除或替换`);
  }

  const media = await input.api.downloadMedia({ token });
  if (media.bytes.byteLength === 0) throw new Error('下载到的图片是空的');
  if (media.bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(`图片超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB，未能下载`);
  }
  const mediaType = sniffImageType(media.bytes, media.contentType);
  if (mediaType === null) {
    throw new Error('下载到的内容不是受支持的图片格式（支持 png/jpg/webp/gif）');
  }

  const folder = join(input.dir, 'inbox', `doc-${safeSegment(input.documentId, 'document')}`);
  const path = join(folder, `${safeSegment(input.blockId, 'image')}.${extensionOf(mediaType)}`);
  await writePrivateFile(path, media.bytes);
  return {
    documentId: input.documentId,
    blockId: input.blockId,
    path,
    mediaType,
    bytes: media.bytes.byteLength,
  };
}

/** 路径段只留 ASCII 字母数字、下划线与连字符，避免把 token 拼成路径。 */
function safeSegment(value: string, fallback: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/gu, '_').replace(/^_+|_+$/gu, '').slice(0, 100);
  return cleaned === '' ? fallback : cleaned;
}

/** 读取所有块，最多 500 个；超出时标记 truncated，不无限拉。 */
async function listAllBlocks(
  api: LarkDocsApi,
  documentId: string,
  maxBlocks = 500,
): Promise<{ blocks: LarkDocBlock[]; truncated: boolean }> {
  const blocks: LarkDocBlock[] = [];
  let pageToken: string | undefined;

  for (;;) {
    const page = await api.listBlocks({
      documentId,
      pageSize: 500,
      ...(pageToken === undefined ? {} : { pageToken }),
    });
    blocks.push(...page.blocks);
    if (blocks.length >= maxBlocks) {
      blocks.length = maxBlocks;
      return { blocks, truncated: page.hasMore || page.pageToken !== undefined };
    }
    if (!page.hasMore) return { blocks, truncated: false };
    pageToken = page.pageToken;
    if (pageToken === undefined) return { blocks, truncated: true };
  }
}

const CONTENT_KEY_BY_TYPE: Readonly<Record<number, string>> = Object.freeze({
  1: 'page',
  2: 'text',
  3: 'heading1',
  4: 'heading2',
  5: 'heading3',
  6: 'heading4',
  7: 'heading5',
  8: 'heading6',
  9: 'heading7',
  10: 'heading8',
  11: 'heading9',
  12: 'bullet',
  13: 'ordered',
  14: 'code',
  15: 'quote',
  17: 'todo',
  35: 'task',
});

/** 把块压成「id + 类型 + 可读文本」，给模型取 block_id 与做摘要。 */
export function simplifyBlock(block: LarkDocBlock): { blockId: string; blockType: number; text: string } {
  const key = CONTENT_KEY_BY_TYPE[block.block_type];
  const content = key === undefined ? undefined : objectOf(block[key]);
  const elements = Array.isArray(content?.elements) ? content.elements : [];
  let text = elementsToText(elements);

  if (block.block_type >= 3 && block.block_type <= 11) {
    text = `${'#'.repeat(block.block_type - 2)} ${text}`;
  } else if (block.block_type === 12) {
    text = `- ${text}`;
  } else if (block.block_type === 13) {
    text = `1. ${text}`;
  } else if (block.block_type === 15) {
    text = `> ${text}`;
  } else if (block.block_type === 17) {
    text = `${objectOf(content?.style)?.done === true ? '- [x]' : '- [ ]'} ${text}`;
  } else if (block.block_type === 27) {
    text = '[图片]';
  }

  return { blockId: block.block_id ?? '', blockType: block.block_type, text };
}

function elementsToText(elements: readonly unknown[]): string {
  return elements.map((element) => {
    const value = objectOf(element);
    if (value === undefined) return '';
    const textRun = objectOf(value.text_run);
    if (typeof textRun?.content === 'string') return textRun.content;
    const mentionDoc = objectOf(value.mention_doc);
    if (typeof mentionDoc?.title === 'string') return mentionDoc.title;
    const equation = objectOf(value.equation);
    if (typeof equation?.content === 'string') return equation.content;
    return '';
  }).join('');
}

/** 递归去掉只读字段；`convert` 的表格块带 `merge_info`，原样传会报错。 */
function cleanValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cleanValue);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === 'merge_info' || key === 'parent_id' || key === 'comment_ids') continue;
    out[key] = cleanValue(child);
  }
  return out;
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 创建后从文件列表里找链接；没有 drive 权限时静默失败，不影响创建结果。 */
async function findFileUrl(api: LarkDocsApi, documentId: string, folderToken: string | undefined): Promise<string | undefined> {
  try {
    const page = await api.listFiles({
      pageSize: 50,
      ...(folderToken === undefined ? {} : { folderToken }),
    });
    return page.files.find((file) => file.token === documentId)?.url;
  } catch {
    return undefined;
  }
}

export type DocAction = 'read' | 'create' | 'append' | 'update' | 'delete' | 'share' | 'image';

/** 平台错误 → 可操作的提示；不把 App Secret 或原始堆栈带出去。 */
export function describeDocError(error: unknown, action: DocAction): string {
  if (error instanceof LarkFailure) {
    switch (error.code) {
      case 1770003:
      case 1061003:
        return '文档不存在或已被删除';
      case 1770004:
        return '文档块数超过平台上限（单文档 40,000 块）';
      case 1770007:
        return '单个块的子块数量超过平台上限';
      case 1770008:
        return '上传内容超过平台上限';
      case 1770025:
        return '这个块不是文本块；当前只支持替换文本类块的内容';
      case 1770032:
      case 1770040:
        return '应用没有这篇文档的权限：让文档所有者在右上角「… → 更多 → 添加文档应用」把机器人加进去';
      case 1770033:
        return '文档纯文本内容超过接口上限，换一个小一点的文档';
      case 1061045:
      case 99991400:
        return '云文档接口触发频控，稍后重试';
      default:
        break;
    }
    if (action === 'image') {
      if (error.status === 404) {
        return '图片不存在或已失效（可能已被删除或替换）：重新用 lark_doc_read 的 include_blocks 读取块列表后再下载';
      }
      if (error.status === 400 || error.status === 403 || error.kind === 'forbidden' || error.kind === 'auth') {
        return '读取文档块或下载图片没有权限：下载需要 docs:document.media:download（或 docs:doc / docs:doc:readonly / drive:drive / drive:drive:readonly 任一），读块需要 docx:document:readonly（或 docx:document），并在开发者后台发布版本；文档还要把应用加为协作者，且在分享设置的「谁可以创建副本、打印和下载」里允许应用下载';
      }
    }
    if (error.kind === 'forbidden' || error.status === 403) {
      if (action === 'create') return '应用没有创建文档权限：需要 docx:document 或 docx:document:create，并在开发者后台发布版本';
      if (action === 'delete') return '应用没有删除权限：需要 drive:drive 或 space:document:delete，并在开发者后台发布版本';
      if (action === 'share') return '应用没有添加协作者权限：需要 docs:permission.member:create，并在开发者后台发布版本';
      return '应用没有这篇文档的权限，或当前身份缺少所需 scope';
    }
    return error.message === '' ? '文档操作失败' : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}
