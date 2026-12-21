// 模型自查（v0.3.3 第 3/6 项；v0.3.4 扩展）：把活跃记忆卡 + 未转正候选交给低成本模型检查，
// 找出「同一件事拆成多条」「互相矛盾」「可疑/过时」的条目，生成待用户确认的 review 建议。
// 设计依据：16 §八（模型自查）、D101（跨粒度综合合并：由整理阶段生成综合命题，覆盖率校验，默认待确认）、
//           D104（后续自动应用高置信合并）；P39 反馈（候选也要参与自查）。
// 安全：只建议、不自动应用；命题不拼接；证据（quote/sources）不删；可撤销。

import path from 'node:path'
import { readText, ensureDir, atomicWrite, nowIso, ulid, safeFileId } from './util.js'

export const AUDITOR_SYSTEM = [
  '你是用户记忆库的整理员。输入分两段：A 记忆卡（已转正），B 候选（AI 观察到的、尚未转正）。任务：找出四类问题。',
  '一、同一件事被拆成了多条（例如「用户喜欢茶」「用户喜欢绿茶」「用户不喜欢普洱」是同一组偏好）。',
  '二、候选里同一件事的多个侧面（例如「换城市生活」「先安顿再找工作」是同一段计划）：可以合并成一条综合候选。',
  '三、互相矛盾：两条断言不可能同时为真（例如「用户喜欢某物」与「用户讨厌某物」）；时间上被取代的同维度旧说法不算矛盾，算可疑/过时。',
  '「分类归属」不是矛盾：同一件事该归到 work 还是 outward、该算表画像还是里画像，都只是归类问题，不要放进 conflicts（可以放进 suspects 并说明"归类待确认"）。',
  '四、可疑的条目：明显过时、无法理解、或像是把玩笑/比喻当成了事实。',
  '规则：只有确实是同一件事、同一维度才建议合并；不同维度不要合并（喜欢茶 ≠ 喜欢某家店）。',
  '综合命题必须覆盖每条的关键断言，保持信息完整；覆盖不全就把 coverage 标 low。',
  '只输出一个 JSON 对象，不要解释、不要 Markdown 代码块。格式：',
  '{"merges":[{"ids":["卡id1","卡id2"],"proposed_proposition":"一句综合命题（以用户为主语，不丢信息）","coverage":"high|low","reason":"为什么是同一件事"}],',
  '"candidate_merges":[{"ids":["候选id1","候选id2"],"proposed_claim":"一句综合候选命题（以用户为主语）","type":"fact|preference|agreement|event","claim_kind":"fact|preference|agreement|style","coverage":"high|low","reason":"为什么是同一件事"}],',
  '"conflicts":[{"ids":["条目id1","条目id2"],"reason":"矛盾在哪"}],',
  '"suspects":[{"id":"条目id","reason":"可疑原因"}]}',
  '没有发现就全部输出空数组。每类最多 20 条。',
].join('\n')

// cards: [{id,type,body}]；candidates: [{id,claim,claim_kind}]（id 形如 cand-xxx）
export function buildAuditPrompt(cards, candidates = []) {
  const cardList = Array.isArray(cards) ? cards : []
  const candList = Array.isArray(candidates) ? candidates : []
  if (cardList.length === 0 && candList.length === 0) return ''
  const lines = []
  if (cardList.length) {
    lines.push('A 记忆卡（每行：id | 类型 | 命题）：')
    for (const card of cardList) lines.push(`${card.id} | ${card.type || 'fact'} | ${card.body}`)
  }
  if (candList.length) {
    if (lines.length) lines.push('')
    lines.push('B 候选（每行：id | 类型 | 内容）：')
    for (const cand of candList) lines.push(`${cand.id} | ${cand.claim_kind || 'fact'} | ${cand.claim}`)
  }
  lines.push('', '请按系统说明输出 JSON 对象（merges + candidate_merges + conflicts + suspects）。')
  return lines.join('\n')
}

function idsOf(raw, allowed) {
  if (!Array.isArray(raw)) return []
  return raw
    .map((id) => String(id || '').trim())
    .filter((id) => id && (!allowed || allowed.has(id)))
}

