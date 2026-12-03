const GLOSSARY = [
  'worktree → 工作树',
  'agent → 智能体',
  'tool call → 工具调用',
  'transcript → 会话记录',
  'reasoning / thinking → 推理 / 思考',
  'diff → 差异',
  'commit → 提交',
  'hook → 钩子',
  'terminal → 终端'
].join('\n')

const SYSTEM_PROMPT = `你是代码智能体思考链的翻译任务。把英文推理文本翻译成简体中文。
要求：
1. 只输出译文，不要解释、不要加标题、不要加引号。
2. 保留 Markdown 结构、换行、列表符号、代码块和链接语法。
3. 占位符形如 ⟪P0⟫、⟪P1⟫，必须原样保留，绝不翻译或改写。
4. 代码、命令、文件路径、URL、版本号、标识符、数字原样保留。
5. 术语按术语表统一；术语表没有覆盖的专业词可保留英文。
术语表：
${GLOSSARY}`

export function validateApiBase(value) {
  const url = new URL(value)
  const local = ['localhost', '[::1]'].includes(url.hostname) || /^127(?:\.\d+){3}$/.test(url.hostname)
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('远程接口必须使用 HTTPS，本机回环地址可使用 HTTP')
  }
  return url
}

function normalizeEndpoint(apiBase) {
  const url = validateApiBase(apiBase || 'https://api.deepseek.com/v1')
  let path = url.pathname.replace(/\/+$/, '')
  if (!path && url.hostname === 'api.deepseek.com') path = '/v1'
  if (!path.endsWith('/chat/completions')) path += '/chat/completions'
  url.pathname = path
  return url.href
}

