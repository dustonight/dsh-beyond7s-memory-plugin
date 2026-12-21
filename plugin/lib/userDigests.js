// v0.5.5（D169）：自我区的用户消息摘要卡与按需深读。
//
// 设计边界：
// - 用户消息到达时只记指针 {session, seq, at}，不复制正文、不调模型；
// - 写日记/做梦前，才按指针去 DSH 会话档案取原文，用一次独立小调用生成摘要卡；
// - 卡只写「用户说了什么」+ 可选「用户反应」，不写用户画像、敏感细节、原话；
// - AI 在草稿第一行点名「深读：m3,m7」时，最多取 5 条原文，第二次调用重写；
// - 原文只在内存过一遍，不落盘；summary 卡与指针存 memory/self/user-digests/。

import path from 'node:path'
import { ensureDir, readText, atomicWrite, nowIso, serialQueue } from './util.js'

const DIGEST_DIR = 'user-digests'
const PENDING_FILE = 'pending.jsonl'
const DIGESTS_FILE = 'digests.jsonl'
const DEFAULT_PENDING_CAP = 200
const DEFAULT_DIGEST_CAP = 600

export const DIGEST_SYSTEM = [
  '你在为一个 AI 的「自我区」整理用户消息摘要，只做镜子，不写用户小传。',
  '每条摘要只写「用户说了什么/要什么」，一句，最多 60 字；不写用户画像、不写评价、不记敏感信息、不抄原话。',
  '如果用户对 AI 有明显反应（纠正/补充/认可/打断），在 reaction 字段填其中一个词；没有就留空。',
  '只输出 JSONL：每行一个 {"ref":"m1","summary":"...","reaction":""}；不要解释、不要代码块、不要多余文字。',
].join('\n')

export function digestKey(sessionId, seq) {
  const session = String(sessionId || '').trim()
  const n = Number(seq)
  if (!session || !Number.isInteger(n) || n < 0) return ''
  return `${session}#${n}`
}

function clampLimit(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(200, Math.max(1, Math.floor(n)))
}

function collapse(text, max) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max)
}

// 「用户反应」只保留四个有限标签，避免模型把自由文本写成用户评价。
function normalizeReaction(value) {
  const raw = String(value || '')
  for (const label of ['纠正', '补充', '认可', '打断']) {
    if (raw.includes(label)) return label
  }
  return ''
}

