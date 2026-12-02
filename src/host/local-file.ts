/**
 * 读取模型指定的本机文件：先看元数据，避免把超大文件整个读进内存再拒绝。
 * 放在独立模块里，聊天工具与后续文件类工具都能复用。
 *
 * 另有一条硬边界：插件状态目录（凭据、主人身份、设置）不允许被读出来发走。
 * 模型给的路径可能指向 `credentials.json`，那不是「发文件」，是把 App Secret 外传。
 */

import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export interface ReadLocalFileOptions {
  /** 这些目录（含子目录）下的文件一律拒绝；按 realpath 判定，符号链接绕不过去。 */
  denyDirs?: readonly string[];
}

export async function readLocalFile(
  path: string,
  maxBytes: number,
  label: string,
  signal: AbortSignal,
  options: ReadLocalFileOptions = {},
): Promise<Uint8Array> {
  // 先解析符号链接，后续的目录判定与读取都用同一个真实路径。
  const target = await realpath(path);
  await assertAllowed(target, label, options.denyDirs);

  const info = await stat(target);
  if (!info.isFile()) throw new Error(`${label}不是普通文件`);
  if (info.size === 0) throw new Error(`不能发送空${label}`);
  if (info.size > maxBytes) {
    throw new Error(`${label}超过 ${Math.round(maxBytes / 1024 / 1024)} MB`);
  }
  const bytes = await readFile(target, { signal });
  // stat 与 read 之间文件可能被换掉，读后仍按同一上限复核。
  if (bytes.byteLength === 0) throw new Error(`不能发送空${label}`);
  if (bytes.byteLength > maxBytes) {
    throw new Error(`${label}超过 ${Math.round(maxBytes / 1024 / 1024)} MB`);
  }
  return bytes;
}

/** 目标落在任一禁止目录里就拒绝；目录不存在时按字面路径比较。 */
async function assertAllowed(target: string, label: string, denyDirs: readonly string[] | undefined): Promise<void> {
  for (const dir of denyDirs ?? []) {
    if (dir.trim() === '') continue;
    const root = await realpath(dir).catch(() => resolve(dir));
    if (isInside(root, target)) {
      throw new Error(`${label}位于插件状态目录，不能发送`);
    }
  }
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${sep}`);
}
