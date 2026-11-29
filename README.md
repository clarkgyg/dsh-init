# dsh-init

给 DeepSeek Harness（DSH）用的 `/init`。它分析当前仓库，在仓库根目录生成或改进 `AGENTS.md` —— DSH 每次会话启动时自动加载的那份指令文件。作用对应 Claude Code 的 `/init` 生成 `CLAUDE.md`（Claude Code 现在自己也会读 `AGENTS.md`）。

命令本身不写指令文件。它先扫描工作区、渲染一份调研 brief，再用 `agent.followup()` 交给正在运行的 agent，由模型用自己的工具读仓库、写文件。这样命令才靠得住：内容来自清单文件、CI 和测试配置，而不是猜。

## 用法

```
/init                    # 没有 AGENTS.md 就生成；已有则评审
/init --preview          # 只在回复里出草稿或评审结果，不落盘
/init --apply            # 已有 AGENTS.md 时定点改进，只做必要的 edit
/init 测试怎么跑          # 附加关注点：把注意力压到某一块上
```

| 模式 | 触发条件 | agent 做什么 |
| --- | --- | --- |
| create | 根目录没有 `AGENTS.md` | 扫描、写入 `AGENTS.md`，报告路径、章节、行数与字符数 |
| improve | `AGENTS.md` 已存在 | 读取它并与仓库现状比对，最多列出 10 条按影响排序的建议（含证据和建议替换文本），最后一行固定写 `Highest impact: <最该改的那一条>`，**绝不覆盖** |
| improve `--apply` | `AGENTS.md` 已存在 | 只把有把握的修正用定点 `edit` 写进去，保留首行 |
| `--preview` | 任意情况 | 在回复中给出草稿或评审结果，不写任何文件 |

没有 `AGENTS.md` 时给 `--apply` 等同 `create`（照样新建，不会报错）。

仓库根目录是「从会话工作目录向上最多回溯 32 层、最近的含 `.git` 的目录」；一路找不到 `.git` 就以工作目录为根。所以在子目录里也能跑 `/init`。

`--preview` 与 `--apply` 同时给是自相矛盾的（一个要求不碰任何文件，一个要求改文件），此时**以 `--preview` 为准**，`--apply` 被丢弃：brief、写入范围和状态行都会落到同一次只读运行上。

## 会话里看到的是什么

`/init` 会在会话里出现一条普通的 user 消息——那就是 brief 本身。命令层不直接跟模型说话，`followup()` 投出去的这段文字既是触发，也是指令；DSH 没有单独的展示层，会话里看到什么，模型就收到什么。

因此这段文字的每一句都占上下文，而且会留在历史里，之后每一轮都在计费。为此：

- 它只写「做什么、以什么为准、写到什么程度」，不复述仓库内容；
- 中文版 1.5–1.6 KB / 51–54 行（≈830–890 tokens），英文版 3.0–3.1 KB / 55–58 行（≈740–780 tokens），实测覆盖无构建配置的静态站点和有 CI 的小仓库；
- 中文一个字差不多一个 token，所以按 token 算比英文略贵；想要最省就设 `briefLanguage: en`。

## 扫描范围

- 指令文件：`AGENTS.md`、`AGENTS.local.md`、`CLAUDE.md`、`CLAUDE.local.md`、`.cursorrules`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`，以及 `.cursor/rules`、`.claude/rules`、`.windsurf/rules`、`.devin/rules`、`.agents`、`.dsh`。
- 构建、测试、lint 与容器配置，55 个常见文件名（`package.json`、`pnpm-workspace.yaml`、`tsconfig.json`、`Makefile`、`pyproject.toml`、`Cargo.toml`、`go.mod`、vitest/jest/playwright 配置、eslint/prettier/biome/ruff、`.editorconfig`、`Dockerfile` 等）。
- CI：`.github/workflows`、`.gitlab-ci.yml`、`azure-pipelines.yml`、`Jenkinsfile`、`.circleci/config.yml` 等。
- 有数量上限的顶层目录列表。

其它工具指令文件里仍然有效的内容会被并入 `AGENTS.md`；那些源文件本身不做改动。

## 内容契约

生成的文件以这一行开头，逐字不变：

```
This file provides guidance to DeepSeek Harness (dsh) when working with code in this repository.
```

四个标题是 brief 与产出之间的契约：`## Commands`（含单条测试怎么跑）、`## Architecture`（模块地图而非文件清单）、`## Conventions`（由配置强制或代码中占主导）、`## Pitfalls`。