// 从一段模型输出里尽量提取 JSON 对象：支持 JSONL、JSON 数组、{digests:[...]}、带围栏。
function extractDigestObjects(text) {
  const raw = String(text || '').trim()
  if (!raw) return []
  const cleaned = raw
    .replace(/^```(?:jsonl?|json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim()
  const tryParse = (value) => {
    try { return JSON.parse(value) } catch { return undefined }
  }
  // 整体是数组或 {digests:[]} 的情况优先。
  const whole = tryParse(cleaned)
  if (Array.isArray(whole)) return whole
  if (whole && Array.isArray(whole.digests)) return whole.digests
  if (whole && Array.isArray(whole.items)) return whole.items
  const start = cleaned.indexOf('[')
  const end = cleaned.lastIndexOf(']')
  if (start >= 0 && end > start) {
    const array = tryParse(cleaned.slice(start, end + 1))
    if (Array.isArray(array)) return array
  }
  // 逐行 JSONL（容忍行首编号、行尾逗号）。
  const rows = []
  for (const line of cleaned.split(/\r?\n/)) {
    const left = line.indexOf('{')
    const right = line.lastIndexOf('}')
    if (left < 0 || right <= left) continue
    let body = line.slice(left, right + 1).trim()
    if (body.endsWith(',')) body = body.slice(0, -1)
    const parsed = tryParse(body)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rows.push(parsed)
  }
  return rows
}

export function buildDigestPrompt(messages = [], { maxChars = 12_000, perMessageChars = 1_500 } = {}) {
  const used = []
  const blocks = []
  let total = 0
  for (const message of Array.isArray(messages) ? messages : []) {
    const key = digestKey(message && message.session, message && message.seq)
    const text = collapse(message && message.text, perMessageChars)
    if (!key || !text) continue
    const ref = `m${used.length + 1}`
    const block = `[${ref}] 会话 ${String(message.session).slice(-8)} 第 ${Number(message.seq)} 条：${text}`
    if (blocks.length > 0 && total + block.length > maxChars) break
    blocks.push(block)
    total += block.length + 1
    used.push({
      ref,
      key,
      session: String(message.session),
      seq: Number(message.seq),
      at: message.at || null,
    })
  }
  const prompt = [
    '下面是我最近收到的用户消息（编号只用于本次摘要，不是用户资料）：',
    blocks.length ? blocks.join('\n') : '（没有可摘要的消息）',
    '',
    '请为每条消息输出一行 JSON：',
    '{"ref":"m1","summary":"一句摘要（最多 60 字）","reaction":""}',
    'reaction 只能是「纠正」「补充」「认可」「打断」之一，或空字符串；没有明显反应就留空。',
    '不要输出编号以外的内容，不要写用户画像，不要抄原话，不要解释。',
  ].join('\n')
  return { prompt, used, omitted: Math.max(0, (Array.isArray(messages) ? messages.length : 0) - used.length) }
}

export function parseDigestOutput(text, used = []) {
  const byRef = new Map()
  const byKey = new Map()
  for (const item of Array.isArray(used) ? used : []) {
    if (!item) continue
    if (item.ref) byRef.set(String(item.ref), item)
    if (item.key) byKey.set(String(item.key), item)
  }
  const objects = extractDigestObjects(text)
  const records = []
  const seen = new Set()
  let invalid = 0
  for (const object of objects) {
    const source = byRef.get(String(object && object.ref)) || byKey.get(String(object && object.key))
    if (!source) { invalid += 1; continue }
    const summary = collapse(object && (object.summary || object.text), 60)
    if (!summary) { invalid += 1; continue }
    if (seen.has(source.key)) { invalid += 1; continue }
    seen.add(source.key)
    records.push({
      session: source.session,
      seq: source.seq,
      at: source.at || null,
      summary,
      reaction: normalizeReaction(object && object.reaction),
      generated_at: nowIso(),
    })
  }
  return { records, invalid, rawCount: objects.length }
}

function digestCardTime(at, now = new Date()) {
  const date = at ? new Date(at) : null
  if (!date || Number.isNaN(date.getTime())) return ''
  const bj = new Date(date.getTime() + 8 * 3600_000)
  const pad = (n) => String(n).padStart(2, '0')
  const day = `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())}`
  const clock = `${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`
  const today = new Date(now.getTime() + 8 * 3600_000)
  const todayDay = `${today.getUTCFullYear()}-${pad(today.getUTCMonth() + 1)}-${pad(today.getUTCDate())}`
  const yest = new Date(now.getTime() + 8 * 3600_000 - 86400_000)
  const yesterday = `${yest.getUTCFullYear()}-${pad(yest.getUTCMonth() + 1)}-${pad(yest.getUTCDate())}`
  if (day === todayDay) return `今天 ${clock}`
  if (day === yesterday) return `昨天 ${clock}`
  return `${day} ${clock}`
}

export function formatDigestCards(cards = [], { now = new Date() } = {}) {
  const list = Array.isArray(cards) ? cards.filter(Boolean) : []
  if (!list.length) return '（暂无用户消息摘要）'
  return list.map((card, index) => {
    const ref = `m${index + 1}`
    const reaction = card.reaction ? `（用户反应：${card.reaction}）` : ''
    const summary = collapse(card.summary, 60) || '（摘要为空）'
    const when = digestCardTime(card.at, now)
    const stamp = when ? `（${when}）` : ''
    return `- [${ref}]${stamp} ${summary}${reaction}`
  }).join('\n')
}

// 只认正文第一行的「深读：m1,m3」；最多 max 条，返回去掉标记后的正文。
export function parseDeepReadRefs(body, { max = 5 } = {}) {
  const raw = String(body || '')
  const lines = raw.split(/\r?\n/)
  const first = lines.findIndex((line) => line.trim())
  if (first < 0) return { refs: [], body: raw, requested: 0, overflow: 0 }
  const match = lines[first].match(/^\s*(?:深读|深讀)\s*[:：]\s*(.*)$/)
  if (!match) return { refs: [], body: raw, requested: 0, overflow: 0 }
  const requested = []
  for (const item of match[1].matchAll(/m(\d+)/gi)) {
    const ref = `m${Number(item[1])}`
    if (!requested.includes(ref)) requested.push(ref)
  }
  const limit = Number.isFinite(Number(max)) ? Math.max(0, Math.floor(Number(max))) : 5
  const refs = requested.slice(0, limit)
  const bodyText = lines.slice(0, first).concat(lines.slice(first + 1)).join('\n').trim()
  return { refs, body: bodyText, requested: requested.length, overflow: Math.max(0, requested.length - limit) }
}

export function buildDeepReadPrompt({ kind = 'diary', draft = '', originals = [] } = {}) {
  const label = kind === 'dream' ? '做梦' : '日记'
  const originalsText = (Array.isArray(originals) ? originals : []).map((item) => {
    return `【${item.ref}】${collapse(item.text, 1_200)}`
  }).join('\n')
  return [
    `这是你刚才写的${label}第一版草稿：`,
    collapse(draft, 6_000),
    '',
    '你点名要深读的用户原文（只用于这次重写，不要复述原文，不要写用户资料）：',
    originalsText || '（没有可用的原文）',
    '',
    `请重写完整的${label}：保留第一版里仍然成立的内容；只把原文中与「我当时怎么回应」直接相关的细节写进来；仍然只写第一人称的我自己；不要写用户画像、敏感信息或用户原话；不要再输出「深读：」标记。直接输出正文。`,
  ].join('\n')
}

export class UserDigestStore {
  constructor({ root, maxPending = DEFAULT_PENDING_CAP, maxDigests = DEFAULT_DIGEST_CAP } = {}) {
    this.dir = path.join(root, 'self', DIGEST_DIR)
    this.pendingFile = path.join(this.dir, PENDING_FILE)
    this.digestsFile = path.join(this.dir, DIGESTS_FILE)
    this.maxPending = Math.max(20, Math.floor(Number(maxPending) || DEFAULT_PENDING_CAP))
    this.maxDigests = Math.max(50, Math.floor(Number(maxDigests) || DEFAULT_DIGEST_CAP))
    this.queue = serialQueue()
  }

  async init() {
    await ensureDir(this.dir)
  }

  async #read(file) {
    const text = await readText(file, '')
    if (!text) return []
    const rows = []
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const value = JSON.parse(line)
        if (value && typeof value === 'object') rows.push(value)
      } catch {
        // 坏行跳过；不因为一行坏数据阻塞整个队列。
      }
    }
    return rows
  }

  async #write(file, rows) {
    await ensureDir(this.dir)
    const text = rows.length ? `${rows.map((row) => JSON.stringify(row)).join('\n')}\n` : ''
    await atomicWrite(file, text)
  }

  // 用户消息到达时调用：只追加指针，不读正文。
  async appendPending({ session, seq, at = nowIso() } = {}) {
    const key = digestKey(session, seq)
    if (!key) return { added: false, dropped: 0, reason: 'invalid-key' }
    return this.queue(async () => {
      const rows = await this.#read(this.pendingFile)
      if (rows.some((row) => digestKey(row.session, row.seq) === key)) {
        return { added: false, dropped: 0, reason: 'duplicate' }
      }
      rows.push({ session: String(session), seq: Number(seq), at })
      let dropped = 0
      let next = rows
      if (rows.length > this.maxPending) {
        dropped = rows.length - this.maxPending
        next = rows.slice(-this.maxPending)
      }
      await this.#write(this.pendingFile, next)
      return { added: true, dropped, reason: '' }
    })
  }

  // 待摘要队列：最旧在前，保证先到先摘要。
  async pending({ limit = 20 } = {}) {
    const rows = await this.#read(this.pendingFile)
    const n = clampLimit(limit, 20)
    return rows.slice(0, n)
  }

  // 摘要卡：最近的在最后，便于提示词按时间顺序展示。
  async recent({ limit = 20 } = {}) {
    const rows = await this.#read(this.digestsFile)
    const n = clampLimit(limit, 20)
    return rows.slice(-n)
  }

  // 摘要成功：写 digests、从 pending 移除对应指针（同一事务内尽量先写卡再删队列）。
  async complete(records = []) {
    const valid = (Array.isArray(records) ? records : [])
      .map((record) => ({ ...record, key: digestKey(record && record.session, record && record.seq) }))
      .filter((record) => record.key && record.summary)
    if (!valid.length) return { added: 0, pending: (await this.#read(this.pendingFile)).length }
    return this.queue(async () => {
      const pending = await this.#read(this.pendingFile)
      const digests = await this.#read(this.digestsFile)
      const existing = new Set(digests.map((row) => digestKey(row.session, row.seq)).filter(Boolean))
      const added = []
      for (const record of valid) {
        if (existing.has(record.key)) continue
        existing.add(record.key)
        added.push(record)
      }
      const nextDigests = [...digests, ...added].slice(-this.maxDigests)
      const done = new Set(valid.map((record) => record.key))
      const nextPending = pending.filter((row) => !done.has(digestKey(row.session, row.seq)))
      await this.#write(this.digestsFile, nextDigests)
      await this.#write(this.pendingFile, nextPending)
      return { added: added.length, pending: nextPending.length }
    })
  }

  // 原文永久读不到时，连续失败多次后丢弃指针，避免队列被坏指针堵住。
  async dropPending(keys = []) {
    const set = new Set((Array.isArray(keys) ? keys : []).filter(Boolean))
    if (!set.size) return 0
    return this.queue(async () => {
      const pending = await this.#read(this.pendingFile)
      const next = pending.filter((row) => !set.has(digestKey(row.session, row.seq)))
      await this.#write(this.pendingFile, next)
      return pending.length - next.length
    })
  }

  async counts() {
    const [pending, digests] = await Promise.all([
      this.#read(this.pendingFile),
      this.#read(this.digestsFile),
    ])
    return { pending: pending.length, digests: digests.length }
  }
}
