/**
 * 独立模式的模型命令：`/models` 列目录、`/model` 切换。
 *
 * 目录来自宿主 `llm` 服务（`listProviders` + `listModels`），切换走会话控制器的
 * `selectModel`。序号只在最近一次 `/models` 的聊天里有效（15 分钟），与 `dsh-im`
 * 的语义一致：序号是快照，不是稳定 id。
 *
 * 健壮性约定：
 * - provider 目录并行读取，每个都有超时；一个供应商坏了不影响其它；
 * - 宿主错误原文只进日志，飞书只看到错误码与固定建议（宿主文案可能带端点、路径）；
 * - `/model` 的参数有长度上限，超长不交给宿主。
 */

import { errorDetail } from './host-context.ts';
import type { LarkLogger } from './lark/connection.ts';
import type { StandaloneController } from './standalone-types.ts';
import type { DirectBinding } from './state/direct.ts';

/** 宿主 `llm` 服务里本模块用到的部分（结构类型）。 */
export interface ModelCatalog {
  listProviders(): readonly { id?: unknown; name?: unknown }[];
  listModels(provider: string): Promise<readonly { id?: unknown; name?: unknown }[]>;
}

interface ModelChoice {
  provider: string;
  model: string;
  label: string;
}

export interface ModelCommandHost {
  /** 宿主没有 `llm` 服务时返回 null。 */
  catalog: () => ModelCatalog | null;
  controller: () => StandaloneController | null;
  binding: () => DirectBinding | null;
  /** 当前模型与（上一轮实际用的）推理等级；可能为空。 */
  current: () => { provider: string; model: string; reasoningEffort?: string };
  /** 切换成功后回写当前选择；`reasoningEffort` 没传表示「这次没有显式等级」。 */
  onSelected: (selection: { provider: string; model: string; reasoningEffort?: string }) => void;
  reply: (text: string) => Promise<unknown>;
  logger?: LarkLogger;
  now?: () => number;
  /** 单个 provider 的目录超时。 */
  timeoutMs?: number;
}

/** 序号快照有效期：与 dsh-im 的 15 分钟一致。 */
const CHOICE_TTL_MS = 15 * 60_000;

/** 一次最多列这么多条，避免几百个模型刷屏。 */
const MAX_CHOICES = 100;

/** `/model` 参数上限：飞书文本可达 150KB，超长串不交给宿主。 */
const MAX_REF_CHARS = 200;

/** 一次目录读取的结果：可用条目 + 读取失败的供应商 id。 */
interface Snapshot {
  choices: readonly ModelChoice[];
  failures: readonly string[];
}

export class ModelCommands {
  readonly #host: ModelCommandHost;
  #choices: readonly ModelChoice[] = [];
  #listedAt = 0;
  #total: number | null = null;
  #listing: Promise<Snapshot | null> | null = null;

  constructor(host: ModelCommandHost) {
    this.#host = host;
  }

  /** `/models`：读目录、编号、标出当前项，并记住这次快照。 */
  async list(): Promise<void> {
    const snapshot = await this.#snapshot();
    if (snapshot === null) return;
    const choices = snapshot.choices;
    if (choices.length === 0) {
      await this.#host.reply('宿主没有可用的模型目录（没有已接入的模型供应商）。');
      return;
    }
    const current = this.#host.current();
    const lines = ['可用模型（回复 `/model <序号>` 切换）：', ''];
    choices.forEach((choice, index) => {
      const mark = current.model !== '' && choice.model === current.model
        && (current.provider === '' || choice.provider === current.provider)
        ? ' ✓'
        : '';
      lines.push(`${index + 1}. ${choice.provider}/${choice.model}${choice.label === choice.model ? '' : `（${choice.label}）`}${mark}`);
    });
    // 快照截断后当前模型可能不在列表里，此时不会有 ✓；提示一下避免误以为没设。
    const total = this.#total ?? choices.length;
    if (total > choices.length) {
      lines.push('', `只列了前 ${choices.length} 个，还有 ${total - choices.length} 个未列出。`);
      if (current.model !== '' && !choices.some((choice) => choice.model === current.model)) {
        lines.push(`当前模型 ${current.provider === '' ? '' : `${current.provider}/`}${current.model} 未出现在前 ${choices.length} 个里。`);
      }
    }
    if (snapshot.failures.length > 0) {
      lines.push('', `另有 ${snapshot.failures.length} 个供应商读取失败（${snapshot.failures.join('、')}），详情见插件日志。`);
    }
    await this.#host.reply(lines.join('\n'));
  }

