import { join, resolve } from 'node:path'
import { homedir } from 'node:os'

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
    const messages = journal.prepare(`SELECT i.item_id, i.turn_item_id, i.payload_json FROM journal_items i
      JOIN journal_chat_state s ON s.session_id=i.session_id AND s.epoch=i.epoch
      WHERE s.workspace_id=? AND i.session_id=? AND i.kind='message' AND i.message_role='reasoning'
        AND i.hidden=0 AND i.root=1 ORDER BY i.ordinal DESC LIMIT 240`)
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
        const turns = new Map()
        for (const row of messages.all(wid, chatId)) {
          const item = JSON.parse(row.payload_json)
          const raw = item.body?.blocks?.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim()
          if (!raw) continue
          const id = `${chatId}/${row.turn_item_id || row.item_id}`
          if (!turns.has(id)) {
            if (turns.size >= 20) break
            turns.set(id, { id, events: [] })
          }
          const events = turns.get(id).events
          if (events.length < 12) events.push({ id: `${chatId}/${row.item_id}`, kind: 'reasoning', raw, enBody: raw, state: 'pending' })
        }
        return [...turns.values()]
      }
    }
  } catch { journal?.close(); profile?.close(); return null }
}
