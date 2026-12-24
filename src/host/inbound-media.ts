/**
 * 入站附件落盘：把主人发来的图片与文件保存到会话工作区，消息里带上本地路径。
 *
 * 这一步不是替代协议里的图片/文件字段，而是给模型留一个稳定入口：模型能直接看图
 * 时用字段，不能看图或需要跑脚本时用路径。文件名只取 basename，目录固定在
 * `<workspace>/inbox/<messageId>/`，避免把平台传来的名字拼成任意路径。
 */

import { basename, join } from 'node:path';
import { readdir, rm, stat } from 'node:fs/promises';

import type { OwnerFile, OwnerImage } from './protocol.ts';
import { writePrivateFile } from './state/files.ts';

export interface SavedInboundMedia {
  images: string[];
  files: string[];
  /** 写失败的附件数；调用方只需要决定是否补一句说明。 */
  failed: number;
}

export interface SaveInboundMediaInput {
  dir: string;
  messageId: string;
  images?: readonly OwnerImage[];
  files?: readonly OwnerFile[];
  logger?: { warn?(...args: unknown[]): unknown };
}

/** 入站附件在 inbox 里保留多久；更早的按「已处理过的旧消息」清掉。 */
export const INBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** inbox 最多保留多少条消息目录；工作区可能是用户代码库，不能无限堆文件。 */
export const INBOX_KEEP_MAX = 50;

/** 把图片与文件写到 `<dir>/inbox/<messageId>/`；单个失败不阻断其他附件。 */
export async function saveInboundMedia(input: SaveInboundMediaInput): Promise<SavedInboundMedia> {
  const folder = join(input.dir, 'inbox', safeSegment(input.messageId, 'message'));
  const images: string[] = [];
  const files: string[] = [];
  let failed = 0;

  for (const [index, image] of (input.images ?? []).entries()) {
    const name = uniqueName(
      safeFileName(image.name ?? `图片-${index + 1}.${extensionOf(image.mediaType)}`, `图片-${index + 1}.png`),
      images,
    );
    const path = join(folder, name);
    try {
      await writePrivateFile(path, Buffer.from(image.data, 'base64'));
      images.push(path);
    } catch (error) {
      failed += 1;
      input.logger?.warn?.('入站图片保存失败', error instanceof Error ? error.message : String(error));
    }
  }

  for (const [index, file] of (input.files ?? []).entries()) {
    const name = uniqueName(safeFileName(file.name, `文件-${index + 1}`), files);
    const path = join(folder, name);
    try {
      await writePrivateFile(path, Buffer.from(file.data, 'base64'));
      files.push(path);
    } catch (error) {
      failed += 1;
      input.logger?.warn?.('入站文件保存失败', error instanceof Error ? error.message : String(error));
    }
  }

  return { images, files, failed };
}

export interface PruneInboxOptions {
  now?: number;
  maxAgeMs?: number;
  keepMax?: number;
  logger?: { warn?(...args: unknown[]): unknown };
}

/**
 * 清理 inbox 里的旧消息目录：超过保留期或超出条数上限的删掉。
 *
 * 只动 `<dir>/inbox/` 这一层自己建的目录，不碰工作区其他文件；失败只记日志，
 * 不影响当前这条消息的附件。
 */
export async function pruneInbox(dir: string, options: PruneInboxOptions = {}): Promise<number> {
  const root = join(dir, 'inbox');
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? INBOX_RETENTION_MS;
  const keepMax = options.keepMax ?? INBOX_KEEP_MAX;

  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    // 还没收过附件（目录不存在）或读取失败：没有可清理的。
    return 0;
  }

  const folders: Array<{ path: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name);
    try {
      const info = await stat(path);
      folders.push({ path, mtimeMs: info.mtimeMs });
    } catch {
      // 列目录与 stat 之间被删掉：跳过。
    }
  }

  const keep: string[] = [];
  let removed = 0;
  folders.sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const folder of folders) {
    const expired = now - folder.mtimeMs > maxAgeMs;
    const overLimit = keep.length >= keepMax;
    if (!expired && !overLimit) {
      keep.push(folder.path);
      continue;
    }
    try {
      await rm(folder.path, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      options.logger?.warn?.('清理入站附件失败', error instanceof Error ? error.message : String(error));
    }
  }
  return removed;
}

/** 从媒体类型取扩展名；只用于生成默认文件名。 */
function extensionOf(mediaType: OwnerImage['mediaType']): string {
  switch (mediaType) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
  }
}

/** 只留 basename，清掉路径分隔符与空白；空名回退到调用方给的默认名。 */
function safeFileName(name: string, fallback: string): string {
  const base = basename(name.replaceAll('\\', '/')).trim();
  const cleaned = base
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/gu, '_')
    .replace(/\s+/gu, ' ')
    .slice(0, 120)
    .trim();
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? fallback : cleaned;
}

/** 目录名只用安全字符，防止 messageId 里的冒号/斜杠改变落点。 */
function safeSegment(value: string, fallback: string): string {
  const cleaned = value
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^[.-]+|[.-]+$/gu, '')
    .slice(0, 80);
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? fallback : cleaned;
}

/**
 * 同一目录里重名时加序号，避免后一张图覆盖前一张。
 *
 * 比较用「NFC + 小写」：APFS/HFS+ 默认大小写不敏感，`Image.png` 与 `image.png`
 * 会落到同一个文件，只按原样比较会让第二张静默覆盖第一张。
 */
function uniqueName(name: string, used: readonly string[]): string {
  if (!used.some((path) => sameName(basename(path), name))) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  let index = 2;
  while (used.some((path) => sameName(basename(path), `${stem}-${index}${extension}`))) index += 1;
  return `${stem}-${index}${extension}`;
}

/** 文件名比较键：大小写不敏感文件系统上视为同一个名字。 */
function sameName(left: string, right: string): boolean {
  return left.normalize('NFC').toLowerCase() === right.normalize('NFC').toLowerCase();
}

/** 文件名只留叶子名，去掉控制字符与路径分隔符（协议要求）。 */
export function sanitizeFileName(name: string): string {
  const leaf = name.split(/[/\\]/).pop() ?? '';
  const cleaned = leaf.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return '未命名文件';
  // 按码点截断，避免把代理对切成半个字符。
  return Array.from(cleaned).slice(0, 200).join('');
}

/** 平台只给文件名时按后缀猜媒体类型；猜不到就交给调用方省略该字段。 */
export function mediaTypeOfName(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.md')) return 'text/markdown';
  if (lower.endsWith('.txt') || lower.endsWith('.log')) return 'text/plain';
  return undefined;
}
