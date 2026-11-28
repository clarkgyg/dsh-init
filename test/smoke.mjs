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
const { buildBrief } = await import('../brief.js')

let registered = null
const fakeCtx = {
  inject(dependencies, callback) {
    assert.deepEqual(dependencies, ['commands'])
    callback({ commands: { register(definition) { registered = definition; return () => {} } } })
  },
  get() {
    return undefined
  },
}

apply(fakeCtx, {})
assert.ok(registered, 'apply() must register a definition')
assert.equal(registered.name, 'init', 'command name')
assert.equal(registered.definitionId, '@local/dsh-init')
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
async function run(rawInput, agentOverrides) {
  const { agent, captured } = makeAgent(agentOverrides)
  const result = await registered.handler({
    commandId: 'c1',
    agent,
    rawInput,
    attachments: [],
    signal: new AbortController().signal,
  })
  return { result, captured }
}

try {
  // 1. create
  {
    const { result, captured } = await run('')
    assert.equal(result.kind, 'success')
    assert.match(result.text, /^\/init · create — /)
    assert.match(result.text, /AGENTS\.md is missing/)
    assert.match(result.text, /1 build\/config · 1 CI/)
    assert.equal(captured.length, 1)
    const message = captured[0]
    assert.equal(message.role, 'user')
    assert.equal(message.source.kind, 'user')
    assert.equal(typeof message.id, 'string')
    assert.ok(Object.isFrozen(message) && Object.isFrozen(message.content))
    assert.match(message.content[0].text, /Create the workspace instruction file/)
    assert.ok(message.content[0].text.includes(join(root, 'AGENTS.md')), 'prompt names the absolute target')
    assert.ok(message.content[0].text.includes('This file provides guidance to DeepSeek Harness (dsh) when working with code in this repository.'))
  }

  // 2. improve (file now exists, repository root found three levels up through .git)
  {
    writeFileSync(join(root, 'AGENTS.md'), '# Fixture\n\nRun `npm test`.\n')
    const { result, captured } = await run('')
    assert.equal(result.kind, 'success')
    assert.match(result.text, /^\/init · improve — /)
    assert.match(result.text, /nothing will be overwritten/)
    const prompt = captured[0].content[0].text
    assert.match(prompt, /Review the workspace instruction file/)
    assert.match(prompt, /propose improvements, do not overwrite/)
    assert.match(prompt, /This run: propose improvements/)
    assert.ok(prompt.includes('4 lines') || prompt.includes('3 lines'), 'reports existing size')
  }

  // 3. improve --apply
  {
    const { result, captured } = await run('  --apply ')
    assert.match(result.text, /^\/init · improve --apply — /)
    assert.match(captured[0].content[0].text, /improve the existing file in place/)
  }

  // 4. preview with an existing file stays read-only
  {
    const { result, captured } = await run('--preview')
    assert.match(result.text, /^\/init · preview — /)
    assert.match(result.text, /it will not be modified/)
    assert.match(captured[0].content[0].text, /This run: propose improvements/)
  }

  // 5. preview before creation drafts inline
  {
    rmSync(join(root, 'AGENTS.md'))
    const { result, captured } = await run('preview')
    assert.match(result.text, /draft it here/)
    assert.match(captured[0].content[0].text, /draft only/)
    writeFileSync(join(root, 'AGENTS.md'), '# Fixture\n')
  }

  // 6. focus hint reaches the prompt
  {
    const { captured } = await run('--apply focus on the release process')
    assert.match(captured[0].content[0].text, /## Focus from the user/)
    assert.match(captured[0].content[0].text, /focus on the release process/)
  }

  // 7. unsupported host
  {
    const { result } = await run('', { followup: undefined })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /agent\.followup is unavailable/)
  }

  // 8. workspace falls back to the session header and resolves the repository root
  {
    const brief = buildBrief({ cwd: workspace, rawInput: '', options: {} })
    assert.equal(brief.root, root)
    assert.equal(brief.target, join(root, 'AGENTS.md'))
    assert.equal(brief.mode, 'improve')
    assert.ok(brief.prompt.length > 1500 && brief.prompt.length < 12000, 'prompt stays bounded')
  }

  // 9. options are sanitised
  {
    const options = testing.resolveOptions({ maxLines: 120, openingLine: '', maxChars: 'nope', hardMaxChars: -1 })
    assert.equal(options.maxLines, 120)
    assert.equal(options.openingLine, 'This file provides guidance to DeepSeek Harness (dsh) when working with code in this repository.')
    assert.equal(options.maxChars, 8000)
    assert.equal(options.hardMaxChars, 12000)
  }

  console.log('ok — registration, all modes, message shape, fallbacks, and options pass')
} finally {
  rmSync(root, { recursive: true, force: true })
}
