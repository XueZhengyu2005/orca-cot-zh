import { openNativeChats } from './lib/native-chats.mjs'
import { readRecentTranscripts } from './lib/transcript.mjs'
import { translateReasoning, testConnection, validateApiBase } from './lib/translator.mjs'
import { LruCache, hashText } from './lib/cache.mjs'

const DEFAULT_SETTINGS = {
  apiKey: '',
  apiBase: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  autoTranslate: true,
  showOriginal: false,
  theme: 'auto',
  fontSize: 13,
  uiFontSize: 13,
  termProtection: true,
  transcriptRoots: '',
  lookbackHours: 24,
  timeoutMs: 60
}

const PROMPT_VERSION = 'cot-zh-v2'

let stopWorker = null

function publicSettings(settings) {
  return {
    ...settings,
    apiKey: settings.apiKey ? `sk-${'*'.repeat(24)}` : '',
    apiKeySet: Boolean(settings.apiKey)
  }
}

function mergeSettings(oldSettings, incoming = {}) {
  const next = { ...oldSettings }
  for (const [key, value] of Object.entries(incoming || {})) {
    if (!(key in DEFAULT_SETTINGS)) continue
    if (key === 'apiKey' && typeof value === 'string' && value.includes('****')) continue
    if (key === 'theme') {
      next.theme = ['auto', 'light', 'dark'].includes(value) ? value : 'auto'
      continue
    }
    next[key] = key === 'fontSize' || key === 'uiFontSize' ? Math.min(18, Math.max(13, Math.round(Number(value)) || 13)) : value
  }
  return next
}

function draftSettings(saved, input) {
  const next = mergeSettings(saved, input)
  next.apiBase = String(next.apiBase || '').trim() || DEFAULT_SETTINGS.apiBase
  const url = validateApiBase(next.apiBase)
  if (new URL(saved.apiBase || DEFAULT_SETTINGS.apiBase).origin !== url.origin && next.apiKey && (!input?.apiKey || input.apiKey.includes('****'))) {
    throw new Error('接口地址已跨域更改，请重新输入该服务的 API Key')
  }
  return next
}

function countStatus(turns) {
  let total = 0
  let translated = 0
  let pending = 0
  let failed = 0
  for (const turn of turns) {
    for (const event of turn.events) {
      if (event.kind !== 'reasoning') continue
      total += 1
      if (event.state === 'done') translated += 1
      else if (event.state === 'error') failed += 1
      else pending += 1
    }
  }
  return { total, translated, pending, failed }
}

