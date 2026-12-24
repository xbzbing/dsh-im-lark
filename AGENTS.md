# AGENTS.md

给在本仓库里干活的 agent 看的硬规则。与 `docs/design/方案设计.md` 冲突时，以设计文档为准并同步改这里。

## 这是什么

飞书 / Lark 会话与云文档工具插件：`my-superagent/v1` 的 IM 桥实现方，也是能自己跑会话的独立客户端；向 Web / IM 会话中的 agent 提供主人私聊发送与已授权飞书云文档操作。宿主是 DeepSeek Harness（Cordis 插件）。文档与权限边界见 [ADR-0012](docs/adr/0012-模型工具与文档能力.md) / [ADR-0013](docs/adr/0013-按应用权限注册模型工具.md)。

## 不能做的事

1. **`apply()` 不得返回普通对象**（Cordis 会当成 effect，报 `Invalid effect`）。可以是 `async`，但先登记 `ctx.effect` 清理，再 `await` 异步初始化；启动失败只记日志，不把插件带崩。
2. **不引新依赖**。唯一允许的运行时依赖是 `@larksuiteoapi/node-sdk`（`scripts/verify-package.mjs` 会拦）。要加依赖先改白名单并在 ADR 里写理由。
3. **不依赖 `dsh-my-superagent` 的包与类型**（devDependency 也不行）。桥接协议用本仓库 `src/host/protocol.ts` 的最小结构类型描述；一致性契约在 `test/unit/bridge.test.ts` 里本地自测。
4. **不在日志、错误信息里出现 App Secret 或完整 App ID**；日志与错误信息只允许 App ID 尾号六位。面板可以显示完整 App ID（App ID 不是密钥），但 App Secret 永不出现在任何地方。
5. **不整篇重写别人的文件**。改动用定向编辑；`tsc` 报错先看错误码，不要靠猜。
6. **不把 SDK 类型泄漏到 `lark/` 之外**。`@larksuiteoapi/node-sdk` 只在 `src/host/lark/sdk.ts` 里出现，其余文件面向 `lark/api.ts`、`lark/connection.ts` 的端口。
7. **不提交 `docs/local/`、`docs/review/`、`lib/`、`node_modules/`**。
8. **不写没验证过的平台事实**。飞书行为要么有官方链接（记进 `docs/protocol/`），要么标「未验证」并写清怎么验证。
9. **公共文案不裸用 `docx`**。主视觉、介绍与能力说明使用「飞书云文档」/「Feishu / Lark cloud documents」或「新版在线文档」；`docx` 仅用于必要的 API、scope、URL 术语，并注明它是飞书新版在线文档的 API 类型标识，不是 Word `.docx` 文件。本插件不提供 Word 文件导入导出。

## 文件规模

单个源文件超过约 500 行就该拆。当前分层就是按这个切的：

