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

export interface DownloadStreamOptions {
  /** 最多读多少字节；超过立即抛错，不再继续读流。 */
  maxBytes?: number;
  /** 取消信号：abort 时销毁底层 Readable，避免流挂在后台。 */
  signal?: AbortSignal;
}

/** 带超时的 Promise：超时抛 `network`，让调用方按可重试处理。 */
export async function withDownloadTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  operation: string,
  onTimeout?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          try {
            onTimeout?.();
          } catch {
            // 超时收尾失败不能遮蔽超时错误。
          }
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

/**
 * 把 SDK 的下载结果读成字节；给了 `maxBytes` 就在读取过程中累计，超限立即抛错
 * （不把整段响应读完再判，避免第三方文档的大素材放大内存）。
 */
export async function readDownloadStream(
  raw: unknown,
  operation: string,
  options: DownloadStreamOptions = {},
): Promise<DownloadedStream> {
  const { maxBytes, signal } = options;
  const tooLarge = (): LarkFailure => new LarkFailure({
    kind: 'other',
    message: `${operation}：响应超过 ${maxBytes} 字节上限`,
  });
  if (raw === null || raw === undefined) {
    throw new LarkFailure({ kind: 'other', message: `${operation}：平台返回空响应` });
  }
  if (raw instanceof Uint8Array) {
    if (maxBytes !== undefined && raw.byteLength > maxBytes) throw tooLarge();
    return { bytes: raw };
  }
  if (raw instanceof ArrayBuffer) {
    if (maxBytes !== undefined && raw.byteLength > maxBytes) throw tooLarge();
    return { bytes: new Uint8Array(raw) };
  }

  const value = raw as StreamLike & { [key: string]: unknown };
  const contentType = value.headers?.['content-type'];

  if (typeof value.getReadableStream === 'function') {
    const stream = value.getReadableStream();
    const aborted = (): LarkFailure => new LarkFailure({ kind: 'network', message: `${operation}：已中止` });
    if (signal?.aborted === true) {
      destroyReadable(stream, aborted());
      throw aborted();
    }
    const onAbort = (): void => {
      destroyReadable(stream, aborted());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of stream as AsyncIterable<Uint8Array | string>) {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
        total += bytes.byteLength;
        // 抛错让 for-await 关闭迭代器（Node 会销毁底层 Readable），不再读取后续数据。
        if (maxBytes !== undefined && total > maxBytes) throw tooLarge();
        chunks.push(bytes);
      }
      return { bytes: Buffer.concat(chunks), contentType };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  // 有些版本把内容直接挂在 `data` 上。
  const inner = value.data;
  if (inner instanceof Uint8Array) {
    if (maxBytes !== undefined && inner.byteLength > maxBytes) throw tooLarge();
    return { bytes: inner, contentType };
  }
  if (inner instanceof ArrayBuffer) {
    if (maxBytes !== undefined && inner.byteLength > maxBytes) throw tooLarge();
    return { bytes: new Uint8Array(inner), contentType };
  }

  throw new LarkFailure({ kind: 'other', message: `${operation}：无法读取响应体` });
}

/** 中止时销毁底层流并带上原因；没有 `destroy` 的极简句柄忽略。 */
function destroyReadable(stream: unknown, error: Error): void {
  const target = stream as { destroy?: (error?: Error) => void } | null | undefined;
  if (typeof target?.destroy === 'function') target.destroy(error);
}
