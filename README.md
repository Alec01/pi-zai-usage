# pi-zai-usage

[![npm version](https://img.shields.io/npm/v/@alecliu/pi-zai-usage.svg?color=blue)](https://www.npmjs.com/package/@alecliu/pi-zai-usage)
[![npm downloads](https://img.shields.io/npm/dt/@alecliu/pi-zai-usage.svg?color=green)](https://www.npmjs.com/package/@alecliu/pi-zai-usage)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![pi-package](https://img.shields.io/badge/pi-package-00b57a)](https://pi.dev/packages)

> Forked from [Feng-H/pi-zai-usage](https://github.com/Feng-H/pi-zai-usage) — maintained by Alec.

**[English](#what-it-is) | [简体中文](#中文说明)**

> A [pi](https://pi.dev) extension that shows your **real server-side quota** for Zhipu GLM / Z.ai Coding Plans on pi's footer status line.

## What it is

Displays Zhipu/Z.ai Coding Plan quotas directly in pi's footer — accurate across devices, with reset countdown. No more switching to a web page to check "how much am I down to".

```
~/proj (main) • session
↑1k ↓227 R50k CH92.3% $0.123 70.5%/200K (auto)        glm-5.1
⚡ TPS: 25.0 tok/s 5h 28% · wk 4% · web 0%
                  └──── badge
```

- Badge segments, each colored green/yellow/red by its own usage, joined by a dim `·`; segments the plan doesn't report are omitted:
    - `5h 28%` — 5-hour rolling token window (`TOKENS_LIMIT` unit=3)
    - `wk 4%` — weekly quota (`TOKENS_LIMIT` unit=6; some plans / international site only)
    - `web 0%` — tools/search, monthly (`TIME_LIMIT` unit=5)
- Lives on the footer's extension status line, shared with other extensions' statuses (above: pi-token-speed's `⚡ TPS`)
- Server-side only: if the API is unreachable the badge is omitted — there is deliberately no local-session estimate, since a per-machine token count can't match the server's rolling window
- `/usage` toggles a detail popup: plan tier / 5h tokens / weekly quota / tool quotas / reset times

## Data source

Zhipu/Z.ai actually exposes a quota endpoint (per cc-switch's coding_plan implementation):

```
GET {base}/api/monitor/usage/quota/limit
Authorization: Bearer <api_key>
```

Response `data.limits[]` (unit semantics from the z.ai frontend source):

| type           | unit | meaning                                                |
| -------------- | ---- | ------------------------------------------------------ |
| `TOKENS_LIMIT` | 3    | 5-hour rolling token window (badge `5h`)            |
| `TOKENS_LIMIT` | 6    | weekly quota (badge `wk`; some plans / intl site only)  |
| `TIME_LIMIT`   | 5    | tools/search, monthly (badge `web`; details in `/usage`)|

`base` is auto-selected per provider (`zai-coding-cn` / containing `bigmodel` → `open.bigmodel.cn`, else `api.z.ai`).

## Install

Install via **npm** (recommended):

```bash
pi install npm:@alecliu/pi-zai-usage
```

Or install directly from **GitHub**:

```bash
pi install git:github.com/Alec01/pi-zai-usage
```

## Environment variables (optional)

| Variable           | Default              | Meaning                                    |
| ------------------ | -------------------- | ------------------------------------------ |
| `PI_USAGE_BASE`    | auto per provider    | quota endpoint host                        |

## Rendering notes

pi's native footer stays as it is (two lines: `cwd (branch) • session`, then stats + model). The badge is published with `ctx.ui.setStatus("zai-usage", …)`, so it appears on the footer's **extension status line** — the line below the stats line that pi fills with every extension's status, sorted by key. With pi-token-speed installed the row reads `⚡ TPS: 25.0 tok/s 5h 28% · wk 4% · web 0%`; without it, just `5h 28% · wk 4% · web 0%`. Each badge segment is colored independently, so a yellow `wk 75%` can sit next to a green `5h 12%`.

The text is re-published only after each quota refresh (after `message_end` and on a 60 s poll, at most one request per 30 s — even while the API keeps failing), so nothing touches the session on every frame. On narrow terminals pi truncates the row with `...`. Headless runs (`pi -p`, subagents) fetch and draw nothing.

> Why not `setFooter()`? Earlier versions took the footer over to inline the badge into the stats line, which replaced pi's own layout and pushed other extensions' statuses onto a separate line. `setStatus` keeps the native footer and puts every badge on one shared row.

---

## 中文说明

> pi coding agent 扩展：在 footer 状态行显示智谱 GLM / Z.ai Coding Plan 的**真实服务端配额**。

### 这是什么

把智谱/Z.ai Coding Plan 的服务端配额，直接显示在 pi 的底部状态行（footer）里，跨设备准确、带重置倒计时。不再需要切到网页查「我还剩多少额度」。

```
~/proj (main) • session
↑1k ↓227 R50k CH92.3% $0.123 70.5%/200K (auto)        glm-5.1
⚡ TPS: 25.0 tok/s 5h 28% · wk 4% · web 0%
                  └──── 徽标
```

- 徽标分段显示，各段按自身用量绿/黄/红着色，用暗色 `·` 连接；套餐没有的段不显示：
    - `5h 28%` — 5 小时滚动 token 窗口（`TOKENS_LIMIT` unit=3）
    - `wk 4%` — 周配额（`TOKENS_LIMIT` unit=6；部分套餐 / 仅国际站）
    - `web 0%` — 工具/搜索额度，按月（`TIME_LIMIT` unit=5）
- 徽标位于 footer 的扩展状态行，与其他扩展的状态同行（上例为 pi-token-speed 的 `⚡ TPS`）
- 只用服务端数据：API 不可达时不显示徽标——刻意不做本地会话估算，因为单机 token 计数对不上服务端的滚动窗口
- `/usage` 命令弹出配额明细：套餐档位 / 5h token / 周配额 / 工具额度 / 重置时间，再次执行关闭

### 数据源

智谱/Z.ai 其实开放了配额查询接口（参考 cc-switch 的 coding_plan 实现）：

```
GET {base}/api/monitor/usage/quota/limit
Authorization: Bearer <api_key>
```

响应 `data.limits[]`（unit 含义来自 z.ai 前端源码）：

| type           | unit | 含义                                       |
| -------------- | ---- | ------------------------------------------ |
| `TOKENS_LIMIT` | 3    | 5 小时滚动 token 窗口（徽标 `5h`）         |
| `TOKENS_LIMIT` | 6    | 周配额（徽标 `wk`；部分套餐/国际站才有）       |
| `TIME_LIMIT`   | 5    | 工具/搜索类，月度（徽标 `web`；`/usage` 有详情）|

`base` 按 provider 自动选择（`zai-coding-cn`/含 `bigmodel` → `open.bigmodel.cn`，否则 `api.z.ai`）。

### 安装方式

通过 **npm 官方镜像** 安装（推荐）：

```bash
pi install npm:@alecliu/pi-zai-usage
```

或者直接从 **GitHub** 安装：

```bash
pi install git:github.com/Alec01/pi-zai-usage
```

- npm 官方包页面：[https://www.npmjs.com/package/@alecliu/pi-zai-usage](https://www.npmjs.com/package/@alecliu/pi-zai-usage)

### 环境变量（可选）

| 变量               | 默认                              | 说明                                       |
| ------------------ | --------------------------------- | ------------------------------------------ |
| `PI_USAGE_BASE`    | 按 provider 自动                  | 配额端点 host                              |

### 渲染说明

不接管 pi 原生 footer（两行：`cwd (分支) • 会话名` / stats + 模型）。徽标通过 `ctx.ui.setStatus("zai-usage", …)` 发布，显示在 footer 的**扩展状态行**——stats 行下方那一行，pi 会把所有扩展的状态按 key 排序后拼在同一行。装了 pi-token-speed 时这一行是 `⚡ TPS: 25.0 tok/s 5h 28% · wk 4% · web 0%`；没装时只有 `5h 28% · wk 4% · web 0%`。徽标各段独立着色，黄色的 `wk 75%` 可以和绿色的 `5h 12%` 并排显示。

徽标文本只在每次配额刷新后重新发布（`message_end` 之后与 60 秒轮询，至多每 30 秒一次请求——API 持续失败时也一样），不会每帧扫描会话。无头运行（`pi -p`、subagent）时既不请求也不绘制。窄终端下由 pi 用 `...` 截断该行。

> 为什么不再用 `setFooter()`？旧版本为了把徽标内联进 stats 行而接管了整个 footer，这会替换 pi 自己的布局，并把其他扩展的状态挤到单独一行。`setStatus` 保留原生 footer，让所有徽标共享同一行。

## Development

No build step. The tests run on Node's built-in runner and need Node ≥ 22.18 (native TypeScript stripping):

```bash
npm test
```

`tests/zai-usage.test.ts` drives the extension the way pi does: a fake `pi` that records event handlers, and a fake ctx that — like pi's — throws on any access once the session has been shut down.

### 开发

无需构建。测试使用 Node 内置 runner，需要 Node ≥ 22.18（原生 TypeScript 去类型）：

```bash
npm test
```

`tests/zai-usage.test.ts` 以 pi 的方式驱动扩展：一个记录事件处理器的假 `pi`，以及一个与 pi 一样、在会话关闭后任何访问都会抛错的假 ctx。

## License

MIT
