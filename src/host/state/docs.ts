/**
 * 插件创建的文档登记表。
 *
 * 删除只允许动这里面登记过的文档：应用身份下 `drive` 删除按 owner 与父文件夹
 * 权限判，模型如果拿到任意 document_id，就可能把用户的文档删掉。登记表是这条
 * 边界的唯一依据，不靠标题、不靠模型自述。
 *
 * 只存元数据（id、标题、链接、主人、创建时间），不存正文。
 */

import { join } from 'node:path';

import { readJsonIfPresent, writePrivateFile } from './files.ts';
import type { StateLogger } from './files.ts';

export interface StoredDocument {
  documentId: string;
  title: string;
  url?: string;
  ownerOpenId?: string;
  createdAt: number;
}

const DOCUMENTS_FILE = 'documents.json';
/** 登记表上限：只用来做删除守卫与「最近创建」，不需要无限长。 */
const MAX_DOCUMENTS = 200;

function normalize(raw: unknown): StoredDocument[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: StoredDocument[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const input = item as Record<string, unknown>;
    const documentId = typeof input.documentId === 'string' ? input.documentId.trim() : '';
    if (documentId === '' || seen.has(documentId)) continue;
    seen.add(documentId);
    const createdAt = typeof input.createdAt === 'number' && Number.isFinite(input.createdAt)
      ? input.createdAt
      : 0;
    out.push({
      documentId,
      title: typeof input.title === 'string' ? input.title : '',
      ...(typeof input.url === 'string' && input.url !== '' ? { url: input.url } : {}),
      ...(typeof input.ownerOpenId === 'string' && input.ownerOpenId !== '' ? { ownerOpenId: input.ownerOpenId } : {}),
      createdAt,
    });
  }
  return out.slice(0, MAX_DOCUMENTS);
}

export class DocumentStore {
  readonly #path: string;
  readonly #logger: StateLogger;
  #documents: StoredDocument[] | undefined;
  #loading: Promise<StoredDocument[]> | null = null;
  /** 串行读改写：并发创建文档时不要让后一次覆盖前一次。 */
  #queue: Promise<void> = Promise.resolve();

  constructor(options: { dataDir: string; logger?: StateLogger }) {
    this.#path = join(options.dataDir, DOCUMENTS_FILE);
    this.#logger = options.logger ?? {};
  }

  async load(): Promise<StoredDocument[]> {
    if (this.#documents !== undefined) return this.#documents;
    if (this.#loading !== null) return this.#loading;
    this.#loading = readJsonIfPresent(this.#path, this.#logger)
      .then((raw) => {
        this.#documents = normalize(raw);
        return this.#documents;
      })
      .finally(() => {
        this.#loading = null;
      });
    return this.#loading;
  }

  async has(documentId: string): Promise<boolean> {
    return (await this.load()).some((document) => document.documentId === documentId);
  }

  async remember(document: StoredDocument): Promise<void> {
    await this.#enqueue(async () => {
      const current = await this.load();
      const next = [document, ...current.filter((item) => item.documentId !== document.documentId)]
        .slice(0, MAX_DOCUMENTS);
      await writePrivateFile(this.#path, `${JSON.stringify(next, null, 2)}\n`);
      this.#documents = next;
    });
  }

  async forget(documentId: string): Promise<void> {
    await this.#enqueue(async () => {
      const current = await this.load();
      const next = current.filter((item) => item.documentId !== documentId);
      await writePrivateFile(this.#path, `${JSON.stringify(next, null, 2)}\n`);
      this.#documents = next;
    });
  }

  async #enqueue(work: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(work, work);
    this.#queue = run.then(() => undefined, () => undefined);
    await run;
  }
}