export default async function activate(orca, deps = {}) {
  let settings = { ...DEFAULT_SETTINGS }
  let snapshot = { turns: [], status: { busy: false, message: '准备中', total: 0, translated: 0, pending: 0 }, lastUpdated: Date.now() }
  let cache = new LruCache({ max: 600 })
  let queue = Promise.resolve()
  let active = true
  let refreshTimer, pollTimer, focusTimer
  let workspaceId = null
  let following = false
  const nativeChats = deps.nativeChats !== undefined ? deps.nativeChats : await openNativeChats()
  let controller = new AbortController()
  let authBlocked = false
  let rateLimitUntil = 0
  let backgroundQueued = false
  const readTranscripts = deps.readTranscripts ?? readRecentTranscripts
  const chatChoices = new Map()
  const manualTurns = new Map()
  let workspace = null
  let chats = []
  let selectedChatId = null
  const now = deps.now ?? Date.now
  stopWorker?.()
  stopWorker = () => {
    active = false
    controller.abort()
    clearInterval(pollTimer)
    clearInterval(focusTimer)
    nativeChats?.close()
    clearTimeout(refreshTimer)
  }

  function enqueue(task) {
    const signal = controller.signal
    const job = queue.then(() => active && !signal.aborted ? task() : undefined)
    queue = job.catch(error => { if (active && !signal.aborted) setStatus(false, error.message) })
    return job
  }

  const storageGet = async (key) => {
    try {
      const result = await orca.host.call('storage.get', { key })
      return result?.value ?? null
    } catch { return null }
  }
  const storageSet = async (key, value) => {
    try { await orca.host.call('storage.set', { key, value }) } catch { /* ignore */ }
  }
  const setStatus = (busy, message) => {
    const counts = countStatus(snapshot.turns)
    snapshot.status = { busy, message, authBlocked, rateLimited: rateLimitUntil > now(), ...counts }
    snapshot.lastUpdated = Date.now()
  }
  const currentState = () => ({
    turns: snapshot.turns,
    status: snapshot.status,
    lastUpdated: snapshot.lastUpdated,
    settings: publicSettings(settings),
    workspacePath: workspace, chats, selectedChatId, following
  })

  async function resolveWorkspacePath() {
    try {
      const context = await orca.host.call('workspace.readContext', {})
      if (!context?.workspaceId) return null
      const list = await orca.host.call('workspace.list', { includeStatus: false })
      const match = list?.workspaces?.find(w => w.id === context.workspaceId)
      return match?.path ? { path: match.path, id: match.id, local: !match.hostId || match.hostId === 'local' } : null
    } catch { return null }
  }

  function mergeTurns(incoming) {
    const oldById = new Map(snapshot.turns.map(turn => [turn.id, turn]))
    return incoming.map((turn, index) => ({
      ...turn,
      collapsed: manualTurns.has(turn.id) ? manualTurns.get(turn.id) : index > 0,
      events: turn.events.map(event => {
        if (event.kind !== 'reasoning') return event
        const before = oldById.get(turn.id)?.events?.find(old => old.id === event.id)
        if (before && before.raw === event.raw) {
          const { zhHeading, zhBody, state, time, attempts, retryAt } = before
          return { ...event, zhHeading, zhBody, state, time, attempts, retryAt }
        }
        return { ...event, state: 'pending' }
      })
    }))
  }

  async function refresh() {
    if (!active) return
    const signal = controller.signal
    setStatus(true, '正在读取会话记录…')
    try {
      const context = await resolveWorkspacePath() ?? nativeChats?.activeWorkspace()
      const workspacePath = context?.path ?? null
      if (signal.aborted) return false
      workspaceId = context?.local ? context.id : null
      const layout = workspaceId && nativeChats?.focus(workspaceId, workspacePath)
      if (layout || (following && workspace === workspacePath)) {
        following = true
        workspace = workspacePath
        chats = layout?.chats || []
        selectedChatId = layout?.id || null
        snapshot.turns = selectedChatId ? mergeTurns(nativeChats.turns(workspaceId, selectedChatId, workspacePath)) : []
        showSummary()
        return snapshot.turns.length > 0
      }
      following = false
      const choice = chatChoices.get(workspacePath)
      const discovered = new Map()
      const turns = await readTranscripts({
        selectedChatId: choice,
        onChat(chat) { if (!discovered.has(chat.id)) discovered.set(chat.id, chat) },
        extraRoots: settings.transcriptRoots,
        workspacePath,
        lookbackHours: settings.lookbackHours,
        reasoningOnly: true,
        maxTurns: 20,
        maxReasoningPerTurn: 12
      })
      if (!active || signal.aborted) return false
      workspace = workspacePath
      chats = [...discovered.values()]
      selectedChatId = choice ? (discovered.has(choice) ? choice : null) : (chats.length === 1 ? chats[0].id : null)
      if (selectedChatId) chatChoices.set(workspace, selectedChatId)
      snapshot.turns = selectedChatId ? mergeTurns(turns) : []
      showSummary()
      return snapshot.turns.length > 0
    } catch (error) {
      if (signal.aborted) return false
      snapshot.turns = []
      setStatus(false, `读取会话记录失败：${error?.message || String(error)}`)
    }
  }

  function showSummary() {
    const { total, translated, pending, failed } = countStatus(snapshot.turns)
    let message = `已翻译 ${translated}/${total} 块`
    if (following && !selectedChatId) message = '请切换到聊天标签'
    else if (chats.length && !selectedChatId) message = '请选择要读取的聊天'
    else if (!snapshot.turns.length) message = '暂无可读取的思考块'
    else if (!settings.apiKey) message = '未配置 API Key，仅显示原文'
    else {
      if (failed) message += `，${failed} 块失败`
      if (pending) message += `，${pending} 块待翻译`
      if (authBlocked) message += '。鉴权失败，请检查 API Key 后重试'
      else if (rateLimitUntil > now()) message += '。接口限流，稍后重试'
    }
    setStatus(false, message)
  }

  async function translatePending({ onlyId, background = false, forceAll = false } = {}) {
    const signal = controller.signal
    if (!active || (background && !settings.autoTranslate)) return
    if (!settings.apiKey) return
    const fingerprint = hashText(`${settings.apiBase}|${settings.model}|${PROMPT_VERSION}|${settings.termProtection ? 1 : 0}`)
    if ((background && authBlocked) || rateLimitUntil > now()) { showSummary(); return }
    for (const turn of snapshot.turns) {
      for (const event of turn.events) {
        if (!active || signal.aborted) return
        if (event.kind !== 'reasoning' || (onlyId ? event.id !== onlyId : !forceAll && event.state === 'done')) continue
        if (background && event.state === 'error' && (!event.retryAt || event.retryAt > now())) continue
        const prevState = event.state
        event.state = 'translating'
        setStatus(true, '正在调用 DeepSeek 翻译…')
        try {
          const result = await translateReasoning({
            text: event.raw,
            settings,
            cache: onlyId ? { set: (key, value) => cache.set(key, value) } : cache,
            signal,
            fingerprint
          })
          if (signal.aborted) { event.state = prevState; return }
          event.zhHeading = result.zhHeading
          event.zhBody = result.zhBody
          event.state = 'done'
          event.time = '刚刚'
          event.attempts = 0
          event.retryAt = 0
        } catch (error) {
          if (signal.aborted || !active) { event.state = prevState; return }
          event.state = 'error'
          event.zhBody = error?.message || '翻译失败'
          event.zhHeading = ''
          event.attempts = (event.attempts || 0) + 1
          event.retryAt = 0
          if (error.status === 401 || error.status === 403) {
            authBlocked = true
            showSummary()
            return
          }
          const delay = Math.max(15_000 * 2 ** Math.min(event.attempts - 1, 3), error.retryAfterMs || 0)
          const transient = !error.status || error.status === 408 || error.status === 429 || error.status >= 500
          if (transient && event.attempts < 3) event.retryAt = now() + delay
          if (error.status === 429) {
            rateLimitUntil = now() + delay
            showSummary()
            return
          }
        }
      }
    }
    showSummary()
  }

  function scheduleTranslate(delay = 250) {
    if (!active) return
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      if (backgroundQueued) return
      backgroundQueued = true
      enqueue(async () => {
        if (await refresh()) await translatePending({ background: true })
      }).finally(() => { backgroundQueued = false }).catch(() => {})
    }, delay)
  }

  async function translateAll() {
    if (!settings.apiKey) {
      setStatus(false, '请先在设置里填写 DeepSeek API Key')
      return currentState()
    }
    await enqueue(async () => {
      authBlocked = false
      for (const turn of snapshot.turns) {
        for (const event of turn.events) {
          if (event.kind === 'reasoning') event.attempts = 0
        }
      }
      await translatePending({ forceAll: true })
    })
    return currentState()
  }

  async function retryBlock(id) {
    if (!id || !settings.apiKey) return currentState()
    await enqueue(async () => {
      authBlocked = false
      await translatePending({ onlyId: id })
    })
    return currentState()
  }

  async function setCollapsed(input) {
    if (input?.all) {
      const val = Boolean(input.collapsed)
      for (const turn of snapshot.turns) {
        turn.collapsed = val
        manualTurns.set(turn.id, val)
      }
      snapshot.lastUpdated = Date.now()
      return currentState()
    }
    const id = input?.id
    if (!id) return
    const val = Boolean(input?.collapsed)
    manualTurns.set(id, val)
    const turn = snapshot.turns.find(item => item.id === id)
    if (turn) turn.collapsed = val
  }

  async function togglePanel() {
    try {
      await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error?.message || String(error) }
    }
  }

  async function saveSettings(input) {
    const next = draftSettings(settings, input)
    await orca.host.call('storage.set', { key: 'settings', value: next })
    const serviceChanged = ['apiKey', 'apiBase', 'model', 'termProtection'].some(key => next[key] !== settings[key])
    const pipelineChanged = serviceChanged || ['autoTranslate', 'transcriptRoots', 'lookbackHours', 'timeoutMs'].some(key => next[key] !== settings[key])
    settings = next
    if (pipelineChanged) {
      controller.abort()
      controller = new AbortController()
      if (serviceChanged) {
        authBlocked = false
        rateLimitUntil = 0
        for (const turn of snapshot.turns) {
          for (const event of turn.events) {
            if (event.kind === 'reasoning') Object.assign(event, { state: 'pending', zhHeading: '', zhBody: '', attempts: 0, retryAt: 0 })
          }
        }
      }
      scheduleTranslate()
      setStatus(false, '设置已保存')
    } else {
      snapshot.lastUpdated = Date.now()
    }
    return publicSettings(settings)
  }

  function registerPanelHandlers() {
    orca.panels.handle('selectChat', async input => {
      if (following) throw new Error('正在跟随当前聊天')
      if (!workspace || !chats.some(chat => chat.id === input?.id)) throw new Error('聊天列表已更新，请刷新后重选')
      controller.abort()
      controller = new AbortController()
      selectedChatId = input.id
      chatChoices.set(workspace, selectedChatId)
      manualTurns.clear()
      snapshot.turns = []
      setStatus(true, '正在读取所选聊天…')
      await enqueue(refresh)
      scheduleTranslate()
      return currentState()
    })
    orca.panels.handle('getState', async () => currentState())
    orca.panels.handle('getSettings', async () => publicSettings(settings))
    orca.panels.handle('saveSettings', async (input) => saveSettings(input))
    orca.panels.handle('testConnection', async input => testConnection(draftSettings(settings, input)))
    orca.panels.handle('translateAll', async () => translateAll())
    orca.panels.handle('retryBlock', async (input) => retryBlock(input?.id))
    orca.panels.handle('setCollapsed', async (input) => setCollapsed(input))
    orca.panels.handle('refresh', async () => { await enqueue(refresh); return currentState() })
    orca.panels.handle('togglePanel', async () => togglePanel())
  }

  function registerCommands() {
    orca.commands.register('cotZh.translateAll', async () => { await translateAll(); return { ok: true } })
    orca.commands.register('cotZh.togglePanel', async () => togglePanel())
  }

  const savedSettings = await storageGet('settings')
  if (savedSettings) settings = mergeSettings(settings, savedSettings)
  // Clear the obsolete raw transcript snapshot left by previous versions.
  await storageSet('snapshot', null)
  const savedCache = await storageGet('translation-cache')
  if (savedCache) cache = LruCache.fromJSON(savedCache, 600)
  cache.onPersist = (value) => storageSet('translation-cache', value)

  registerPanelHandlers()
  registerCommands()
  orca.events.on('agent.status.changed', () => scheduleTranslate(900))
  orca.events.on('workspace.changed', () => {
    if (!active) return
    controller.abort()
    controller = new AbortController()
    snapshot.turns = []
    workspace = null
    workspaceId = null
    following = false
    chats = []
    selectedChatId = null
    manualTurns.clear()
    setStatus(false, '正在切换工作区…')
    scheduleTranslate(600)
  })
  if (nativeChats) focusTimer = setInterval(() => {
    if (!following || !workspaceId) return
    let layout
    try { layout = nativeChats.focus(workspaceId, workspace) } catch { /* clear stale focus on a transient read error */ }
    if ((layout?.id || null) === selectedChatId) return
    controller.abort()
    controller = new AbortController()
    selectedChatId = layout?.id || null
    chats = layout?.chats || []
    manualTurns.clear()
    snapshot.turns = []
    setStatus(true, '正在跟随聊天…')
    enqueue(async () => { if (await refresh()) await translatePending({ background: true }) }).catch(() => {})
  }, 1000)
  pollTimer = setInterval(() => scheduleTranslate(1200), 15_000)
  scheduleTranslate(800)
}

export function deactivate() {
  stopWorker?.()
  stopWorker = null
}
