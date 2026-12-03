import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, unlink, rmdir, utimes, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import activate, { deactivate } from './main.mjs'
import { openNativeChats } from './lib/native-chats.mjs'
import { readRecentTranscripts } from './lib/transcript.mjs'
import { protectText, restoreText, normalizePlaceholders, splitForTranslation, translateReasoning, testConnection, validateApiBase } from './lib/translator.mjs'

async function logs(t) {
  const root = await mkdtemp(join(tmpdir(), 'cot-zh-test-'))
  const workspace = join(root, 'project')
  const files = new Set()
  t.after(async () => {
    for (const path of files) await unlink(path)
    await rmdir(root)
  })
  return {
    workspace,
    read: options => readRecentTranscripts({ roots: [root], workspacePath: workspace, ...options }),
    async write(name, records, age = 0) {
      const path = join(root, name + '.jsonl')
      await writeFile(path, records.map(r => JSON.stringify(r)).join('\n'))
      files.add(path)
      const time = new Date(Date.now() - age)
      await utimes(path, time, time)
    }
  }
}

test('Codex response items, event-only records and their mirrors', async t => {
  const f = await logs(t)
  const wrap = (type, payload) => ({ type, payload })
  const summary = 'A visible summary'
  await f.write('session', [
    wrap('session_meta', { cwd: f.workspace }),
    wrap('event_msg', { type: 'user_message', message: 'First turn' }),
    wrap('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'First turn' }] }),
    wrap('event_msg', { type: 'agent_reasoning', text: summary }),
    wrap('response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: summary }], encrypted_content: 'unused' }),
    wrap('response_item', { type: 'function_call', name: 'exec_command', arguments: '{}' }),
    wrap('event_msg', { type: 'user_message', message: 'Second turn' }),
    wrap('event_msg', { type: 'agent_reasoning', text: 'Second summary' })
  ])
  const [second, first, extra] = await f.read()
  assert.equal(extra, undefined)
  assert.equal(second.prompt, 'Second turn')
  assert.equal(second.events[0].raw, 'Second summary')
  assert.equal(first.prompt, 'First turn')
  assert.deepEqual(first.events.map(e => e.kind), ['reasoning', 'command'])
  assert.equal(first.events[0].raw, summary)
})

test('reasoning-only mode filters activity before applying turn limits', async t => {
  const f = await logs(t)
  const user = content => ({ role: 'user', cwd: f.workspace, content })
  const assistant = content => ({ role: 'assistant', cwd: f.workspace, content })
  const tool = { type: 'tool_use', name: 'exec_command', input: 'test' }
  await f.write('mixed', [
    user('first'), assistant([tool, { type: 'thinking', thinking: 'visible' }, tool]),
    user('second'), assistant([tool]), user('third'), assistant('normal reply')
  ])
  const turns = await f.read({ reasoningOnly: true, maxTurns: 1 })
  assert.equal(turns.length, 1)
  assert.deepEqual(turns[0].events.map(e => [e.kind, e.raw]), [['reasoning', 'visible']])
})

test('workspace root and subdirectory survive 80 newer unrelated files; sibling and mixed files stay excluded', async t => {
  const f = await logs(t)
  const user = cwd => ({ cwd, role: 'user', content: 'Review' })
  const assistant = cwd => ({ cwd, role: 'assistant', content: [{ type: 'thinking', thinking: 'inspect' }] })
  const foreign = f.workspace + '-other'
  await f.write('good', [user(f.workspace), assistant(join(f.workspace, 'src'))], 3600000)
  await Promise.all(Array.from({ length: 80 }, (_, i) => f.write(`foreign-${i}`, [user(foreign)])))
  await f.write('mixed', [user(f.workspace), assistant(foreign)])
  const turns = await f.read()
  assert.equal(turns.length, 1)
  assert.equal(turns[0].events[0].raw, 'inspect')
  assert.match(turns[0].source, /good\.jsonl:1$/)
})

const success = content => Response.json({ choices: [{ message: { content } }] })

test('Markdown, nested syntax, literal placeholder and long tokens round-trip', async t => {
  const source = '  - First\n  - [`src/main.js`](https://example.invalid/)\n\n```js\nconst x = 3\n```\n⟪P0⟫\n' + 'a'.repeat(700) + '\n'
  const protectedText = protectText(source)
  assert.equal(restoreText(protectedText.text, protectedText.values), source)
  const chunks = splitForTranslation(protectedText.text)
  assert.ok(chunks.every(c => c.length > 0 && c.length <= 320))
  assert.equal(chunks.join(''), protectedText.text)
  const calls = []
  t.mock.method(globalThis, 'fetch', async (_, req) => {
    const text = JSON.parse(req.body).messages.at(-1).content
    calls.push(text)
    return success(text)
  })
  assert.equal((await translateReasoning({ text: source, settings: {} })).zhBody, source)
  assert.ok(calls.every(c => c.length > 0 && c.length <= 320))
})

test('reject remote HTTP before fetch for translation and connection testing, including saved configurations', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected fetch') })
  for (const apiBase of ['http://example.com', 'http://localhost.example.com', 'http://127.0.0.1.example.com']) {
    const settings = { apiKey: 'sample', apiBase }
    await assert.rejects(translateReasoning({ text: 'sample', settings }), /HTTPS/)
    await assert.rejects(testConnection(settings), /HTTPS/)
  }
  for (const url of ['https://example.com', 'http://localhost:5000', 'http://127.0.0.1', 'http://[::1]']) assert.ok(validateApiBase(url))
  assert.equal(fetch.mock.callCount(), 0)
})

async function worker(t, size = 1, readChats, nativeChats = null) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const api = {}, events = {}, writes = []
  let time = 100000
  const saved = { apiKey: 'offline' }
  const host = { call: async (name, arg) => {
    if (name === 'storage.get') return { value: arg.key === 'settings' ? saved : null }
    if (name === 'storage.set') writes.push(structuredClone(arg))
    if (name === 'workspace.readContext') return { workspaceId: 'test' }
    if (name === 'workspace.list') return { workspaces: [{ id: 'test', path: '/test' }] }
  } }
  await activate({ host, panels: { handle: (k, v) => { api[k] = v } }, events: { on: (k, v) => { events[k] = v } }, commands: { register() {} } }, {
    nativeChats, now: () => time,
    readTranscripts: readChats ?? (async ({ onChat }) => {
      onChat({ id: 'only', title: 'test', updatedAt: time })
      return [{ id: 'turn', events: Array.from({ length: size }, (_, i) => ({ kind: 'reasoning', id: `r${i}`, raw: `sample ${i}` })) }]
    })
  })
  t.after(deactivate)
  await api.refresh()
  return { api, writes, async poll(elapsed = 0) {
    time += elapsed
    events['agent.status.changed']()
    t.mock.timers.tick(900)
    return api.refresh() // queue barrier after the scheduled background pass
  } }
}

