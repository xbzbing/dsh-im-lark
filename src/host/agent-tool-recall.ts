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
      '撤回机器人已发到飞书的消息（文本卡片、图片、文件都可以）。不传 messageId 时只列出最近发出的消息、不执行撤回；传 messageId 时撤回那一条。只能撤回本插件登记表里、由本插件进程发出的消息（不含 dsh-lark-send 等独立进程），且需在平台撤回时限内（默认 24 小时，以企业管理员配置为准）。',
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
      if (messageId === undefined) {
        // 纯本地列表不依赖连接状态：栈没起来也该能看最近发了什么。
        return { ok: true, recent: await deps.sent.list(10) };
      }
      if (!(await deps.sent.has(messageId))) {
        throw new Error('只允许撤回本插件发出的消息（这条不在登记表里）');
      }
      const stack = stackOf(deps);
      try {
        await stack.api.recallMessage({ messageId });
      } catch (error) {
        const failure = describeRecallError(error);
        // 终态失败（超时限/已撤回/无权）重试也没用：清掉登记，别在列表里诱导重试。
        if (failure.terminal) await forgetQuiet(deps, messageId);
        throw new Error(failure.message);
      }
      // 平台已撤回成功：登记清理失败只记日志，不能把成功报成失败（重试会撞 230110）。
      await forgetQuiet(deps, messageId);
      return { ok: true, messageId };
    },
  };
}

/** 撤回后的登记清理是旁路：失败静默（留在表里只是多条死记录，比误报失败好）。 */
async function forgetQuiet(deps: AgentToolDeps, messageId: string): Promise<void> {
  try {
    await deps.sent.forget(messageId);
  } catch (error) {
    deps.logger?.debug?.(
      '撤回后清理登记失败',
      error instanceof Error ? error.message : String(error),
    );
  }
}

export interface RecallFailure {
  /** 给模型看的可读文案。 */
  message: string;
  /** 重试注定失败的终态（超时限 / 已撤回 / 无权）；缺 scope、网络错误不算。 */
  terminal: boolean;
}

/**
 * 撤回失败 → 可读文案与终态判定。
 *
 * 平台错误码只在撤回这条路出现，按码给可操作的下一步；其余保留平台原文（只进
 * 模型上下文，不进日志敏感字段）。230011/230019 不在撤回接口的官方错误码表里
 * （docs/protocol/00 §3），不特判、落 default。
 */
export function describeRecallError(error: unknown): RecallFailure {
  const failure = toLarkFailure(error);
  switch (failure.code) {
    case 230009:
      return { message: '超过撤回时限（默认 24 小时，以企业管理员配置为准），无法撤回', terminal: true };
    case 230026:
      return { message: '机器人没有权限撤回这条消息（只能撤回机器人自己发出的）', terminal: true };
    case 230110:
      return { message: '消息已不存在或已被撤回', terminal: true };
    case 230027:
      return {
        message: '应用缺少撤回权限：需要 im:message:recall / im:message / im:message:send_as_bot 任一 scope，发布版本后生效',
        terminal: false,
      };
    default: {
      // kind 兜底时 message 就是 kind 本身（如 'other'），没有信息量，别外发。
      const detail = failure.message === '' || failure.message === failure.kind ? '' : failure.message;
      return { message: detail === '' ? '撤回失败' : `撤回失败：${detail}`, terminal: false };
    }
  }
}

export function renderRecallList(recent: ReadonlyArray<Record<string, unknown>>): string {
  if (recent.length === 0) return '还没有登记的已发消息（只统计本插件进程发出的，不含 dsh-lark-send 等独立进程）。';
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
