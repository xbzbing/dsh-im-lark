/**
 * 正文里手写 `<at>` 的统一防护。
 *
 * 飞书卡片 markdown 与文本消息都会把 `<at id=ou_xxx></at>` 渲染成真正的 @，包括
 * `<at id=all></at>`。这不是「显示一颗 @ 字符」，而是**真的点名**：工具路径只接受
 * `mentions` 里经成员校验的 open_id，手写标签会绕过那层校验，所以一律拒绝。
 *
 * 群回复（`Delivery.group`）同样把核心给的正文放进卡片 markdown，所以走同一套判定。
 * 代码块与行内代码不算——讲解 `@` 语法时常这样写示例。
 */

/** 代码块 / 行内代码：讲解 `@` 语法时常用，里面的 `<at>` 只是示例。 */
const CODE_SPANS = [/```[\s\S]*?```/g, /~~~[\s\S]*?~~~/g, /`[^`\n]*`/g] as const;

/** 命中手写标签时给出可读原因；没有问题返回 undefined。 */
export function inlineMentionReason(value: string): string | undefined {
  const prose = CODE_SPANS.reduce((text, span) => text.replace(span, ' '), value);
  if (!/<\s*at\b/i.test(prose)) return undefined;
  return '里不要写 <at> 标签：@ 成员请用 mentions，手写标签会绕过成员校验；只是讲解语法的话请放进反引号或改写。';
}

/** 工具路径用：命中就抛，由调用方转成工具错误。 */
export function assertNoInlineMentions(value: string, where: string): void {
  const reason = inlineMentionReason(value);
  if (reason !== undefined) throw new Error(`${where}${reason}`);
}
