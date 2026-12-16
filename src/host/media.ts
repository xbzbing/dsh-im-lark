/**
 * 媒体类型 → 文件后缀，以及图片扩展名白名单。
 *
 * 入站（下载图片时给临时名）、文档图片下载与出站（核心只给 base64 与 mediaType 时补文件名）
 * 都要用，放在一处，改一处几边同时生效。
 */

import type { OwnerImage } from './protocol.ts';

/** 上传图片能用的扩展名（小写、带点）：`lark_send_image` 与正文内嵌共用一份。 */
export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

/** 同一份白名单的面相：报错与工具描述里给人看的形式。 */
export const IMAGE_EXTENSION_LABEL = [...IMAGE_EXTENSIONS].map((item) => item.slice(1)).join('/');

/** 插件认得的四种图片类型；未知类型按 png 兜底（平台只接受这四种）。 */
export function extensionOf(mediaType: string): string {
  switch (mediaType) {
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
    default:
      return 'png';
  }
}

/** 图片类型白名单：只有这几种能当 `image` 交给核心，也用来判断下载到的字节是不是图片。 */
const KNOWN_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** 按文件头判断图片类型；平台给的 content-type 只作参考。 */
export function sniffImageType(bytes: Uint8Array, contentType?: string): OwnerImage['mediaType'] | null {
  if (bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.byteLength >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  const declared = contentType?.split(';')[0]?.trim().toLowerCase();
  if (declared !== undefined && KNOWN_IMAGE_TYPES.has(declared)) return declared as OwnerImage['mediaType'];
  return null;
}
