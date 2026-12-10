/**
 * 撤回工具：列出最近发出的消息、按登记表撤回已发消息。
 *
 * 登记表是撤回的唯一边界（与 `lark_doc_delete` 只删 `documents.json` 同思路）：
 * 平台允许机器人撤回自己发的消息、群主还能撤回群内他人消息，先查表把范围
 * 收敛回「本插件自己发出的那些」。
 */

import type { AgentToolDefinition, AgentToolDeps } from './agent-tools.ts';
import { objectSchema, optionalString, stackOf } from './agent-tool-helpers.ts';
import { toLarkFailure } from './lark/errors.ts';

export function recallMessageTool(deps: AgentToolDeps): AgentToolDefinition {
  return {
    name: 'lark_recall_message',
    description:
      '撤回机器人已发到飞书的消息（文本卡片、图片、文件都可以）。不传 messageId 时只列出最近发出的消息、不执行撤回；传 messageId 时撤回那一条。只能撤回本插件登记表里的消息，且需在平台撤回时限内（默认 24 小时，以企业管理员配置为准）。',
    parameters: {
      type: 'object',
      properties: {
        messageId: {
          type: 'string',
          description: '要撤回的消息 id（om_ 开头，来自发送结果或本工具的列表）；不传则只列出最近发出的消息',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: objectSchema({
        ok: { type: 'boolean' },
        messageId: { type: 'string' },
        recent: { type: 'array' },
      }, ['ok']),
      render: (_args, value) => {
        const result = value as { messageId?: string; recent?: Array<Record<string, unknown>> };
        if (result.messageId !== undefined) {
          return [{ type: 'text', text: `已撤回消息 ${result.messageId}。` }];
        }
        return [{ type: 'text', text: renderRecallList(result.recent ?? []) }];
      },
    },
    async execute(args) {
      const messageId = optionalString(args, 'messageId');
      const stack = stackOf(deps);
      if (messageId === undefined) {
        return { ok: true, recent: await deps.sent.list(10) };
      }
      if (!(await deps.sent.has(messageId))) {
        throw new Error('只允许撤回本插件发出的消息（这条不在登记表里）');
      }
      try {
        await stack.api.recallMessage({ messageId });
      } catch (error) {
        throw new Error(describeRecallError(error));
      }
      await deps.sent.forget(messageId);
      return { ok: true, messageId };
    },
  };
}

/**
 * 撤回失败 → 可读文案。
 *
 * 平台错误码只在撤回这条路出现，按码给可操作的下一步；其余保留平台原文（只进
 * 模型上下文，不进日志敏感字段）。
 */
function describeRecallError(error: unknown): string {
  const failure = toLarkFailure(error);
  switch (failure.code) {
    case 230009:
      return '超过撤回时限（默认 24 小时，以企业管理员配置为准），无法撤回';
    case 230026:
      return '机器人没有权限撤回这条消息（只能撤回机器人自己发出的）';
    case 230027:
      return '应用缺少撤回权限：需要 im:message:recall（或 im:message）scope，发布版本后生效';
    case 230011:
    case 230019:
    case 230110:
      return '消息已不存在或已被撤回';
    default:
      return failure.message === '' ? '撤回失败' : `撤回失败：${failure.message}`;
  }
}

function renderRecallList(recent: ReadonlyArray<Record<string, unknown>>): string {
  if (recent.length === 0) return '还没有登记的已发消息（只统计本插件接入后发出的消息）。';
  const lines = ['最近发出的消息（最新在前；超过撤回时限的撤不回）：'];
  for (const item of recent) {
    const id = typeof item.messageId === 'string' ? item.messageId : '';
    const kind = typeof item.kind === 'string' ? item.kind : 'card';
    const label = typeof item.label === 'string' ? item.label : '';
    const sentAt = typeof item.sentAt === 'number' ? item.sentAt : 0;
    const time = sentAt === 0 ? '' : ` ${new Date(sentAt).toLocaleString('zh-CN', { hour12: false })}`;
    const kindText = kind === 'image' ? '图片' : kind === 'file' ? '文件' : '卡片';
    lines.push(`- ${id} ${kindText}${label === '' ? '' : `「${label}」`}${time}`);
  }
  return lines.join('\n');
}
