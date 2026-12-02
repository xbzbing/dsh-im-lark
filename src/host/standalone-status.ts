/**
 * 独立模式的展示文案：`/status` 的正文与回复末尾的状态行。
 *
 * 抽出来是因为这些纯函数与「会话编排」无关，且都被单测直接覆盖；放在
 * `standalone.ts` 里会把那个文件推过 500 行的仓库上限。
 */

export interface TraceRecord {
  model: string;
  /** 模型所属供应商；空串表示未知。 */
  provider: string;
  durationMs: number;
  at: number;
}

/** `provider/model`，provider 未知时只给 model。 */
export function modelLabel(provider: string, model: string): string {
  return provider === '' ? model : `${provider}/${model}`;
}

/** 回复末尾的状态行：耗时必有，模型有才显示。 */
export function statusLine(trace: TraceRecord): string {
  const parts = [`耗时 ${formatDuration(trace.durationMs)}`];
  if (trace.model !== '') parts.unshift(`模型 ${modelLabel(trace.provider, trace.model)}`);
  return `_${parts.join(' · ')}_`;
}

export function formatDuration(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))} 秒`;
  const minutes = Math.floor(ms / 60_000);
  return `${minutes} 分 ${Math.round((ms % 60_000) / 1000)} 秒`;
}

export interface StatusTextInput {
  /** 绑定会话的展示名；`null` 表示还没有会话。 */
  sessionLabel: string | null;
  running: boolean;
  /** `queue` 显示「排队」，`steer` 显示「插话」。 */
  busyMode: 'queue' | 'steer';
  controllerReady: boolean;
  model: string;
  provider: string;
}

/** `/status` 的正文。 */
export function statusTextOf(input: StatusTextInput): string {
  const model = input.model === '' ? '未知（还没收到回答）' : modelLabel(input.provider, input.model);
  return [
    '独立模式',
    '',
    `会话：${input.sessionLabel ?? '还没有（发一条消息就会建）'}`,
    `运行中：${input.running ? '是' : '否'}`,
    `回合提交：${input.busyMode === 'queue' ? '排队' : '插话'}（\`/queue\` 固定排队）`,
    `控制器：${input.controllerReady ? '就绪' : '不可用'}`,
    `模型：${model}`,
  ].join('\n');
}
