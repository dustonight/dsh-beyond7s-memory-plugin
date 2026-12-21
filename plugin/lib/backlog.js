// 冲突案件与积压（v0.4.0 L2 第一批，D118/D137）。
//
// 冲突不自动删：把"看起来互相矛盾"的几条记忆打包成一个"案件"，交给用户决定。
// 处理选项（D137）：
//   keep-a        以 A 为准（其余标记 disputed/archived，由调用方执行）
//   keep-b        以 B 为准
//   keep-both     都保留（标 disputed，互相不覆盖，注入时谨慎）
//   different-period 不同时期（加 situation 时间线索，按时间线并存）
//   mark-error    标为错误（降置信/refuted）
//
// 本模块只负责"记录 + 决策"，不直接改卡；执行由巩固引擎/HTTP 的后续步骤按 choice 落地。

import path from 'node:path'
import { readdir } from 'node:fs/promises'
import { atomicWrite, ensureDir, nowIso, readText, serialQueue, ulid } from './util.js'
import { isClassificationMeta } from './capture.js'

export const CONFLICT_CHOICES = ['keep', 'keep-a', 'keep-b', 'keep-both', 'different-period', 'mark-error', 'reconcile']
export const CONFLICT_STATUSES = ['open', 'decided', 'dismissed']

const SAFE_ID_RE = /^case-[A-Za-z0-9._-]{1,80}$/

// v0.4.8.10（P147）：冲突案件入库去重用的确定性判据。
// 卡片重叠是最可靠的信号（同一批卡被两条创建路径反复"发现"）；主题相似度只作
// 有交集时的辅助判据，避免"饮品偏好"和"想换饮品"这类同义标题被拆成两案。
const CARD_OVERLAP_RATIO = 0.5
const SUBJECT_SIM_MIN = 0.6
const MERGE_CARDS_MAX = 8

function charBigrams(text) {
  const clean = String(text || '').replace(/\s+/g, '')
  const grams = new Set()
  for (let index = 0; index + 1 < clean.length; index += 1) grams.add(clean.slice(index, index + 2))
  return grams
}

function subjectSimilarity(a, b) {
  const left = charBigrams(a)
  const right = charBigrams(b)
  if (left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const gram of left) if (right.has(gram)) shared += 1
  return shared / Math.min(left.size, right.size)
}

function cardIdList(cards) {
  return (Array.isArray(cards) ? cards : [])
    .map((card) => String(card && card.id ? card.id : ''))
    .filter(Boolean)
}

function sameCardSet(left, right) {
  if (left.length !== right.length) return false
  const set = new Set(left)
  return right.every((id) => set.has(id))
}

function sharedCardCount(left, right) {
  const set = new Set(right)
  let shared = 0
  for (const id of left) if (set.has(id)) shared += 1
  return shared
}

