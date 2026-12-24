/**
 * `Delivery.group` 的飞书实现约束。
 *
 * 群会话的回复是**一次性结果**：文本/Markdown + 图片；交互卡、流式修订、替代旧卡与
 * detail 都不进群。校验、正文清理、发送顺序与回执都在这里，bridge 只做分派。
 */

import { cardFits, renderDeliveryCard } from './cards.ts';
import type { Card } from './cards.ts';
import { errorText, failure, renderFallbackText } from './bridge-text.ts';
import { PLACEHOLDER, STRAY_ANCHOR, safeAlt } from './inline-delivery.ts';
import type { LarkLogger } from './lark/connection.ts';
import { extensionOf } from './media.ts';
import { inlineMentionReason } from './mention-guard.ts';
import type { OutboundChannel } from './outbound.ts';
import type { Delivery, DeliveryImage, Receipt } from './protocol.ts';
import type { KnownGroupsStore } from './state/known-groups.ts';

/** 带 group 的交付里不允许出现的字段；返回给核心的失败回执说明原因。 */
export function groupDeliveryProblem(delivery: Delivery): string | undefined {
  if (delivery.interaction !== undefined) return '群交付不支持交互卡片';
  if (delivery.stream !== undefined) return '群交付不支持流式修订';
  if (delivery.supersedes !== undefined) return '群交付不支持替代旧卡';
  if (delivery.detail !== undefined && delivery.detail !== '') return '群交付不支持 detail';
  return undefined;
}

/**
 * 群回复不做图文内嵌：核心如果仍带锚点，正文里用替代文字占位，图片统一先发。
 * 其他残留锚点也换成说明，绝不把 `{{dsh-image:N}}` 原样发进群。
 */
export function groupDeliveryBody(delivery: Delivery): string {
  let body = delivery.body;
  for (const image of delivery.images ?? []) {
    const placeholder = image.placeholder;
    if (placeholder === undefined || placeholder === '') continue;
    const alt = safeAlt(image.alt ?? image.name) || '图片';
    body = body.split(placeholder).join(alt);
  }
  // 与单聊的 `replaceAnchors` 一致：规范锚点换成说明，形状不规范的残余锚点也要换掉，
  // 任何情况下都不能把裸 `{{dsh-image:N}}` 发进群。
  return body.replace(PLACEHOLDER, '（图片）').replace(STRAY_ANCHOR, '（图片）');
}

/** 群回复的图片全部按独立图片消息发送，不受内嵌锚点影响。 */
export function groupDeliveryImages(delivery: Delivery): readonly DeliveryImage[] {
  return delivery.images ?? [];
}

export interface GroupReplyDeps {
  outbound: OutboundChannel;
  knownGroups: KnownGroupsStore;
  logger: LarkLogger;
}

/**
 * 发群回复：只发已知群、不回退私聊；图片先发，文本后发，只有第一条引用原 @。
 * 回执失败不重试其它路由，由核心按自己的规则转告主人。
 */
export async function deliverGroupReply(delivery: Delivery, deps: GroupReplyDeps): Promise<Receipt> {
  const { outbound, knownGroups, logger } = deps;
  const deliveryId = delivery.id;
  const group = delivery.group;
  if (group === undefined || group.chat === '') return failure(deliveryId, 'other', '群交付缺少目标群');
  const problem = groupDeliveryProblem(delivery);
  if (problem !== undefined) return failure(deliveryId, 'other', problem);
  if (delivery.inReplyTo !== undefined) {
    logger.debug?.('群交付同时带 inReplyTo，已按 group 路由', deliveryId);
  }

  let known = false;
  try {
    known = await knownGroups.has(group.chat);
  } catch (error) {
    return failure(deliveryId, 'other', `校验已知群失败：${errorText(error)}`);
  }
  if (!known) {
    return failure(deliveryId, 'other', '目标群不在已知群列表：只允许回复收到过 @ 的群');
  }

  const body = groupDeliveryBody(delivery);
  // 群里的 `<at>` 会真的点名，能绕过「@ 必须是群成员」的校验；工具路径同样拒绝。
  const mentionProblem = inlineMentionReason(body) ?? inlineMentionReason(delivery.title);
  if (mentionProblem !== undefined) return failure(deliveryId, 'other', `群回复正文${mentionProblem}`);
  const images = groupDeliveryImages(delivery).map((image) => ({
    bytes: Buffer.from(image.data, 'base64'),
    fileName: image.name ?? `图片.${extensionOf(image.mediaType)}`,
  }));
  const hasText = body.trim() !== '' || delivery.title.trim() !== '';
  if (!hasText && images.length === 0) return failure(deliveryId, 'other', '群交付没有可发送的内容');

  const shown: Delivery = {
    ...delivery,
    body,
    refs: undefined,
    detail: undefined,
    interaction: undefined,
    stream: undefined,
    supersedes: undefined,
    completes: undefined,
  };
  const card = renderDeliveryCard(shown, { interactive: false });
  const useCard = hasText && cardFits(card);
  const fallbackText = [delivery.title.trim(), renderFallbackText(shown)].filter((part) => part !== '').join('\n\n');

  let receipt: Awaited<ReturnType<OutboundChannel['deliver']>>;
  try {
    receipt = await outbound.deliver({
      deliveryId,
      chatId: group.chat,
      text: useCard || !hasText ? '' : fallbackText,
      ...(useCard ? { card: card as Card } : {}),
      ...(images.length === 0 ? {} : { images, mediaFirst: true }),
      ...(group.replyTo === undefined || group.replyTo === '' ? {} : { replyTo: group.replyTo }),
      ...(delivery.expiresAt === undefined ? {} : { expiresAt: delivery.expiresAt }),
    });
  } catch (error) {
    return failure(deliveryId, 'other', errorText(error));
  }

  if (receipt.errorCode !== undefined) {
    return {
      deliveryId,
      status: 'failed',
      ...(receipt.messageIds[0] === undefined ? {} : { bridgeMessageId: receipt.messageIds[0] }),
      ...(receipt.messageIds.length === 0 ? {} : { bridgeMessageIds: receipt.messageIds }),
      messagesSent: receipt.messagesSent,
      errorCode: receipt.errorCode,
      ...(receipt.error === undefined ? {} : { error: receipt.error }),
    };
  }
  if (receipt.messageIds.length === 0) return failure(deliveryId, 'other', '群交付没有实际发送任何消息');
  const messageId = receipt.messageIds[0];
  return {
    deliveryId,
    status: 'sent',
    ...(messageId === undefined ? {} : { bridgeMessageId: messageId }),
    ...(receipt.messageIds.length === 0 ? {} : { bridgeMessageIds: receipt.messageIds }),
    messagesSent: receipt.messagesSent,
  };
}
