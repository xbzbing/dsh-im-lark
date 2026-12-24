/**
 * `Delivery.group` 的飞书实现约束。
 *
 * 群会话的回复是**一次性结果**：文本/Markdown + 图片；交互卡、流式修订、替代旧卡与
 * detail 都不进群。校验、正文清理、发送顺序与回执都在这里，bridge 只做分派。
 */

import { cardFits, renderDeliveryCard } from './cards.ts';
import type { Card } from './cards.ts';
import { errorText, failedReceipt, failure, renderFallbackText } from './bridge-text.ts';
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
  /**
   * 按平台消息 id 反查它属于哪个群。飞书的回复接口只有 `message_id`、没有 `chat_id`
   * （`POST /im/v1/messages/:message_id/reply`），消息落到哪个会话完全由被回复消息决定，
   * 所以「发到已知群」的边界必须在引用目标上也校验一次。查不到（过期/未记录）返回 undefined。
   */
  lookupRoute?(platformMessageId: string): Promise<{ chatId: string } | undefined>;
}

/**
 * 发群回复：只发已知群、不回退私聊；图片先发，文本后发，只有第一条引用原 @。
 * 回执失败不重试其它路由，由核心按自己的规则转告主人。
 */
export async function deliverGroupReply(delivery: Delivery, deps: GroupReplyDeps): Promise<Receipt> {
  const { outbound, knownGroups, logger, lookupRoute } = deps;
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

  // 引用目标决定消息真正落到哪个会话，必须与 group.chat 一致；查不到就放行（状态过期不能拒发）。
  const replyTo = group.replyTo;
  if (replyTo !== undefined && replyTo !== '' && lookupRoute !== undefined) {
    let route: { chatId: string } | undefined;
    try {
      route = await lookupRoute(replyTo);
    } catch (error) {
      logger.warn?.('校验引用消息所属群失败', errorText(error));
      route = undefined;
    }
    if (route !== undefined && route.chatId !== group.chat) {
      return failure(deliveryId, 'other', '引用消息不在目标群：只允许引用该群里的消息');
    }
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

  const errorCode = receipt.errorCode;
  if (errorCode !== undefined) return failedReceipt(deliveryId, { ...receipt, errorCode });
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
