/**
 * Smoke test for the dsh-init bundle. Runs without the host: it fakes the
 * `commands` registry and an agent, then exercises each `/init` mode against
 * throwaway directories.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { apply, testing } = await import('../index.js')
const { buildBrief, parseFlags } = await import('../brief.js')

/** Register the plugin against a fake context and return its definition. */
function registerWith(config) {
  let definition = null
  const fakeCtx = {
    inject(dependencies, callback) {
      assert.deepEqual(dependencies, ['commands'])
      callback({ commands: { register(value) { definition = value; return () => {} } } })
    },
    get() {
      return undefined
    },
  }
  apply(fakeCtx, config)
  assert.ok(definition, 'apply() must register a definition')
  return definition
}

const registered = registerWith({})
const registeredEn = registerWith({ briefLanguage: 'en' })

assert.equal(registered.name, 'init', 'command name')
assert.equal(registered.definitionId, '@clarkgyg/dsh-init')
assert.equal(typeof registered.handler, 'function')
assert.equal(registered.input.hint, '[--preview|--apply] [focus]')

const root = mkdtempSync(join(tmpdir(), 'dsh-init-test-'))
mkdirSync(join(root, '.git'), { recursive: true })
mkdirSync(join(root, 'src'), { recursive: true })
writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'vitest run' } }))
mkdirSync(join(root, '.github', 'workflows'), { recursive: true })
writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'name: ci\n')
writeFileSync(join(root, 'README.md'), '# Fixture\n\nTest fixture project.\n')

const workspace = join(root, 'src')
function makeAgent(overrides = {}) {
  const captured = []
  const agent = {
    session: { header: { cwd: workspace } },
    followup(message) { captured.push(message) },
    ...overrides,
  }
  return { agent, captured }
}
async function run(rawInput, agentOverrides, definition = registered) {
  const { agent, captured } = makeAgent(agentOverrides)
  const result = await definition.handler({
    commandId: 'c1',
    agent,
    rawInput,
    attachments: [],
    signal: new AbortController().signal,
  })
  return { result, captured }
}

