import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, isAbsolute, resolve, sep } from 'node:path'
import { hashText } from './cache.mjs'
import { cleanUserPrompt } from './native-chats.mjs'

// Remember only file metadata, never transcript content, for unrelated recent files.
const excludedFiles = new Map()

function defaultRoots() {
  const home = homedir()
  return [
    join(home, '.claude', 'projects'),
    join(home, '.claude', 'transcripts'),
    join(home, '.codex', 'sessions'),
    join(home, '.codex', 'log'),
    join(home, '.local', 'share', 'opencode'),
    join(home, '.config', 'opencode'),
    join(home, '.deepseek'),
    join(home, '.config', 'deepseek')
  ]
}

function normalizeRoots(extra, roots) {
  roots = [...roots]
  if (typeof extra === 'string') {
    for (const line of extra.split(/[\n,;]+/)) {
      const value = line.trim()
      if (value) roots.push(value.startsWith('~') ? join(homedir(), value.slice(1)) : value)
    }
  } else if (Array.isArray(extra)) {
    roots.push(...extra.filter(Boolean))
  }
  return [...new Set(roots)]
}

async function walk(dir, out, depth = 0) {
  if (depth > 8) return
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.jsonl') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await walk(full, out, depth + 1)
      continue
    }
    if (!/\.(jsonl|json|log)$/i.test(entry.name)) continue
    try {
      const info = await stat(full)
      if (!info.isFile()) continue
      out.push({ path: full, mtime: info.mtimeMs, size: info.size })
    } catch { /* ignore */ }
  }
}