function safeJson(text, fallback = null) {
  if (!text) return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

export class ConflictStore {
  constructor({ root }) {
    this.dir = path.join(root, 'conflicts')
    this.queue = serialQueue()
  }

  async init() {
    await ensureDir(this.dir)
  }

  fileOf(id) {
    return path.join(this.dir, `${id}.json`)
  }

  // v0.4.8.10（P147）：入库即去重/合并。
  // 冲突有两条创建路径（L2 归纳 conflicts、合并判断 conflict），每轮整理会重复
  // "发现"同一批卡的冲突；如果每次都新建，面板会被同一议题刷屏（用户 m16441）。
  // 判重规则（确定性、零 token）：
  //   1. 卡片集合完全相同       → 直接复用已有案件，不再新建；
  //   2. 有交集且重叠比例足够    → 并入已有案件（卡片并集，保留原 status/decision）；
  //   3. 无交集                  → 新建（"卡片不同但同议题"留给 P149 模型语义合并）。
  async add({ subject, cards, source = 'consolidate', reason = '' }) {
    await this.init()
    // P159（v0.5.0）：分类归属问题不是事实冲突——"人生规划该算工作还是表画像"这类争议
    // 不该占用冲突页；确定性过滤，零 token。识别为归类语义时直接跳过，由调用方记事件。
    const misuseText = [String(subject || ''), String(reason || ''), ...(cards || []).map((card) => String((card && card.body) || ''))].join('\n')
    if (isClassificationMeta(misuseText)) return { skipped: 'misuse' }
    return this.queue(async () => {
      const incoming = (cards || []).slice(0, 6).map((card) => ({
        id: card.id,
        body: String(card.body || '').slice(0, 300),
        type: card.type || 'fact',
        status: card.status || 'active',
      }))
      const incomingIds = cardIdList(incoming)
      let target = null
      if (incomingIds.length > 0) {
        const existing = await this.list({ limit: 500 })
        for (const record of existing) {
          const ids = cardIdList(record.cards)
          if (ids.length === 0) continue
          const shared = sharedCardCount(incomingIds, ids)
          if (shared === 0) continue
          const ratio = shared / Math.min(ids.length, incomingIds.length)
          const similar = subjectSimilarity(record.subject, subject) >= SUBJECT_SIM_MIN
          if (sameCardSet(ids, incomingIds) || ratio >= CARD_OVERLAP_RATIO || similar) {
            target = record
            break
          }
        }
      }
      if (target) {
        const mergedCards = new Map()
        for (const card of target.cards || []) if (card && card.id) mergedCards.set(card.id, { ...card })
        const added = []
        for (const card of incoming) {
          if (!card.id) continue
          if (!mergedCards.has(card.id)) added.push(card.id)
          mergedCards.set(card.id, { ...(mergedCards.get(card.id) || {}), ...card })
        }
        const merges = Array.isArray(target.merges) ? target.merges.slice(-9) : []
        merges.push({
          at: nowIso(),
          source: String(source).slice(0, 32),
          subject: String(subject || '').slice(0, 120),
          reason: String(reason || '').slice(0, 240),
          added,
        })
        const next = {
          ...target,
          cards: [...mergedCards.values()].slice(0, MERGE_CARDS_MAX),
          merges,
          merged_count: (target.merged_count || 0) + 1,
          last_seen_at: nowIso(),
          updated_at: nowIso(),
        }
        await atomicWrite(this.fileOf(next.id), JSON.stringify(next, null, 2) + '\n')
        return { ...next, merged: true }
      }
      const record = {
        id: `case-${ulid()}`,
        subject: String(subject || '未命名冲突').slice(0, 200),
        cards: incoming,
        source: String(source).slice(0, 32),
        reason: String(reason || '').slice(0, 400),
        status: 'open',
        created_at: nowIso(),
        last_seen_at: nowIso(),
        merged_count: 0,
        merges: [],
        decision: null,
      }
      await atomicWrite(this.fileOf(record.id), JSON.stringify(record, null, 2) + '\n')
      return record
    })
  }

  async get(id) {
    if (!SAFE_ID_RE.test(String(id || ''))) return null
    return safeJson(await readText(this.fileOf(id), ''), null)
  }

  async list({ status = null, limit = 100 } = {}) {
    await this.init()
    let names = []
    try {
      names = (await readdir(this.dir)).filter((name) => name.endsWith('.json')).sort().reverse()
    } catch {
      return []
    }
    const cases = []
    for (const name of names.slice(0, Math.max(limit * 3, 200))) {
      const record = safeJson(await readText(path.join(this.dir, name), ''), null)
      if (!record) continue
      if (status && record.status !== status) continue
      cases.push(record)
      if (cases.length >= limit) break
    }
    return cases
  }

  // v0.4.8.4（P136）：决定时一并记录"实际落地了哪些卡片动作"，用于面板展示与撤销。
  // v0.4.8.9（P145/P146）：支持任意多方（side 为 a/b/c… 单字母）与"整编"（reconcile，text 为用户重述的命题）。
  async decide(id, { choice, side = null, note = '', text = '', by = 'user', applied = [] } = {}) {
    if (!CONFLICT_CHOICES.includes(choice)) throw new Error(`不适用的处理选项: ${choice}`)
    return this.queue(async () => {
      const record = await this.get(id)
      if (!record) throw new Error(`没有这个冲突案件: ${id}`)
      if (record.status === 'decided') throw new Error('这个案件已经处理过了')
      if (record.status === 'dismissed') throw new Error('这个案件已被忽略，请先恢复再处理')
      const cards = Array.isArray(record.cards) ? record.cards : []
      const sideIndex = (value) => {
        if (typeof value !== 'string' || value.length !== 1) return -1
        const index = value.charCodeAt(0) - 97
        return index >= 0 && index < cards.length ? index : -1
      }
      if (choice === 'keep' || choice === 'mark-error') {
        if (sideIndex(side) < 0) throw new Error(`需要指明是哪一方（A/B/C…，本案件共 ${cards.length} 方），收到: ${side}`)
      }
      const reconciled = String(text || '').trim()
      if (choice === 'reconcile' && !reconciled) throw new Error('整编需要先写一条新的说法')
      const next = {
        ...record,
        status: 'decided',
        decision: {
          choice,
          side: choice === 'keep' || choice === 'mark-error'
            ? side
            : (choice === 'keep-a' ? 'a' : choice === 'keep-b' ? 'b' : null),
          text: choice === 'reconcile' ? reconciled.slice(0, 2000) : null,
          note: String(note || '').slice(0, 400),
          by,
          at: nowIso(),
          applied: Array.isArray(applied) ? applied.slice(0, 24) : [],
        },
      }
      await atomicWrite(this.fileOf(id), JSON.stringify(next, null, 2) + '\n')
      return next
    })
  }

  // v0.4.8.4（P136）：撤销裁决——把案件恢复为待处理，并保留上一次决定作为历史。
  // 卡片状态的回滚由 HTTP 层按 decision.applied 执行（这里只负责案件本身）。
  async reopen(id, { by = 'user' } = {}) {
    return this.queue(async () => {
      const record = await this.get(id)
      if (!record) throw new Error(`没有这个冲突案件: ${id}`)
      if (record.status !== 'decided') throw new Error('只有已裁决的案件才能撤销裁决')
      const history = Array.isArray(record.history) ? record.history.slice(-9) : []
      if (record.decision) history.push(record.decision)
      const next = { ...record, status: 'open', decision: null, history, reopened_at: nowIso(), reopened_by: by }
      await atomicWrite(this.fileOf(id), JSON.stringify(next, null, 2) + '\n')
      return next
    })
  }

  async dismiss(id, { reason = '', by = 'user' } = {}) {
    return this.queue(async () => {
      const record = await this.get(id)
      if (!record) throw new Error(`没有这个冲突案件: ${id}`)
      if (record.status === 'decided') throw new Error('这个案件已经处理过了')
      const next = { ...record, status: 'dismissed', decision: { choice: 'dismissed', note: String(reason || '').slice(0, 400), by, at: nowIso() } }
      await atomicWrite(this.fileOf(id), JSON.stringify(next, null, 2) + '\n')
      return next
    })
  }

  // 把决策翻译成卡片动作，供调用方执行（v0.4.0 只产出计划；v0.4.8.4 起由 HTTP 裁决路径直接落地）。
  // v0.4.8.9：keep/mark-error 按 side 字母定位（支持任意多方）；reconcile 已由 HTTP 层落地，这里不产出计划。
  planFromDecision(record) {
    if (!record || record.status !== 'decided' || !record.decision) return []
    const choice = record.decision.choice
    const cards = record.cards || []
    if (cards.length < 2) return []
    const sideIndex = (value) => {
      if (typeof value !== 'string' || value.length !== 1) return -1
      const index = value.charCodeAt(0) - 97
      return index >= 0 && index < cards.length ? index : -1
    }
    const keptIndex = choice === 'keep' ? sideIndex(record.decision.side) : (choice === 'keep-a' ? 0 : choice === 'keep-b' ? 1 : -1)
    if (keptIndex >= 0) {
      const kept = cards[keptIndex]
      return cards.filter((_, index) => index !== keptIndex).map((card) => ({ action: 'organize.dispute', id: card.id, reason: `冲突案件 ${record.id}：以 ${kept.id} 为准` }))
    }
    if (choice === 'keep-both') return cards.map((card) => ({ action: 'organize.dispute', id: card.id, reason: `冲突案件 ${record.id}：都保留但标冲突` }))
    if (choice === 'different-period') return cards.map((card) => ({ action: 'organize.situation', id: card.id, reason: `冲突案件 ${record.id}：按时间线并存` }))
    if (choice === 'mark-error') {
      const wrong = cards[sideIndex(record.decision.side)]
      if (!wrong) return []
      return [{ action: 'organize.downgrade', id: wrong.id, reason: `冲突案件 ${record.id}：用户标为错误` }]
    }
    return []
  }
}