  /** `/model`：不带参数看当前项；带参数按序号、`provider/id` 或精确 id 切换。 */
  async select(ref: string): Promise<void> {
    const target = ref.trim();
    if (target === '') {
      const current = this.#host.current();
      if (current.model === '') {
        await this.#host.reply('还不知道当前模型：先发一条消息，或用 `/models` 列目录后切换。');
        return;
      }
      const model = `${current.provider === '' ? '' : `${current.provider}/`}${current.model}`;
      const effort = current.reasoningEffort === undefined ? '' : ` · 推理等级 ${current.reasoningEffort}`;
      await this.#host.reply(`当前模型：${model}${effort}`);
      return;
    }
    if (target.length > MAX_REF_CHARS) {
      await this.#host.reply(`模型引用太长了（超过 ${MAX_REF_CHARS} 字符）：先发 \`/models\` 用序号切换。`);
      return;
    }

    const binding = this.#host.binding();
    if (binding === null) {
      await this.#host.reply('还没有会话：先发一条消息建会话，再用 `/model`。');
      return;
    }
    const controller = this.#host.controller();
    if (controller === null || typeof controller.selectModel !== 'function') {
      await this.#host.reply('宿主不支持切换模型（没有会话控制器或 selectModel）。');
      return;
    }

    const resolved = await this.#resolve(target);
    if (resolved === null) return;

    const effort = this.#host.current().reasoningEffort;
    try {
      const selected = await this.#switchTo(controller, binding.sessionId, resolved, effort);
      this.#host.onSelected(selected);
      await this.#host.reply(`已切换到 ${selected.provider}/${selected.model}。`);
      return;
    } catch (first) {
      if (effort === undefined) {
        await this.#reportFailure(first, resolved);
        return;
      }
      // 目标模型可能不接受当前推理等级（宿主直接拒绝，不做降级）。去掉强度重试
      // 一次：用户要的是切模型，不该被一个可选的等级卡死。失败原因不武断归因，
      // 只在回执里说明「已去掉原等级重试」。
      this.#host.logger?.debug?.('带推理等级切换失败，去掉后重试', `${resolved.provider}/${resolved.model}：${errorDetail(first)}`);
      try {
        const selected = await this.#switchTo(controller, binding.sessionId, resolved, undefined);
        this.#host.onSelected(selected);
        await this.#host.reply(
          `已切换到 ${selected.provider}/${selected.model}（已去掉原推理等级 ${effort}，改用目标模型的默认）。`,
        );
      } catch (second) {
        await this.#reportFailure(second, resolved);
      }
    }
  }

  /**
   * 调宿主 `selectModel`；返回归一化后的选择。
   *
   * `reasoningEffort` 取宿主回显（宿主可能归一化），没回显时沿用请求值；传
   * `undefined` 表示「这次不要显式等级」，返回里也不带。
   */
  async #switchTo(
    controller: StandaloneController,
    sessionId: string,
    target: { provider: string; model: string },
    effort: string | undefined,
  ): Promise<{ provider: string; model: string; reasoningEffort?: string }> {
    if (typeof controller.selectModel !== 'function') {
      throw Object.assign(new Error('宿主不支持切换模型'), { code: 'model/unsupported' });
    }
    const result = await controller.selectModel({
      sessionId,
      provider: target.provider,
      model: target.model,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    });
    const selected = result?.selected;
    const provider = typeof selected?.provider === 'string' && selected.provider !== '' ? selected.provider : target.provider;
    const model = typeof selected?.model === 'string' && selected.model !== '' ? selected.model : target.model;
    const effective = typeof selected?.reasoningEffort === 'string' && selected.reasoningEffort !== ''
      ? selected.reasoningEffort
      : effort;
    return { provider, model, ...(effective === undefined ? {} : { reasoningEffort: effective }) };
  }

  /** 失败回执：只给错误码与固定建议，宿主原文只进日志。 */
  async #reportFailure(error: unknown, target: { provider: string; model: string }): Promise<void> {
    const code = errorCodeOf(error);
    this.#host.logger?.warn?.('切换模型失败', `${target.provider}/${target.model}：${errorDetail(error)}`);
    await this.#host.reply(`切换失败（${code}）：请确认该模型可用，或发 \`/models\` 重新选择。`);
  }

  /** 取一次目录快照；完全读不到时回一条可读原因并返回 null。 */
  async #snapshot(): Promise<Snapshot | null> {
    if (this.#listing !== null) return this.#listing;
    const catalog = this.#host.catalog();
    if (catalog === null) {
      await this.#host.reply('宿主没有模型服务，无法列出或切换模型。');
      return null;
    }

    this.#listing = (async () => {
      let providers: string[];
      try {
        providers = catalog.listProviders().flatMap((provider) => {
          const id = typeof provider?.id === 'string' ? provider.id.trim() : '';
          return id === '' ? [] : [id];
        });
      } catch (error) {
        this.#host.logger?.warn?.('读取模型供应商目录失败', errorDetail(error));
        await this.#host.reply('读取模型目录失败：宿主没有返回可用的供应商列表。');
        return null;
      }
      if (providers.length === 0) {
        await this.#host.reply('宿主没有可用的模型目录（没有已接入的模型供应商）。');
        return null;
      }

      // 并行读：一个供应商超时/报错不拖住其它，也不会串行叠成 N×超时。
      const settled = await Promise.allSettled(providers.map(async (id) => ({
        id,
        models: await withTimeout(catalog.listModels(id), this.#host.timeoutMs ?? 8_000),
      })));

      const choices: ModelChoice[] = [];
      const failures: string[] = [];
      let total = 0;
      for (const [index, outcome] of settled.entries()) {
        const provider = providers[index]!;
        if (outcome.status === 'rejected') {
          failures.push(provider);
          this.#host.logger?.debug?.('模型目录读取失败', `${provider}：${errorDetail(outcome.reason)}`);
          continue;
        }
        for (const entry of outcome.value.models) {
          const model = typeof entry?.id === 'string' ? entry.id.trim() : '';
          if (model === '') continue;
          total += 1;
          if (choices.length >= MAX_CHOICES) continue;
          const name = typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : model;
          choices.push({ provider, model, label: name });
        }
      }

      this.#choices = choices;
      this.#listedAt = (this.#host.now ?? Date.now)();
      this.#total = total;

      if (failures.length > 0 && failures.length === providers.length) {
        await this.#host.reply(`模型目录读取失败：${failures.length} 个供应商都没有返回结果（详情见插件日志）。`);
        return null;
      }
      return { choices, failures };
    })().finally(() => {
      this.#listing = null;
    });
    return this.#listing;
  }

  /** 解析 `/model` 的参数；解析不了时自己回复并返回 null。 */
  async #resolve(target: string): Promise<{ provider: string; model: string } | null> {
    const fresh = this.#choices.length > 0
      && (this.#host.now ?? Date.now)() - this.#listedAt <= CHOICE_TTL_MS;

    if (/^\d+$/.test(target)) {
      if (!fresh) {
        await this.#host.reply('序号快照已过期或还没列过：先发 `/models`，再按序号切换。');
        return null;
      }
      const index = Number(target) - 1;
      const choice = this.#choices[index];
      if (choice === undefined) {
        await this.#host.reply(`序号超出范围：这次只列了 ${this.#choices.length} 个，先发 \`/models\` 看列表。`);
        return null;
      }
      return { provider: choice.provider, model: choice.model };
    }

    const providers = new Set(this.#choices.map((choice) => choice.provider));
    const slash = target.indexOf('/');
    // 模型 id 本身可能含 `/`：只有首段确实是已知供应商时才当 `provider/id` 拆。
    if (slash > 0 && slash < target.length - 1 && fresh && providers.has(target.slice(0, slash))) {
      return { provider: target.slice(0, slash), model: target.slice(slash + 1) };
    }
    if (fresh) {
      const hits = this.#choices.filter((choice) => choice.model === target);
      if (hits.length === 1) return { provider: hits[0]!.provider, model: hits[0]!.model };
      if (hits.length > 1) {
        await this.#host.reply('这个模型 ID 在多个供应商下都有：请写成 `provider/模型ID`，或用 `/models` 里的序号。');
        return null;
      }
    }
    // 显式写 `provider/id`（供应商不在快照里也允许）：交给宿主校验。
    if (slash > 0 && slash < target.length - 1) {
      return { provider: target.slice(0, slash), model: target.slice(slash + 1) };
    }
    await this.#host.reply('找不到这个模型：先发 `/models` 看列表，或写成 `provider/模型ID`。');
    return null;
  }
}

function errorCodeOf(error: unknown): string {
  if (error !== null && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code !== '') return code;
    if (typeof code === 'number') return String(code);
  }
  // 没有 code 时不能回显 message：宿主文案可能带端点、路径或配置细节。
  return 'unknown';
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`超过 ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
