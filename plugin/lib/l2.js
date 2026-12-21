// L2 归纳层存储（v0.4.0 L2 第一批，D127/D135/D137）。
//
// 定位（01 §5.2 / §7.2.4）：
//   - L2 是"解释层"：AI 对用户/自我/关系的理解，来自 L1 证据的归纳；
//   - 每条条目必须带可追溯指针（默认 L1 卡 id；表达特征类允许 L0 原文指针，D126）；
//   - 可被用户否认 → stale；可整体重新生成；每份文件保留 10 个整块版本。
//
// 五份文件（v0.5.0：原 self 已迁往独立自我区 memory/self/，D156/D163）：
//   profile-outward.md 表画像（可自然提及的常规信息）
//   profile-inward.md  里画像（敏感/深刻洞察，按需调用、不点破，D136）
//   relation.md        关系（相处方式、称呼、默契）
//   work.md            工作（项目与推进，按活跃度而非时间降权，D140）
//   state.md           现状（最近窗口内的状态，stateWindowDays，D140）
//
// 存储格式：`<root>/derived/<kind>.md`，条目一行一条，用全角竖线分隔：
//   - 文本｜confidence:hypothesized｜evidence:01M...,L0:session-x#12｜updated:2026-11-15
// 版本归档：`<root>/derived/.history/<kind>/v<version>.md`（保留 10 个）。

import path from 'node:path'
import { readdir, rm } from 'node:fs/promises'
import { atomicWrite, ensureDir, nowIso, readText, serialQueue } from './util.js'
import { isExpiredEvent } from './inject.js'

export const L2_KINDS = ['profile-outward', 'profile-inward', 'relation', 'work', 'state']
export const L2_TITLES = {
  'profile-outward': '表画像',
  'profile-inward': '里画像',
  relation: '关系',
  work: 'DSH项目',
  state: '现状',
}
export const L2_CONFIDENCES = ['hypothesized', 'inferred', 'verified', 'stale']
export const MAX_VERSIONS = 10
// v0.4.8（P121/D144）：L2 条目生命周期。写入前对"当前版本"做一次确定性整理，旧条目不退场的问题在这一层解决。
// 近重复阈值 0.55：作用在"去掉框架词后的内容"上。
// v0.4.8.1（T1）：原 0.6 只看原始 bigram 包含度，长措辞改写（"饮食偏好稳定…" / "饮品口味长期稳定在…"）
// 会被判成不同条目而无限追加；这里先剥掉框架词再比，同时做极性互斥保护（喜欢↔讨厌不合并）。
export const L2_NEAR_DUP = 0.55
// 条目上限随 L1 卡数自适应（用户 m13718 拍板：记忆条目越多，画像条目也越多）。
export const L2_ENTRY_CAP_MIN = 8
export const L2_ENTRY_CAP_MAX = 24
export const L2_ENTRY_CAP_BASE = 6
export const L2_CARDS_PER_EXTRA_ENTRY = 12
// v0.4.8.2（P132/T1）：字符 bigram 抓不住"措辞差异大但说同一件事"的近重复，
// 补一条"信息词共享度"判据：两条条目去掉虚词后的 2-gram 交集 ≥ 该值也算近重复。
export const L2_SHARED_MIN = 5
// 虚词单字：在 normalizeForDup（已剥框架词）基础上再去掉，剩下的 2-gram 视为"信息词"。
const INFORMATIVE_STOP = /[的了在是有与和及等都也很还会能从对中上下里外这那其之被把让给个些就才又再不没但而或为以于可要想没有我你他她它们了着过吗呢吧啊嗯哦呀]/g
const CONFIDENCE_RANK = { verified: 4, inferred: 3, hypothesized: 2, stale: 1 }

export function l2EntryCap(cardCount = 0) {
  const count = Number.isFinite(Number(cardCount)) ? Math.max(0, Math.floor(Number(cardCount))) : 0
  return Math.min(L2_ENTRY_CAP_MAX, Math.max(L2_ENTRY_CAP_MIN, L2_ENTRY_CAP_BASE + Math.floor(count / L2_CARDS_PER_EXTRA_ENTRY)))
}

const SEP = '｜'
const DAY_MS = 24 * 60 * 60 * 1000
// v0.5.6（D170）：自动重写用“至少隔 N 天 + 至少新增 M 条 L1”双阈值，第一版默认关。
export function shouldAutoRewrite({ now = Date.now(), lastAt = null, minDays = 7, minNewCards = 20, newCards = 0 } = {}) {
  const lastMs = isoMs(lastAt)
  if (lastMs == null) return Number(newCards) >= Number(minNewCards)
  const days = (now - lastMs) / DAY_MS
  return days >= Number(minDays) && Number(newCards) >= Number(minNewCards)
}
// v0.5.6（D170）：画像条目两段式老化。默认 60 天降置信、120 天归档；
// 最后提及时间为主，90 天内提及频率用 1.5×（常提）或 0.75×（不提）调节等效年龄。
export const L2_STALE_DAYS = 60
export const L2_ARCHIVE_DAYS = 120
export const L2_MENTION_BOOST = 1.5
export const L2_MENTION_DECAY = 0.75

