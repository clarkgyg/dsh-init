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
 * existing file be edited in place instead of only reviewed. Any remaining text
 * becomes a focus hint for the investigation.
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
  return { preview, apply, focus: focus.join(' ').slice(0, 600) }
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

/** Bullet list, or a single "none" line. */
function bullets(entries, empty) {
  if (entries.length === 0) return [`- ${empty}`]
  return entries.map(entry => `- ${entry}`)
}

/** Render the complete model-facing brief. */
function renderPrompt(state) {
  const { root, cwd, target, mode, existing, scan, flags, opts } = state
  const creating = mode === 'create'
  const lines = []

  lines.push(
    `${creating ? 'Create' : 'Review'} the workspace instruction file for this repository, as DSH's \`/init\` command asks.`,
    '',
    `\`${target}\` is the file DeepSeek Harness loads automatically at the start of every session opened in this project. Every line you write is repeated to every future session, so it must be accurate, specific, and short.`,
    '',
    '## Repository',
    '',
    `- Root: ${root}${state.rootNote}`,
    `- Working directory: ${cwd}`,
    `- Target file: ${describeTarget(target, existing)}`,
    '',
    '## What is already on disk',
    '',
  )

  const instructionLines = []
  for (const entry of scan.instructions) {
    const size =
      typeof entry.lines === 'number' ? `${entry.lines} lines, ${humanSize(entry.chars)}` : 'unreadable'
    instructionLines.push(`${entry.path} (${size})`)
  }
  for (const entry of scan.instructionDirs) {
    instructionLines.push(`${entry.path}/ (${entry.entries.join(', ')})`)
  }
  lines.push('Instruction files present:', ...bullets(instructionLines, 'none — no agent instruction file exists'))
  lines.push('', 'Build, test, lint, and container config present:', ...bullets(scan.build, 'none at the root'))
  lines.push('', 'CI configuration present:', ...bullets(scan.ci, 'none'))
  lines.push('', 'Top level of the repository:', ...bullets(scan.topLevel, 'empty'))

  lines.push(
    '',
    '## Investigate before you write',
    '',
    '1. Read the repository\'s own documentation and configuration: README(s), the build/package manifests, CI workflows, test and lint configuration, and the instruction files listed above. Those files, not memory, are the only acceptable source for commands.',
    '2. Read the architecture out of the code: entry points, then one representative file per major module. A dozen well-chosen files is enough; do not walk the whole tree.',
    '3. Nail down the test setup specifically: runner, where tests live, file naming, and how to run a single test or test file.',
    '4. Verify every claim before writing it. If a command or convention cannot be verified, leave it out rather than guess.',
    '5. Investigate by reading. Do not install dependencies, build, or run the test suite, and do not modify any file other than the target.',
  )

  lines.push(
    '',
    '## Shape',
    '',
    'Line 1 is exactly this sentence and nothing else:',
    '',
    opts.openingLine,
    '',
    'Then blank-line-separated `##` sections, keeping only the ones with real content. This skeleton shows the expected depth; replace every placeholder and delete the hints:',
    '',
    '~~~markdown',
    opts.openingLine,
    '',
    '## Commands',
    '',
    '- Install: `<exact command>`',
    '- Build: `<exact command>`',
    '- Lint: `<exact command>`',
    '- Test: `<exact command for the whole suite>`',
    '- Single test: `<exact command that selects one test or file>`',
    '',
    '## Architecture',
    '',
    '- `<entry point>` starts `<what it wires up>`.',
    '- `<module or directory>` — `<responsibility, and what belongs there>`.',
    '- `<flow>` — `<how a request/data moves through the main modules>`.',
    '',
    '## Conventions',
    '',
    '- `<rule that is enforced or dominant, with the reason it differs from the default>`',
    '',
    '## Pitfalls',
    '',
    '- `<trap that costs time, and the workaround>`',
    '~~~',
  )

  lines.push(
    '',
    '## Content rules',
    '',
    '- Commands: copy-pasteable and complete, including a required working directory or environment variables. Take them from manifests, Makefiles, or CI steps; include the single-test command whenever the runner supports selection.',
    '- Architecture: only what takes several files to learn — entry points, module responsibilities, control/data flow, and where new code belongs. A module map, not a file listing.',
    '- Conventions: rules that a linter or formatter config actually enforces, or that dominate the existing code. State deliberate deviations from the default explicitly.',
    '- Pitfalls: real traps — generated files that must not be hand-edited, required ordering, platform-specific commands, directories that must be built first, slow or flaky steps.',
    '- Migrate still-valid content from the other instruction files listed above (CLAUDE.md, Cursor, Copilot, Windsurf, Cline), then leave those files untouched.',
    '- Leave out generic advice ("write tests", "keep commits small"), file trees, dependency lists, badges, and large code blocks. The user-global instructions are already in your context; do not repeat them.',
    '- Write in the language the repository\'s existing documentation uses; otherwise English.',
  )

  lines.push(
    '',
    '## Budget',
    '',
    `- Aim for under ${opts.maxLines} lines and ${opts.maxChars} characters. Hard ceiling: ${opts.hardMaxChars} characters.`,
    '- A longer file is injected into every session and dilutes adherence, so prefer one tight bullet over a paragraph, and point at a file instead of inlining its details (`Release steps: docs/release.md`).',
  )

  if (creating) {
    if (flags.preview) {
      lines.push(
        '',
        '## This run: draft only (`--preview`)',
        '',
        'Do not create the file and do not run any write or edit tool. Reply with the complete draft, one short header line `Draft AGENTS.md (<lines> lines, <chars> chars)`, then the draft inside a `~~~markdown` fence.',
      )
    } else {
      lines.push(
        '',
        '## This run: create the file',
        '',
        `1. Confirm \`${target}\` is still absent immediately before writing. If it now exists, switch to reviewing it and propose improvements instead of writing.`,
        `2. Write it with the \`write\` tool, opening with the exact sentence above.`,
        `3. Read it back, then report: absolute path, section names, line count, character count, and anything you could not verify. Keep the report under 10 lines.`,
      )
    }
  } else if (flags.apply) {
    lines.push(
      '',
      '## This run: improve the existing file in place (`--apply`)',
      '',
      '1. Read the file fully and compare it against the current repository: are the commands still correct, is the architecture still true, are conventions, pitfalls, or migration notes missing or stale?',
      `2. Apply the corrections you are confident about with targeted \`edit\` calls. Preserve the opening sentence, the existing section order that already works, and anything that is still correct. Never rewrite the file from scratch.`,
      '3. Re-read the file, then report what changed in at most one line per edit, plus anything you could not verify.',
    )
  } else {
    lines.push(
      '',
      '## This run: propose improvements, do not overwrite',
      '',
      'The file already exists, so this command never rewrites it.',
      '',
      '1. Read it fully and compare it against the current repository: are the commands still correct, is the architecture still true, are conventions, pitfalls, or migration notes missing or stale?',
      `2. Reply with a prioritized list of at most ${opts.maxSuggestions} concrete suggestions, one per line, formatted as \`- <change> — <evidence for why> — <exact replacement text>\`. Order by impact. Skip everything that is already correct; no cosmetic rewrites, no restructuring for its own sake.`,
      '3. End with one line: `Highest impact: <the single change that matters most>`.',
      '',
      'Do not edit, write, or delete any file in this run.',
    )
  }

  if (flags.focus.length > 0) {
    lines.push('', '## Focus from the user', '', `Prioritize this aspect, with the same evidence bar: ${flags.focus}`)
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

  const state = { root, cwd: start, target, mode, existing, scan, flags, opts, rootNote }
  if (flags.preview && mode === 'improve') {
    // Reviewing is already read-only; keep the flag visible so the agent never writes.
    state.flags = { ...flags, preview: true }
  }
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
    },
  }
}
