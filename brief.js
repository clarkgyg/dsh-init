/**
 * brief.js — repository scan and instruction-brief rendering for the `/init`
 * command.
 *
 * This module is pure: it reads the file system but never writes, and it never
 * talks to the host runtime. `buildBrief()` turns a working directory into the
 * exact model-facing prompt that tells a DSH agent which files exist, what to
 * investigate, and what shape the generated `AGENTS.md` must take.
 *
 * Design notes:
 * - The scan is bounded (depth-1 listings, capped entry counts) so `/init` stays
 *   cheap on large monorepos; the agent does the deep reading with its own tools.
 * - Nothing here imports `@deepseek-ai/*`, so the bundle loads without a
 *   dependency tree and cannot drift from the host release.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** Defaults for everything the generated file and the brief depend on. */
export const DEFAULT_OPTIONS = {
  /** First line of every generated file; also the marker used when reviewing. */
  openingLine:
    'This file provides guidance to DeepSeek Harness (dsh) when working with code in this repository.',
  /** Name of the instruction file written at the repository root. */
  targetFileName: 'AGENTS.md',
  /** Soft length budget, in lines, for the generated file. */
  maxLines: 200,
  /** Soft length budget, in characters, for the generated file. */
  maxChars: 8000,
  /** Hard ceiling; the agent must not exceed it. */
  hardMaxChars: 12000,
  /** Upper bound on improvement suggestions when the file already exists. */
  maxSuggestions: 10,
  /** Language of the brief itself: 'zh' (default) or 'en'. */
  briefLanguage: 'zh',
}

/** Instruction files other agents read, most specific first. */
const INSTRUCTION_FILES = [
  'AGENTS.md',
  'AGENTS.local.md',
  'CLAUDE.md',
  'CLAUDE.local.md',
  '.cursorrules',
  '.windsurfrules',
  '.clinerules',
  '.github/copilot-instructions.md',
]

/** Instruction directories that hold more than one file. */
const INSTRUCTION_DIRS = [
  '.cursor/rules',
  '.claude/rules',
  '.windsurf/rules',
  '.devin/rules',
  '.agents',
  '.dsh',
]

/** Build, dependency, test, lint, and container configuration. */
const BUILD_FILES = [
  'package.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  'yarn.lock',
  'package-lock.json',
  'bun.lockb',
  'tsconfig.json',
  'turbo.json',
  'nx.json',
  'lerna.json',
  'deno.json',
  'Makefile',
  'makefile',
  'justfile',
  'Taskfile.yml',
  'CMakeLists.txt',
  'pyproject.toml',
  'requirements.txt',
  'setup.py',
  'setup.cfg',
  'poetry.lock',
  'uv.lock',
  'tox.ini',
  'pytest.ini',
  'Cargo.toml',
  'go.mod',
  'build.gradle',
  'build.gradle.kts',
  'pom.xml',
  'Gemfile',
  'composer.json',
  'mix.exs',
  'vitest.config.ts',
  'vitest.config.js',
  'vitest.config.mts',
  'jest.config.js',
  'jest.config.ts',
  'jest.config.mjs',
  'playwright.config.ts',
  '.eslintrc',
  '.eslintrc.json',
  '.eslintrc.cjs',
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.ts',
  '.prettierrc',
  '.prettierrc.json',
  '.prettierrc.cjs',
  'prettier.config.js',
  'biome.json',
  'ruff.toml',
  '.editorconfig',
  'Dockerfile',
  'docker-compose.yml',
  'compose.yaml',
]

/** Continuous-integration configuration files. */
const CI_FILES = [
  '.gitlab-ci.yml',
  'azure-pipelines.yml',
  'Jenkinsfile',
  '.travis.yml',
  'bitbucket-pipelines.yml',
  '.circleci/config.yml',
]

/** Directories that hold one workflow per file. */
const CI_DIRS = ['.github/workflows', '.buildkite']

