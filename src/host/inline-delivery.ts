/**
 * 交付路径的图文混排：把核心给的 `placeholder` 换成 `image_key`。
 *
 * 与工具路径（`inline-images.ts`）的分工：那条路读模型写在参数里的本地路径，这条
 * 路**只认核心在 `DeliveryImage` 上挂的锚点**——图片字节已经在 `images` 里，正文里
 * 留给我们的只是位置。所以这里不扫路径、不读文件，只按锚点替换。
 *
 * 三条不变量（协议义务，破了就是用户可见的坏消息）：
 * 1. 只按 `images` 里列出的锚点替换，不把正文当路径/图片语法的来源。
 * 2. 任何情况下都不把裸锚点发出去：内嵌失败、卡片装不下、锚点对不上图片，
 *    都先在正文里留下说明文字。
 * 3. 没有锚点的图片保持旧行为（单发一条图片消息），旧核心与降级路径都靠这条。
 *
 * 替换必须发生在渲染与切分之前：`avoidInlineUnit` 只保护 `![…](…)` 形状，裸锚点被
 * 切开会变成两段无意义的字面文本。
 */

import { createHash } from 'node:crypto';

import { extensionOf } from './media.ts';
import type { Delivery, DeliveryImage } from './protocol.ts';

/** 核心的锚点形状：编号允许两位（`[1-9][0-9]?`），别写成单数字。 */
export const PLACEHOLDER = /\{\{dsh-image:[1-9][0-9]?\}\}/g;

/** `image_key` 缓存上限：一次交付最多 4 张，留几轮历史足够命中流式修订。 */
export const IMAGE_KEY_CACHE_MAX = 32;

/** 说明文字里替代文字的截断长度：卡片正文有限额，说明文字不该喧宾夺主。 */
const ALT_MAX = 80;

export interface InlineDeliveryPorts {
  upload(bytes: Uint8Array, fileName: string): Promise<string>;
}

export interface PreparedDelivery {
  /** 发卡片用的正文：锚点已换成 `![alt](image_key)`。 */
  body: string;
  /** 卡片装不下、走文本降级时用的正文：锚点已换成说明文字。 */
  noteBody: string;
  /** 跟着卡片一起单发的图片：没锚点的，以及内嵌失败、已降级成说明文字的。 */
  separate: readonly DeliveryImage[];
  /** 一张卡片都发不出去时全部要单发的图片（含内嵌成功的，否则用户看不到图）。 */
  all: readonly DeliveryImage[];
  /** 真正内嵌进正文的张数。 */
  inlined: number;
}

/**
 * 把交付正文里的锚点换成 `image_key`。
 *
 * `cache` 按内容哈希存 `image_key`：流式修订会重复投递同一批图片，同一份内容只上传
 * 一次。用内容而不是 `name` 做键——`name` 可缺省、可重复，指向同一内容的两个路径
 * 在核心侧也会各带一张。
 */
