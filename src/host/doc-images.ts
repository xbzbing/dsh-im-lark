/**
 * 文档内嵌图片下载编排：按 `block_id` 找图片块、取素材 token、校验后写到工作区。
 *
 * 平台端口在 `lark/docs.ts`；文档块读取与错误文案在 `docs.ts`。
 */

import { join } from 'node:path';

import { MAX_IMAGE_BYTES } from '../shared/limits.ts';
import { listAllBlocks } from './docs.ts';
import type { LarkDocBlock, LarkDocsApi } from './lark/docs.ts';
import { DownloadTooLarge } from './lark/stream.ts';
import { extensionOf, sniffImageType } from './media.ts';
import { writePrivateFile } from './state/files.ts';

export interface DocImageResult {
  documentId: string;
  blockId: string;
  /** 图片落盘后的绝对路径。 */
  path: string;
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  bytes: number;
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
 * 落盘到 `<工作区>/doc-images/<document_id>/<block_id>.<后缀>`，**不放进入站附件的
 * `inbox/`**：那边由入站管线按 7 天 / 50 条清理，文档图片混进去会被误删，还会占用
 * 入站附件的配额。同一张图片重复下载覆盖原文件；这个目录目前不自动清理。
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

  let media: { bytes: Uint8Array; contentType?: string };
  try {
    media = await input.api.downloadMedia({ token, maxBytes: MAX_IMAGE_BYTES });
  } catch (error) {
    // 真实端口在读取阶段就按 maxBytes 截断；这里翻成给模型/用户看的图片上限文案。
    if (error instanceof DownloadTooLarge) {
      throw new Error(`图片超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB，未能下载`);
    }
    throw error;
  }
  if (media.bytes.byteLength === 0) throw new Error('下载到的图片是空的');
  if (media.bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(`图片超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB，未能下载`);
  }
  const mediaType = sniffImageType(media.bytes, media.contentType);
  if (mediaType === null) {
    throw new Error('下载到的内容不是受支持的图片格式（支持 png/jpg/webp/gif）');
  }

  const folder = join(input.dir, 'doc-images', safeSegment(input.documentId, 'document'));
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

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