test('manual refresh during translation preserves result and never persists raw turns', async t => {
  const { api, writes } = await worker(t)
  let start, finish
  const started = new Promise(resolve => { start = resolve })
  t.mock.method(globalThis, 'fetch', () => { start(); return new Promise(resolve => { finish = resolve }) })
  const translation = api.translateAll()
  await started
  const refresh = api.refresh()
  finish(success('译文'))
  await translation
  const state = await refresh
  assert.equal(state.turns[0].events[0].zhBody, '译文')
  assert.equal(state.status.translated, 1)
  assert.deepEqual(writes.filter(w => w.key === 'snapshot'), [{ key: 'snapshot', value: null }])
})

test('401 pauses all blocks and polls until key change', async t => {
  const { api, poll } = await worker(t, 2)
  let rejected = true
  const fetch = t.mock.method(globalThis, 'fetch', async () => rejected ? new Response('', { status: 401 }) : success('译文'))
  let state = await api.translateAll()
  assert.match(state.status.message, /鉴权失败/)
  assert.equal(state.status.failed, 1)
  assert.equal(state.status.pending, 1)
  await poll(60000)
  assert.equal(fetch.mock.callCount(), 1)
  rejected = false
  await api.saveSettings({ apiKey: 'corrected' })
  state = await poll()
  assert.equal(state.status.translated, 2)
  assert.equal(fetch.mock.callCount(), 3)
})