/** Top-level entries that are never worth listing. */
const IGNORED_ENTRIES = new Set(['node_modules', '.git'])

/**
 * Parse the text typed after `/init`.
 *
 * `--preview` (or `preview`) forbids every write. `--apply` (or `apply`) lets an
 * existing file be edited in place instead of only reviewed. The two cannot
 * both hold — a run that may edit the file and a run that may touch nothing are
 * different runs — so `--preview` wins and `--apply` is dropped, which keeps the
 * brief, the write scope and the status line describing one consistent run.
 * Any remaining text becomes a focus hint for the investigation.
 *
 * @param {string} rawInput - verbatim text after the command name.
 * @returns {{preview: boolean, apply: boolean, focus: string}}
 */
export function parseFlags(rawInput) {
  const tokens =
    typeof rawInput === 'string' ? rawInput.trim().split(/\s+/).filter(Boolean) : []
  const focus = []
  let preview = false
  let apply = false
  for (const token of tokens) {
    const lowered = token.toLowerCase()
    if (lowered === '--preview' || lowered === 'preview' || lowered === '--dry-run') {
      preview = true
    } else if (lowered === '--apply' || lowered === 'apply') {
      apply = true
    } else {
      focus.push(token)
    }
  }
  return { preview, apply: preview ? false : apply, focus: focus.join(' ').slice(0, 600) }
}

/**
 * Walk up from a directory until a repository marker is found.
 *
 * @param {string} start - absolute directory to start from.
 * @returns {{root: string, viaMarker: boolean, levelsUp: number}}
 */
export function findRoot(start) {
  let dir = resolve(start)
  for (let levelsUp = 0; levelsUp < 32; levelsUp += 1) {
    if (existsSync(join(dir, '.git'))) return { root: dir, viaMarker: true, levelsUp }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return { root: resolve(start), viaMarker: false, levelsUp: 0 }
}

/** Count lines the way editors do: a trailing newline does not add a line. */
function countLines(text) {
  if (text.length === 0) return 0
  let lines = 1
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') lines += 1
  }
  return text.endsWith('\n') ? lines - 1 : lines
}

/** Describe one existing file without reading anything huge. */
function describeFile(path) {
  try {
    const stat = statSync(path)
    if (!stat.isFile()) return undefined
    const description = { lines: undefined, chars: undefined }
    if (stat.size <= 262_144) {
      const text = readFileSync(path, 'utf8')
      description.chars = text.length
      description.lines = countLines(text)
    }
    return description
  } catch {
    return undefined
  }
}

/** List a directory's entries, sorted, capped, without throwing. */
function listNames(path, limit) {
  try {
    return readdirSync(path, { withFileTypes: true })
      .map(entry => (entry.isDirectory() ? `${entry.name}/` : entry.name))
      .sort((left, right) => left.localeCompare(right))
      .slice(0, limit)
  } catch {
    return []
  }
}

/** Read the target file's current size, if it exists. */
function readTarget(target) {
  try {
    const stat = statSync(target)
    if (!stat.isFile()) return { missing: true }
    const text = stat.size <= 1_048_576 ? readFileSync(target, 'utf8') : undefined
    return {
      missing: false,
      size: stat.size,
      chars: text === undefined ? undefined : text.length,
      lines: text === undefined ? undefined : countLines(text),
    }
  } catch {
    return { missing: true }
  }
}

/** Collect the bounded repository manifest used by the brief. */
function scanRepo(root) {
  const instructions = []
  for (const relativePath of INSTRUCTION_FILES) {
    if (!existsSync(join(root, relativePath))) continue
    instructions.push({ path: relativePath, ...describeFile(join(root, relativePath)) })
  }
  const instructionDirs = []
  for (const relativePath of INSTRUCTION_DIRS) {
    if (!existsSync(join(root, relativePath))) continue
    const entries = listNames(join(root, relativePath), 6)
    if (entries.length > 0) instructionDirs.push({ path: relativePath, entries })
  }
  const build = BUILD_FILES.filter(relativePath => existsSync(join(root, relativePath)))
  const ci = CI_FILES.filter(relativePath => existsSync(join(root, relativePath)))
  for (const relativePath of CI_DIRS) {
    if (!existsSync(join(root, relativePath))) continue
    ci.push(`${relativePath}/ (${listNames(join(root, relativePath), 8).join(', ') || 'empty'})`)
  }
  const topLevel = listNames(root, 24).filter(name => !IGNORED_ENTRIES.has(name.replace(/\/$/, '')))
  return { instructions, instructionDirs, build, ci, topLevel }
}