function blockText(block) {
  if (typeof block === 'string') return block
  if (!block || typeof block !== 'object') return ''
  for (const key of ['thinking', 'reasoning', 'analysis', 'text', 'content', 'value']) {
    const value = block[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return ''
}

function classifyBlock(block) {
  const type = String(block?.type || '').toLowerCase()
  if (['thinking', 'reasoning', 'analysis', 'redacted_thinking'].includes(type)) {
    return { kind: 'reasoning', text: blockText(block) }
  }
  if (['tool_use', 'tool_call', 'function_call'].includes(type)) {
    const name = block.name || block.function?.name || block.tool || 'tool'
    const input = block.input || block.arguments || ''
    const text = `${name} ${typeof input === 'string' ? input : JSON.stringify(input)}`.trim()
    return { kind: /edit|write|patch/i.test(name) ? 'edit' : /bash|shell|command|exec/i.test(name) ? 'command' : 'tool', text: text.slice(0, 220) }
  }
  if (['text', 'output', 'input_text', 'output_text'].includes(type)) {
    return { kind: 'text', text: blockText(block) }
  }
  return { kind: 'unknown', text: blockText(block) }
}

function contentBlocks(value) {
  if (typeof value === 'string') return [{ kind: 'text', text: value }]
  if (Array.isArray(value)) return value.flatMap(item => {
    if (typeof item === 'string') return [{ kind: 'text', text: item }]
    const classified = classifyBlock(item)
    return classified.text ? [classified] : []
  })
  if (value && typeof value === 'object') {
    const classified = classifyBlock(value)
    return classified.text ? [classified] : []
  }
  return []
}

function parseRecord(record, fallbackTime) {
  if (!record || typeof record !== 'object') return null
  const timestamp = normalizeTimestamp(record.timestamp || record.createdAt || record.ts || fallbackTime)
  const payload = record.payload
  if (record.type === 'response_item' && payload) {
    if (payload.type === 'message') return { role: payload.role, blocks: contentBlocks(payload.content), timestamp }
    if (payload.type === 'reasoning') {
      const blocks = (Array.isArray(payload.summary) ? payload.summary : [])
        .filter(item => item?.type === 'summary_text' && typeof item.text === 'string')
        .map(item => ({ kind: 'reasoning', text: item.text }))
      return { role: 'assistant', blocks, timestamp }
    }
    if (payload.type === 'function_call') return { role: 'assistant', blocks: [classifyBlock(payload)], timestamp }
    return null
  }
  if (record.type === 'event_msg' && payload) {
    const isUser = payload.type === 'user_message'
    if (!isUser && !['agent_message', 'agent_reasoning'].includes(payload.type)) return null
    const text = payload.text ?? payload.message
    if (typeof text !== 'string') return null
    const kind = payload.type === 'agent_reasoning' ? 'reasoning' : 'text'
    return { role: isUser ? 'user' : 'assistant', blocks: [{ kind, text }], timestamp }
  }
  const message = record.message && typeof record.message === 'object' ? record.message : null
  const role = String(record.role || message?.role || record.type || '').toLowerCase()
  const content = record.content ?? message?.content ?? record.delta?.content ?? record.text ?? message?.text
  const blocks = contentBlocks(content)
  if (!blocks.length && /think|reason|analy/.test(role)) {
    const text = blockText(record)
    if (text) blocks.push({ kind: 'reasoning', text })
  }
  if (!blocks.length) return null
  return {
    role,
    blocks,
    timestamp
  }
}

function normalizeTimestamp(value) {
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  const numeric = Number(value)
  if (!Number.isFinite(numeric) || numeric <= 0) return Date.now()
  return numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric)
}

function formatTimestamp(value) {
  const timestamp = normalizeTimestamp(value)
  const date = new Date(timestamp)
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
}

function durationOf(start, end) {
  const a = normalizeTimestamp(start)
  const b = normalizeTimestamp(end)
  if (!a || !b || b < a) return 0
  return Math.max(1, Math.round((b - a) / 1000))
}

function groupChatRecords(records, path) {
  const groups = new Map()
  let current = path
  for (const [index, record] of records.entries()) {
    if (!record || typeof record !== 'object') continue
    const id = record.type === 'session_meta' ? record.payload?.id : record.sessionId ?? record.session_id
    if (typeof id === 'string' && id.trim()) current = id
    if (!groups.has(current)) groups.set(current, [])
    groups.get(current).push({ record, line: index + 1 })
  }
  return groups
}

export async function readRecentTranscripts({
  extraRoots = '',
  roots: baseRoots = defaultRoots(),
  workspacePath = '',
  lookbackHours = 24,
  reasoningOnly = false,
  onChat,
  selectedChatId = null,
  maxFiles = 80,
  maxTurns = 20,
  maxReasoningPerTurn = 12
} = {}) {
  if (!workspacePath || !isAbsolute(workspacePath)) return []
  const workspace = resolve(workspacePath)
  const roots = normalizeRoots(extraRoots, baseRoots)
  const files = []
  for (const root of roots) await walk(root, files)
  const cutoff = Date.now() - Math.max(1, Number(lookbackHours) || 24) * 3600_000
  const recent = files.filter(file => file.mtime >= cutoff && file.size < 20_000_000)
  const inside = (root, path) => {
    const rel = relative(root, path)
    return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  }
  const candidates = recent.sort((a, b) => b.mtime - a.mtime)
  const belongs = record => {
    const cwd = record.cwd ?? record.payload?.cwd
    return typeof cwd === 'string' && isAbsolute(cwd) ? inside(workspace, resolve(cwd)) : null
  }
  const seenFiles = new Set()
  const fileLimit = Math.max(1, Number(maxFiles) || 80)
  let matched = 0
  let firstChatId = null

  const turns = []
  let current = null

  const newTurn = (prompt, source, timestamp) => {
    current = {
      id: `turn-${hashText(`${source}:${prompt}`).slice(0, 12)}`,
      prompt: String(prompt || '').slice(0, 500),
      source,
      timestamp,
      summary: '',
      final: '',
      events: []
    }
    fileTurns.push(current)
  }

  let fileTurns
  for (const file of candidates) {
    if (seenFiles.has(file.path)) continue
    seenFiles.add(file.path)
    const stamp = `${workspace}\0${file.mtime}\0${file.size}`
    if (excludedFiles.get(file.path) === stamp) continue
    let raw
    try { raw = await readFile(file.path, 'utf8') } catch { continue }
    const records = raw.split(/\r?\n/).map(line => {
      try { return JSON.parse(line) } catch { return null }
    })
    const scopes = records.filter(r => r && typeof r === 'object').map(belongs)
    if (scopes.includes(false) || (!scopes.includes(true) && !inside(workspace, file.path))) {
      excludedFiles.set(file.path, stamp)
      if (excludedFiles.size > 2048) excludedFiles.delete(excludedFiles.keys().next().value)
      continue
    }
    let matchedFile = false
    for (const [sessionKey, entries] of groupChatRecords(records, file.path)) {
      const chatId = hashText(`${workspace}\0${sessionKey}`)
      const chatRecords = entries.map(entry => entry.record)
      const parsedRecords = chatRecords.map(r => parseRecord(r, file.mtime))
      const firstUser = parsedRecords.find(r => ['user', 'human'].includes(r?.role))
      const firstPrompt = firstUser?.blocks.filter(b => b.kind === 'text').map(b => b.text).join('\n').trim() || ''
      if (/^Name this chat from the user's first request\.\s+Write a short,/i.test(firstPrompt)) continue
      if (onChat) {
        if (!parsedRecords.some(r => r?.blocks.some(b => b.kind === 'reasoning' && b.text.trim()))) continue
        const title = firstPrompt.replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, '').trim().replace(/\s+/g, ' ').slice(0, 64)
        onChat({ id: chatId, title: title || '聊天', updatedAt: file.mtime })
        matchedFile = true
        firstChatId ??= chatId
        if (chatId !== (selectedChatId || firstChatId)) continue
      }
      // Codex may store both an event and a response item for the same message.
      const mirrored = new Map()
      for (let i = 0; i < chatRecords.length; i++) {
        if (chatRecords[i]?.type !== 'response_item') continue
        const parsed = parsedRecords[i]
        for (const block of parsed?.blocks || []) {
          const key = JSON.stringify([parsed.role, block.kind, block.text])
          mirrored.set(key, (mirrored.get(key) || 0) + 1)
        }
      }
      current = null
      fileTurns = []
      for (let i = 0; i < chatRecords.length; i += 1) {
        const record = chatRecords[i]
        const parsed = parsedRecords[i]
        if (parsed && record.type === 'event_msg') {
          const block = parsed.blocks[0]
          const key = JSON.stringify([parsed.role, block.kind, block.text])
          if (mirrored.get(key) > 0) { mirrored.set(key, mirrored.get(key) - 1); continue }
        }
        if (!parsed) continue
        const source = `${file.path}:${entries[i].line}`
        const isUser = parsed.role === 'user' || parsed.role === 'human'
        const reasoning = parsed.blocks.filter(b => b.kind === 'reasoning' && b.text.trim())
        const text = parsed.blocks.filter(b => b.kind === 'text' && b.text.trim())
        const tools = reasoningOnly ? [] : parsed.blocks.filter(b => ['tool', 'command', 'edit'].includes(b.kind) && b.text.trim())

        if (isUser && text.length) {
          const prompt = cleanUserPrompt(text.map(b => ({ type: 'text', text: b.text })))
          if (prompt && !record.isMeta) newTurn(prompt, source, parsed.timestamp)
          continue
        }
        if (!current && !reasoning.length && !tools.length) continue
        if (!current) newTurn('当前会话', source, parsed.timestamp)

        for (const block of reasoning) {
          if (!reasoningOnly && current.events.filter(e => e.kind === 'reasoning').length >= maxReasoningPerTurn) break
          const rawText = block.text.trim()
          const id = `r-${hashText(`${source}:${rawText}`).slice(0, 14)}`
          if (current.events.some(e => e.id === id)) continue
          const last = current.events[current.events.length - 1]
          if (last?.kind === 'reasoning') last.duration = durationOf(last._start, parsed.timestamp)
          current.events.push({
            id,
            kind: 'reasoning',
            raw: rawText,
            enHeading: '',
            enBody: rawText,
            zhHeading: '',
            zhBody: '',
            duration: durationOf(current.timestamp, parsed.timestamp),
            time: formatTimestamp(parsed.timestamp),
            _start: parsed.timestamp,
            state: 'pending'
          })
        }
        for (const block of tools) {
          const id = `e-${hashText(`${source}:${block.text}`).slice(0, 14)}`
          if (current.events.some(e => e.id === id)) continue
          current.events.push({ id, kind: block.kind, text: block.text })
        }
        if (!reasoningOnly && text.length && !isUser) current.final = text.map(b => b.text).join('\n').slice(0, 1000)
      }
      if (reasoningOnly) {
        fileTurns = fileTurns
          .map(turn => ({ ...turn, events: turn.events.slice(-maxReasoningPerTurn).reverse() }))
          .filter(turn => turn.events.length > 0)
      }
      if (fileTurns.length) {
        turns.push(...fileTurns.slice(-maxTurns).reverse())
        matchedFile = true
      }
    }
    if (matchedFile) matched++
    if (matched >= fileLimit || (!onChat && turns.length >= maxTurns)) break
  }

  return turns.slice(0, Math.max(1, Number(maxTurns) || 20)).map(turn => ({
    ...turn,
    events: turn.events.map(({ _start, ...event }) => event)
  }))
}
