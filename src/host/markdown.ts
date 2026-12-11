/**
 * 一段 Markdown 里「哪些行是围栏」「哪些片段不能切开」的公共判定。
 *
 * 分条（`outbound.ts`）与正文图片内联（`inline-images.ts`）都要认这些：
 * 前者切段时要补围栏、别把行内图片/链接切成两半；后者要在围栏内跳过图片语法。
 * 两边规则必须同一份，否则同一个正文在「切不切」和「换不换图」上会判得不一致。
 */

/** 围栏标记（反引号或波浪号，3 个以上）；不是围栏行就 null。缩进按 CommonMark 的 0–3 个空格。 */
export function fenceOf(line: string): string | null {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  return match === null ? null : match[1]!;
}

/**
 * 行内不可分割单元：图片与链接。切开它们不会丢字符，但会变成字面文本——
 * 卡片里就是一张不显示的图和一段 `img_v3_…` 残字。
 */
const INLINE_UNIT = /!?\[[^\]\n]*\]\([^)\n]*\)/g;

/**
 * 把切点从行内单元内部挪开。
 *
 * 优先往前退到单元起点；退得太远（单元跨过了窗口一半以上）就往后挪到单元末尾，
 * 宁可这一段超一点，也不产出坏语法。`minCut` 是调用方允许的最小切点。
 */
export function avoidInlineUnit(text: string, cut: number, minCut: number): number {
  const pattern = new RegExp(INLINE_UNIT.source, 'g');
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const start = match.index;
    const end = start + match[0].length;
    if (cut <= start || cut >= end) continue;
    return start >= minCut ? start : end;
  }
  return cut;
}
