# 肥鱼手记开发约定

先读 [README.md](README.md) 和 [SPEC.md](SPEC.md)，再看对应实现与测试。目标是让助手记住具体经历，不把对话改写成用户档案。

## 接口与边界

- 包名、安装标识和面板路径使用 `feiyu-notes`。保留服务名 `feiyuMemory` 和工具名 `feiyu_recall`。
- 面向 DSH ≥ 0.2.2-rc.1，使用 `systemPrompt.context()` 注册 `feiyu:memory`，`order: 20000`，`interpolate: false`。安装配置 `includePersona: false`，人设与记忆分开。
- 零运行时依赖、零构建步骤。不要直接导入 DSH 内部包，不加安装期脚本。`peerDependencies` 只声明 `@deepseek-ai/cordis`；`schemastery` 需要容许解析失败。
- 客户端是手写模块，不用 JSX、ESM import 或额外依赖。沿用 `require('react')`、现有插槽标识和主题变量。
- 改配置时同时核对 `src/core/config.mjs`、`cordis.patch.yml` 和宿主消费点。安装值和省略配置时的默认值不一定相同。

## 数据不能丢，聊天不能被阻塞

- 只由新真人消息触发后台任务。保留「别记」整轮隔离、静默轮跳过、队列快照和任务去重。后台调用移出前台事件栈，并带 `sessionId` 和独立 `purpose`。
- 日记以 `diary/*.jsonl` 为准，所有更改经过档案层。保留合并、删除记录、ID 避让、原文与摘要的一致性。`日记.md` 只用于阅读，不覆盖用户的 `手记.md` 和 `persona.md`。
- 记忆不可用时允许聊天继续；用户主动执行删除等操作时要明确报告写入错误。日志和测试产物不得含真实对话、密钥或私人档案。
- 保留注入预算与身份说明边界。称呼要区分说话人、被叫的人和第三方；不要从一次招呼推断用户画像。

## 验证与权限

使用 `node --test`，针对改动运行对应测试。配置和宿主验证见 [本地开发与验证](docs/本地开发与验证.md)。测试用虚构数据和临时目录。未经明确授权不要访问真实档案、调用在线模型、启用插件、部署、提交或推送。改动档案格式前先确认兼容与备份方案。
