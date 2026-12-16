/**
 * 文档图片下载工具：按图片块 `block_id` 下载到工作区，返回本地绝对路径。
 *
 * 工作区优先取宿主工作目录服务（`workingDirectory.get(session)`，`index.ts` 注入），
 * 其次读 `session.header.cwd`（宿主会话创建时的目录），最后退回插件默认工作区。
 */

import { isAbsolute } from 'node:path';

import type { AgentToolDefinition, AgentToolDeps } from './agent-tools.ts';
import { objectSchema, requireString, stackOf } from './agent-tool-helpers.ts';
import { downloadDocumentImage, type DocImageResult } from './doc-images.ts';
import { describeDocError, resolveDocumentId } from './docs.ts';

export function docDownloadImageTool(deps: AgentToolDeps): AgentToolDefinition {
  return {
    name: 'lark_doc_download_image',
    description: '下载飞书云文档里的一张内嵌图片（图片块）到工作区文件，返回本地绝对路径。先用 lark_doc_read 且 include_blocks=true 取图片块的 block_id（图片块在块列表里显示为 [图片]）。支持 png/jpg/webp/gif，单张不超过 10 MB；图片保存在工作区的 doc-images/<document_id>/ 下。',
    parameters: {
      type: 'object',
      properties: {
        document: { type: 'string', description: '飞书文档 URL 或 document_id，支持 /docx/ 与 /wiki/ 链接' },
        block_id: { type: 'string', description: '要下载的图片块 block_id；从 lark_doc_read 的块列表里取（显示为 [图片]）' },
      },
      required: ['document', 'block_id'],
      additionalProperties: false,
    },
    output: {
      schema: objectSchema({
        documentId: { type: 'string' },
        blockId: { type: 'string' },
        path: { type: 'string' },
        mediaType: { type: 'string' },
        bytes: { type: 'number' },
      }, ['documentId', 'blockId', 'path', 'mediaType', 'bytes']),
      render: (_args, value) => {
        const result = value as DocImageResult;
        return [{ type: 'text', text: `已下载文档图片到 ${result.path}（${result.mediaType}，${result.bytes} 字节）` }];
      },
    },
    async execute(args, exec) {
      const document = requireString(args, 'document');
      const blockId = requireString(args, 'block_id');
      const stack = stackOf(deps);
      try {
        const resolved = await resolveDocumentId(stack.docs, document);
        const dir = workspaceDirOf(deps, exec.agent);
        if (dir === undefined || dir.trim() === '') {
          throw new Error('无法确定文档图片保存目录：当前会话没有工作区，且插件未提供默认目录');
        }
        return await downloadDocumentImage({
          api: stack.docs,
          documentId: resolved.documentId,
          blockId,
          dir,
        });
      } catch (error) {
        throw new Error(describeDocError(error, 'image'));
      }
    },
  };
}

function workspaceDirOf(deps: AgentToolDeps, agent: unknown): string | undefined {
  return deps.sessionWorkspace?.(agent) ?? sessionCwdOf(agent) ?? deps.docImageDir?.();
}

/** 会话创建时的目录（`session.header.cwd`）；宿主移动过工作区时由 `sessionWorkspace` 优先覆盖。 */
function sessionCwdOf(agent: unknown): string | undefined {
  const cwd = (agent as { session?: { header?: { cwd?: string } } } | undefined)?.session?.header?.cwd;
  return typeof cwd === 'string' && isAbsolute(cwd) ? cwd : undefined;
}
