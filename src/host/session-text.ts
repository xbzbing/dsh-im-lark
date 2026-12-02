/**
 * 宿主 `session/event` 的取字段小工具。
 *
 * 独立会话与 `/send` 观察者都要从事件里取 assistant 文本，放在这里避免两边各写一份；
 * 只做形状收窄，不认识的结构一律按「没有」处理。
 */

export function asRecord(value: unknown): Record<string, any> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : null;
}

/** 从 `assistant/message` 的 content 块里取文字。 */
export function textFromAssistantMessage(message: unknown): string {
  const content = asRecord(message)?.content;
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    const item = asRecord(block);
    if (item !== null && item.type === 'text' && typeof item.text === 'string') text += item.text;
  }
  return text;
}

/**
 * 从 `assistant/message` 的 `source` 里取模型 id。
 *
 * 新建会话不会产生 `model/selection` 事件，但每条回答的 source 都带着实际用的
 * provider/model；状态行与 `/trace` 靠它显示模型，取不到就返回空串。
 */
export function modelFromAssistantMessage(message: unknown): { provider: string; model: string } | null {
  const source = asRecord(asRecord(message)?.source);
  if (source === null || source.kind !== 'model') return null;
  const provider = typeof source.provider === 'string' ? source.provider.trim() : '';
  const model = typeof source.model === 'string' ? source.model.trim() : '';
  return model === '' ? null : { provider, model };
}