export async function prepareDeliveryImages(
  delivery: Delivery,
  ports: InlineDeliveryPorts,
  cache: Map<string, string>,
): Promise<PreparedDelivery> {
  const images = delivery.images ?? [];
  // 没有图片就什么都不做：正文里出现的 `{{dsh-image:N}}` 是用户/模型自己写的字样，
  // 不是核心给的锚点，改它等于篡改用户文本。
  if (images.length === 0) {
    return { body: delivery.body, noteBody: delivery.body, separate: [], all: [], inlined: 0 };
  }
  const anchorOf = new Map<string, DeliveryImage>();
  for (const image of images) {
    const placeholder = image.placeholder;
    if (placeholder === undefined || placeholder === '') continue;
    // 同一锚点重复出现时只认第一张：后面的图没有位置，只能单发。
    if (!anchorOf.has(placeholder)) anchorOf.set(placeholder, image);
  }

  const separate: DeliveryImage[] = [];
  const noteOf = new Map<string, string>();
  const keyOf = new Map<string, string>();
  /** 上传失败的图片不再尝试单发：同一个上传接口刚失败过，再发一次只会把整条交付拖成失败。 */
  const unsendable = new Set<string>();

  for (const [placeholder, image] of anchorOf) {
    if (!delivery.body.includes(placeholder)) {
      // 锚点在正文里找不到（核心降级、正文被裁剪）：说明一句，图仍单发，不丢。
      noteOf.set(placeholder, noteText(labelOf(image), '图片单独发送'));
      separate.push(strip(image));
      continue;
    }
    try {
      keyOf.set(placeholder, await uploadOnce(image, ports, cache));
    } catch {
      // 用户已经看到正文里的说明文字，就不再冒一次让整条交付失败的风险。
      noteOf.set(placeholder, noteText(labelOf(image), '图片没能发送'));
      unsendable.add(placeholder);
    }
  }

  // 没有锚点的图片保持旧行为；同一锚点下的重复图片没有位置，也单发。
  const seen = new Set<string>();
  for (const image of images) {
    const placeholder = image.placeholder;
    const first = placeholder !== undefined && placeholder !== '' && !seen.has(placeholder);
    if (first) {
      seen.add(placeholder);
      // 第一张留给锚点：内嵌成功就进正文，失败时上面已经放进 separate 了。
      continue;
    }
    separate.push(strip(image));
  }

  let inlined = 0;
  const body = replaceAnchors(delivery.body, (placeholder) => {
    const image = anchorOf.get(placeholder);
    const key = keyOf.get(placeholder);
    if (image === undefined || key === undefined) {
      return noteOf.get(placeholder) ?? strayNote();
    }
    inlined += 1;
    return `![${labelOf(image)}](${key})`;
  });
  const noteBody = replaceAnchors(delivery.body, (placeholder) => {
    const image = anchorOf.get(placeholder);
    return noteOf.get(placeholder) ?? (image === undefined ? strayNote() : noteText(labelOf(image), '图片单独发送'));
  });

  return {
    body,
    noteBody,
    separate,
    all: images.filter((image) => image.placeholder === undefined || !unsendable.has(image.placeholder)).map(strip),
    inlined,
  };
}

/**
 * 按锚点替换正文。
 *
 * `images` 里列出的锚点用 `render` 渲染；正文里出现但没被列出的锚点（模型自己写的、
 * 或核心降级后残留的）一律换成说明文字——宁可多一句说明，也不把裸锚点发出去。
 */
function replaceAnchors(body: string, render: (placeholder: string) => string): string {
  if (!body.includes('{{dsh-image:')) return body;
  return body.replace(PLACEHOLDER, (match) => render(match));
}

async function uploadOnce(
  image: DeliveryImage,
  ports: InlineDeliveryPorts,
  cache: Map<string, string>,
): Promise<string> {
  const bytes = Buffer.from(image.data, 'base64');
  const digest = createHash('sha1').update(bytes).digest('hex');
  const hit = cache.get(digest);
  if (hit !== undefined) {
    // 命中要刷新顺序：Map 的迭代顺序就是淘汰顺序，否则热键会被旧键挤掉。
    cache.delete(digest);
    cache.set(digest, hit);
    return hit;
  }
  const key = await ports.upload(bytes, fileNameOf(image));
  cache.set(digest, key);
  while (cache.size > IMAGE_KEY_CACHE_MAX) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
  return key;
}

/**
 * 替代文字直接拼进 `![alt](image_key)` 会破坏语法：核心的 `alt`/`name` 都是
 * `s.string({ max })`，不限制字符，`]`、`[`、反斜杠与换行都能出现。这里压成一行安全文案。
 */
export function safeAlt(raw: string | undefined): string {
  const flattened = (raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[[\]\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return flattened.length > ALT_MAX ? `${flattened.slice(0, ALT_MAX - 1)}…` : flattened;
}

function labelOf(image: DeliveryImage): string {
  const alt = safeAlt(image.alt);
  if (alt !== '') return alt;
  const name = safeAlt(image.name);
  return name === '' ? '图片' : name;
}

function noteText(label: string, reason: string): string {
  return `（${label}：${reason}）`;
}

/** 正文里有锚点、但没有对应图片时的说明：一句交代，比把裸锚点发出去强。 */
function strayNote(): string {
  return '（图片占位没有对应的图片，已忽略）';
}

function fileNameOf(image: DeliveryImage): string {
  return image.name ?? `图片.${extensionOf(image.mediaType)}`;
}

/** 单发的图片不需要锚点与替代文字：出站只认字节、类型与文件名。 */
function strip(image: DeliveryImage): DeliveryImage {
  const { placeholder: _placeholder, alt: _alt, ...rest } = image;
  return rest;
}
