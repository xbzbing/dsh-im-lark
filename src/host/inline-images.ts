/**
 * 正文里的本地图片：上传后把 markdown 原地换成 `image_key`，让图片与文字
 * 出现在同一张卡片里。
 *
 * 飞书卡片 markdown 的图片语法是 `![hover_text](image_key)`，括号里不接受
 * 本地路径；直接写路径不会渲染成图。这里在发送前把本地图片逐张上传，再按
 * 原来的位置替换，顺序与正文保持一致。
 *
 * 只在代码块与行内代码之外替换：示例里的 `![x](path)` 不该被当成真图片读出来。
 */

import { extname, isAbsolute } from 'node:path';

import {
  INLINE_IMAGES_MAX,
  INLINE_IMAGES_TOTAL_MAX_BYTES,
} from '../shared/limits.ts';

/** 与 `lark_send_image` 保持同一份扩展名白名单。 */
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

/** 文件头之外的图片语法匹配；`(?<!\\)` 跳过转义写法 `\![x](path)`。 */
const LOCAL_IMAGE = /(?<!\\)!\[([^\]\n]*)\]\(<?([^)<>\n]+)>?\)/g;

/** 带 scheme 的地址（http/https/data/...）原样保留，不按本地文件处理。 */
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

export interface InlineImagePorts {
  /** 读取本地图片；实现方负责大小、权限与目录边界。 */
  read(path: string): Promise<Uint8Array>;
  /** 上传并返回 `image_key`。 */
  upload(bytes: Uint8Array, fileName: string): Promise<string>;
}

export interface InlineImagesResult {
  /** 替换后的正文。 */
  text: string;
  /** 实际内嵌了几张（同一个文件被多次引用只算一次上传）。 */
  images: number;
}

interface Segment {
  text: string;
  code: boolean;
}

/**
 * 把正文里的本地图片换成 `image_key`。
 *
 * 本地路径必须是绝对路径；相对路径视为模型写错并直接报错，避免图片被
 * 静默忽略。图片读不到、格式不支持、超限或上传失败同样抛错——调用方在
 * 发送前执行，因此失败时一条消息都不会发出去。
 */
export async function inlineLocalImages(text: string, ports: InlineImagePorts): Promise<InlineImagesResult> {
  const uploaded = new Map<string, string>();
  let totalBytes = 0;
  let count = 0;

  const segments = splitInlineCode(splitCodeFences(text));
  const replaced: Segment[] = [];

  for (const segment of segments) {
    if (segment.code || !segment.text.includes('![')) {
      replaced.push(segment);
      continue;
    }
    replaced.push({ text: await replaceSegment(segment.text), code: false });
  }

  return { text: replaced.map((segment) => segment.text).join(''), images: count };

  async function replaceSegment(segment: string): Promise<string> {
    let output = '';
    let cursor = 0;
    // 每次现建一个正则：工具调用可能并发，共享带 `lastIndex` 的全局正则会互相踩。
    const pattern = new RegExp(LOCAL_IMAGE.source, 'g');
    for (let match = pattern.exec(segment); match !== null; match = pattern.exec(segment)) {
      const alt = match[1] ?? '';
      const path = localPathOf(match[2] ?? '');
      if (path === undefined) continue;
      let imageKey = uploaded.get(path);
      if (imageKey === undefined) {
        if (uploaded.size >= INLINE_IMAGES_MAX) {
          throw new Error(`一条消息最多内嵌 ${INLINE_IMAGES_MAX} 张图片`);
        }
        const bytes = await ports.read(path);
        if (totalBytes + bytes.byteLength > INLINE_IMAGES_TOTAL_MAX_BYTES) {
          throw new Error(`图片总大小超过 ${Math.round(INLINE_IMAGES_TOTAL_MAX_BYTES / 1024 / 1024)} MB`);
        }
        imageKey = await ports.upload(bytes, fileNameOf(path));
        totalBytes += bytes.byteLength;
        uploaded.set(path, imageKey);
        count += 1;
      }
      output += segment.slice(cursor, match.index) + `![${alt}](${imageKey})`;
      cursor = match.index + match[0].length;
    }
    if (cursor === 0) return segment;
    return output + segment.slice(cursor);
  }
}

/** 解析成本地绝对路径；远程地址与行内代码不动。 */
function localPathOf(raw: string): string | undefined {
  const target = decodeTarget(raw.trim());
  if (target === '') return undefined;
  if (target.startsWith('//')) return undefined;
  if (!isAbsolute(target)) {
    if (HAS_SCHEME.test(target)) return undefined;
    throw new Error(`图片路径必须是本机绝对路径：${target}`);
  }
  const extension = extname(target).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(extension)) {
    throw new Error(`只支持 png/jpg/jpeg/webp/gif 图片：${target}`);
  }
  return target;
}

function decodeTarget(raw: string): string {
  if (!raw.startsWith('file://')) return raw;
  const rest = raw.slice('file://'.length);
  try {
    return decodeURIComponent(rest);
  } catch {
    return rest;
  }
}

function fileNameOf(path: string): string {
  const at = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return at === -1 ? path : path.slice(at + 1);
}

/** 把正文切成代码块与非代码块，代码块里的图片示例不处理。 */
function splitCodeFences(text: string): Segment[] {
  const lines = text.split('\n');
  const segments: Segment[] = [];
  let buffer = '';
  let bufferCode = false;
  let fence: { marker: string; length: number } | null = null;

  const flush = (): void => {
    if (buffer === '') return;
    segments.push({ text: buffer, code: bufferCode });
    buffer = '';
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const eol = index === lines.length - 1 ? '' : '\n';

    if (fence === null) {
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (open !== null) {
        flush();
        bufferCode = true;
        const marker = open[1]!;
        fence = { marker: marker[0]!, length: marker.length };
        // 开围栏这一行本身不能拿去判闭合：没有语言标记的围栏会被自己关上。
        buffer += line + eol;
        continue;
      } else {
        if (bufferCode) {
          flush();
          bufferCode = false;
        }
        buffer += line + eol;
        continue;
      }
    }

    buffer += line + eol;
    const close = new RegExp(`^ {0,3}${escapeRegExp(fence.marker)}{${fence.length},}\\s*$`).test(line);
    if (close) {
      flush();
      bufferCode = false;
      fence = null;
    }
  }
  flush();
  return segments;
}

/** 把非代码块里的行内代码单独切出来，代码里的图片语法不处理。 */
function splitInlineCode(segments: Segment[]): Segment[] {
  const result: Segment[] = [];
  for (const segment of segments) {
    if (segment.code) {
      result.push(segment);
      continue;
    }
    const pattern = /(`+)([\s\S]*?)\1/g;
    let cursor = 0;
    for (let match = pattern.exec(segment.text); match !== null; match = pattern.exec(segment.text)) {
      if (match.index > cursor) {
        result.push({ text: segment.text.slice(cursor, match.index), code: false });
      }
      result.push({ text: match[0], code: true });
      cursor = match.index + match[0].length;
    }
    if (cursor < segment.text.length) {
      result.push({ text: segment.text.slice(cursor), code: false });
    }
  }
  return result;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