export function protectText(text) {
  const protectedValues = []
  const placeholder = value => {
    const token = `⟪P${protectedValues.length}⟫`
    protectedValues.push(value)
    return token
  }
  const patterns = [
    /```[\s\S]*?```/,
    /\[[^\]\n]*\]\([^)\n]+\)/,
    /`[^`\n]+`/,
    /\bhttps?:\/\/[^\s)\]}]+/,
    /\\\\?\ufffd/,
    /\\u[0-9a-f]{4}/,
    /\b(?:[A-Za-z]:\\)?[\w.@-]+(?:[\\/][\w.@-]+)+\.[A-Za-z0-9]+\b/,
    /\b[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*){1,}\b/,
    /⟪P\d+⟫/,
    /~~~[\s\S]*?~~~/
  ]
  const pattern = new RegExp(patterns.map(item => item.source).join('|'), 'gi')
  const out = String(text || '').replace(pattern, placeholder)
  return { text: out, values: protectedValues }
}

export function restoreText(text, values) {
  return String(text || '').replace(/⟪P(\d+)⟫/g, (_, index) => {
    const value = values[Number(index)]
    return value ?? `⟪P${index}⟫`
  })
}

export function splitForTranslation(text, maxChars = 320) {
  if (!Number.isInteger(maxChars) || maxChars < 2) throw new RangeError('maxChars 必须为至少 2 的整数')
  const chunks = []
  let rest = String(text || '')
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars)
    const last = [...window.matchAll(/\s+/g)].at(-1)
    let end = last ? last.index + last[0].length : maxChars
    const tokenStart = window.lastIndexOf('⟪', end - 1)
    if (tokenStart >= 0) {
      const token = rest.slice(tokenStart).match(/^⟪P\d+⟫/)
      if (token && tokenStart + token[0].length > end) end = tokenStart || token[0].length
    }
    if (/[\uD800-\uDBFF]/.test(rest[end - 1]) && /[\uDC00-\uDFFF]/.test(rest[end])) end--
    chunks.push(rest.slice(0, end))
    rest = rest.slice(end)
  }
  if (rest) chunks.push(rest)
  return chunks
}

async function requestTranslation({ chunk, settings, signal }) {
  const endpoint = normalizeEndpoint(settings.apiBase || 'https://api.deepseek.com/v1')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(10, Number(settings.timeoutMs) || 60) * 1000)
  const onAbort = () => controller.abort()
  signal?.addEventListener?.('abort', onAbort)
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${settings.apiKey || ''}`
      },
      body: JSON.stringify({
        model: settings.model || 'deepseek-chat',
        temperature: 0.2,
        max_tokens: 1200,
        stream: false,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: chunk }
        ]
      }),
      signal: controller.signal
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      const error = new Error(`翻译接口 HTTP ${res.status}：${detail.slice(0, 200)}`)
      error.status = res.status
      const retry = res.headers.get('retry-after')
      if (retry) error.retryAfterMs = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now()
      throw error
    }
    const data = await res.json()
    const output = data?.choices?.[0]?.message?.content
    if (typeof output !== 'string' || !output.trim()) throw new Error('DeepSeek API 返回空内容')
    return output.trim()
  } catch (error) {
    if (controller.signal.aborted && !signal?.aborted) throw new Error('翻译请求超时')
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

const PLACEHOLDER_VARIANTS = /(?:⟪|《|〈|⟨|«|‹|<<|<|【|\[\[|\[)\s*[Pp]\s*(\d+)\s*(?:⟫|》|〉|⟩|»|›|>>|>|】|\]\]|\])/g

export function normalizePlaceholders(output, sourceChunk) {
  const expected = new Set([...String(sourceChunk || '').matchAll(/⟪P(\d+)⟫/g)].map(m => m[1]))
  if (!expected.size) return output
  return String(output || '').replace(PLACEHOLDER_VARIANTS, (match, index) => {
    if (!expected.has(index) || match === `⟪P${index}⟫` || String(sourceChunk).includes(match)) return match
    return `⟪P${index}⟫`
  })
}

export async function translateChunk({ chunk, settings, cache, fingerprint, signal }) {
  const key = `tr:${fingerprint}:${hash(chunk)}`
  const cached = cache?.get?.(key)
  if (cached) return cached
  let output = await requestTranslation({ chunk, settings, signal })
  const tokens = value => (value.match(/⟪P\d+⟫/g) || []).sort().join('|')
  if (tokens(chunk) !== tokens(output)) {
    output = normalizePlaceholders(output, chunk)
    if (tokens(chunk) !== tokens(output)) throw new Error('译文未完整保留占位符，请重新翻译')
  }
  cache?.set?.(key, output)
  return output
}

function hash(value) {
  let h = 2166136261
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

export async function translateReasoning({ text, settings, cache, fingerprint, signal }) {
  const { text: protectedText, values } = settings.termProtection === false ? { text, values: [] } : protectText(text)
  const chunks = splitForTranslation(protectedText)
  const results = []
  for (const chunk of chunks) {
    if (signal?.aborted) throw new Error('aborted')
    const body = chunk.trim()
    if (!body) { results.push(chunk); continue }
    const start = chunk.indexOf(body)
    const output = await translateChunk({ chunk: body, settings, cache, fingerprint, signal })
    results.push(chunk.slice(0, start) + output + chunk.slice(start + body.length))
  }
  const translated = restoreText(results.join(''), values)
  const firstLine = translated.split(/[\n。]/).find(Boolean) || translated
  return {
    zhBody: translated,
    zhHeading: firstLine.slice(0, 48)
  }
}

export async function testConnection(settings) {
  const endpoint = normalizeEndpoint(settings.apiBase || 'https://api.deepseek.com/v1')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 60000)
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${settings.apiKey || ''}`
      },
      body: JSON.stringify({
        model: settings.model || 'deepseek-chat',
        temperature: 0,
        max_tokens: 8,
        stream: false,
        messages: [{ role: 'user', content: 'Reply with OK only.' }]
      }),
      signal: controller.signal
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      return { ok: false, error: `HTTP ${res.status}: ${detail.slice(0, 160)}` }
    }
    const data = await res.json()
    return { ok: Boolean(data?.choices?.[0]?.message?.content), error: null }
  } catch (error) {
    return { ok: false, error: controller.signal.aborted ? '等待 DeepSeek 响应超过 60 秒，请检查网络或代理后重试' : error?.message || String(error) }
  } finally {
    clearTimeout(timer)
  }
}
