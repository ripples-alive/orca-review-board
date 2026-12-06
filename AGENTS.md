# 仓库维护

- 表达只保留影响判断或行动的信息。以当前需求划定范围，复用现有结构，做满足需求的最小完整改动。
- 按改动影响选择验证。运行 `npm test`，SDK 已缓存时可用 `npm run test:offline`。类型检查用 `npx tsc --noEmit -p .`，本地缺少声明时先运行 `orca plugin types .`。涉及插件清单或宿主集成时运行 `orca plugin validate . --json` 和 `orca plugin check . --json`。测试范围与环境见 [测试文档](scripts/TESTING.md)。
- 优先复用测试。新增测试应捕获具体错误或验证行为契约。
- 项目技能统一用 `npx skills` 安装、查询、检查更新、升级和移除。完整技能目录、必要的 Agent 入口和工具生成的 `skills-lock.json` 一起提交。
- 只有需要保留源码、测试和现有文档难以解释的长期工程理由时，才按 [工程笔记技能](.agents/skills/write-notes-like-deepseek/SKILL.md) 记录。已有记录就更新原处。
