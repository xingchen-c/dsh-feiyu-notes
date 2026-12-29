# 维护工具

从项目根目录运行。下面用 `./sample-archive` 表示一份单独准备的虚构档案，并非随项目提供的目录。省略路径可能会读到本机的真实档案。

## 预览与导出

```sh
node tools/preview-memory.mjs ./sample-archive --query "那台收音机后来修好了吗？"
node tools/render-diary.mjs ./sample-archive ./日记.md
```

第一条把记忆片段打印到终端，不调用模型。它只模拟一次本地检索与渲染，不读取运行中会话的状态或用户配置。第二条根据档案生成阅读版日记，会覆盖指定的输出文件。两种输出都可能包含隐私。

## 检查项目

- `node tools/check-patch-yaml.mjs`：校验安装配置。需要本地 `js-yaml`，准备方式见[开发文档](../docs/本地开发与验证.md)。
- `node tools/doctor.mjs --quick`：检查文件、语法、配置、文档和 Git 追踪范围，跳过完整测试。它还会检查默认档案目录；如需隔离，先把 `DSH_HOME` 指向空的临时目录。去掉 `--quick` 可同时跑测试。
- `privacy-patterns.mjs` 是检查器使用的文件匹配规则，不是命令行入口。

## 修正旧日记的相对时间词

```sh
node tools/fix-time-words.mjs ./sample-archive
```

默认只预览。确实需要写回时，先停止使用这份档案的实例、另存完整备份、核对预览，再在命令末尾加 `--write`。不要对正在使用的档案运行写入操作。