function isoMs(value) {
  const ms = Date.parse(String(value || ''))
  return Number.isFinite(ms) ? ms : null
}

function mentionFactor(count, { boost = L2_MENTION_BOOST, decay = L2_MENTION_DECAY } = {}) {
  const n = Number(count) || 0
  // 90 天内至少提到 3 次算“常提”，一次都没提到算“不提”；中间不调节。
  if (n >= 3) return boost
  if (n === 0) return decay
  return 1
}

// 从条目证据卡上取“最后提及/首次记录/90 天提及次数”。
// 证据卡优先用 sources[].occurred_at（真实发生时间），没有 sources 时退回卡片时间。
export function entryMentionStats(entry, cards = [], now = Date.now()) {
  const cardMap = new Map((cards || []).filter((card) => card && card.id).map((card) => [card.id, card]))
  const events = []
  let unresolved = false
  for (const raw of entry && Array.isArray(entry.evidence) ? entry.evidence : []) {
    const id = String(raw || '').trim()
    if (!cardMap.has(id)) {
      if (id) unresolved = true
      continue
    }
    const card = cardMap.get(id)
    const sources = Array.isArray(card.sources) ? card.sources : []
    if (sources.length > 0) {
      for (const source of sources) {
        const at = isoMs(source && source.occurred_at)
        if (at != null) events.push({ at, key: `${source.session_id || ''}|${source.event_seq ?? ''}|${at}` })
      }
    } else {
      const at = isoMs(card.updated_at) ?? isoMs(card.created_at)
      if (at != null) events.push({ at, key: `card|${card.id}|${at}` })
    }
  }
  // 无法解析证据（L0 指针/已合并卡片）时保留已有元数据，最差退回条目更新时间。
  const fallbackAt = isoMs(entry && entry.lastMentionedAt) ?? isoMs(entry && entry.updated_at) ?? now
  if (events.length === 0) {
    return {
      lastMentionedAt: new Date(fallbackAt).toISOString(),
      mentionCount90d: Number(entry && entry.mentionCount90d) || 0,
      firstSeenAt: entry && entry.firstSeenAt ? String(entry.firstSeenAt) : new Date(fallbackAt).toISOString(),
      unresolved,
    }
  }
  events.sort((a, b) => a.at - b.at)
  const ninetyDaysAgo = now - 90 * DAY_MS
  const recent = new Set()
  for (const event of events) if (event.at >= ninetyDaysAgo) recent.add(event.key)
  return {
    lastMentionedAt: new Date(events[events.length - 1].at).toISOString(),
    mentionCount90d: recent.size,
    firstSeenAt: entry && entry.firstSeenAt ? String(entry.firstSeenAt) : new Date(events[0].at).toISOString(),
    unresolved,
  }
}

function downgradeConfidence(confidence) {
  if (confidence === 'verified') return 'inferred'
  if (confidence === 'inferred') return 'hypothesized'
  return 'stale'
}

// 两段式：到 staleDays 降一级并记 lifecycle=stale；到 archiveDays 归档（可恢复，不删除）。
// 归档条目保留在文件里，但不再注入、不再参与条目上限/近重复合并。
export function ageEntries(kind, entries = [], {
  cards = [],
  now = Date.now(),
  staleDays = L2_STALE_DAYS,
  archiveDays = L2_ARCHIVE_DAYS,
  mentionBoost = L2_MENTION_BOOST,
  mentionDecay = L2_MENTION_DECAY,
  enabled = true,
} = {}) {
  const list = (entries || []).filter((entry) => entry && String(entry.text || '').trim())
  if (!enabled) return { kind, entries: list, changed: { aged: 0, archived: 0, revived: 0 } }
  let aged = 0
  let archived = 0
  let revived = 0
  const result = []
  for (const entry of list) {
    if (entry.lifecycle === 'archived') {
      result.push({ ...entry, lifecycle: 'archived' })
      continue
    }
    const stats = entryMentionStats(entry, cards, now)
    const lastMs = isoMs(stats.lastMentionedAt) ?? now
    const ageDays = Math.max(0, (now - lastMs) / DAY_MS)
    const factor = mentionFactor(stats.mentionCount90d, { boost: mentionBoost, decay: mentionDecay })
    const effectiveAge = ageDays / factor
    const next = {
      ...entry,
      lastMentionedAt: stats.lastMentionedAt,
      mentionCount90d: stats.mentionCount90d,
      firstSeenAt: stats.firstSeenAt,
      lifecycle: entry.lifecycle || 'active',
    }
    if (effectiveAge >= archiveDays) {
      next.lifecycle = 'archived'
      next.archivedAt = new Date(now).toISOString()
      next.archivedFromConfidence = entry.confidence || 'hypothesized'
      next.confidence = 'stale'
      archived += 1
    } else if (effectiveAge >= staleDays) {
      if (next.lifecycle !== 'stale') next.staleFromConfidence = entry.confidence || 'hypothesized'
      next.lifecycle = 'stale'
      next.confidence = downgradeConfidence(entry.confidence)
      aged += 1
    } else if (next.lifecycle === 'stale') {
      // 重新被提到：恢复为活跃，置信度回到降级前（没有记录时按 inferred）。
      next.lifecycle = 'active'
      next.confidence = entry.staleFromConfidence || 'inferred'
      next.staleFromConfidence = null
      revived += 1
    }
    result.push(next)
  }
  return { kind, entries: result, changed: { aged, archived, revived } }
}