// 解析模型的整理建议：容忍代码块与前后废话；严格校验 id 是否属于本次检查的集合。
// known: { cardIds?, candidateIds? }；兼容旧签名 parseAuditOutput(text, array)。
export function parseAuditOutput(text, known = null) {
  let cardIds = null
  let candidateIds = null
  if (Array.isArray(known)) {
    cardIds = new Set(known)
  } else if (known && typeof known === 'object') {
    cardIds = known.cardIds ? new Set(known.cardIds) : null
    candidateIds = known.candidateIds ? new Set(known.candidateIds) : null
  }
  const anyAllowed = cardIds || candidateIds ? new Set([...(cardIds || []), ...(candidateIds || [])]) : null
  const source = String(text || '').trim()
  const empty = { merges: [], candidate_merges: [], conflicts: [], suspects: [] }
  if (!source) return empty
  const start = source.indexOf('{')
  const end = source.lastIndexOf('}')
  if (start === -1 || end <= start) return empty
  let parsed
  try {
    parsed = JSON.parse(source.slice(start, end + 1))
  } catch {
    return empty
  }
  if (!parsed || typeof parsed !== 'object') return empty
  const out = { merges: [], candidate_merges: [], conflicts: [], suspects: [] }
  if (Array.isArray(parsed.merges)) {
    for (const raw of parsed.merges) {
      if (!raw || typeof raw !== 'object') continue
      const ids = idsOf(raw.ids, cardIds).slice(0, 5)
      const proposition = String(raw.proposed_proposition || '').trim()
      if (ids.length < 2 || proposition.length < 4) continue
      out.merges.push({
        ids,
        proposed_proposition: proposition.slice(0, 500),
        coverage: raw.coverage === 'low' ? 'low' : 'high',
        reason: String(raw.reason || '').slice(0, 200),
      })
      if (out.merges.length >= 20) break
    }
  }
  if (Array.isArray(parsed.candidate_merges)) {
    for (const raw of parsed.candidate_merges) {
      if (!raw || typeof raw !== 'object') continue
      const ids = idsOf(raw.ids, candidateIds).slice(0, 5)
      if (ids.length < 2) continue
      const claim = String(raw.proposed_claim || '').trim()
      if (claim.length < 4) continue
      out.candidate_merges.push({
        ids,
        proposed_claim: claim.slice(0, 500),
        type: ['fact', 'preference', 'agreement', 'event', 'self', 'relation'].includes(raw.type) ? raw.type : 'fact',
        claim_kind: ['fact', 'preference', 'agreement', 'style'].includes(raw.claim_kind) ? raw.claim_kind : 'fact',
        coverage: raw.coverage === 'low' ? 'low' : 'high',
        reason: String(raw.reason || '').slice(0, 200),
      })
      if (out.candidate_merges.length >= 20) break
    }
  }
  if (Array.isArray(parsed.conflicts)) {
    for (const raw of parsed.conflicts) {
      if (!raw || typeof raw !== 'object') continue
      const ids = idsOf(raw.ids, anyAllowed).slice(0, 5)
      if (ids.length < 2) continue
      out.conflicts.push({ ids, reason: String(raw.reason || '').slice(0, 300) })
      if (out.conflicts.length >= 20) break
    }
  }
  if (Array.isArray(parsed.suspects)) {
    for (const raw of parsed.suspects) {
      if (!raw || typeof raw !== 'object') continue
      const id = String(raw.id || '').trim()
      if (!id || (anyAllowed && !anyAllowed.has(id))) continue
      out.suspects.push({ id, reason: String(raw.reason || '').slice(0, 200) })
      if (out.suspects.length >= 20) break
    }
  }
  return out
}

export function isEmptyAudit(result) {
  return (
    !result ||
    ((result.merges || []).length === 0 &&
      (result.candidate_merges || []).length === 0 &&
      (result.conflicts || []).length === 0 &&
      (result.suspects || []).length === 0)
  )
}

