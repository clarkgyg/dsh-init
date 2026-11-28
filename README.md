# dsh-init

给 DeepSeek Harness（DSH）用的 `/init`。它会为仓库生成 DSH 每次会话启动时自动加载的指令文件 —— 仓库根目录的 `AGENTS.md`，作用与 Claude Code 的 `/init` 生成 `CLAUDE.md` 相同。

命令本身不写任何指令文件。它先扫描工作区、渲染一份精确的调研 brief，再用 `agent.followup()` 交给正在运行的 agent，由模型用自己的工具读仓库、写文件。这样调研才靠得住：命令来自清单文件、CI 和测试配置，而不是猜。

## 用法

```
/init                    # 没有 AGENTS.md 就生成；已有则评审
/init --preview          # 只在回复里出草稿，不落盘
/init --apply            # 已有 AGENTS.md 时定点改进，只做必要的 edit
/init 发布流程            # 附加关注点，例如 /init 重点讲测试怎么跑
```

| 模式 | 触发条件 | agent 做什么 |
| --- | --- | --- |
| create | 根目录没有 `AGENTS.md` | 扫描、写入 `AGENTS.md`，报告路径、章节、行数与字符数 |
| improve | `AGENTS.md` 已存在 | 读取它并与仓库现状比对，最多列出 10 条按影响排序的建议（含证据和建议替换文本），**绝不覆盖** |
| improve `--apply` | `AGENTS.md` 已存在 | 只把有把握的修正用定点 `edit` 写进去，保留首行 |
| `--preview` | 任意情况 | 在回复中给出草稿或评审结果，不写任何文件 |

仓库根目录是「从会话工作目录向上回溯、最近的含 `.git` 的目录」，所以在子目录里也能跑 `/init`。

## 扫描范围

- 指令文件：`AGENTS.md`、`AGENTS.local.md`、`CLAUDE.md`、`CLAUDE.local.md`、`.cursorrules`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`，以及 `.cursor/rules`、`.claude/rules`、`.windsurf/rules`、`.devin/rules`、`.agents`、`.dsh`。
- 构建、测试、lint 与容器配置，约 55 个常见文件名（`package.json`、`pnpm-workspace.yaml`、`tsconfig.json`、`Makefile`、`pyproject.toml`、`Cargo.toml`、`go.mod`、vitest/jest/playwright 配置、eslint/prettier/biome/ruff、`.editorconfig`、`Dockerfile` 等）。
- CI：`.github/workflows`、`.gitlab-ci.yml`、`azure-pipelines.yml`、`Jenkinsfile`、`.circleci/config.yml` 等。
- 有数量上限的顶层目录列表。

其它工具指令文件里仍然有效的内容会被并入 `AGENTS.md`；那些源文件本身不做改动。

## 内容契约

生成的文件以这一行开头

```
This file provides guidance to DeepSeek Harness (dsh) when working with code in this repository.
```

长度限制 200 行 / 8,000 字符（硬上限 12,000），因为更长的文件会被注入每一次会话、稀释遵守度。brief 要求包含 `## Commands`（含单条测试怎么跑）、`## Architecture`（模块地图而非文件清单）、`## Conventions`（由配置强制或代码中占主导）、`## Pitfalls`，并禁止通用建议和大段代码块。

## 配置

选项写在 `cordis.patch.yml` 的 `config` 下。DSH 对 `config` 是**整体替换**，所以改动时要把所有字段重述一遍。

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

这是个 host-only bundle：`index.js` 注册命令，`brief.js` 负责扫描，`cordis.patch.yml` 插入插件。没有依赖树，也不需要构建步骤。

```
plugin_manager action=install_bundle target=<本目录的绝对路径>
```

## 与 Claude Code `/init` 的差异

- 写 `AGENTS.md`（DSH 优先生效）而不是 `CLAUDE.md`；`CLAUDE.md` 仍是兜底候选，只读不写。
- 没有 `CLAUDE_CODE_NEW_INIT` 那套产物流程：不创建 `CLAUDE.local.md`、`.claude/rules`、skill 或 hook。生成的指令文件是唯一的产物。
- `/init --preview` 与 `/init --apply` 是 DSH 额外提供的：一次试运行，一次需要显式开启的原地改进。
