/**
 * dsh-init — DeepSeek Harness' `/init` command.
 *
 * `/init` gives a repository the instruction file DSH loads at the start of every
 * session (`AGENTS.md` at the repository root). It mirrors Claude Code's `/init`:
 * an existing file is never overwritten, it is reviewed and improved instead.
 *
 * The command itself does not write instructions. It inspects the workspace,
 * renders a precise brief (see `brief.js`) and hands it to the running agent with
 * `agent.followup()`, so the model investigates with its own tools and writes the
 * file. Registering in a plain context makes the command global to every agent.
 */

import { randomUUID } from 'node:crypto'

import { buildBrief, DEFAULT_OPTIONS } from './brief.js'

/** Plugin name shown in diagnostics. */
export const name = 'dsh-init'

/** Runtime deps are optional: the bundle still loads where `commands` is absent. */
export const inject = []

/**
 * Merge plugin config over {@link DEFAULT_OPTIONS}, ignoring mistyped values.
 *
 * @param {unknown} config - value from `cordis.patch.yml`.
 * @returns {typeof DEFAULT_OPTIONS}
 */
function resolveOptions(config) {
  /** @type {Record<string, unknown>} */
  const options = { ...DEFAULT_OPTIONS }
  if (!config || typeof config !== 'object') return options
  for (const key of Object.keys(DEFAULT_OPTIONS)) {
    const fallback = DEFAULT_OPTIONS[key]
    const value = config[key]
    if (typeof value !== typeof fallback) continue
    if (typeof value === 'string' && value.length === 0) continue
    if (typeof value === 'number' && !(Number.isFinite(value) && value > 0)) continue
    options[key] = value
  }
  return options
}

/** Freeze a message the way the host's `createMessage` helpers do. */
function freezeMessage(message) {
  Object.freeze(message.content[0])
  Object.freeze(message.content)
  Object.freeze(message.source)
  return Object.freeze(message)
}

/**
 * Build the user-role message that starts the `/init` turn.
 *
 * The shape matches `UserMessage` from `@deepseek-ai/dsh-llm`; the id is a UUID
 * so the session log keeps a stable identity for the turn.
 */
function createBriefMessage(text) {
  return freezeMessage({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

/**
 * Resolve the directory `/init` should treat as the workspace.
 *
 * `workingDirectory` is authoritative (it follows `/cd`); the session header is
 * the fallback for hosts where that service is unavailable.
 */
function resolveWorkspace(agent, ctx) {
  try {
    const service = ctx.get?.('workingDirectory')
    if (service && typeof service.get === 'function' && agent?.session !== undefined) {
      const directory = service.get(agent.session)
      if (typeof directory === 'string' && directory.length > 0) return directory
    }
  } catch {
    // Fall through to the session header.
  }
  const header = agent?.session?.header
  if (header && typeof header.cwd === 'string' && header.cwd.length > 0) return header.cwd
  const sessionDirectory = agent?.session?.cwd
  if (typeof sessionDirectory === 'string' && sessionDirectory.length > 0) return sessionDirectory
  return process.cwd()
}

/** Describe a failure without leaking a stack trace into the transcript. */
function describeError(error) {
  if (error instanceof Error && error.message.length > 0) return error.message
  const text = String(error)
  return text.length > 0 ? text : 'unknown error'
}

/** One-line count summary for the command output. */
function describeScan(summary) {
  const parts = [`${summary.buildCount} build/config`, `${summary.ciCount} CI`]
  parts.push(
    summary.instructionCount === 0
      ? 'no other instruction files'
      : `${summary.instructionCount} other instruction entr${summary.instructionCount === 1 ? 'y' : 'ies'}`,
  )
  return parts.join(' · ')
}

/** Render the short status line the UI shows after the command runs. */
function renderStatus(brief) {
  const { summary } = brief
  const lines = []
  const action = summary.preview
    ? 'preview'
    : summary.mode === 'create'
      ? 'create'
      : summary.apply
        ? 'improve --apply'
        : 'improve'
  lines.push(`/init · ${action} — ${summary.root}`)

  if (summary.mode === 'create') {
    lines.push(
      summary.preview
        ? 'AGENTS.md is missing. Asked the agent to draft it here; nothing will be written to disk.'
        : `AGENTS.md is missing. Asked the agent to write it (≤${DEFAULT_OPTIONS.maxLines} lines, ≤${Math.round(DEFAULT_OPTIONS.maxChars / 1000)} KB).`,
    )
  } else if (summary.preview) {
    lines.push(`AGENTS.md exists (${summary.existingLines} lines, ${summary.existingSize}). Asked the agent to review it; it will not be modified.`)
  } else if (summary.apply) {
    lines.push(`AGENTS.md exists (${summary.existingLines} lines). Asked the agent to edit it in place with targeted fixes; the opening line is preserved.`)
  } else {
    lines.push(`AGENTS.md exists (${summary.existingLines} lines, ${summary.existingSize}). Asked the agent to review it and list improvements; nothing will be overwritten.`)
  }

  lines.push(`Scanned: ${describeScan(summary)}.${summary.focus.length > 0 ? ` Focus: ${summary.focus}` : ''}`)
  return lines.join('\n')
}

/**
 * Execute `/init`.
 *
 * @param {object} invocation - `CommandInvocation` from the command plane.
 * @param {any} ctx - plugin context, used to resolve the workspace.
 * @param {typeof DEFAULT_OPTIONS} options - resolved plugin options.
 */
async function runInit(invocation, ctx, options) {
  const agent = invocation?.agent
  if (typeof agent?.followup !== 'function') {
    return {
      kind: 'error',
      text: 'This DeepSeek Harness build cannot start a turn from a command (agent.followup is unavailable). Update the app and run /init again.',
    }
  }

  const cwd = resolveWorkspace(agent, ctx)
  /** @type {ReturnType<typeof buildBrief>} */
  let brief
  try {
    brief = buildBrief({ cwd, rawInput: invocation.rawInput ?? '', options })
  } catch (error) {
    return { kind: 'error', text: `Could not inspect ${cwd}: ${describeError(error)}` }
  }

  try {
    agent.followup(createBriefMessage(brief.prompt))
  } catch (error) {
    return { kind: 'error', text: `/init could not start a turn: ${describeError(error)}` }
  }

  return { kind: 'success', text: renderStatus(brief) }
}

/**
 * Register the command.
 *
 * @param {any} ctx - plugin context, or any object exposing `inject`/`commands`.
 * @param {{ [key: string]: unknown }} [config] - plugin config from `cordis.patch.yml`.
 */
export function apply(ctx, config = {}) {
  const options = resolveOptions(config)
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      definitionId: '@local/dsh-init',
      name: 'init',
      description: 'Scan this repository and write or improve its AGENTS.md',
      input: { hint: '[--preview|--apply] [focus]' },
      handler: invocation => runInit(invocation, commandCtx, options),
    })
  })
}

/** Internal surface used by the package's own smoke test. */
export const testing = { resolveOptions, createBriefMessage, renderStatus, resolveWorkspace }
