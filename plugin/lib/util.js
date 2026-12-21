// 通用工具：ULID、原子写、串行队列、消息文本提取。
// 设计依据：01 §5.3（原子写 + 单写队列）、11 §2（id 为 ULID）。

import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

// ULID：10 位时间戳 + 16 位随机，字典序即时间序。
export function ulid(now = Date.now()) {
  let t = now
  let ts = ''
  for (let i = 0; i < 10; i += 1) {
    ts = B32[t % 32] + ts
    t = Math.floor(t / 32)
  }
  const bytes = randomBytes(16)
  let rand = ''
  for (let i = 0; i < 16; i += 1) rand += B32[bytes[i] % 32]
  return ts + rand
}

export const nowIso = () => new Date().toISOString()

// 文件型存储的 id 白名单：只允许字母数字开头，后面是字母数字/点/下划线/短横线。
// 禁止斜杠、反斜杠与 `..`，避免拼接 `<dir>/<id>.json` 时越出目录。
export const SAFE_FILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/

export function safeFileId(id) {
  const value = String(id == null ? '' : id)
  if (!SAFE_FILE_ID_RE.test(value) || value.includes('..')) return null
  return value
}

export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))

export async function ensureDir(dir) {
  await mkdir(dir, { recursive: true })
}

// 原子写：先写临时文件再 rename，避免半截文件。
export async function atomicWrite(file, text) {
  await ensureDir(path.dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  const handle = await open(tmp, 'w')
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(tmp, file)
}

export async function readText(file, fallback = null) {  try {
    const text = await readFile(file, 'utf8')
    // 兼容 Windows 编辑器/PS 5.1 写出的 BOM：settings.json 带 BOM 会让 JSON.parse 失败并静默回退默认值。
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  } catch {
    return fallback
  }
}

export async function removeFile(file) {
  await rm(file, { force: true })
}

// 串行队列：所有写操作排队执行，避免并发写坏真相。
export function serialQueue() {
  let tail = Promise.resolve()
  return (fn) => {
    const run = tail.then(fn, fn)
    tail = run.catch(() => {})
    return run
  }
}

export function messageText(message) {
  if (!message) return ''
  if (typeof message.text === 'string') return message.text
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n')
  }
  return ''
}

// 兼容不同事件负载形状，尽量取出正文。
export function eventMessageText(event) {
  const data = event && event.data ? event.data : {}
  if (typeof data.text === 'string') return data.text
  if (typeof data.content === 'string') return data.content
  if (Array.isArray(data.content)) return messageText({ content: data.content })
  if (data.message) return messageText(data.message)
  return ''
}

// 从一句用户话里粗略抽取检索关键词（M1 规则版；M2 换模型巩固）。
export function guessTopicKeys(text) {
  const parts = String(text || '')
    .split(/[，。；、！？,.;!?\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 12)
  const keys = []
  for (const part of parts) {
    if (!keys.includes(part)) keys.push(part)
    if (keys.length >= 5) break
  }
  return keys
}

// v0.5.0（P140/D162）：后台模型调用的 TokenUsage 采集。
// DSH 的 llm.stream 在结束时发一个 type:'usage' 的 chunk，字段可能挂在 chunk 或 chunk.usage 上；
// 这里只保留数字字段，缺少 usage 时返回 null（调用方回退到旧的字符估算）。
export const USAGE_FIELDS = ['inputTokens', 'outputTokens', 'totalTokens', 'reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens']

export function mergeUsage(acc = null, usage = null) {
  if (!usage || typeof usage !== 'object') return acc
  const out = acc ? { ...acc } : {}
  let touched = false
  for (const key of USAGE_FIELDS) {
    const value = usage[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value
      touched = true
    }
  }
  return touched ? out : acc
}

// v0.5.1（P161）：后台模型调用前统一检查路由是否就绪。
// v0.5.0 的自我任务漏了这个检查，llm.stream 收到 provider=undefined，任务全部失败。
export function hasBackgroundRoute(route) {
  return Boolean(route && route.provider && route.model)
}

// v0.5.14：子代理判定只认 DSH 契约里声明过的 SessionHeader 字段。
// `session.origin` 不是 Session 的字段（P163 已记录），旧写法在 rc.5 上恒 false。
export function isSubagentSession(session, includeSubagents = false) {
  if (includeSubagents) return false
  const header = (session && session.header) || session || null
  if (!header) return false
  return header.origin === 'subagent' || (Number.isInteger(header.delegationDepth) && header.delegationDepth > 0)
}

// v0.5.4（P163）：路由的两个来源统一收敛。
// rc.5 的 agent/pre-step 携带官方声明的 modelSelection；agent/request 不在 rc.5 事件目录里
// （实测仍触发），只作兜底。只接受 provider/model 都是非空字符串，脏对象一律当没有。
export function routeFromSelection(selection) {
  if (!selection || typeof selection !== 'object') return null
  const provider = typeof selection.provider === 'string' ? selection.provider.trim() : ''
  const model = typeof selection.model === 'string' ? selection.model.trim() : ''
  return provider && model ? { provider, model } : null
}

// v0.5.4（P163）：agent/request 只补空，不覆盖 pre-step 记下的主路由。
// 后台任务（观察/日记/审计）复用同一个 lastRoute；若每次请求都覆盖，后台自己的模型调用
// 会把纸条改成后台模型，下一件后台事可能跟着用错。主对话每步都会刷新，兜底只在缺时写。
export function requestFallbackRoute(current, callConfig) {
  if (hasBackgroundRoute(current)) return current
  return routeFromSelection(callConfig) || null
}

// v0.5.4（P163）：session/event 在 rc.5 是 (session, event) 两参；旧版/未来单参时只有 event。
// 按形状判断而不是按参数个数：事件看 type 是否为字符串，会话看 id 是否为字符串。
// 这样未来若变成 (event, 额外参数) 或三参，也不会把额外参数误当事件。
export function sessionEventArgs(a, b) {
  const isEvent = (value) => Boolean(value && typeof value === 'object' && typeof value.type === 'string')
  if (isEvent(b)) {
    return { session: a && typeof a === 'object' && typeof a.id === 'string' ? a : null, event: b }
  }
  if (isEvent(a)) return { session: null, event: a }
  return { session: null, event: null }
}

// 统一 complete 的返回：老实现返回 string，新实现返回 { text, usage }。
export function normalizeCompletion(result) {
  if (result && typeof result === 'object') {
    return {
      text: String(result.text || ''),
      usage: mergeUsage(null, result.usage),
    }
  }
  return { text: String(result || ''), usage: null }
}

// 把多个 usage 累加（同名字段直接相加；只加出现过的字段）。
export function sumUsage(target = {}, usage = null) {
  if (!usage || typeof usage !== 'object') return target
  for (const key of USAGE_FIELDS) {
    const value = usage[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      target[key] = Number(target[key] || 0) + value
    }
  }
  return target
}