/** Render bytes as a compact human-readable size. */
function humanSize(bytes) {
  if (typeof bytes !== 'number') return 'unknown size'
  if (bytes < 1024) return `${bytes} bytes`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Format the target file's state for the brief and for the UI summary. */
function describeTarget(target, existing) {
  if (existing.missing) return `${target} — does not exist yet`
  const parts = [`${target} — exists`]
  if (typeof existing.lines === 'number') parts.push(`${existing.lines} lines`)
  parts.push(humanSize(existing.size))
  return parts.join(', ')
}

/** Chinese counterpart of {@link describeTarget}. */
function describeTargetChinese(target, existing) {
  if (existing.missing) return `${target} — 尚不存在`
  const parts = [`${target} — 已存在`]
  if (typeof existing.lines === 'number') parts.push(`${existing.lines} 行`)
  parts.push(humanSize(existing.size))
  return parts.join('，')
}

/** One-line list, or an explanatory marker. */
function inlineList(entries, empty) {
  return entries.length === 0 ? empty : entries.join('; ')
}

/** Labels for the on-disk inventory, per brief language. */
const DISK_LABELS = {
  en: { instructions: '- Instructions', build: '- Build/test/lint/container config', ci: '- CI', top: '- Top level' },
  zh: { instructions: '- 指令文件', build: '- 构建 / 测试 / lint / 容器配置', ci: '- CI', top: '- 顶层条目' },
}

/** The four "what is already on disk" lines, as a flat list. */
function diskLines(scan, language) {
  const zh = language !== 'en'
  const labels = zh ? DISK_LABELS.zh : DISK_LABELS.en
  const entries = []
  for (const entry of scan.instructions) {
    const size =
      typeof entry.lines === 'number'
        ? zh
          ? `${entry.lines} 行，${humanSize(entry.chars)}`
          : `${entry.lines} lines, ${humanSize(entry.chars)}`
        : zh
          ? '不可读'
          : 'unreadable'
    entries.push(`${entry.path} (${size})`)
  }
  for (const entry of scan.instructionDirs) {
    entries.push(`${entry.path}/ (${entry.entries.join(', ')})`)
  }
  const sep = zh ? '：' : ': '
  return [
    `${labels.instructions}${sep}${inlineList(entries, zh ? '无' : 'none')}`,
    `${labels.build}${sep}${inlineList(scan.build, zh ? '根目录没有' : 'none at the root')}`,
    `${labels.ci}${sep}${inlineList(scan.ci, zh ? '无' : 'none')}`,
    `${labels.top}${sep}${inlineList(scan.topLevel, zh ? '空' : 'empty')}`,
  ]
}

/** Render the model-facing brief in the configured language. */
function renderPrompt(state) {
  return state.opts.briefLanguage === 'en' ? renderPromptEnglish(state) : renderPromptChinese(state)
}

/** English brief — the compact, token-cheapest variant. */
function renderPromptEnglish(state) {
  const { root, cwd, target, mode, existing, scan, flags, opts } = state
  const creating = mode === 'create'
  const lines = []

  lines.push(
    `${creating ? 'Create' : 'Review'} the workspace instruction file for this repository, as DSH's \`/init\` command asks.`,
    '',
    `\`${target}\` loads at the start of every session in this project; every line is paid for every session.`,
    '',
    '## Repository',
    `- Root: ${root}${state.rootNote}`,
    `- Working directory: ${cwd}`,
    `- Target: ${describeTarget(target, existing)}`,
    '',
    '## On disk',
  )

  lines.push(...diskLines(scan, 'en'))

  const writeScope = flags.preview
    ? 'and change no files at all'
    : creating
      ? `and write nothing except \`${target}\``
      : flags.apply
        ? `and change nothing except \`${target}\``
        : 'and change no files at all'

  lines.push(
    '',
    '## Investigate first (reading only)',
    '',
    '1. Commands come from the repository itself: manifests, Makefiles, CI steps, test and lint config, README.',
    '2. Architecture comes from the code: entry points, then one representative file per major module. A dozen files is enough; do not walk the whole tree.',
    '3. Pin down the test setup: runner, where tests live, and the exact command that runs one test or one file.',
    '4. Verify or omit. Anything you cannot confirm from those files is left out, not softened.',
    `5. Do not install dependencies, build, or run the test suite, ${writeScope}.`,
  )

  lines.push(
    '',
    '## Shape',
    '',
    `Line 1 is exactly: ${opts.openingLine}`,
    '',
    'Skeleton — real content only, replace the placeholders and drop hints that do not apply:',
    '',
    '~~~markdown',
    '## Commands',
    '- Install / build / lint / test: `<exact copy-pasteable command, with any required working dir or env>`',
    '- Single test: `<exact command that selects one test or one file>`',
    '',
    '## Architecture',
    '- `<entry point>` starts `<what it wires up>`; `<module>` owns `<responsibility>`; new `<kind of code>` goes in `<place>`.',
    '- `<flow>` — `<how a request or data moves through the main modules>`.',
    '',
    '## Conventions',
    '- `<rule the config enforces or the code overwhelmingly follows, and why it differs from the default>`',
    '',
    '## Pitfalls',
    '- `<trap that costs time>` → `<workaround>`',
    '~~~',
  )

  lines.push(
    '',
    '## Rules',
    '',
    '- Cut what a reader gets by opening two files: file trees, dependency lists, badges, code blocks, generic advice, and the user-global instructions already in context.',
    '- Migrate still-valid content from the other instruction files above (CLAUDE.md, Cursor, Copilot, Windsurf, Cline), then leave those files untouched.',
    `- Under ${opts.maxLines} lines and ${opts.maxChars} characters (hard ceiling ${opts.hardMaxChars}); longer files dilute adherence, so point at a file instead of inlining it.`,
    '- Write in the language the repository\'s docs use; otherwise English.',
  )

  if (creating) {
    if (flags.preview) {
      lines.push(
        '',
        '## This run: draft only (`--preview`)',
        'Write nothing. Reply with `Draft AGENTS.md (<lines> lines, <chars> chars)`, then the complete draft in a `~~~markdown` fence.',
      )
    } else {
      lines.push(
        '',
        '## This run: create the file',
        `1. Confirm \`${target}\` is still absent immediately before writing; if it now exists, review it and propose improvements instead.`,
        '2. Write it with the `write` tool.',
        '3. Read it back and report: absolute path, sections, line and character counts, anything unverified — under 10 lines.',
      )
    }
  } else if (flags.apply) {
    lines.push(
      '',
      '## This run: improve in place (`--apply`)',
      'Read the file fully and compare it against the current repository: stale commands, untrue architecture, missing or outdated conventions, pitfalls, migration notes.',
      `Fix what you are confident about with targeted \`edit\` calls. Keep the opening sentence and everything still correct; never rewrite the file from scratch. Then report one line per change plus anything you could not verify.`,
    )
  } else {
    lines.push(
      '',
      '## This run: propose improvements, do not overwrite',
      'The file exists, so this command never rewrites it. Read it fully and compare it against the current repository: stale commands, untrue architecture, missing or outdated conventions, pitfalls, migration notes.',
      `Reply with at most ${opts.maxSuggestions} suggestions, one per line: \`- <change> — <evidence> — <exact replacement>\`, ordered by impact. Skip what is already correct; no cosmetic rewrites.`,
      'End with `Highest impact: <the single change that matters most>`.',
      '',
      'Do not edit, write, or delete any file in this run.',
    )
  }

  if (flags.focus.length > 0) {
    lines.push('', '## Focus from the user', flags.focus)
  }

  return lines.join('\n')
}

/** Chinese brief — same contract, readable inside the transcript. */
function renderPromptChinese(state) {
  const { target, mode, existing, scan, flags, opts } = state
  const creating = mode === 'create'
  const lines = []
  const writeScope = flags.preview
    ? '也不要改动任何文件'
    : creating
      ? `写入范围仅限 \`${target}\``
      : flags.apply
        ? `改动范围仅限 \`${target}\``
        : '也不要改动任何文件'

  lines.push(
    `${creating ? '新建' : '评审'}本仓库的工作区指令文件（DSH 的 \`/init\` 命令）。`,
    '',
    `\`${target}\` 会在本项目每次会话开始时加载，写的每一行都要在之后每一轮为它付费。`,
    '',
    '## 仓库',
    `- 根目录：${state.root}${state.rootNoteZh}`,
    `- 工作目录：${state.cwd}`,
    `- 目标文件：${describeTargetChinese(target, existing)}`,
    '',
    '## 磁盘上已有',
    ...diskLines(scan, 'zh'),
    '',
    '## 先调研（只读）',
    '1. 命令只能来自仓库本身：清单文件、Makefile、CI 步骤、测试与 lint 配置、README。',
    '2. 架构要从代码里读出来：先入口点，再给每个主要模块挑一个代表文件。十来个文件就够，不要遍历整棵树。',
    '3. 把测试说清楚：用哪个 runner、测试放在哪、怎么只跑一个用例或一个文件。',
    '4. 核实过的才写；核实不了就省略，不要含糊保留。',
    `5. 不要安装依赖、构建、跑测试，${writeScope}。`,
    '',
    '## 形态',
    `第 1 行必须原样是：${opts.openingLine}`,
    '骨架只示范深度和字段：替换占位符、删掉不适用的提示，只留真实内容。',
    '',
    '~~~markdown',
    '## Commands',
    '- Install / build / lint / test: `<可直接粘贴的精确命令，含必须的工作目录或环境变量>`',
    '- Single test: `<只跑一个用例或一个文件的精确命令>`',
    '',
    '## Architecture',
    '- `<入口点>` 负责 `<它装配了什么>`；`<模块>` 负责 `<职责>`；新增 `<某类代码>` 放在 `<哪里>`。',
    '- `<流程>` —— `<一个请求或数据如何穿过主要模块>`。',
    '',
    '## Conventions',
    '- `<配置强制、或代码里占压倒性做法的规则，以及它为何不同于默认>`',
    '',
    '## Pitfalls',
    '- `<费时间的坑>` → `<绕法>`',
    '~~~',
    '',
    '## 规则',
    '- 只留“打开两个文件也学不到”的东西：文件树、依赖清单、徽章、大段代码、通用建议，以及已在你上下文里的用户级指令，都不要写。',
    '- 把其他指令文件（CLAUDE.md、Cursor、Copilot、Windsurf、Cline）里仍有效的内容迁移进来，但不要改动那些文件。',
    `- 控制在 ${opts.maxLines} 行、${opts.maxChars} 字符以内（硬上限 ${opts.hardMaxChars}）：越长遵守度越低，能用一句“见 docs/release.md”就别抄细节。`,
    '- 用仓库现有文档的语言写；没有就用英文。',
  )

  if (creating) {
    if (flags.preview) {
      lines.push(
        '',
        '## 本次运行：只出草稿（`--preview`）',
        '不要写任何文件。先回一行 `Draft AGENTS.md（<行数> 行，<字符数> 字符）`，然后用 `~~~markdown` 围栏给出完整草稿。',
      )
    } else {
      lines.push(
        '',
        '## 本次运行：新建文件',
        `1. 写之前再确认一次 \`${target}\` 仍不存在；如果已经出现，改为评审它并给改进建议。`,
        '2. 用 `write` 工具写入。',
        '3. 回读后报告：绝对路径、章节、行数与字符数、没核实的内容，不超过 10 行。',
      )
    }
  } else if (flags.apply) {
    lines.push(
      '',
      '## 本次运行：原地改进（`--apply`）',
      '先完整读一遍，再对照当前仓库：命令是否过期、架构是否还成立、约定 / 坑 / 迁移说明是否缺失或过时。',
      `有把握的改动用定点 \`edit\` 写进去；保留首行、保留仍然正确的内容，绝不整篇重写。然后每条改动报告一行，外加没核实的内容。`,
    )
  } else {
    lines.push(
      '',
      '## 本次运行：只给改进建议，不覆盖',
      '文件已存在，本次运行不会重写它。先完整读一遍，再对照当前仓库：命令是否过期、架构是否还成立、约定 / 坑 / 迁移说明是否缺失或过时。',
      `最多给 ${opts.maxSuggestions} 条建议，一行一条：\`- <改动> — <依据> — <可直接替换的原文>\`，按影响从大到小。已经正确的地方不要提，也不要为改而改。`,
      '最后一行写 `Highest impact: <最该改的那一条>`。',
      '',
      '本次运行不要编辑、写入或删除任何文件。',
    )
  }

  if (flags.focus.length > 0) {
    lines.push('', '## 用户关注的重点', flags.focus)
  }

  return lines.join('\n')
}

/**
 * Scan the workspace and build the `/init` brief.
 *
 * @param {object} input
 * @param {string} input.cwd - working directory the command was run in.
 * @param {string} [input.rawInput] - text after `/init`.
 * @param {object} [input.options] - overrides for {@link DEFAULT_OPTIONS}.
 * @returns {{
 *   mode: 'create' | 'improve',
 *   root: string,
 *   target: string,
 *   preview: boolean,
 *   apply: boolean,
 *   focus: string,
 *   prompt: string,
 *   summary: object,
 * }}
 */
export function buildBrief({ cwd, rawInput = '', options = {} } = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...(options ?? {}) }
  const flags = parseFlags(rawInput)
  const start = resolve(typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd())
  const found = findRoot(start)
  const root = found.root
  const target = join(root, opts.targetFileName)
  const existing = readTarget(target)
  const mode = existing.missing ? 'create' : 'improve'
  const scan = scanRepo(root)
  const rootNote = found.viaMarker
    ? found.levelsUp === 0
      ? ' (repository root)'
      : ` (repository root, ${found.levelsUp} level${found.levelsUp === 1 ? '' : 's'} above the working directory)`
    : ' (no .git found; using the working directory)'
  const rootNoteZh = found.viaMarker
    ? found.levelsUp === 0
      ? '（仓库根目录）'
      : `（仓库根目录，在工作目录之上 ${found.levelsUp} 层）`
    : '（没有 .git，按工作目录）'

  const state = { root, cwd: start, target, mode, existing, scan, flags, opts, rootNote, rootNoteZh }
  const prompt = renderPrompt(state)

  return {
    mode,
    root,
    target,
    preview: flags.preview,
    apply: flags.apply,
    focus: flags.focus,
    prompt,
    summary: {
      mode,
      root,
      target,
      preview: flags.preview,
      apply: flags.apply,
      focus: flags.focus,
      existingLines: existing.missing ? undefined : existing.lines,
      existingSize: existing.missing ? undefined : humanSize(existing.size),
      instructionCount: scan.instructions.length + scan.instructionDirs.length,
      buildCount: scan.build.length,
      ciCount: scan.ci.length,
      promptChars: prompt.length,
      language: opts.briefLanguage,
    },
  }
}