function serialize({ kind, version, updated_at, entries, overview = '', lifecycle = null }) {
  const lines = []
  lines.push(`# ${kind} · ${L2_TITLES[kind] || kind}`)
  lines.push('')
  const lc = lifecycle && typeof lifecycle === 'object'
    ? ` lifecycle=expired:${lifecycle.expired || 0},deduped:${lifecycle.deduped || 0},trimmed:${lifecycle.trimmed || 0},stagnant:${lifecycle.stagnant || 0},cap:${lifecycle.cap || 0}`
    : ''
  lines.push(`<!-- l2:version=${version || 1} updated_at=${updated_at || nowIso()}${lc} -->`)
  // v0.4.4：概览是一份画像的「整体理解」，用引用块写在条目之前，供面板概览页直接阅读。
  const overviewText = String(overview || '').replace(/\n+/g, ' ').trim()
  if (overviewText) {
    lines.push('')
    lines.push(`> ${overviewText}`)
  }
  lines.push('')
  lines.push('## 条目')
  lines.push('')
  if (!entries || entries.length === 0) {
    lines.push('_（暂无条目）_')
  } else {
    for (const entry of entries) {
      const parts = [String(entry.text || '').replace(/\n+/g, ' ').trim()]
      parts.push(`confidence:${entry.confidence || 'hypothesized'}`)
      if (Array.isArray(entry.evidence) && entry.evidence.length > 0) parts.push(`evidence:${entry.evidence.join(',')}`)
      if (entry.origin) parts.push(`origin:${entry.origin}`)
      parts.push(`updated:${entry.updated_at || nowIso()}`)
      // v0.5.6（D170）：老化元数据；旧版本没有这些字段，解析时按空值处理。
      if (entry.lastMentionedAt) parts.push(`lastMentioned:${entry.lastMentionedAt}`)
      if (entry.mentionCount90d != null) parts.push(`mentions90d:${entry.mentionCount90d}`)
      if (entry.firstSeenAt) parts.push(`firstSeen:${entry.firstSeenAt}`)
      if (entry.lifecycle && entry.lifecycle !== 'active') parts.push(`lifecycle:${entry.lifecycle}`)
      if (entry.archivedAt) parts.push(`archivedAt:${entry.archivedAt}`)
      if (entry.archivedFromConfidence) parts.push(`archivedFrom:${entry.archivedFromConfidence}`)
      if (entry.staleFromConfidence) parts.push(`staleFrom:${entry.staleFromConfidence}`)
      lines.push(`- ${parts.join(SEP)}`)
    }
  }
  lines.push('')
  return lines.join('\n')
}

function parseText(text, kind) {
  const versionMatch = /<!-- l2:version=(\d+) updated_at=([^\s]+) -->/.exec(text || '')
  const entries = []
  const overviewParts = []
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim()
    if (line.startsWith('> ')) {
      overviewParts.push(line.slice(2).trim())
      continue
    }
    if (!line.startsWith('- ')) continue
    const parts = line.slice(2).split(SEP).map((part) => part.trim())
    if (parts.length === 0) continue
    const entry = {
      text: parts[0],
      confidence: 'hypothesized',
      evidence: [],
      updated_at: null,
      origin: null,
      lastMentionedAt: null,
      mentionCount90d: 0,
      firstSeenAt: null,
      lifecycle: 'active',
      archivedAt: null,
      archivedFromConfidence: null,
      staleFromConfidence: null,
    }
    for (const part of parts.slice(1)) {
      if (part.startsWith('confidence:')) entry.confidence = part.slice('confidence:'.length).trim()
      else if (part.startsWith('origin:')) entry.origin = part.slice('origin:'.length).trim()
      else if (part.startsWith('evidence:')) {
        entry.evidence = part
          .slice('evidence:'.length)
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      } else if (part.startsWith('updated:')) entry.updated_at = part.slice('updated:'.length).trim()
      else if (part.startsWith('lastMentioned:')) entry.lastMentionedAt = part.slice('lastMentioned:'.length).trim()
      else if (part.startsWith('mentions90d:')) entry.mentionCount90d = Number(part.slice('mentions90d:'.length)) || 0
      else if (part.startsWith('firstSeen:')) entry.firstSeenAt = part.slice('firstSeen:'.length).trim()
      else if (part.startsWith('lifecycle:')) entry.lifecycle = part.slice('lifecycle:'.length).trim()
      else if (part.startsWith('archivedAt:')) entry.archivedAt = part.slice('archivedAt:'.length).trim()
      else if (part.startsWith('archivedFrom:')) entry.archivedFromConfidence = part.slice('archivedFrom:'.length).trim()
      else if (part.startsWith('staleFrom:')) entry.staleFromConfidence = part.slice('staleFrom:'.length).trim()
    }
    if (entry.text) entries.push(entry)
  }
  return {
    kind,
    version: versionMatch ? Number(versionMatch[1]) : 1,
    updated_at: versionMatch ? versionMatch[2] : null,
    overview: overviewParts.join(' '),
    entries,
  }
}

