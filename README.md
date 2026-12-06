# Orca 对话审查看板（Review Board for Orca）

在 Orca 的右侧栏和状态栏中维护一个持久化的「待我审查」队列，区分 Agent 已回复、你已读过，以及你已经验收。

本仓库基于 [ahang008/orca-review-board](https://github.com/ahang008/orca-review-board)，保留原作者的 MIT 许可。当前维护版本为 **0.1.2**，自动归档已关闭标签和被回收的后台子任务，并将同步提示收起到顶栏。

## 实际工作方式

| 状态 | 进入条件 | 如何离开 |
| --- | --- | --- |
| 进行中 | Agent 正在运行，或已知子任务还在运行 | 回复完成后进入待审 |
| 待我审查 | 需要你验收，或处于 blocked / waiting | 回复后继续运行，或手动确认完成 |
| 已完成 | 你确认完成、关闭会话标签，或由上游审查并回收子任务 | 新回复或手动移回待审 |

打开原会话不会清除待审状态。「确认完成」只修改看板记录，不结束 Agent 进程、不合并代码，也不验证任务质量。

### 多 Agent 与人工提问

看板结合会话、工作区、编排收件箱和 worker/run 信息识别父子关系。仅在运行时证据支持时，把子任务回复交由上游处理；提示词中出现 `orchestration send`、`run:` 或 worker 提示语本身，不再足以将人工提问归档。归属证据不足的会话保留人工待审。

Orca 当前接口并不总能提供每轮提问的可靠来源。父子关系和 worker/task ID 能证明会话身份，不能单独证明本轮由 Agent 发起。因此，无法核实来源的子任务也可能留在待审列表；已经记录的人工提问不会因后来的上游状态报告而自动消失，需要你明确确认完成。

子任务结束后，主控有 45 秒的收尾等待窗口。若仍未检测到新的助手回复，卡片会显示 **「待确认收尾」**，明确提示可能尚无最终总结。插件不负责唤醒主控或再次派发审查任务。

### 待审记录保留

Orca 确认已关闭的标签和被回收的后台子任务会自动归档。切换当前工作区时，其他工作区内仍开着的会话继续显示。暂时失联且无法确认关闭的待审会话，会保留为 **「会话暂不可用」** 卡片，显示最后已知的标题、工作区和时间。恢复会话后继续正常跟踪，也可以手动「归档记录」。未处理的记录不会因七天未见而自动删除。七天清理只用于已经完成、且不再出现的记录。Orca 若仍报告会话有位置，单纯隐藏窗口或休眠可能继续保留卡片。

首次启用默认把已有的静默会话归入已完成，避免把历史对话全部列入待审。需要补验收历史对话时，应在首次刷新前关闭该选项。这个设置只作用于首次建立看板，之后新发现的会话不会再因为超过十分钟而自动归档。

### 查看与回复

- 卡片预览为清理 Markdown 后的前 140 字符，不调用模型生成摘要。
- 「看全文」展示最近记录中的最后一条助手正文，最多 4,000 字符；更长内容请返回原会话。
- 原生 Chat 支持侧栏快捷回复，终端型 Agent 需要回原终端输入。
- Bot 与终端使用宿主支持的目标标识跳转。普通 Chat 在确认工作区后，仅尝试唯一、完整的原生标签标题；重名、标题截断或无法确定目标时，提示手动选择。侧栏行混合了状态、标题和回复预览，不能可靠识别目标，因此不再自动点击这些行。
- `Cmd+Option+R`（Windows/Linux 为 `Ctrl+Alt+R`）或状态栏按钮可打开、收起看板。

## 安装

要求 **Orca >= 1.4.248**，且本机 Orca CLI 可用。Orca 会直接加载 TypeScript/TSX，无需为插件运行执行 `npm install` 或手工编译。

在 Orca 中发送：

> 帮我安装并启用 Orca 插件 `ripples-alive/orca-review-board`

或者在终端执行：

```bash
orca plugin install ripples-alive/orca-review-board
```

检查 Orca 显示的 **Full access / trusted-worker** 执行权限与能力清单，再使用它实际给出的 `--approve <指纹>` 确认命令。也可在 Settings → Plugins → Install from GitHub 中输入本仓库名称。

安装身份是 `ripples-alive.review-board`。如果已经装了原版 `ahang008.review-board`，请只启用其中一份，避免重复面板和提醒。两者的插件存储相互独立；安装本分支不会自动搬迁原版的验收记录。

升级：

```bash
orca plugin update ripples-alive.review-board
```

需要固定版本时，安装命令支持 `--ref <完整 commit SHA>`。固定 commit 的 Git 安装不会随普通 update 跟随新版本。同访问级别的后续更新可能沿用之前的批准，更新前仍应查看变更。

## 权限与隐私

本插件是 **trusted-worker（Full access）**，后台在本机 Node.js 进程运行，具有运行 Orca 的操作系统用户所拥有的访问权限。下面的六项 capabilities 控制通过 Orca host API 的调用，**不构成文件系统、网络或子进程沙箱**：

| 能力 | 用途 |
| --- | --- |
| `storage:own` | 保存插件自己的审查状态与会话身份快照 |
| `settings:own` | 读取插件设置 |
| `agent:read` | 监听 Agent 状态事件 |
| `workspace:read` | 读取工作区信息 |
| `workspace:write` | 用户点击后切换工作区 |
| `notifications:show` | 发送可选的插件桌面通知 |

后台还会调用本机 Orca CLI 读取全部工作区的会话和编排信息，按需读取会话正文；你点击时，它会调用 CLI 发送快捷回复或定位界面。当前运行时代码没有独立的遥测服务、第三方上传接口或远程脚本下载逻辑。快捷回复仍由原来的 Agent 与模型服务处理，后续联网和工具操作遵循它们已有的配置。

插件存储包含会话 ID、状态、时间、最后已知的标题/工作区等身份信息，以及用于检测变化的 prompt/reply hash；不复制完整 prompt、回复正文或回复预览。hash 用于检测变化，不代表加密或匿名化。

**工作区筛选和「隐藏的工作区」仅影响展示与插件通知，不是数据访问隔离。** 后台仍需读取全局会话和编排关系。

## 通知与刷新

插件的桌面通知默认关闭。开启后，它只发送自己的新待审提醒，**不会关闭、合并或代替 Orca 原生通知**。原生子 Agent 通知需要在 Orca 的编排与通知设置中另行处理。

状态和工作区事件经过 400ms 防抖后刷新。后台轮询作为兜底：有任务运行时默认间隔 30 秒，可设为 15–300 秒；空闲时至少间隔 120 秒。每轮结束后才安排下一轮，避免慢调用叠加轮询。

编排接口的分页和完整性由适配器检查。编排信息不完整时，可通过顶栏警告图标展开详情。会话同步失败仍在面板中直接显示。归属判断仍可能缺少完整历史，因此它是辅助验收入口，不应代替项目的正式任务记录。

## 设置

| 设置 | 默认值 | 含义 |
| --- | --- | --- |
| 默认工作区范围 | 全部 | 改变初始显示范围 |
| 显示已完成模块 | 关闭 | 显示仍可枚举到的已完成会话，可移回待审 |
| 显示助手最后回复摘要 | 开启 | 显示文本预览和展开按钮 |
| 进入待审查时桌面提醒 | 关闭 | 只控制插件自己的提醒 |
| 首次启用时将历史静默对话归为已完成 | 开启 | 只在首次建立看板时生效 |
| 隐藏的工作区名称 | 空 | 按名称隐藏卡片和插件通知，不限制读取 |
| 后台刷新间隔 | 30 秒 | 运行中兜底刷新，空闲时自动降低频率 |

## 测试与开发

无需运行 Orca 或安装本插件，即可使用官方 Orca 测试 SDK 执行状态、CLI 适配器、worker 和面板测试：

```bash
npm test
```

测试脚本首次下载固定提交的官方 SDK，校验 SHA-256 后缓存到忽略的 `.orca/sdk/`。这只是开发测试步骤，不是插件运行时下载行为。缓存准备好后可离线运行：

```bash
npm run test:offline
```

测试依赖 Node 20.6 或更新版本，没有 npm 安装依赖。SDK 来源、固定方式与测试范围见 [scripts/TESTING.md](./scripts/TESTING.md)。

在实际 Orca 开发环境中，另外运行宿主校验与界面检查：

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

自动测试使用官方 mock host，不能替代真实桌面的标签定位、平台兼容性与通知验证。

## English

Review Board adds a persistent **Needs Review** queue to Orca. Reading a conversation does not accept it; explicit completion does. This fork archives confirmed closed tabs, retains unresolved conversations when closure cannot be verified, requires runtime evidence for delegated ownership, avoids ambiguous title-based navigation, and labels a missing final summary instead of presenting it as confirmed completion.

Install `ripples-alive/orca-review-board` with Orca 1.4.248+. This is a **full-access trusted-worker**, not an OS-sandboxed plugin. Its own notifications are optional and do not suppress Orca's native notifications. Workspace hiding is a display filter, not a data-access restriction. See the privacy and testing sections above for the exact scope.

## License

[MIT](./LICENSE). Original implementation by AHang; fixes maintained in this fork.
