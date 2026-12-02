/**
 * 机器人自己的 open_id：@ 提及要靠它区分「@机器人」与「@别人」。
 *
 * 身份是按应用查的：换应用后旧 open_id 必须作废，晚到的自检结果也不能覆盖新应用
 * 的结论（`remember` 校验 appId）。抽成小类是因为 `index.ts` 的装配代码已经接近
 * 仓库的 500 行上限，而这段状态机与装配无关。
 */

import type { LarkLogger } from './lark/connection.ts';
import type { LarkCredentials } from './lark/types.ts';
import { probeCredentials } from './state/credentials.ts';

export class BotIdentity {
  #openId: string | undefined;
  #appId: string | undefined;

  /** 开始为新应用连接：应用变了才清空，同一应用重连保留上次查到的身份。 */
  setApp(appId: string): void {
    if (this.#appId === appId) return;
    this.#appId = appId;
    this.#openId = undefined;
  }

  /** 当前应用的机器人 open_id；还没查到或应用刚换时为 undefined。 */
  get(): string | undefined {
    return this.#openId;
  }

  /** 自检结果（或探测回调）回来时登记；appId 不是当前应用就丢弃。 */
  remember(appId: string, openId: string): void {
    if (this.#appId !== appId || openId === '') return;
    this.#openId = openId;
  }

  /** 查一次身份；失败只降级不报错（@ 提及退化为「不区分」）。 */
  async learn(app: LarkCredentials, logger?: LarkLogger): Promise<void> {
    try {
      const check = await probeCredentials({ app });
      if (check.ok && check.botOpenId !== undefined) this.remember(app.appId, check.botOpenId);
    } catch (error) {
      logger?.debug?.('读取机器人身份失败', error instanceof Error ? error.message : String(error));
    }
  }
}