function bigrams(text) {
  const clean = String(text || '').replace(/[\s，。！？、；：「」『』（）()"'“”·…—\-]/g, '')
  const result = new Set()
  for (let i = 0; i < clean.length - 1; i += 1) result.add(clean.slice(i, i + 2))
  return result
}

// 双向包含度（取较小集合被较大集合覆盖的比例）：比单边更对称，避免长条目"吞掉"短条目。
function containment(a, b) {
  const ga = bigrams(a)
  const gb = bigrams(b)
  const [small, large] = ga.size <= gb.size ? [ga, gb] : [gb, ga]
  if (small.size === 0) return 0
  let hit = 0
  for (const gram of small) if (large.has(gram)) hit += 1
  return hit / small.size
}

// v0.4.8.1（T1）：近重复比较前先剥掉框架词（不带实际信息量的表述外壳），
// 让"饮食偏好稳定：常喝美式与卡布奇诺，不喜摩卡"与"饮品口味长期稳定在美式与卡布奇诺，明确不喜欢摩卡"落到相近内容上。
const FRAMEWORK_WORDS = /用户|助手|对方|偏好|口味|饮食|饮品|习惯|稳定|固定|长期|一直|已经|比较|并非|明确|方面|相关|信息|情况|整体|总体|来看|来说|可以|可能|似乎|感觉|觉得|平时|经常|一般|时常|常常|通常|总是|最近|目前|现在|当前|阶段|的|了|在|是|有|与|和|及|等|都|也|很|还|会|能|从|对|中|上|下|里|外|这|那|其|之|被|把|让|给|个|些|就|才|又|再/g
const NEGATIVE_PREDICATE = /(不喜欢|不喜|不爱|不喝|不吃|讨厌|拒绝|不想|不需要|没兴趣|避免|不能|不再)/
const POSITIVE_PREDICATE = /(喜欢|钟爱|爱喝|爱吃|常喝|常点|偏爱|偏好|中意|会用|在喝|在吃)/
function normalizeForDup(text) {
  return String(text || '')
    .replace(/[\s，。！？、；;：「」『』（）()"'“”·…—\-]/g, '')
    .replace(FRAMEWORK_WORDS, '')
}
// P132：信息词 2-gram 集合——在剥框架词的基础上再剥虚词单字，剩下的主要是实体/动作/态度词。
function informativeBigrams(text) {
  const clean = normalizeForDup(text).replace(INFORMATIVE_STOP, '')
  const result = new Set()
  for (let i = 0; i < clean.length - 1; i += 1) result.add(clean.slice(i, i + 2))
  return result
}
// P132：两条条目共享的信息词数量（不看顺序/位置，只看共同信息点是否够多）。
export function sharedInformative(a, b) {
  const ga = informativeBigrams(a)
  const gb = informativeBigrams(b)
  let hit = 0
  for (const gram of ga) if (gb.has(gram)) hit += 1
  return hit
}
// 极性只用来拦"喜欢 ↔ 讨厌"这种相反态度；条目里同时有正负两面（如"常喝美式，不喜摩卡"）不整体判极性。
// v0.4.8.2（P132）：中性条目（既无正面也无负面谓词）返回 0，不再默认 +1——
// 否则"只含否定词的条目(-1)"会被"中性条目(+1)"误判为极性冲突而拒绝合并。
function polarityOf(text) {
  const s = String(text || '')
  const hasNeg = NEGATIVE_PREDICATE.test(s)
  const hasPos = POSITIVE_PREDICATE.test(s)
  if (hasNeg && hasPos) return 0
  if (hasNeg) return -1
  if (hasPos) return 1
  return 0
}

// 综合相似度：原始双向包含度 与 "剥框架词后包含度" 取大；极性相反（喜欢↔讨厌）直接判不同。
export function dupSimilarity(a, b) {
  const raw = containment(a, b)
  const na = normalizeForDup(a)
  const nb = normalizeForDup(b)
  const norm = na && nb ? containment(na, nb) : 0
  const pa = polarityOf(a)
  const pb = polarityOf(b)
  const polarityConflict = (pa === -1 && pb === 1) || (pa === 1 && pb === -1)
  return { score: polarityConflict ? 0 : Math.max(raw, norm), raw, norm, polarityConflict }
}

function entryRichness(entry) {
  return String(entry.text || '').trim().length + (Array.isArray(entry.evidence) ? entry.evidence.length : 0) * 40
}

// v0.4.8（P121/D144）：L2 条目生命周期——写前确定性地做四件事：
//   ①过期事件退场：证据卡全部是 event 且已过期 → 移除；部分过期/证据不可解析 → 保留（无法判定不删）。
//   ②近重复压缩：dupSimilarity ≥ L2_NEAR_DUP 的两条合并为一条（保留信息量更大者，合并证据）。
//   ③条目上限：每份最多 l2EntryCap(活跃卡数) 条，按 置信度 > 证据数 > 更新时间 保留。
//   ④停滞守卫（v0.4.8.1/T2）：给了 previousEntries 且没有新证据时，条目数不得超过上一版，防止空转生成越滚越多。
// 只改"当前版本"；旧版本在 derived/.history 保留可回看/回退。手动编辑过的条目不经过这里（只在生成路径调用）。
export function reconcileEntries(kind, entries = [], { cards = [], now = Date.now(), expireDays = 7, cap = null, previousEntries = null, allowGrowth } = {}) {
  const cardMap = new Map((cards || []).filter((card) => card && card.id).map((card) => [card.id, card]))
  const allList = (entries || [])
    .filter((entry) => entry && String(entry.text || '').trim())
    .map((entry) => ({ ...entry, evidence: [...(entry.evidence || [])] }))
  // v0.5.6（D170）：归档条目不参与过期清理/合并/上限/停滞守卫，原样保留以便恢复。
  const archivedEntries = allList.filter((entry) => entry.lifecycle === 'archived')
  const list = allList.filter((entry) => entry.lifecycle !== 'archived')

  // ① 过期事件条目移除
  // 例外：state 条目正文明确写"最近/正在/本周"等近期线索时保留（与 consolidate 的 P119 过滤口径一致）。
  const recentCue = /(最近|近期|正在|目前|这周|本周|下周|接下来|这段时间|最近几天)/
  let expired = 0
  const keptByExpiry = []
  for (const entry of list) {
    const evidence = Array.isArray(entry.evidence) ? entry.evidence : []
    const cardIds = []
    let unresolved = false
    for (const raw of evidence) {
      const id = String(raw || '').trim()
      if (!id) continue
      if (/^L0:/i.test(id)) { unresolved = true; continue }
      if (cardMap.has(id)) cardIds.push(id)
      else unresolved = true
    }
    const resolved = cardIds.map((id) => cardMap.get(id))
    const allExpiredEvents = !unresolved && resolved.length > 0
      && resolved.every((card) => card.type === 'event' && isExpiredEvent(card, { now, expiryDays: expireDays }))
    if (allExpiredEvents && !(kind === 'state' && recentCue.test(String(entry.text || '')))) {
      expired += 1
      continue
    }
    keptByExpiry.push(entry)
  }

  // ② 近重复压缩
  let deduped = 0
  let changed = true
  while (changed) {
    changed = false
    for (let i = 0; i < keptByExpiry.length && !changed; i += 1) {
      for (let j = i + 1; j < keptByExpiry.length; j += 1) {
        const sim = dupSimilarity(keptByExpiry[i].text, keptByExpiry[j].text)
        const shared = sharedInformative(keptByExpiry[i].text, keptByExpiry[j].text)
        // P132：字面相似度达标、或共享信息词足够多 → 视为近重复。
        const nearDup = sim.score >= L2_NEAR_DUP || shared >= L2_SHARED_MIN
        // 极性冲突只在"确实在说同一对象"（共享信息词 ≥3）时拦；否则只是措辞里各有否定，不能当对立。
        if (!nearDup || (sim.polarityConflict && shared < 3)) continue
        const keep = entryRichness(keptByExpiry[i]) >= entryRichness(keptByExpiry[j]) ? i : j
        const drop = keep === i ? j : i
        const evidence = [...new Set([...(keptByExpiry[keep].evidence || []), ...(keptByExpiry[drop].evidence || [])])].slice(0, 12)
        const updated = [keptByExpiry[keep].updated_at, keptByExpiry[drop].updated_at].filter(Boolean).sort().pop()
        keptByExpiry[keep] = { ...keptByExpiry[keep], evidence, updated_at: updated || keptByExpiry[keep].updated_at }
        keptByExpiry.splice(drop, 1)
        deduped += 1
        changed = true
        break
      }
    }
  }

  // ③ 条目上限（随活跃卡数自适应）
  const sortByPriority = (items) => [...items].sort((a, b) => (CONFIDENCE_RANK[b.confidence] || 0) - (CONFIDENCE_RANK[a.confidence] || 0)
    || (b.evidence || []).length - (a.evidence || []).length
    || String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
  const activeCards = (cards || []).filter((card) => card && (card.status === 'active' || card.status === 'dormant'))
  const effectiveCap = Number.isInteger(cap) && cap > 0 ? cap : l2EntryCap(activeCards.length)
  let trimmed = 0
  let result = keptByExpiry
  if (result.length > effectiveCap) {
    result = sortByPriority(result)
    trimmed = result.length - effectiveCap
    result = result.slice(0, effectiveCap)
  }

  // ④ 停滞守卫（v0.4.8.2/P133）：用 run 级判据，而不是"条目引用的证据 id 是否变过"。
  //    allowGrowth === true  ：本轮确实有新证据（新沉淀 L1 / 消费了 L3 线索）→ 允许增长；
  //    allowGrowth === false ：本轮没有新证据 → 条目数不得超过上一版（按优先级压回）；
  //    allowGrowth === undefined：旧调用兼容，退回"证据集合差"判断。
  const prevAll = Array.isArray(previousEntries) ? previousEntries.filter((entry) => entry && String(entry.text || '').trim()) : null
  const prev = prevAll ? prevAll.filter((entry) => entry.lifecycle !== 'archived') : null
  let stagnant = 0
  if (prev && prev.length > 0) {
    let shouldGuard
    if (allowGrowth === true) {
      shouldGuard = false
    } else if (allowGrowth === false) {
      shouldGuard = true
    } else {
      const prevEvidence = new Set()
      for (const entry of prev) for (const id of (entry.evidence || [])) prevEvidence.add(String(id))
      const currentEvidence = new Set()
      for (const entry of result) for (const id of (entry.evidence || [])) currentEvidence.add(String(id))
      let newEvidence = 0
      for (const id of currentEvidence) if (!prevEvidence.has(id)) newEvidence += 1
      shouldGuard = newEvidence === 0
    }
    if (shouldGuard && result.length > prev.length) {
      const beforeGuard = result.length
      result = sortByPriority(result).slice(0, prev.length)
      stagnant = beforeGuard - result.length
    }
  }
  const finalEntries = [...result, ...archivedEntries]
  return {
    kind,
    entries: finalEntries,
    removed: { expired, deduped, trimmed, stagnant },
    cap: effectiveCap,
    before: prevAll ? prevAll.length : allList.length,
    after: finalEntries.length,
    archived: archivedEntries.length,
  }
}

export class L2Store {
  constructor({ root }) {
    this.dir = path.join(root, 'derived')
    this.historyDir = path.join(this.dir, '.history')
    this.queue = serialQueue()
    this.cache = new Map()
  }

  async init() {
    await ensureDir(this.dir)
    await ensureDir(this.historyDir)
  }

  // v0.5.6（D170）：自动重写水位（只记时间，不记用户内容）。
  async readRewriteState() {
    const text = await readText(path.join(this.dir, '.rewrite-state.json'), '')
    if (!text) return { lastAt: null }
    try {
      const parsed = JSON.parse(text)
      return { lastAt: parsed && parsed.lastAt ? String(parsed.lastAt) : null }
    } catch {
      return { lastAt: null }
    }
  }

  async writeRewriteState(state = {}) {
    const record = { lastAt: state.lastAt || null, runId: state.runId || null }
    await atomicWrite(path.join(this.dir, '.rewrite-state.json'), JSON.stringify(record, null, 2) + '\n')
    return record
  }

  fileOf(kind) {
    if (!L2_KINDS.includes(kind)) throw new Error(`未知 L2 文件: ${kind}`)
    return path.join(this.dir, `${kind}.md`)
  }

  historyFileOf(kind, version) {
    return path.join(this.historyDir, kind, `v${version}.md`)
  }

  async read(kind) {
    if (!L2_KINDS.includes(kind)) throw new Error(`未知 L2 文件: ${kind}`)
    if (this.cache.has(kind)) return this.cache.get(kind)
    const text = await readText(this.fileOf(kind), '')
    const record = text ? parseText(text, kind) : { kind, version: 1, updated_at: null, overview: '', entries: [] }
    this.cache.set(kind, record)
    return record
  }

  async readAll() {
    const result = {}
    for (const kind of L2_KINDS) result[kind] = await this.read(kind)
    return result
  }

  async write(kind, entries, { reason = '', by = 'ai', updated_at = null, overview = null, lifecycle = null } = {}) {
    if (!L2_KINDS.includes(kind)) throw new Error(`未知 L2 文件: ${kind}`)
    return this.queue(async () => {
      const current = await this.read(kind)
      const nextVersion = (current.version || 1) + 1
      const normalized = (entries || [])
        .map((entry) => ({
          text: String(entry.text || '').replace(/\n+/g, ' ').trim(),
          confidence: L2_CONFIDENCES.includes(entry.confidence) ? entry.confidence : 'hypothesized',
          evidence: Array.isArray(entry.evidence) ? entry.evidence.slice(0, 12) : [],
          origin: entry.origin ? String(entry.origin).slice(0, 40) : null,
          updated_at: entry.updated_at || updated_at || nowIso(),
          lastMentionedAt: entry.lastMentionedAt || null,
          mentionCount90d: Number.isFinite(Number(entry.mentionCount90d)) ? Number(entry.mentionCount90d) : 0,
          firstSeenAt: entry.firstSeenAt || null,
          lifecycle: entry.lifecycle === 'archived' || entry.lifecycle === 'stale' ? entry.lifecycle : 'active',
          archivedAt: entry.archivedAt || null,
          archivedFromConfidence: entry.archivedFromConfidence || null,
          staleFromConfidence: entry.staleFromConfidence || null,
        }))
        .filter((entry) => entry.text)
      // overview 传 null 表示沿用旧概览；传空字符串表示明确清空（重置时用）。
      const nextOverview = overview === null ? String(current.overview || '').trim() : String(overview || '').replace(/\n+/g, ' ').trim()
      const record = { kind, version: nextVersion, updated_at: updated_at || nowIso(), reason, by, overview: nextOverview, entries: normalized, lifecycle: lifecycle || null }
      // 先归档旧版本（最多保留 MAX_VERSIONS 个），再写新版本。
      if (current.entries.length > 0 || current.version > 1) {
        await ensureDir(path.join(this.historyDir, kind))
        await atomicWrite(this.historyFileOf(kind, current.version || 1), serialize(current))
        await this.pruneHistory(kind)
      }
      await atomicWrite(this.fileOf(kind), serialize(record))
      this.cache.set(kind, record)
      return record
    })
  }

  async pruneHistory(kind) {
    let names = []
    try {
      names = await readdir(path.join(this.historyDir, kind))
    } catch {
      return
    }
    const versions = names
      .filter((name) => /^v\d+\.md$/.test(name))
      .map((name) => Number(name.slice(1, -3)))
      .sort((a, b) => b - a)
    for (const version of versions.slice(MAX_VERSIONS)) {
      await rm(this.historyFileOf(kind, version), { force: true })
    }
  }

  async versions(kind) {
    if (!L2_KINDS.includes(kind)) throw new Error(`未知 L2 文件: ${kind}`)
    let names = []
    try {
      names = await readdir(path.join(this.historyDir, kind))
    } catch {
      return []
    }
    return names
      .filter((name) => /^v\d+\.md$/.test(name))
      .map((name) => Number(name.slice(1, -3)))
      .sort((a, b) => b - a)
  }

  // 回退到某个历史版本：把历史内容作为新的一版写入（保留完整版本链，不覆盖历史）。
  async revert(kind, version) {
    if (!L2_KINDS.includes(kind)) throw new Error(`未知 L2 文件: ${kind}`)
    const text = await readText(this.historyFileOf(kind, version), '')
    if (!text) throw new Error(`版本不存在: ${kind} v${version}`)
    const record = parseText(text, kind)
    return this.write(kind, record.entries, { reason: `revert to v${version}`, by: 'user', overview: record.overview || '' })
  }

  // v0.5.6（D170）：归档可恢复。按条目正文精确定位，恢复后回到活跃并还原归档前置信度。
  async unarchive(kind, text) {
    if (!L2_KINDS.includes(kind)) throw new Error(`未知 L2 文件: ${kind}`)
    const current = await this.read(kind)
    const target = String(text || '').trim()
    const index = (current.entries || []).findIndex((entry) => String(entry.text || '').trim() === target)
    if (index < 0) throw new Error('归档条目不存在')
    const entries = (current.entries || []).map((entry, i) => (i === index
      ? {
        ...entry,
        lifecycle: 'active',
        // v0.5.11（B-8）：旧条目没有归档前置信度时，恢复到最低可信度，不默认拔高到 inferred。
        confidence: entry.archivedFromConfidence || 'hypothesized',
        archivedAt: null,
        archivedFromConfidence: null,
        updated_at: nowIso(),
      }
      : entry))
    return this.write(kind, entries, { reason: 'unarchive by user', by: 'user', overview: current.overview || '' })
  }

  // 注入选段（D139）：按当前对话文本的相关度挑选条目，受字符预算限制。
  // 表画像/现状/关系/工作优先；里画像只在 sensitiveRecallEnabled 时参与。
  async selectSections({ query = '', budgetChars = 300, sensitiveRecallEnabled = true, kinds = null } = {}) {
    const allowed = (kinds || L2_KINDS).filter((kind) => sensitiveRecallEnabled || kind !== 'profile-inward')
    const priority = ['profile-outward', 'relation', 'state', 'work', 'profile-inward']
    const queryGrams = bigrams(query)
    const picked = []
    for (const kind of allowed) {
      const record = await this.read(kind)
      for (const entry of record.entries || []) {
        if (entry.confidence === 'stale' || entry.lifecycle === 'archived' || entry.lifecycle === 'stale') continue
        let overlap = 0
        for (const gram of bigrams(entry.text)) if (queryGrams.has(gram)) overlap += 1
        // D136：里画像按需调用——与当前话题零相关时不注入（表画像/关系等仍常驻）。
        if (kind === 'profile-inward' && overlap === 0) continue
        picked.push({ kind, entry, overlap, rank: priority.indexOf(kind) })
      }
    }
    picked.sort((a, b) => b.overlap - a.overlap || a.rank - b.rank)
    const lines = []
    const chosen = []
    let used = 0
    for (const item of picked) {
      const line = `[${L2_TITLES[item.kind]}] ${item.entry.text}`
      if (used + line.length + 1 > budgetChars) continue
      lines.push(line)
      chosen.push(item)
      used += line.length + 1
    }
    return { text: lines.join('\n'), ids: chosen.map((item) => item.kind), count: lines.length }
  }

  // 类型/条目级更新（巩固时增量维护）：按 text 相似度合并，避免重复条目。
  async upsertEntries(kind, entries, meta = {}) {
    // 注意：这里不能把计算包进 this.queue——write() 自己会 enqueue，嵌套会死锁。
    const current = await this.read(kind)
    // replace=true 用于“整段重写画像”：以本轮输出为准，但已归档条目原样保留。
    const archived = (current.entries || []).filter((entry) => entry.lifecycle === 'archived')
    const list = meta.replace ? [...archived] : [...(current.entries || [])]
    for (const incoming of entries || []) {
      const text = String(incoming.text || '').trim()
      if (!text) continue
      const grams = bigrams(text)
      let bestIndex = -1
      let best = 0
      for (let i = 0; i < list.length; i += 1) {
        // 归档条目只等用户恢复，不参与自动合并；否则新证据会把归档悄悄“复活”。
        if (list[i].lifecycle === 'archived') continue
        const score = dupSimilarity(text, list[i].text).score
        if (score > best) {
          best = score
          bestIndex = i
        }
      }
      if (best >= L2_NEAR_DUP && bestIndex >= 0) {
        const existing = list[bestIndex]
        list[bestIndex] = { ...existing, ...incoming, evidence: [...new Set([...(existing.evidence || []), ...(incoming.evidence || [])])].slice(0, 12) }
      } else {
        list.push({ ...incoming, text })
      }
    }
    // 概览由巩固阶段单独给出；未给则保留当前概览，避免增量更新时丢失。
    const overview = meta.overview !== undefined ? meta.overview : (current.overview || '')
    // v0.4.8（P121）：写入前跑条目生命周期，旧条目不退场的问题在这一层解决。
    // v0.4.8.1（T2）：把上一版条目传进去，无新证据时不允许条目总数增长。
    const reconciled = reconcileEntries(kind, list, {
      cards: Array.isArray(meta.cards) ? meta.cards : [],
      now: Date.now(),
      expireDays: Number(meta.expireDays) > 0 ? Number(meta.expireDays) : 7,
      previousEntries: current.entries || [],
      allowGrowth: meta.allowGrowth,
    })
    // v0.5.6（D170）：两段式老化在确定性整理之后执行。只改元数据/置信度，不增删条目。
    const agingOpts = meta.aging && typeof meta.aging === 'object' ? meta.aging : {}
    const aged = ageEntries(kind, reconciled.entries, {
      cards: Array.isArray(meta.cards) ? meta.cards : [],
      ...agingOpts,
    })
    const { cards: _cards, expireDays: _expireDays, aging: _aging, replace: _replace, ...writeMeta } = meta
    const lifecycle = {
      ...reconciled.removed,
      cap: reconciled.cap,
      before: reconciled.before,
      after: reconciled.after,
      aged: aged.changed.aged,
      archived: aged.changed.archived,
      revived: aged.changed.revived,
    }
    const record = await this.write(kind, aged.entries, { ...writeMeta, overview, lifecycle })
    record.removed = reconciled.removed
    record.cap = reconciled.cap
    record.before = reconciled.before
    record.after = aged.entries.length
    record.aging = aged.changed
    return record
  }
}

export { parseText as parseL2Text, serialize as serializeL2 }