- `lark/`（`types` `errors` `envelope` `api` `connection` `sdk` `stream`）：平台适配，只认飞书概念（`envelope` 是响应解包：兼容剥壳/未剥两种形状、字符串错误码归一、缺 `data` 直接报错、信封套信封报层数不对；`stream` 是消息资源与文档素材共用的流式下载读取/超时）
- `lark/` 的扩展端口：`docs.ts`（云文档读写）、`app-info.ts`（应用权限读取）、`slash-commands.ts`（应用级 `/` 指令面板的 OpenAPI）
- `slash-panel.ts` / `panel-runner.ts`：`/` 面板的清单与同步编排（模式化清单、删重建、限速、单飞）
- `bot-identity.ts` / `routing.ts`：机器人 open_id 的按应用登记、核心/独立两种模式的路由接线
- `inbound.ts` / `inbound-pipeline.ts` / `inbound-media.ts`：事件解析、入站编排（去重 / 媒体 / 认领）、附件落盘
- `mention-source.ts` / `mention-intake.ts` / `mention-directory.ts`：群 @ 信号（字段构造、按群串行的队列与图片预算、发送者与群名解析）
- `mention-guard.ts`：正文里手写 `<at>` 的统一判定（群发工具与群回复共用）
- `outbound.ts`：消息出去，纯转换 + 限速
- `cards.ts`：卡片 JSON 构造与 PATCH 节流（题干/选项的文字形态在 `question-text.ts`）
- `bridge.ts`：`my-superagent/v1` 的 provider / handle 实现（降级文本与回执错误辅助在 `bridge-text.ts`）
- `group-delivery.ts`：`Delivery.group` 的群回复约束与发送（已知群校验、一次性结果、先图后文、首条引用）
- `media.ts`：媒体类型 → 文件后缀与图片格式嗅探，入站、出站与文档图片共用
- `agent-tools.ts` / `agent-tool-chat.ts` / `agent-tool-recall.ts` / `agent-tool-doc-image.ts` / `agent-tool-helpers.ts` / `agent-tool-sync.ts` / `permissions.ts`：模型工具定义（群与群成员工具在 chat，撤回工具在 recall，文档图片下载在 doc-image，参数/schema 小工具在 helpers，避免循环 import）、按应用 scope 注册与重注册
- `docs.ts` / `doc-images.ts` / `state/docs.ts`：文档 URL 解析与块操作、内嵌图片下载编排、可删除文档的登记表
- `state/sent.ts`：已发消息登记表（撤回边界；出站链路每发一条登记一条，撤回前先查表）
- `state/known-groups.ts` / `state/inbound-routes.ts`：群 @ 的已知群与入站回复路由（按应用分文件、有界、带 TTL；文件名用 App ID 短哈希，完整 ID 不进路径）
- `local-file.ts`：本机文件读取，先按大小/类型拦一道
- `inline-images.ts` / `markdown.ts`：正文里的本地图片上传并原位换成 `image_key`；围栏与行内单元判定（`outbound.ts` 的分条共用）
- `inline-delivery.ts`：核心交付的图片锚点（`DeliveryImage.placeholder`）换成 `image_key`；按内容哈希缓存、替代文字清洗、失败与装不下时的说明文字降级
- `standalone.ts`：独立会话与命令分发（解析在 `standalone-command.ts`，`/sessions` 编排在 `standalone-sessions.ts`，`/send` 与 `/queue` 编排在 `standalone-send.ts`，`/switch` 编排在 `standalone-switch.ts`，`/models` 与 `/model` 在 `standalone-models.ts`，状态文案在 `standalone-status.ts`，公共类型在 `standalone-types.ts`）
- `session-list.ts` / `session-watch.ts`：`/sessions` 的列表与序号、`/send` 等一轮回答
- `reactions.ts` / `done-align.ts`：表情反馈的取值与「哪条消息答完了」的对齐
- `workspaces.ts`：宿主工作区解析（独立模式默认工作区、入站附件落点、`workingDirectory` 服务的会话当前目录）
- `panel-*.ts`：面板 RPC 与 React（权限卡片在 `panel-permissions.ts`）

新增能力先想清楚落在哪一层，别往 `index.ts` 里堆。

## 协议要点（容易踩）

- 草稿的 `messageId` 是**去重键**，`platformMessageId` 才是 `replyTo` 里要逐字匹配的那个。
- 核心的 `Delivery.recipient` 是草稿的 `sender`（飞书是 open_id），`inReplyTo` 是草稿的
  `messageId`；桥负责翻译成 `chat_id` 与平台 `message_id`，不要直接透传。
- `Receipt.bridgeMessageId` 是平台消息 id；切段发送时 `bridgeMessageIds` 要给全，`messagesSent` 用于配额核算。
- `Delivery.id` 是幂等键：同 id 重投不得重复发消息。
- `stream` 的 revision 只能递增；`supersedes` 必须让旧卡片失效。
- 错误码只能是 `window-closed | rate-limited | auth-expired | too-long | other`。
- 审批类交互在 IM 侧一律回 `not-allowed`。

## 平台要点（容易踩）

