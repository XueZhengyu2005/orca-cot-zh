import { createHash } from 'node:crypto'

export function hashText(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex')
}

export class LruCache {
  constructor({ max = 600, onPersist = null } = {}) {
    this.max = max
    this.map = new Map()
    this.onPersist = onPersist
  }

  get(key) {
    if (!this.map.has(key)) return null
    const value = this.map.get(key)
    this.map.delete(key)
    this.map.set(key, value)
    return value
  }

  set(key, value) {
    if (this.map.has(key)) this.map.delete(key)
    this.map.set(key, value)
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value
      this.map.delete(oldest)
    }
    this.onPersist?.(this.toJSON())
  }

  has(key) {
    return this.map.has(key)
  }

  toJSON() {
    return Object.fromEntries(this.map.entries())
  }

  static fromJSON(data, max = 600) {
    const cache = new LruCache({ max })
    const entries = data && typeof data === 'object' ? Object.entries(data) : []
    for (const [key, value] of entries.slice(-max)) cache.map.set(key, value)
    return cache
  }
}
