/**
 * 群 @ 信号：非主人（以及其他机器人）在群里 @ 机器人时，交给核心的来源。
 *
 * 这里只负责把已经解析好的入站消息拼成 `SignalDraft` 与保存来源句柄的最小约定；
 * 准入、群会话与是否回复全部由核心决定。正文用拍平后的纯文本，不含命令语义。
 */

import type { InboundBody } from './inbound.ts';
import type { LarkInboundMessage } from './lark/types.ts';
import type { OwnerImage, SignalDraft, SignalEmitResult } from './protocol.ts';

const MENTION_TEXT_MAX = 20_000;
const MENTION_SUMMARY_MAX = 2_000;
const PAYLOAD_TEXT_MAX_BYTES = 32 * 1024;
const PAYLOAD_MAX_BYTES = 60 * 1024;
const SENDER_NAME_MAX = 128;
const CHAT_NAME_MAX = 200;

/** 已注册到核心的来源 + 它绑定的桥 id。来源未注册时 pipeline 不持有它。 */
export interface MentionTarget {
  /** 核心注册桥时给的 id（`lark:<account>`），不是来源 id `lark`。 */
  bridgeId: string;
  emit(draft: SignalDraft): Promise<SignalEmitResult>;
}

export interface MentionDraftInput {
  message: LarkInboundMessage;
  body: InboundBody;
  bridgeId: string;
  images: readonly OwnerImage[];
  /** 图片下载失败、文件不支持等给用户/模型的说明。 */
  notes?: readonly string[];
  senderName?: string;
  chatName?: string;
  now: number;
}

/** 按 UTF-8 字节截断，但不切坏一个字符。 */
function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let out = '';
  let used = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (used + size > maxBytes) break;
    out += char;
    used += size;
  }
  return out;
}

function clipName(raw: string | undefined, max: number): string | undefined {
  const value = (raw ?? '').trim();
  if (value === '') return undefined;
  return value.slice(0, max);
}

/** 按核心 `payload` 的 JSON 字节限额裁剪正文；总有异常字符会把 32 KiB 撑成数百 KiB。 */
function fitPayload(messageType: string, fullText: string): Record<string, unknown> | undefined {
  let text = truncateUtf8(fullText, PAYLOAD_TEXT_MAX_BYTES);
  let payload: Record<string, unknown> = { text, messageType };
  while (Buffer.byteLength(JSON.stringify(payload)) > PAYLOAD_MAX_BYTES && text !== '') {
    text = text.slice(0, Math.floor(text.length * 0.8));
    payload = { text, messageType };
  }
  return Buffer.byteLength(JSON.stringify(payload)) > PAYLOAD_MAX_BYTES ? undefined : payload;
}

export function buildMentionDraft(input: MentionDraftInput): SignalDraft {
  const { message, body, images } = input;
  const notes = [...(input.notes ?? [])];
  // 群文件一期不下载、不带字节，但纯文件 @ 也不能静默消失。
  for (const file of body.files) notes.push(`[文件] ${file.fileName}（群文件暂不支持）`);

  const bodyText = body.unsupported === undefined
    ? body.text
    : `（收到一条暂不支持的消息类型：${body.unsupported}）`;
  let fullText = [...notes, bodyText].filter((part) => part !== '').join('\n\n').trim();
  if (fullText === '') fullText = images.length > 0 ? '[图片]' : '（空消息）';
  fullText = fullText.slice(0, MENTION_TEXT_MAX);

  const flat = fullText.replace(/\s+/g, ' ').trim();
  const summary = flat.length > MENTION_SUMMARY_MAX ? flat.slice(0, MENTION_SUMMARY_MAX - 1) + '…' : flat;
  const senderName = clipName(input.senderName, SENDER_NAME_MAX);
  const chatName = clipName(input.chatName, CHAT_NAME_MAX);
  const actor = { id: message.senderOpenId, ...(senderName === undefined ? {} : { name: senderName }) };
  const quoted = message.parentId ?? message.rootId;
  const payload = fitPayload(message.messageType, fullText);

  return {
    sourceEventId: message.messageId,
    kind: 'im.mention',
    occurredAt: message.createTime > 0 ? message.createTime : input.now,
    subject: `mention:${input.bridgeId}/${message.chatId}/${message.messageId}`,
    summary,
    actor,
    ...(payload === undefined ? {} : { payload }),
    group: {
      bridge: input.bridgeId,
      chat: message.chatId,
      ...(chatName === undefined ? {} : { chatName }),
      message: message.messageId,
      senderKind: message.senderType,
      ...(senderName === undefined ? {} : { senderName }),
      ...(quoted === undefined ? {} : { quoted }),
      text: fullText,
      ...(images.length === 0 ? {} : { images }),
    },
  };
}
