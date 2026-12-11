/**
 * 正文里的本地图片：上传后把 markdown 原地换成 `image_key`，让图片与文字
 * 出现在同一张卡片里。
 *
 * 飞书卡片 markdown 的图片语法是 `![hover_text](image_key)`（平台事实见
 * `docs/protocol/00-飞书开放平台事实.md` §5），括号里不接受本地路径；直接写路径
 * 不会渲染成图。这里在发送前把本地图片逐张上传，再按原来的位置替换，顺序与正文
 * 保持一致。
 *
 * 不替换的位置：代码围栏、行内代码、HTML 注释，以及 `\![x](path)` 这种转义写法
 * ——示例里的图片语法不该被当成真图片读出来。围栏或注释没闭合时不猜：整段直接
 * 报错，免得图片被静默丢掉。
 *
 * 已知未覆盖：4 空格缩进代码块里的图片仍会被替换。缩进代码块与列表续行在没有完整
 * 块级解析时无法无歧义区分，这里选择「宁可多传一张，也不误伤列表里的图片」。
 */

import { extname, isAbsolute } from 'node:path';

import { IMAGE_EXTENSIONS, IMAGE_EXTENSION_LABEL } from './media.ts';
import { fenceOf } from './markdown.ts';
import {
  INLINE_IMAGES_MAX,
  INLINE_IMAGES_TOTAL_MAX_BYTES,
} from '../shared/limits.ts';

/** 带 scheme 的地址（http/https/data/...）原样保留，不按本地文件处理。 */
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

const FILE_SCHEME = /^file:(\/\/)?/i;

/** 行内图片的可选 title：`"t"`、`'t'` 或 `(t)`。 */
const TITLE_SUFFIX = /\s+(?:"[^"]*"|'[^']*'|\([^()]*\))$/;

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

interface ImageToken {
  start: number;
  end: number;
  alt: string;
  target: string;
}

/**
 * 把正文里的本地图片换成 `image_key`。
 *
 * 本地路径必须是绝对路径；相对路径视为模型写错并直接报错，避免图片被
 * 静默忽略。图片读不到、格式不支持、超限、语法坏掉或上传失败同样抛错——
 * 调用方在发送前执行，因此失败时一条消息都不会发出去。
 */
export async function inlineLocalImages(text: string, ports: InlineImagePorts): Promise<InlineImagesResult> {
  const uploaded = new Map<string, string>();
  let totalBytes = 0;
  let count = 0;

  const fenced = splitCodeFences(text);
  if (fenced.unclosed !== null && findsLocalImage(fenced.unclosed)) {
    throw new Error('代码块没有闭合，里面的图片无法判断是否要内嵌：请补上闭合的围栏');
  }
  const commented = splitHtmlComments(fenced.segments);
  if (commented.unclosed !== null && findsLocalImage(commented.unclosed)) {
    throw new Error('HTML 注释没有闭合，里面的图片无法判断是否要内嵌：请补上 -->');
  }

  const segments = splitInlineCode(commented.segments);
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
    const tokens = scanImages(segment);
    if (tokens.length === 0) return segment;

    let output = '';
    let cursor = 0;
    for (const token of tokens) {
      const path = localPathOf(token.target);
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
      output += segment.slice(cursor, token.start) + `![${token.alt}](${imageKey})`;
      cursor = token.end;
    }
    if (cursor === 0) return segment;
    return output + segment.slice(cursor);
  }
}

/** 扫出所有 `![alt](target)`；语法坏掉（括号没闭合）时直接抛错，不静默放过。 */
function scanImages(text: string): ImageToken[] {
  const tokens: ImageToken[] = [];
  let index = text.indexOf('![');
  while (index !== -1) {
    const token = parseImageAt(text, index);
    if (token === null) {
      index = text.indexOf('![', index + 2);
      continue;
    }
    tokens.push(token);
    index = text.indexOf('![', token.end);
  }
  return tokens;
}

function parseImageAt(text: string, start: number): ImageToken | null {
  if (isEscaped(text, start)) return null;
  const altEnd = altEndOf(text, start + 2);
  // 只有 `![alt]` 后面紧跟 `(` 才算图片语法；否则是普通文字。
  if (altEnd === -1 || text[altEnd + 1] !== '(') return null;

  const parsed = parseTarget(text, altEnd + 2);
  if (parsed === null) {
    throw new Error(`无法解析的图片路径（括号没有闭合）：${excerpt(text.slice(start))}`);
  }
  return { start, end: parsed.end, alt: text.slice(start + 2, altEnd), target: parsed.value };
}

/** 从 `![` 之后找 `]`；换行前没找到就不算图片语法。 */
function altEndOf(text: string, from: number): number {
  for (let index = from; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === '\n') return -1;
    if (char === ']') return index;
  }
  return -1;
}

/**
 * 解析 `](` 之后的地址，支持三种写法：
 * - `/tmp/a.png`、`/tmp/a(1).png`（括号按深度配对）
 * - `</tmp/a(1).png>`（尖括号里随便写，结尾的 `>` 定界）
 * - 后面可带 title：`"t"` / `'t'` / `(t)`
 *
 * 返回 `null` 表示括号没闭合——这是真写错了，由调用方报错。
 */
