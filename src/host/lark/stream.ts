/**
 * SDK 流式下载响应的读取与超时。
 *
 * 消息资源（`im/v1/messages/.../resources`）与云文档素材（`drive/v1/medias/.../download`）
 * 的 SDK 返回值形状相同：带 `getReadableStream` / `writeFile` / `headers` 的句柄。
 * 两个端口共用这一份读取逻辑，避免各写一套、行为分叉。
 */

import { LarkFailure } from './errors.ts';

/** 下载结果里的字节与响应头给出的类型。 */
export interface DownloadedStream {
  bytes: Uint8Array;
  contentType?: string;
}

/** 带超时的 Promise：超时抛 `network`，让调用方按可重试处理。 */
export async function withDownloadTimeout<T>(work: Promise<T>, timeoutMs: number, operation: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new LarkFailure({ kind: 'network', message: `${operation}：超时 ${timeoutMs}ms` }));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface StreamLike {
  getReadableStream?: () => NodeJS.ReadableStream;
  writeFile?: (path: string) => Promise<unknown>;
  headers?: Record<string, string>;
}

/** 把 SDK 的下载结果读成字节。 */
export async function readDownloadStream(raw: unknown, operation: string): Promise<DownloadedStream> {
  if (raw === null || raw === undefined) {
    throw new LarkFailure({ kind: 'other', message: `${operation}：平台返回空响应` });
  }
  if (raw instanceof Uint8Array) return { bytes: raw };
  if (raw instanceof ArrayBuffer) return { bytes: new Uint8Array(raw) };

  const value = raw as StreamLike & { [key: string]: unknown };
  const contentType = value.headers?.['content-type'];

  if (typeof value.getReadableStream === 'function') {
    const stream = value.getReadableStream();
    const chunks: Uint8Array[] = [];
    for await (const chunk of stream as AsyncIterable<Uint8Array | string>) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    return { bytes: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))), contentType };
  }

  // 有些版本把内容直接挂在 `data` 上。
  const inner = value.data;
  if (inner instanceof Uint8Array) return { bytes: inner, contentType };
  if (inner instanceof ArrayBuffer) return { bytes: new Uint8Array(inner), contentType };

  throw new LarkFailure({ kind: 'other', message: `${operation}：无法读取响应体` });
}