test('429 blocks subsequent requests until Retry-After', async t => {
  const { api, poll } = await worker(t, 2)
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => ++calls === 1 ? new Response('', { status: 429, headers: { 'retry-after': '60' } }) : success('译文'))
  assert.match((await api.translateAll()).status.message, /限流/)
  await poll(59000)
  assert.equal(calls, 1)
  assert.equal((await poll(1000)).status.translated, 2)
  assert.equal(calls, 3)
})

test('network failures back off and stop after three attempts', async t => {
  const { api, poll } = await worker(t)
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('network unavailable') })
  await api.translateAll()
  await poll(14000)
  assert.equal(fetch.mock.callCount(), 1)
  await poll(1000)
  await poll(30000)
  const state = await poll(120000)
  assert.equal(fetch.mock.callCount(), 3)
  assert.equal(state.status.failed, 1)
  assert.equal(state.status.translated, 0)
})

test('a timed-out request is counted as a failure and becomes eligible for retry', async t => {
  const { api, poll } = await worker(t)
  let start
  const started = new Promise(resolve => { start = resolve })
  let attempts = 0
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    if (++attempts > 1) return success('译文')
    start()
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  const translation = api.translateAll()
  await started
  t.mock.timers.tick(60000)
  const state = await translation
  assert.equal(state.status.failed, 1)
  assert.match(state.turns[0].events[0].zhBody, /超时/)
  assert.equal((await poll(15000)).status.translated, 1)
})

test('multiple chats in one workspace log have independent turn limits and selection', async t => {
  const f = await logs(t)
  const records = ['A', 'B'].flatMap(sessionId => [
    { cwd: f.workspace, sessionId, role: 'user', content: `Chat ${sessionId}` },
    { sessionId, role: 'assistant', content: [{ type: 'thinking', thinking: sessionId }] }
  ])
  await f.write('both', records)
  const chats = []
  await f.read({ onChat: c => chats.push(c), maxTurns: 1 })
  assert.deepEqual(chats.map(c => c.title), ['Chat A', 'Chat B'])
  const selected = await f.read({ onChat() {}, selectedChatId: chats[1].id, maxTurns: 1 })
  assert.deepEqual(selected.map(turn => turn.events[0].raw), ['B'])
})

test('manual and background translation use only the selected chat', async t => {
  const { api, poll } = await worker(t, 1, async ({ onChat, selectedChatId }) => {
    for (const id of ['A', 'B']) onChat({ id, title: id, updatedAt: 1 })
    const id = selectedChatId || 'A'
    return [{ id, events: [{ kind: 'reasoning', raw: id, id }] }]
  })
  const sent = []
  t.mock.method(globalThis, 'fetch', async (_, req) => { sent.push(JSON.parse(req.body).messages.at(-1).content); return success('译文') })
  assert.deepEqual((await poll()).turns, [])
  await api.translateAll()
  assert.deepEqual(sent, [])
  assert.equal((await api.selectChat({ id: 'B' })).turns[0].id, 'B')
  await poll()
  assert.deepEqual(sent, ['B'])
  await api.selectChat({ id: 'A' })
  assert.equal((await api.translateAll()).turns[0].id, 'A')
  assert.deepEqual(sent, ['B', 'A'])
})

test('desktop focus follows the selected tab, including a chat with no reasoning and a non-chat tab', async t => {
  let id = 'A'
  const chats = [{ id: 'A', title: 'first' }, { id: 'B', title: 'second' }]
  const native = {
    focus: () => ({ chats, id }), close() {},
    turns: (_, chat) => chat === 'A' ? [] : [{ id: 'B-turn', events: [{ id: 'B-item', raw: 'second', kind: 'reasoning' }] }]
  }
  const { api } = await worker(t, 1, () => assert.fail('unexpected file fallback'), native)
  t.mock.method(globalThis, 'fetch', async () => success('译文'))
  assert.deepEqual((await api.getState()).chats, chats)
  assert.deepEqual((await api.getState()).turns, [])
  for (const next of ['B', 'A', null]) {
    id = next
    t.mock.timers.tick(1000)
    // Let the focus timer's queued refresh and translation settle without a manual refresh.
    await new Promise(resolve => setImmediate(resolve))
    const state = await api.getState()
    assert.equal(state.following, true)
    assert.equal(state.selectedChatId, next)
    assert.equal(state.turns.length, next === 'B' ? 1 : 0)
  }
})

