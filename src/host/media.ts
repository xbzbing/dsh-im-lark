/**
 * 媒体类型 → 文件后缀，以及图片扩展名白名单。
 *
 * 入站（下载图片时给临时名）与出站（核心只给 base64 与 mediaType 时补文件名）都要用，
 * 放在一处，改一处两边同时生效。
 */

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