// v0.4.8.8（P142/D151）：分批自查——每批只看到一部分卡/候选，结果需要合并去重。
// 合并键：卡合并按 id 集合、候选合并/冲突按 id 集合、可疑按单条 id；先到先得（保留第一批的命题/理由）。
// 跨批的重复对不会在同一批出现，可能漏（已知边界：下一轮整理会再看到，或本地去重兜底）。
export function mergeAuditSuggestions(results) {
  const out = { merges: [], candidate_merges: [], conflicts: [], suspects: [] }
  const seen = { merges: new Set(), candidate_merges: new Set(), conflicts: new Set(), suspects: new Set() }
  const keyOf = (ids) => ids.map((id) => String(id || '').trim()).filter(Boolean).sort().join('|')
  for (const result of Array.isArray(results) ? results : []) {
    if (!result || typeof result !== 'object') continue
    for (const item of result.merges || []) {
      if (!item || !Array.isArray(item.ids) || item.ids.length < 2) continue
      const key = keyOf(item.ids)
      if (!key || seen.merges.has(key)) continue
      seen.merges.add(key)
      out.merges.push(item)
      if (out.merges.length >= 40) break
    }
    for (const item of result.candidate_merges || []) {
      if (!item || !Array.isArray(item.ids) || item.ids.length < 2) continue
      const key = keyOf(item.ids)
      if (!key || seen.candidate_merges.has(key)) continue
      seen.candidate_merges.add(key)
      out.candidate_merges.push(item)
      if (out.candidate_merges.length >= 40) break
    }
    for (const item of result.conflicts || []) {
      if (!item || !Array.isArray(item.ids) || item.ids.length < 2) continue
      const key = keyOf(item.ids)
      if (!key || seen.conflicts.has(key)) continue
      seen.conflicts.add(key)
      out.conflicts.push(item)
      if (out.conflicts.length >= 40) break
    }
    for (const item of result.suspects || []) {
      const id = item && item.id ? String(item.id).trim() : ''
      if (!id || seen.suspects.has(id)) continue
      seen.suspects.add(id)
      out.suspects.push(item)
      if (out.suspects.length >= 40) break
    }
  }
  return out
}

// review 的落盘：<root>/reviews/<id>.json，status: pending / applied / dismissed。
export class ReviewStore {
  constructor({ root }) {
    this.dir = path.join(root, 'reviews')
  }

  async init() {
    await ensureDir(this.dir)
  }

  async add({
    sessionId = null,
    provider = null,
    model = null,
    cards = [],
    candidates = [],
    suggestions = { merges: [], candidate_merges: [], conflicts: [], suspects: [] },
    usage = null,
  }) {
    const id = `rev-${ulid()}`
    const record = {
      id,
      status: 'pending',
      created_at: nowIso(),
      session_id: sessionId,
      provider,
      model,
      cards: cards.map((card) => ({ id: card.id, body: card.body, type: card.type || 'fact' })),
      candidates: candidates.map((cand) => ({ id: cand.id, claim: cand.claim, claim_kind: cand.claim_kind || 'fact' })),
      merges: suggestions.merges || [],
      candidate_merges: suggestions.candidate_merges || [],
      conflicts: suggestions.conflicts || [],
      suspects: suggestions.suspects || [],
      // v0.5.0（P140/D162）：本份建议的实际模型用量（多批累加，含推理 token）。
      usage: usage || null,
    }
    await atomicWrite(path.join(this.dir, `${id}.json`), JSON.stringify(record, null, 2) + '\n')
    return record
  }

  async list() {
    const { readdir } = await import('node:fs/promises')
    let names = []
    try {
      names = await readdir(this.dir)
    } catch {
      return []
    }
    const records = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const text = await readText(path.join(this.dir, name), null)
      if (!text) continue
      try {
        records.push(JSON.parse(text))
      } catch {
        /* 坏文件跳过 */
      }
    }
    return records
  }

  async get(id) {
    const fileId = safeFileId(id)
    if (!fileId) return null
    const text = await readText(path.join(this.dir, `${fileId}.json`), null)
    if (!text) return null
    try {
      return JSON.parse(text)
    } catch {
      return null
    }
  }

  async update(id, patch) {
    const fileId = safeFileId(id)
    if (!fileId) return null
    const record = await this.get(fileId)
    if (!record) return null
    const next = { ...record, ...patch, updated_at: nowIso() }
    await atomicWrite(path.join(this.dir, `${fileId}.json`), JSON.stringify(next, null, 2) + '\n')
    return next
  }
}