test('appearance settings persist theme and do not abort in-flight translations', async t => {
  const { api } = await worker(t)
  let start, finish
  const started = new Promise(resolve => { start = resolve })
  t.mock.method(globalThis, 'fetch', () => { start(); return new Promise(resolve => { finish = resolve }) })
  const translation = api.translateAll()
  await started
  assert.equal((await api.getState()).turns[0].events[0].state, 'translating')
  const updated = await api.saveSettings({ theme: 'dark', showOriginal: true })
  assert.equal(updated.theme, 'dark')
  assert.equal(updated.showOriginal, true)
  const fallback = await api.saveSettings({ theme: 'invalid' })
  assert.equal(fallback.theme, 'auto')
  finish(success('译文'))
  const state = await translation
  assert.equal(state.turns[0].events[0].state, 'done')
  assert.equal(state.turns[0].events[0].zhBody, '译文')
})

test('reasoning-only mode orders newest reasoning blocks first and keeps latest within limit', async t => {
  const f = await logs(t)
  const user = content => ({ role: 'user', cwd: f.workspace, content })
  const think = text => ({ role: 'assistant', cwd: f.workspace, content: [{ type: 'thinking', thinking: text }] })
  await f.write('order', [
    user('turn 1'), think('t1-1'), think('t1-2'),
    user('turn 2'), think('t2-1'), think('t2-2'), think('t2-3')
  ])
  const turns = await f.read({ reasoningOnly: true, maxReasoningPerTurn: 2 })
  assert.deepEqual(turns.map(turn => turn.prompt), ['turn 2', 'turn 1'])
  assert.deepEqual(turns[0].events.map(e => e.raw), ['t2-3', 't2-2'])
  assert.deepEqual(turns[1].events.map(e => e.raw), ['t1-2', 't1-1'])
})

test('normalizePlaceholders recovers common bracket variants without rewriting literals or hiding missing tokens', async t => {
  const source = 'Check `orca`, `orca-plugin.json`, `LICENSE` and `orca-plugin`.'
  t.mock.method(globalThis, 'fetch', async () => success('检查 《P0》、<P1>、【P2】 和 ⟪ p3 》 。'))
  const { zhBody } = await translateReasoning({ text: source, settings: {} })
  assert.equal(zhBody, '检查 `orca`、`orca-plugin.json`、`LICENSE` 和 `orca-plugin` 。')

  assert.equal(normalizePlaceholders('保留 <P0> 与 《P0》', 'Keep <P0> and ⟪P0⟫'), '保留 <P0> 与 ⟪P0⟫')

  t.mock.method(globalThis, 'fetch', async () => success('检查 《P0》 和 <P1>。'))
  await assert.rejects(translateReasoning({ text: source, settings: {} }), /占位符/)
})