长度 200 行 / 8,000 字符（硬上限 12,000）：更长的文件会被注入每一次会话、稀释遵守度。只留「打开两个文件也学不到」的东西——禁通用建议、文件树、依赖清单、徽章和大段代码。

「写不写盘」是 brief 里的措辞，不是运行时锁。评审与 `--preview` 明令不许改动任何文件，只有 `--apply` 放开到目标文件；但模型手里有全套工具，若它不听话，DSH 这一侧没有拦截。要硬约束需要工具策略或审批拦截器。

生成的文件一般应该提交进仓库——它存在的意义就是让每个会话、每个人拿到同一份指令；只给自己用、不想进版本库的话，就把它加进 `.gitignore`（本仓库自己就是这么做的）。

## 配置

选项写在 `cordis.patch.yml` 的 `config` 下：

```yaml
- insert:
    - id: dsh-init
      name: '@clarkgyg/dsh-init'
      config:
        briefLanguage: en
        maxSuggestions: 8
```

DSH 对 `config` 是**整体替换**、不深合并——只写一个键，其余会回落到默认值。写在 profile 层的那份 patch 里要重启应用才生效；写在 home 层（`D:\dsh-data\cordis.patch.yml`）是热重载。

| 键 | 默认值 | 含义 |
| --- | --- | --- |
| `openingLine` | `This file provides guidance to DeepSeek Harness (dsh) when working with code in this repository.` | 生成文件的首行 |
| `targetFileName` | `AGENTS.md` | 写在仓库根目录的指令文件名 |
| `maxLines` | `200` | 告诉 agent 的软性行数预算 |
| `maxChars` | `8000` | 告诉 agent 的软性字符预算 |
| `hardMaxChars` | `12000` | 告诉 agent 的硬上限 |
| `maxSuggestions` | `10` | 评审模式下的建议条数上限 |
| `briefLanguage` | `zh` | brief 本身的语言：`zh`（默认，会话里更好读）或 `en` |

`briefLanguage` 改的是发给模型的这段指令的措辞，不是生成文件的语言。生成文件用仓库现有文档的语言；`## Commands`、`## Architecture` 这类章节名、路径和命令始终是英文。

## 安装

host-only bundle：`index.js` 注册命令，`brief.js` 负责扫描，`cordis.patch.yml` 插入插件。没有依赖树，也不需要构建步骤。

装这个公开仓库（拷贝式安装：profile 里是实体文件，本地源码删了也不影响；仓库若改成私有，装的一方需要有访问权限）：

```
plugin_manager action=install_bundle target=github:clarkgyg/dsh-init
```

装好后在插件列表里显示为 `@clarkgyg/dsh-init`，命令是 `/init`。

或者在本机改代码时直接装目录：

```
plugin_manager action=install_bundle target=<本目录的绝对路径>
```

装目录是 `link:` 形式（指向本目录），所以改代码不用重装；相应地，目录被移动或删除，已安装的插件就会失效。装目录时改完代码要**重启应用**才真正换新——宿主按 URL 缓存 ESM 模块，`set_plugin` 的 disable/enable 只重建 fiber、不重新求值模块。装过一次之后再装会返回 `already-installed`，属正常。

宿主需要能从命令驱动对话（`agent.followup`）；遇到不支持的宿主，`/init` 会直接回一条说明，而不是静默失败。

## 开发

- `npm test`（等价 `node test/smoke.mjs`）：假 ctx + 假 agent，11 组场景覆盖两种语言、四种模式、`--preview` 压过 `--apply`、宿主没有 `followup` 时的降级、根目录回溯与选项清洗。
- `node test/make-fixture.mjs <目录>`：造一份一次性夹具仓库，用来手工跑端到端 `/init`。
- `node .scratch/measure.mjs`（本地脚本、未入库）：打印各模式的字符数、行数与估算 tokens；目标仓库路径写死在脚本开头，换机器要先改。

## 与 Claude Code `/init` 的差异

- 写 `AGENTS.md`，不写 `CLAUDE.md`：目标文件名由 `targetFileName` 决定（默认 `AGENTS.md`），`CLAUDE.md` / `CLAUDE.local.md` 只是扫描与迁移的对象，不会被当成输出目标。
- 没有 `CLAUDE_CODE_NEW_INIT` 那套产物流程：不创建 `CLAUDE.local.md`、`.claude/rules`、skill 或 hook，唯一产物是那份指令文件。
- 「已存在就不覆盖」是默认行为，要改必须显式 `--apply`；Claude Code 没有这个开关，只能自己动手或走 NEW_INIT 提案。
- `--preview` 是 DSH 多出来的试运行：草稿或评审结果写在回复里，不碰磁盘。
