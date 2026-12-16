/**
 * 飞书 docx / drive / wiki 的端口与 SDK 实现。
 *
 * 与 `api.ts` 一样，端口只描述**本插件需要的动作**；Markdown 转块、URL 解析、
 * 分批与工具文案在 `host/docs.ts` 与 `host/agent-tools.ts`，不在这里。
 *
 * 文档接口的字段很多，这里只收窄到插件真正使用的字段；其余原样透传，
 * 避免每次平台加字段都要改类型。
 */

import { LarkFailure, failureOfCode, toLarkFailure } from './errors.ts';
import { readDownloadStream, withDownloadTimeout } from './stream.ts';

/** SDK 的文档客户端只用到这些动作，其余按 `unknown` 收着。 */
export interface SdkDocsClientLike {
  docx: {
    v1: {
      document: {
        get(payload: unknown): Promise<unknown>;
        rawContent(payload: unknown): Promise<unknown>;
        create(payload: unknown): Promise<unknown>;
        convert(payload: unknown): Promise<unknown>;
      };
      documentBlock: {
        list(payload: unknown): Promise<unknown>;
        patch(payload: unknown): Promise<unknown>;
      };
      documentBlockDescendant: {
        create(payload: unknown): Promise<unknown>;
      };
    };
  };
  drive: {
    v1: {
      file: {
        list(payload: unknown): Promise<unknown>;
        delete(payload: unknown): Promise<unknown>;
      };
      permissionMember: {
        create(payload: unknown): Promise<unknown>;
      };
      media: {
        download(payload: unknown): Promise<unknown>;
      };
    };
  };
  wiki: {
    v2: {
      space: {
        getNode(payload: unknown): Promise<unknown>;
      };
    };
  };
}

export interface LarkDocInfo {
  documentId: string;
  title: string;
  revisionId?: number;
}

export interface LarkDocBlock {
  block_id?: string;
  block_type: number;
  children?: string[];
  [key: string]: unknown;
}

export interface LarkWikiNode {
  objType: string;
  objToken: string;
  title?: string;
  url?: string;
}

export interface LarkDriveFile {
  token: string;
  name: string;
  type: string;
  url?: string;
}

export interface LarkDocsApi {
  getDocument(input: { documentId: string }): Promise<LarkDocInfo>;
  rawContent(input: { documentId: string }): Promise<string>;
  listBlocks(input: {
    documentId: string;
    pageSize?: number;
    pageToken?: string;
  }): Promise<{ blocks: LarkDocBlock[]; hasMore: boolean; pageToken?: string }>;
  createDocument(input: { title: string; folderToken?: string }): Promise<LarkDocInfo>;
  convertMarkdown(input: { content: string }): Promise<{
    firstLevelBlockIds: string[];
    blocks: LarkDocBlock[];
  }>;
  createDescendant(input: {
    documentId: string;
    parentBlockId: string;
    childrenId: string[];
    descendants: LarkDocBlock[];
    index?: number;
  }): Promise<void>;
  patchTextBlock(input: { documentId: string; blockId: string; text: string }): Promise<void>;
  deleteDocument(input: { documentId: string }): Promise<void>;
  addCollaborator(input: {
    documentId: string;
    openId: string;
    perm?: 'view' | 'edit' | 'full_access';
  }): Promise<void>;
  resolveWikiNode(input: { token: string }): Promise<LarkWikiNode>;
  listFiles(input?: {
    folderToken?: string;
    pageSize?: number;
    pageToken?: string;
  }): Promise<{ files: LarkDriveFile[]; hasMore: boolean; pageToken?: string }>;
  /** 下载文档里的素材（图片块等）；`token` 来自块列表里的图片/文件块 token，`maxBytes` 在流读取中提前截断。 */
  downloadMedia(input: { token: string; maxBytes?: number }): Promise<{ bytes: Uint8Array; contentType?: string }>;
}

interface RawEnvelope {
  code?: number;
  msg?: string;
  data?: unknown;
}