try {
  // 1. create (Chinese brief by default)
  {
    const { result, captured } = await run('')
    assert.equal(result.kind, 'success')
    assert.match(result.text, /^\/init · 新建 — /)
    assert.match(result.text, /AGENTS\.md 不存在/)
    assert.match(result.text, /1 个构建\/配置文件 · 1 个 CI/)
    assert.equal(captured.length, 1)
    const message = captured[0]
    assert.equal(message.role, 'user')
    assert.equal(message.source.kind, 'user')
    assert.equal(typeof message.id, 'string')
    assert.ok(Object.isFrozen(message) && Object.isFrozen(message.content))
    assert.match(message.content[0].text, /新建本仓库的工作区指令文件/)
    assert.ok(message.content[0].text.includes(join(root, 'AGENTS.md')), 'prompt names the absolute target')
    assert.ok(message.content[0].text.includes('This file provides guidance to DeepSeek Harness (dsh) when working with code in this repository.'))
    assert.match(message.content[0].text, /## 本次运行：新建文件/)
    assert.match(message.content[0].text, /写入范围仅限/)
  }

  // 2. improve (file now exists, repository root found above the working directory)
  {
    writeFileSync(join(root, 'AGENTS.md'), '# Fixture\n\nRun `npm test`.\n')
    const { result, captured } = await run('')
    assert.equal(result.kind, 'success')
    assert.match(result.text, /^\/init · 评审 — /)
    assert.match(result.text, /不会覆盖任何内容/)
    const prompt = captured[0].content[0].text
    assert.match(prompt, /评审本仓库的工作区指令文件/)
    assert.match(prompt, /## 本次运行：只给改进建议，不覆盖/)
    assert.match(prompt, /也不要改动任何文件/)
    assert.ok(prompt.includes('3 行'), 'reports existing size')
  }

  // 3. improve --apply
  {
    const { result, captured } = await run('  --apply ')
    assert.match(result.text, /^\/init · 原地改进 — /)
    assert.match(captured[0].content[0].text, /## 本次运行：原地改进/)
    assert.match(captured[0].content[0].text, /改动范围仅限/)
  }

  // 4. preview with an existing file stays read-only
  {
    const { result, captured } = await run('--preview')
    assert.match(result.text, /^\/init · 草稿 — /)
    assert.match(result.text, /文件不会被修改/)
    assert.match(captured[0].content[0].text, /只给改进建议/)
  }

  // 5. preview before creation drafts inline
  {
    rmSync(join(root, 'AGENTS.md'))
    const { result, captured } = await run('preview')
    assert.match(result.text, /在这里起草/)
    assert.match(captured[0].content[0].text, /只出草稿/)
    writeFileSync(join(root, 'AGENTS.md'), '# Fixture\n')
  }

  // 6. focus hint reaches the prompt
  {
    const { captured } = await run('--apply focus on the release process')
    assert.match(captured[0].content[0].text, /## 用户关注的重点/)
    assert.match(captured[0].content[0].text, /focus on the release process/)
  }

  // 7. unsupported host
  {
    const { result } = await run('', { followup: undefined })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /agent\.followup 不可用/)
  }

  // 8. English stays available through config
  {
    const { result, captured } = await run('--preview', {}, registeredEn)
    assert.match(result.text, /^\/init · preview — /)
    assert.match(result.text, /it will not be modified/)
    assert.match(result.text, /AGENTS\.md exists \(1 line, /)
    assert.match(captured[0].content[0].text, /Review the workspace instruction file/)
    assert.match(captured[0].content[0].text, /## This run: propose improvements/)  }

  // 9. workspace falls back to the session header and resolves the repository root
  {
    const brief = buildBrief({ cwd: workspace, rawInput: '', options: {} })
    assert.equal(brief.root, root)
    assert.equal(brief.target, join(root, 'AGENTS.md'))
    assert.equal(brief.mode, 'improve')
    assert.equal(brief.summary.language, 'zh')
    assert.ok(brief.prompt.length > 1500 && brief.prompt.length < 12000, 'prompt stays bounded')
  }

  // 10. options are sanitised, including the brief language
  {
    const options = testing.resolveOptions({
      maxLines: 120,
      openingLine: '',
      maxChars: 'nope',
      hardMaxChars: -1,
      briefLanguage: 'fr',
    })
    assert.equal(options.maxLines, 120)
    assert.equal(options.openingLine, 'This file provides guidance to DeepSeek Harness (dsh) when working with code in this repository.')
    assert.equal(options.maxChars, 8000)
    assert.equal(options.hardMaxChars, 12000)
    assert.equal(options.briefLanguage, 'zh')
    assert.equal(testing.resolveOptions({ briefLanguage: 'en' }).briefLanguage, 'en')
  }

  // 11. `--preview` wins over `--apply`: the brief and the status line must agree
  {
    assert.equal(parseFlags('--preview --apply').apply, false, 'contradictory flags collapse to preview')
    assert.equal(parseFlags('--apply').apply, true)
    assert.equal(parseFlags('--dry-run apply').apply, false)

    const brief = buildBrief({ cwd: workspace, rawInput: '--preview --apply', options: {} })
    assert.equal(brief.preview, true)
    assert.equal(brief.apply, false)
    assert.match(brief.prompt, /## 本次运行：只给改进建议，不覆盖/)
    assert.doesNotMatch(brief.prompt, /原地改进/)
    assert.match(brief.prompt, /也不要改动任何文件/)
    assert.doesNotMatch(brief.prompt, /改动范围仅限/)
    const status = testing.renderStatus(brief)
    assert.match(status, /^\/init · 草稿 — /)
    assert.match(status, /文件不会被修改/)

    rmSync(join(root, 'AGENTS.md'))
    const created = buildBrief({ cwd: workspace, rawInput: '--preview --apply', options: {} })
    assert.equal(created.mode, 'create')
    assert.equal(created.apply, false)
    assert.match(created.prompt, /## 本次运行：只出草稿/)
    assert.doesNotMatch(created.prompt, /写入范围仅限/)
    assert.match(created.prompt, /也不要改动任何文件/)
    writeFileSync(join(root, 'AGENTS.md'), '# Fixture\n\nRun `npm test`.\n')
  }

  console.log('ok — registration, all modes, message shape, both languages, fallbacks, and options pass')
} finally {
  rmSync(root, { recursive: true, force: true })
}
