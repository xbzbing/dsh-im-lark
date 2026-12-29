# ADR-0014：面板自实现控件，仅以开发依赖声明 React 与 ReactDOM

- 状态：已接受
- 日期：2026-12-29

## 背景

DSH 插件规范不允许客户端插件 require `@deepseek-ai/dsh-client-ui-primitives` 或其他
Harness Client 包：这些包随宿主变化，抛错会让整个 slot 空白。插件需要沿用宿主的
主题 token、locale 与 slots，自己在插件内实现控件及其交互行为。

面板已经通过宿主的模块表使用 `react`；自实现 Modal 与菜单浮层后还需要
`react-dom` 的 `createPortal`。宿主模块表提供 `react` 与 `react-dom`，构建时必须保持
external，否则会把第二份 React/ReactDOM 打进 `lib/client.js`。仓库也要求新增依赖时
先更新 `scripts/verify-package.mjs` 的白名单并记录理由。

## 决策

- 面板控件全部在插件内实现；不加载任何 `@deepseek-ai/dsh-client-*` 包。
  `dsh.client.inject` 里的官方包名只用于声明激活顺序，保留。
- `react` 与 `react-dom` 由宿主模块表提供，构建时保持 external；`react-dom` 只用于
  `createPortal`，把 Modal 与下拉菜单挂到 `document.body`，避免槽位容器的包含块与
  滚动链影响 fixed 定位。
- 仅在 `devDependencies` 声明开发所需的三项，版本钉死、与当前宿主一致：
  `react@19.3.1`、`react-dom@19.3.1`、`@types/react-dom@19.3.0`。它们不进入运行时
  依赖，也不随 npm 包分发（`files` 不含 `node_modules`）。
- 三项加入 `scripts/verify-package.mjs` 的 `DEV_ALLOWLIST`；运行时依赖白名单不变，
  仍只有 `@larksuiteoapi/node-sdk`。
- 控件样式使用宿主主题 token，类名统一 `lark-` 前缀；locale 与 slot 注册不变。

## 后果

- 运行时仍不新增依赖；安装包体积不变，浏览器只从宿主模块表取 React 与 ReactDOM。
- 开发安装会多出 React/ReactDOM 及其类型包，供类型检查与构建使用；升级宿主
  React 版本时需要同步这三项，并随 DSH 兼容范围一起验证。
- 浏览器验证仍需在真实宿主页面确认槽位、主题与弹窗行为；本地单测覆盖纯逻辑与
  依赖约束，不替代真机视觉检查。
- 若宿主模块表将来不再提供 `react-dom`，必须修改本 ADR 并改用不依赖 portal 的
  实现，不能重新 require Harness Client 包。

## 备选

- **继续 optionalRequire 宿主 primitives**：违反官方插件规范，宿主组件变化会导致
  slot 空白，未采用。
- **把 react/react-dom 打进客户端产物**：会得到第二份 React/ReactDOM，和宿主实例
  不一致，未采用。
- **用本地 `declare module 'react-dom'` 代替开发依赖**：省掉三个 devDependencies，
  但隐藏类型来源，也不符合宿主文档对插件声明官方包的建议，未采用。
- **不 portal、继续在组件树内 fixed 定位**：在设置页会被 `.options` 滚动链影响，
  在插件管理页会被 `.page` 的 `container-type: size` 限制覆盖范围与坐标，未采用。