/** 与 `api.ts` 相同的收敛规则：业务码非 0 一律抛 `LarkFailure`。 */
function unwrap(raw: unknown, operation: string): Record<string, unknown> {
  if (raw === null || raw === undefined) {
    throw new LarkFailure({ kind: 'other', message: `${operation}: 平台返回空响应` });
  }
  const value = raw as RawEnvelope;
  if (typeof value.code === 'number' && value.code !== 0) {
    throw failureOfCode(value.code, `${operation}: ${value.msg ?? '未知错误'}`);
  }
  if (value.data !== null && typeof value.data === 'object') {
    return value.data as Record<string, unknown>;
  }
  return value as Record<string, unknown>;
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function documentOf(data: Record<string, unknown>, operation: string): LarkDocInfo {
  const document = objectOf(data.document);
  const documentId = stringOf(document?.document_id);
  if (documentId === undefined) {
    throw new LarkFailure({ kind: 'other', message: `${operation}: 响应里没有 document_id` });
  }
  const revisionId = numberOf(document?.revision_id);
  return {
    documentId,
    title: stringOf(document?.title) ?? '',
    ...(revisionId === undefined ? {} : { revisionId }),
  };
}

function blocksOf(value: unknown): LarkDocBlock[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => objectOf(item))
    .filter((item): item is Record<string, unknown> => item !== undefined)
    .map((item) => ({
      ...item,
      block_type: typeof item.block_type === 'number' ? item.block_type : 0,
      ...(Array.isArray(item.children) ? { children: item.children.filter((id): id is string => typeof id === 'string') } : {}),
    }));
}

