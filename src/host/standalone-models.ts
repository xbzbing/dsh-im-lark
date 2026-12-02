/**
 * 独立模式的模型命令：`/models` 列目录、`/model` 切换。
 *
 * 目录来自宿主 `llm` 服务（`listProviders` + `listModels`），切换走会话控制器的
 * `selectModel`。序号只在最近一次 `/models` 的聊天里有效（15 分钟），与 `dsh-im`
 * 的语义一致：序号是快照，不是稳定 id。
 */

import type { LarkLogger } from './lark/connection.ts';
import type { StandaloneController } from './standalone-types.ts';
import type { DirectBinding } from './state/direct.ts';

/** 宿主 `llm` 服务里本模块用到的部分（结构类型）。 */
export interface ModelCatalog {
  listProviders(): readonly { id?: unknown; name?: unknown }[];
  listModels(provider: string): Promise<readonly { id?: unknown; name?: unknown }[]>;
}

export interface ModelChoice {
  provider: string;
  model: string;
  label: string;
}

export interface ModelCommandHost {
  /** 宿主没有 `llm` 服务时返回 null。 */
  catalog: () => ModelCatalog | null;
  controller: () => StandaloneController | null;
  binding: () => DirectBinding | null;
  /** 当前模型（可能为空：还没见过回答，也没切换过）。 */
  current: () => { provider: string; model: string };
  /** 切换成功后回写当前模型。 */
  onSelected: (provider: string, model: string) => void;
  reply: (text: string) => Promise<unknown>;
  logger?: LarkLogger;
  now?: () => number;
  timeoutMs?: number;
}

/** 序号快照有效期：与 dsh-im 的 15 分钟一致。 */
const CHOICE_TTL_MS = 15 * 60_000;

/** 一次最多列这么多条，避免几百个模型刷屏。 */
const MAX_CHOICES = 100;

export class ModelCommands {
  readonly #host: ModelCommandHost;
  #choices: readonly ModelChoice[] = [];
  #listedAt = 0;
  #total: number | null = null;
  #listing: Promise<readonly ModelChoice[]> | null = null;

  constructor(host: ModelCommandHost) {
    this.#host = host;
  }

  /** `/models`：读目录、编号、标出当前项，并记住这次快照。 */
  async list(): Promise<void> {
    const choices = await this.#snapshot();
    if (choices === null) return;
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
    const total = this.#total ?? choices.length;
    if (total > choices.length) lines.push('', `只列了前 ${choices.length} 个，还有 ${total - choices.length} 个未列出。`);
    await this.#host.reply(lines.join('\n'));
  }

  /** `/model`：不带参数看当前项，带参数按序号、`provider/id` 或精确 id 切换。 */
  async select(ref: string): Promise<void> {
    const target = ref.trim();
    if (target === '') {
      const current = this.#host.current();
      await this.#host.reply(current.model === ''
        ? '还不知道当前模型：先发一条消息，或用 `/models` 列目录后切换。'
        : `当前模型：${current.provider === '' ? '' : `${current.provider}/`}${current.model}`);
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

    try {
      const result = await controller.selectModel({
        sessionId: binding.sessionId,
        provider: resolved.provider,
        model: resolved.model,
      });
      const selected = result?.selected;
      const provider = typeof selected?.provider === 'string' && selected.provider !== '' ? selected.provider : resolved.provider;
      const model = typeof selected?.model === 'string' && selected.model !== '' ? selected.model : resolved.model;
      this.#host.onSelected(provider, model);
      await this.#host.reply(`已切换到 ${provider}/${model}。`);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      this.#host.logger?.warn?.('切换模型失败', text);
      await this.#host.reply(`切换失败：${text}`);
    }
  }

  /** 取一次目录快照；失败时回一条可读原因并返回 null。 */
  async #snapshot(): Promise<readonly ModelChoice[] | null> {
    if (this.#listing !== null) return this.#listing;
    const catalog = this.#host.catalog();
    if (catalog === null) {
      await this.#host.reply('宿主没有模型服务，无法列出或切换模型。');
      return null;
    }
    this.#listing = (async () => {
      const choices: ModelChoice[] = [];
      let total = 0;
      const failures: string[] = [];
      for (const provider of catalog.listProviders()) {
        const id = typeof provider?.id === 'string' ? provider.id : '';
        if (id === '') continue;
        try {
          const models = await withTimeout(catalog.listModels(id), this.#host.timeoutMs ?? 10_000);
          for (const entry of models) {
            const model = typeof entry?.id === 'string' ? entry.id : '';
            if (model === '') continue;
            total += 1;
            if (choices.length >= MAX_CHOICES) continue;
            const name = typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : model;
            choices.push({ provider: id, model, label: name });
          }
        } catch (error) {
          failures.push(`${id}（${error instanceof Error ? error.message : String(error)}）`);
        }
      }
      this.#choices = choices;
      this.#listedAt = (this.#host.now ?? Date.now)();
      this.#total = total;
      if (failures.length > 0) this.#host.logger?.debug?.('部分模型目录读取失败', failures.join('；'));
      return choices;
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

    const slash = target.indexOf('/');
    if (slash > 0 && slash < target.length - 1) {
      return { provider: target.slice(0, slash), model: target.slice(slash + 1) };
    }

    if (!fresh) {
      await this.#host.reply('找不到这个模型：先发 `/models` 看列表，或写成 `provider/模型ID`。');
      return null;
    }
    const hits = this.#choices.filter((choice) => choice.model === target);
    if (hits.length === 1) return { provider: hits[0]!.provider, model: hits[0]!.model };
    if (hits.length > 1) {
      await this.#host.reply('这个模型 ID 在多个供应商下都有：请写成 `provider/模型ID`，或用 `/models` 里的序号。');
      return null;
    }
    await this.#host.reply('找不到这个模型：先发 `/models` 看列表，或写成 `provider/模型ID`。');
    return null;
  }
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