- 事件处理 3 秒内必须返回；重活入队后再做。
- 去重按 `message_id`，不是 `event_id`。
- 群消息只有 @机器人 才会推送（`im:message.group_at_msg`）。
- 文本体 ≤ 150 KB、卡片 ≤ 30 KB；超长先切段，别等平台报 230025。
- 发消息 5 QPS（按用户 / 按群），走内置限速，429 用 `retryDelayMs` 退避。
- 卡片 PATCH 只在 `interactive` 类型、14 天内、单卡 5 QPS 有效，且要 `config.update_multi: true`。
- 撤回走 `DELETE /im/v1/messages/:message_id`：只能撤回机器人自己发的消息，时限由企业管理员配置（默认 24 小时，超时报 230009）；撤回只动 `state/sent.ts` 登记表里的消息，登记表是唯一边界（与 `documents.json` 同思路）。
- 群成员：旧接口 `GET /im/v1/chats/:chat_id/members` **不返回机器人**；要区分用户与机器人用 `GET /im/v1/chats/:chat_id/members/list`，它按 `users[]` / `bots[]` 分桶，机器人条目带 `app_id`（2026-12-10 实测）。**`is_in_chat` 只判定调用者自己是否在群**（签名只有 `chat_id`），判不了任意 `open_id`；验证某人是否在群只能翻 `members/list`，扫不完就报「无法确认」，别把展示分页上限当事实。`@` 在 text 用 `<at user_id="ou_xxx">名字</at>`、在卡片 markdown 用 `<at id=ou_xxx></at>`，两者都已真机验证能渲染；卡片消息的 `mentions` 元数据为空，接口无法判定，只能看渲染。被 @ 的机器人是否响应取决于对方应用（是否订阅 `include_bot`、是否忽略机器人发送者），不保证。
- 没有官方「正在输入」接口 → 用表情兜底：收到打 `Get`；回答真正送达后才在原消息追加 `DONE`（入队不算完成，提醒作答在结算成功时当场打，没答完不打），失败静默；同一消息的 `DONE` 在栈层去重。核心模式只认核心的 `Delivery.completes`（`owner-message-completion`），**不按 intent/refs/标题猜**——猜会误打也会漏打；旧核心不发就不打。
- 长连接不广播：多实例只有一个收到事件，不要设计成集群消费。
- 模型工具只用应用身份，按应用可用 scope 注册（读取权限失败时全量兜底）；私聊发送类只发主人。群发单独成工具，**只允许发到主人也在的群**：发送前现查成员，机器人不在群、主人不在群、`mentions` 里有非成员都拒绝；`mentions` 只收 `ou_` 开头的群成员 open_id，不接收 `all`；正文里禁止裸写 `<at>`（会绕过成员校验，代码块与行内代码里的示例放行），标题也一并挡（防呆——标题走 plain_text，不会渲染成 @）。准入结论分「确认在群 / 确认不在群 / 无法确认」，`无法确认`不得当成`不在群`。已有文档须对应用授权，创建后尽力分享给主人、失败只警告；知识库中的文档链接只解析到新版在线文档正文，不做空间/节点管理。修改只替换文本块，删除只认 `documents.json` 登记的本插件自建文档，不靠标题或模型自述判断归属。

## 验证阶梯

改完必须能过：

```bash
npm run typecheck && npm test && npm run build && npm run verify
```

涉及真实平台行为（卡片渲染、上传、频控、撤回窗口）的改动，在 `docs/review/` 留一份测试记录（该目录不入库），写清应用、租户、时间、实际现象。没有真机验证的能力不要写进 README 的「能力」小节。

门禁自包含：不依赖私有核心，公开 CI 跑的就是全量。

## 发布

- 发布只走 `.github/workflows/release.yml`（main 上 `package.json` 变更触发），不手工打 tag、不本地 `npm publish`（首次 bootstrap 见 ADR-0007）
- 版本三处同步：`package.json`、`package-lock.json`、`src/shared/version.ts`；正式版正文写 `docs/releases/v<版本>.md`，预发布不写文件（正文由 workflow 生成）
- 预发布发 npm 频道标签（`stage` / `rc`），`latest` 只给正式版
- 发布正文是中英双语，格式见 `.github/RELEASE_TEMPLATE.md`
- README 也是中英双语：`README.md`（中文）与 `README.en.md`（英文）必须同步改；两边的 hero 图分别引用 `assets/hero.zh.png` / `assets/hero.en.png`（可编辑源文件是同名 `.svg`，改图后重新导出 PNG）

## 提交

- Conventional Commits，标题用中文，例如 `feat(inbound): 解析引用与 @ 提及`
- 一个模块一个提交，构建产物与源码分开
- 只本地提交，不 push
