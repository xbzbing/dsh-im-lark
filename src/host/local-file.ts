/**
 * 读取模型指定的本机文件：先看元数据，避免把超大文件整个读进内存再拒绝。
 * 放在独立模块里，聊天工具与后续文件类工具都能复用。
 */

import { readFile, stat } from 'node:fs/promises';

export async function readLocalFile(
  path: string,
  maxBytes: number,
  label: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`${label}不是普通文件`);
  if (info.size === 0) throw new Error(`不能发送空${label}`);
  if (info.size > maxBytes) {
    throw new Error(`${label}超过 ${Math.round(maxBytes / 1024 / 1024)} MB`);
  }
  const bytes = await readFile(path, { signal });
  // stat 与 read 之间文件可能被换掉，读后仍按同一上限复核。
  if (bytes.byteLength === 0) throw new Error(`不能发送空${label}`);
  if (bytes.byteLength > maxBytes) {
    throw new Error(`${label}超过 ${Math.round(maxBytes / 1024 / 1024)} MB`);
  }
  return bytes;
}