export function createSdkLarkDocsApi(input: {
  client: SdkDocsClientLike;
  /** 单次下载素材的超时；默认 30 秒。 */
  downloadTimeoutMs?: number;
}): LarkDocsApi {
  const { client } = input;
  const docx = client.docx.v1;
  const drive = client.drive.v1;

  return {
    async getDocument({ documentId }) {
      const data = unwrap(
        await docx.document.get({ path: { document_id: documentId } }),
        '获取文档信息',
      );
      return documentOf(data, '获取文档信息');
    },

    async rawContent({ documentId }) {
      const data = unwrap(
        await docx.document.rawContent({ path: { document_id: documentId } }),
        '读取文档纯文本',
      );
      const content = data.content;
      if (typeof content !== 'string') {
        throw new LarkFailure({ kind: 'other', message: '读取文档纯文本: 响应里没有 content' });
      }
      return content;
    },

    async listBlocks({ documentId, pageSize, pageToken }) {
      const data = unwrap(
        await docx.documentBlock.list({
          path: { document_id: documentId },
          params: {
            page_size: pageSize ?? 500,
            ...(pageToken === undefined ? {} : { page_token: pageToken }),
          },
        }),
        '获取文档块',
      );
      return {
        blocks: blocksOf(data.items),
        hasMore: data.has_more === true,
        ...(stringOf(data.page_token) === undefined ? {} : { pageToken: stringOf(data.page_token) }),
      };
    },

    async createDocument({ title, folderToken }) {
      const data = unwrap(
        await docx.document.create({
          data: {
            title,
            ...(folderToken === undefined ? {} : { folder_token: folderToken }),
          },
        }),
        '创建文档',
      );
      return documentOf(data, '创建文档');
    },

    async convertMarkdown({ content }) {
      const data = unwrap(
        await docx.document.convert({
          data: { content_type: 'markdown', content },
        }),
        'Markdown 转文档块',
      );
      const firstLevel = Array.isArray(data.first_level_block_ids)
        ? data.first_level_block_ids.filter((id): id is string => typeof id === 'string')
        : [];
      return { firstLevelBlockIds: firstLevel, blocks: blocksOf(data.blocks) };
    },

    async createDescendant({ documentId, parentBlockId, childrenId, descendants, index }) {
      unwrap(
        await docx.documentBlockDescendant.create({
          path: { document_id: documentId, block_id: parentBlockId },
          data: {
            children_id: childrenId,
            descendants,
            index: index ?? -1,
          },
        }),
        '创建嵌套块',
      );
    },

    async patchTextBlock({ documentId, blockId, text }) {
      unwrap(
        await docx.documentBlock.patch({
          path: { document_id: documentId, block_id: blockId },
          params: { document_revision_id: -1 },
          data: {
            update_text_elements: {
              elements: [{ text_run: { content: text } }],
            },
          },
        }),
        '更新文本块',
      );
    },

    async deleteDocument({ documentId }) {
      unwrap(
        await drive.file.delete({
          path: { file_token: documentId },
          params: { type: 'docx' },
        }),
        '删除文档',
      );
    },

    async addCollaborator({ documentId, openId, perm }) {
      unwrap(
        await drive.permissionMember.create({
          path: { token: documentId },
          params: { type: 'docx' },
          data: {
            member_type: 'openid',
            member_id: openId,
            perm: perm ?? 'full_access',
            type: 'user',
          },
        }),
        '添加文档协作者',
      );
    },

    async resolveWikiNode({ token }) {
      const data = unwrap(
        await client.wiki.v2.space.getNode({ params: { token } }),
        '解析知识库节点',
      );
      const node = objectOf(data.node);
      const objType = stringOf(node?.obj_type);
      const objToken = stringOf(node?.obj_token);
      if (objType === undefined || objToken === undefined) {
        throw new LarkFailure({ kind: 'other', message: '解析知识库节点: 响应里缺少 obj_type/obj_token' });
      }
      return {
        objType,
        objToken,
        ...(stringOf(node?.title) === undefined ? {} : { title: stringOf(node?.title) }),
        ...(stringOf(node?.url) === undefined ? {} : { url: stringOf(node?.url) }),
      };
    },

    async listFiles({ folderToken, pageSize, pageToken } = {}) {
      const data = unwrap(
        await drive.file.list({
          params: {
            page_size: pageSize ?? 50,
            ...(folderToken === undefined ? {} : { folder_token: folderToken }),
            ...(pageToken === undefined ? {} : { page_token: pageToken }),
          },
        }),
        '列出云空间文件',
      );
      const files = Array.isArray(data.files)
        ? data.files
            .map((item) => objectOf(item))
            .filter((item): item is Record<string, unknown> => item !== undefined)
            .map((item) => ({
              token: stringOf(item.token) ?? '',
              name: stringOf(item.name) ?? '',
              type: stringOf(item.type) ?? '',
              ...(stringOf(item.url) === undefined ? {} : { url: stringOf(item.url) }),
            }))
            .filter((item) => item.token !== '')
        : [];
      return {
        files,
        hasMore: data.has_more === true,
        ...(stringOf(data.next_page_token) === undefined ? {} : { pageToken: stringOf(data.next_page_token) }),
      };
    },

    async downloadMedia({ token, maxBytes }) {
      const abort = new AbortController();
      try {
        return await withDownloadTimeout(
          (async () => {
            const raw = await drive.media.download({ path: { file_token: token } });
            // 超时包住整段请求 + 流读取：只拿到响应句柄不算完成，读流卡住同样要能退出。
            return await readDownloadStream(raw, '下载文档素材', { maxBytes, signal: abort.signal });
          })(),
          input.downloadTimeoutMs ?? 30_000,
          '下载文档素材',
          () => abort.abort(),
        );
      } catch (error) {
        // 流式下载在 HTTP 非 2xx 时直接 reject（不走 `unwrap` 的信封），这里统一
        // 收敛成 LarkFailure，调用方才能按状态码区分权限、失效与频控。
        throw toLarkFailure(error);
      }
    },
  };
}

/** 测试或极简装配下没有文档 API：调用时给出明确失败，而不是静默空结果。 */
export function unavailableDocsApi(reason = '文档 API 未装配'): LarkDocsApi {
  const fail = async (): Promise<never> => {
    throw new LarkFailure({ kind: 'other', message: reason });
  };
  return {
    getDocument: fail,
    rawContent: fail,
    listBlocks: fail,
    createDocument: fail,
    convertMarkdown: fail,
    createDescendant: fail,
    patchTextBlock: fail,
    deleteDocument: fail,
    addCollaborator: fail,
    resolveWikiNode: fail,
    listFiles: fail,
    downloadMedia: fail,
  };
}