function parseTarget(text: string, from: number): { value: string; end: number } | null {
  const start = skipSpaces(text, from);
  if (text[start] === '<') {
    const close = text.indexOf('>', start + 1);
    if (close === -1) return null;
    const after = skipTitle(text, skipSpaces(text, close + 1));
    if (after === null || text[after] !== ')') return null;
    return { value: text.slice(start + 1, close), end: after + 1 };
  }

  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === '\n') return null;
    if (char === '(') {
      depth += 1;
      continue;
    }
    if (char !== ')') continue;
    if (depth === 0) {
      const value = stripTitle(text.slice(start, index));
      // title 写到一半就收了括号（`"标题)`）：按解析失败处理，别把引号当成路径的一部分。
      if (hasDanglingQuote(value)) return null;
      return { value, end: index + 1 };
    }
    depth -= 1;
  }
  return null;
}

function hasDanglingQuote(value: string): boolean {
  return value.split('"').length % 2 === 0 || value.split("'").length % 2 === 0;
}

function skipSpaces(text: string, from: number): number {
  let index = from;
  while (text[index] === ' ') index += 1;
  return index;
}

/** 跳过可选 title，返回 title 之后的下标；title 没闭合返回 null。 */
function skipTitle(text: string, from: number): number | null {
  const char = text[from];
  if (char !== '"' && char !== "'" && char !== '(') return from;
  const close = char === '(' ? ')' : char;
  for (let index = from + 1; index < text.length; index += 1) {
    if (text[index] === '\\') {
      index += 1;
      continue;
    }
    if (text[index] === close) return index + 1;
  }
  return null;
}

function stripTitle(raw: string): string {
  return raw.replace(TITLE_SUFFIX, '').trim();
}

/** 解析成本地绝对路径；远程地址与空地址返回 undefined（原样保留）。 */
function localPathOf(raw: string): string | undefined {
  const target = decodeTarget(raw.trim());
  if (target === '') return undefined;
  // 协议相对地址（//host/a.png）不是本机文件。
  if (target.startsWith('//')) return undefined;
  if (!isAbsolute(target)) {
    if (HAS_SCHEME.test(target)) return undefined;
    throw new Error(`图片路径必须是本机绝对路径：${target}`);
  }
  const extension = extname(target).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(extension)) {
    throw new Error(`只支持 ${IMAGE_EXTENSION_LABEL} 图片：${target}`);
  }
  return target;
}

/** `file://` 前缀去掉并解码；大小写不敏感，`file://host/path` 丢掉主机名。 */
function decodeTarget(raw: string): string {
  const scheme = FILE_SCHEME.exec(raw);
  if (scheme === null) return raw;
  let rest = raw.slice(scheme[0].length);
  if (scheme[1] !== undefined) {
    const slash = rest.indexOf('/');
    if (slash > 0) rest = rest.slice(slash);
  }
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

/** 这段文本里有没有「指向本机文件」的图片，用来判断未闭合区间要不要报错。 */
function findsLocalImage(text: string): boolean {
  let tokens: ImageToken[];
  try {
    tokens = scanImages(text);
  } catch {
    // 语法已经坏了，里面大概率就是图片。
    return true;
  }
  return tokens.some((token) => {
    const target = decodeTarget(token.target.trim());
    return isAbsolute(target) && IMAGE_EXTENSIONS.has(extname(target).toLowerCase());
  });
}

/** 把正文切成代码围栏内与非围栏，围栏里的图片示例不处理。 */
function splitCodeFences(text: string): { segments: Segment[]; unclosed: string | null } {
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
      const marker = fenceOf(line);
      if (marker !== null) {
        flush();
        bufferCode = true;
        fence = { marker: marker[0]!, length: marker.length };
        // 开围栏这一行本身不能拿去判闭合：没有语言标记的围栏会被自己关上。
        buffer += line + eol;
        continue;
      }
      buffer += line + eol;
      continue;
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

  return { segments, unclosed: fence === null ? null : (segments.at(-1)?.text ?? null) };
}

/** 把非代码段里的 HTML 注释切出来，注释里的图片语法不处理。 */
function splitHtmlComments(segments: Segment[]): { segments: Segment[]; unclosed: string | null } {
  const result: Segment[] = [];
  let unclosed: string | null = null;

  for (const segment of segments) {
    if (segment.code || !segment.text.includes('<!--')) {
      result.push(segment);
      continue;
    }
    let cursor = 0;
    while (cursor < segment.text.length) {
      const open = segment.text.indexOf('<!--', cursor);
      if (open === -1) {
        result.push({ text: segment.text.slice(cursor), code: false });
        break;
      }
      const close = segment.text.indexOf('-->', open + 4);
      if (open > cursor) result.push({ text: segment.text.slice(cursor, open), code: false });
      if (close === -1) {
        // 注释没闭合：剩下的都算注释，交给调用方决定要不要报错。
        result.push({ text: segment.text.slice(open), code: true });
        unclosed = segment.text.slice(open);
        break;
      }
      result.push({ text: segment.text.slice(open, close + 3), code: true });
      cursor = close + 3;
    }
  }

  return { segments: result, unclosed };
}

/** 把非代码段里的行内代码单独切出来，代码里的图片语法不处理。 */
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

/** `\` 是转义符：前面有奇数个反斜杠时这个 `!` 属于文字。 */
function isEscaped(text: string, index: number): boolean {
  let slashes = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor -= 1) slashes += 1;
  return slashes % 2 === 1;
}

function excerpt(text: string): string {
  const head = text.split('\n')[0] ?? '';
  return head.length <= 80 ? head : `${head.slice(0, 80)}…`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