test('openNativeChats resolves worktree-prefixed and path-matched workspace IDs and keeps newest reasoning first', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const dataDir = await mkdtemp(join(tmpdir(), 'cot-zh-orca-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  await mkdir(join(dataDir, 'profiles', 'local-default'), { recursive: true })

  const repoPath = join(dataDir, 'repo')
  const wid = `repo-uuid::${repoPath}`
  const profile = new DatabaseSync(join(dataDir, 'profiles', 'local-default', 'profile-state.db'))
  profile.exec('CREATE TABLE profile_state_document_parts (domain TEXT, part_key TEXT, payload TEXT)')
  const putPart = (key, value) => profile.prepare('INSERT INTO profile_state_document_parts VALUES (?, ?, ?)').run('workspaceSession', JSON.stringify(key), JSON.stringify(value))
  putPart(['activeWorkspaceExecutionHostId'], 'local')
  putPart(['activeWorktreeId'], wid)
  putPart(['activeGroupIdByWorktree', wid], 'g1')
  putPart(['tabGroups', wid], [{ id: 'g1', activeTabId: 'tab-1' }])
  putPart(['unifiedTabs', wid], [{ id: 'tab-1', entityId: 'chat-1', worktreeId: wid, contentType: 'agent-session', executionHostId: 'local', label: 'Demo' }])
  profile.close()

  const journal = new DatabaseSync(join(dataDir, 'agent-session-domain.db'))
  journal.exec('CREATE TABLE journal_chat_state (session_id TEXT, workspace_id TEXT, epoch TEXT)')
  journal.exec('CREATE TABLE journal_items (session_id TEXT, epoch TEXT, item_id TEXT, turn_item_id TEXT, kind TEXT, message_role TEXT, hidden INTEGER, root INTEGER, ordinal INTEGER, payload_json TEXT)')
  journal.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?)').run('chat-1', wid, 'ep1')
  const addUser = (itemId, ordinal, blocks) => journal.prepare('INSERT INTO journal_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'chat-1', 'ep1', itemId, null, 'message', 'user', 0, 1, ordinal, JSON.stringify({ body: { blocks } })
  )
  const addReasoning = (itemId, ordinal, text, turnId = 'turn-1') => journal.prepare('INSERT INTO journal_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'chat-1', 'ep1', itemId, turnId, 'message', 'reasoning', 0, 1, ordinal, JSON.stringify({ observedAt: 1_700_000_001_000, body: { completedAt: 1_700_000_005_000, blocks: [{ type: 'text', text }] } })
  )
  addUser('u1', 1, [{ type: 'text', text: '[Image #1] 第一问' }, { type: 'image-ref', path: 'a.png' }])
  addReasoning('i1', 2, 'older', 'turn-1')
  addReasoning('i2', 3, 'newer', 'turn-1')
  addUser('u-empty', 4, [{ type: 'text', text: '无思考的提问' }])
  addUser('u2', 5, [{ type: 'text', text: '第二问<system-reminder>x</system-reminder>' }])
  addReasoning('i3', 6, 'latest', 'turn-2')
  journal.close()

  const nc = await openNativeChats(dataDir)
  assert.ok(nc)
  try {
    for (const [idArg, pathArg] of [[`worktree:${wid}`, null], ['opaque-id', repoPath]]) {
      const focus = nc.focus(idArg, pathArg)
      assert.equal(focus?.id, 'chat-1')
      const turns = nc.turns(idArg, 'chat-1', pathArg)
      assert.deepEqual(turns.map(turn => turn.prompt), ['第二问', '[图片] 第一问'])
      assert.deepEqual(turns[0].events.map(e => e.raw), ['latest'])
      assert.equal(turns[0].events[0].duration, 4)
      assert.deepEqual(turns[1].events.map(e => e.raw), ['newer', 'older'])
    }
  } finally {
    nc.close()
  }
})

test('latest turn defaults to expanded while older turns collapse unless manually toggled', async t => {
  let incoming = [
    { id: 't2', prompt: 'Question 2', events: [{ kind: 'reasoning', id: 'r2', raw: 'two' }] },
    { id: 't1', prompt: 'Question 1', events: [{ kind: 'reasoning', id: 'r1', raw: 'one' }] }
  ]
  const { api } = await worker(t, 1, async ({ onChat }) => {
    onChat({ id: 'only', title: 'test', updatedAt: 1 })
    return incoming
  })
  let state = await api.refresh()
  assert.deepEqual(state.turns.map(turn => [turn.id, turn.collapsed]), [['t2', false], ['t1', true]])

  await api.setCollapsed({ id: 't1', collapsed: false })
  state = await api.refresh()
  assert.deepEqual(state.turns.map(turn => [turn.id, turn.collapsed]), [['t2', false], ['t1', false]])

  incoming = [{ id: 't3', prompt: 'Question 3', events: [{ kind: 'reasoning', id: 'r3', raw: 'three' }] }, ...incoming]
  state = await api.refresh()
  assert.deepEqual(state.turns.map(turn => [turn.id, turn.collapsed]), [['t3', false], ['t2', true], ['t1', false]])
})




