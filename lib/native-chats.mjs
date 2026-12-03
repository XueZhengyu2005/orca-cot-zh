import { join, resolve } from 'node:path'
import { homedir } from 'node:os'

function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

export function cleanUserPrompt(blocks = []) {
  const list = Array.isArray(blocks) ? blocks : []
  const hasImage = list.some(b => b && b.type && b.type !== 'text') || list.some(b => /\[Image #\d+\]/i.test(b?.text || ''))
  const raw = list
    .filter(b => b?.type === 'text' && typeof b.text === 'string')
    .map(b => b.text)
    .join('\n')
    .replace(/<(?:system-reminder|local-command-caveat|command-name|command-message|command-args|local-command-stdout)\b[^>]*>[\s\S]*?(?:<\/(?:system-reminder|local-command-caveat|command-name|command-message|command-args|local-command-stdout)>|$)/gi, '')
    .replace(/\[Image:\s*source:[^\]]*\]/gi, '')
    .replace(/\[Image #\d+\]\s*/gi, '')
    .trim()
  const deduped = [...new Set(raw.split(/\n+/).map(s => s.trim()).filter(Boolean))].join(' ')
  if (deduped) return (hasImage ? `[图片] ${deduped}` : deduped).slice(0, 500)
  return hasImage ? '[图片消息]' : ''
}

// Optional adapter for Orca's local desktop profile. Older runtimes use the log reader.
export async function openNativeChats(dataDir = process.env.ORCA_USER_DATA_PATH || (process.platform === 'win32' ? join(process.env.APPDATA || homedir(), 'orca') : null)) {
  if (!dataDir) return null
  let profile, journal
  try {
    const { DatabaseSync } = await import('node:sqlite')
    profile = new DatabaseSync(join(dataDir, 'profiles', 'local-default', 'profile-state.db'), { readOnly: true })
    journal = new DatabaseSync(join(dataDir, 'agent-session-domain.db'), { readOnly: true })
    const part = profile.prepare("SELECT payload FROM profile_state_document_parts WHERE domain='workspaceSession' AND part_key=?")
    const readPart = (...key) => JSON.parse(part.get(JSON.stringify(key))?.payload || 'null')
    const messages = journal.prepare(`SELECT i.item_id, i.turn_item_id, i.message_role, i.payload_json FROM journal_items i
      JOIN journal_chat_state s ON s.session_id=i.session_id AND s.epoch=i.epoch
      WHERE s.workspace_id=? AND i.session_id=? AND i.kind='message' AND i.message_role IN ('user', 'reasoning')
        AND i.hidden=0 AND i.root=1 ORDER BY i.ordinal DESC LIMIT 480`)
    const samePath = (a, b) => {
      if (!a || !b) return false
      const ra = resolve(a)
      const rb = resolve(b)
      return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
    }
    const resolveWorktreeId = (workspaceId, workspacePath = null) => {
      if (workspaceId && Array.isArray(readPart('unifiedTabs', workspaceId))) return workspaceId
      const stripped = typeof workspaceId === 'string' ? workspaceId.replace(/^worktree:/, '') : null
      if (stripped && stripped !== workspaceId && Array.isArray(readPart('unifiedTabs', stripped))) return stripped
      if (workspacePath) {
        const activeId = readPart('activeWorktreeId')
        const idx = typeof activeId === 'string' ? activeId.indexOf('::') : -1
        if (idx >= 0 && samePath(activeId.slice(idx + 2), workspacePath) && Array.isArray(readPart('unifiedTabs', activeId))) {
          return activeId
        }
      }
      return workspaceId
    }
    return {
      close() { profile.close(); journal.close() },
      activeWorkspace() {
        if (readPart('activeWorkspaceExecutionHostId') !== 'local') return null
        const id = readPart('activeWorktreeId')
        return id ? { id, local: true, path: null } : null
      },
      focus(workspaceId, workspacePath = null) {
        const wid = resolveWorktreeId(workspaceId, workspacePath)
        const groupId = readPart('activeGroupIdByWorktree', wid)
        const tabs = readPart('unifiedTabs', wid)
        if (!Array.isArray(tabs)) return null
        const group = readPart('tabGroups', wid)?.find(g => g.id === groupId)
        const chats = tabs.filter(t => t.worktreeId === wid && t.contentType === 'agent-session' && t.executionHostId === 'local')
          .map(t => ({ id: t.entityId, tabId: t.id, title: t.customLabel || t.label || '聊天' }))
        return { chats, id: chats.find(t => t.tabId === group?.activeTabId)?.id || null }
      },
      turns(workspaceId, chatId, workspacePath = null) {
        const wid = resolveWorktreeId(workspaceId, workspacePath)
        const turns = []
        let pendingGroup = null
        for (const row of messages.all(wid, chatId)) {
          const item = JSON.parse(row.payload_json)
          if (row.message_role === 'user') {
            if (!pendingGroup) continue
            const prompt = cleanUserPrompt(item.body?.blocks)
            if (!prompt) continue
            pendingGroup.id = `${chatId}/user:${row.item_id}`
            pendingGroup.prompt = prompt
            pendingGroup = null
            continue
          }
          const raw = item.body?.blocks?.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim()
          if (!raw) continue
          if (!pendingGroup) {
            if (turns.length >= 20) break
            pendingGroup = { id: `${chatId}/${row.turn_item_id || row.item_id}`, prompt: '', events: [] }
            turns.push(pendingGroup)
          } else if (row.turn_item_id) {
            pendingGroup.id = `${chatId}/${row.turn_item_id}`
          }
          if (pendingGroup.events.length < 12) {
            const startMs = toMs(item.observedAt)
            const endMs = toMs(item.body?.completedAt)
            const duration = startMs && endMs && endMs > startMs ? Math.max(1, Math.round((endMs - startMs) / 1000)) : 0
            const ts = endMs || startMs
            pendingGroup.events.push({
              id: `${chatId}/${row.item_id}`,
              kind: 'reasoning',
              raw,
              enBody: raw,
              duration,
              time: ts ? new Date(ts).toISOString() : '',
              state: 'pending'
            })
          }
        }
        return turns.map(turn => ({ ...turn, prompt: turn.prompt || '当前会话' }))
      }
    }
  } catch { journal?.close(); profile?.close(); return null }
}
