// 查重、合并、取代（M1.2 第一批，用户 m04080 批准）。
// 设计依据：01 §7.1.4（落卡前查重）、§5.5（五类关系：修订/取代/合并/冲突/并存）、D98；
//   16 §八（手动合并 + 误合并防护）；P24（同一件事前后版本被写成两张卡）。
//
// 原则：
// - 只在"同一命题的重复/细化"时自动合并（新命题是旧命题的超集，或高度重叠）；
// - 不同断言（例：喜欢美式 vs 喜欢卡布奇诺）**不**自动合并——留给"并存"或模型自查；
// - 合并永远不删证据：被合并卡 status=merged + merged_into，文件与历史保留；
// - 用户手动合并可以覆盖建议，但必须留痕（by/similarity/override）。

const PUNCT_RE = /[^\p{L}\p{N}]/gu

import { extractTopicKeys } from './topics.js'

export function normalizeForCompare(text) {
  return String(text || '')
    .normalize('NFKC')
    .replace(/（[^（）]*）|\([^()]*\)/g, '') // P25：括注（日期/说于）不参与相似度比较
    .replace(/用户/gu, '') // P39：公共主语会稀释相似度，比较时先去掉
    .replace(PUNCT_RE, '')
    .toLowerCase()
}

export function bigrams(text) {
  const chars = normalizeForCompare(text)
  const set = new Set()
  for (let i = 0; i < chars.length - 1; i += 1) set.add(chars.slice(i, i + 2))
  return set
}

export function jaccard(a, b) {
  const A = a instanceof Set ? a : bigrams(a)
  const B = b instanceof Set ? b : bigrams(b)
  if (A.size === 0 || B.size === 0) return 0
  let inter = 0
  for (const item of A) if (B.has(item)) inter += 1
  return inter / (A.size + B.size - inter)
}

// 包含度：短的那侧有多少比例落在长的里面（"用户明早体检" ⊂ "用户明早去康泰体检"）。
export function containment(a, b) {
  const A = a instanceof Set ? a : bigrams(a)
  const B = b instanceof Set ? b : bigrams(b)
  if (A.size === 0 || B.size === 0) return 0
  const small = A.size <= B.size ? A : B
  const large = A.size <= B.size ? B : A
  let inter = 0
  for (const item of small) if (large.has(item)) inter += 1
  return inter / small.size
}

// 字符集合包含度：短句里每个字是否都出现在长句里（"用户明早体检" ⊂ "用户明早去康泰体检"）。
// bigram 包含度对"中间插入新字"很敏感（早体 vs 早去），字符级能覆盖这种"同一件事更具体"的场景。
export function charContainment(a, b) {
  const A = new Set(normalizeForCompare(a))
  const B = new Set(normalizeForCompare(b))
  if (A.size === 0 || B.size === 0) return 0
  const small = A.size <= B.size ? A : B
  const large = A.size <= B.size ? B : A
  let inter = 0
  for (const item of small) if (large.has(item)) inter += 1
  return inter / small.size
}

// 话题重叠：不要求键完全相等，做双向子串匹配（"体检" ⊂ "康泰体检" 也算命中，P39）。
export function topicOverlap(keysA, keysB) {
  const A = [...new Set((keysA || []).map((key) => normalizeForCompare(key)).filter(Boolean))]
  const B = [...new Set((keysB || []).map((key) => normalizeForCompare(key)).filter(Boolean))]
  if (A.length === 0 || B.length === 0) return 0
  const used = new Set()
  let hits = 0
  for (const a of A) {
    for (let i = 0; i < B.length; i += 1) {
      if (used.has(i)) continue
      const b = B[i]
      const shorter = a.length <= b.length ? a : b
      const longer = a.length <= b.length ? b : a
      if (shorter.length >= 2 && longer.includes(shorter)) {
        used.add(i)
        hits += 1
        break
      }
    }
  }
  return hits / Math.sqrt(A.length * B.length)
}

/**
 * 两条记忆的相似度分解。
 * score = max(jaccard, containment×0.95, charContainment×0.9, topicOverlap×0.8)，
 * 并保留分量用于解释/审计。
 */
export function similarityOf(card, item) {
  const j = jaccard(card && card.body, item && item.body)
  const c = containment(card && card.body, item && item.body)
  const cc = charContainment(card && card.body, item && item.body)
  // P39：话题键是 body 的派生数据——旧卡存的键可能是早期规则抽的碎片（"体检过"/"用户周六"）。
  // 比较时优先用 body 现算键；现算为空才退回存储键，避免旧键稀释判定。
  const keysOf = (value) => {
    const stored = (value && value.topic_keys) || []
    const body = (value && value.body) || ''
    const derived = extractTopicKeys(body)
    return derived.length ? derived : stored
  }
  const t = topicOverlap(keysOf(card), keysOf(item))
  const score = Math.max(j, c * 0.95, cc * 0.9, t * 0.8)
  return { score, jaccard: j, containment: c, charContainment: cc, topic: t }
}

// 自动合并阈值：包含度/重叠要非常高，避免把"不同断言"合并掉。
export const AUTO_MERGE_THRESHOLD = 0.82
// 低于该值的"合并请求"视为误合并风险（手动合并给提示，不阻止）。
// P39：从 0.45 降到 0.30——中文短命题天生分数低，"同一件事的进展"不应被判成无关。
export const LOW_SIMILARITY_WARN = 0.3

/**
 * 在同类活跃记忆里找最相似的合并候选。
 * @param {import('./store.js').MemoryStore} store
 * @param {{body:string, topic_keys?:string[], domain?:string}} item
 * @param {{threshold?:number, excludeId?:string}} [options]
 * @returns {{card:object, score:number, jaccard:number, containment:number, topic:number} | null}
 */
export function findMergeCandidate(store, item, options = {}) {
  const threshold = Number.isFinite(options.threshold) ? options.threshold : AUTO_MERGE_THRESHOLD
  const excludeId = options.excludeId || null
  let best = null
  for (const card of store.listCards({ status: 'active' })) {
    if (excludeId && card.id === excludeId) continue
    if (item.domain && card.domain !== item.domain) continue
    const sim = similarityOf(card, item)
    if (sim.score < threshold) continue
    if (!best || sim.score > best.score) best = { card, ...sim }
  }
  return best
}

/**
 * 合并后的命题：取"更具体"的一侧（新命题为旧命题超集时用新命题），否则保留主卡原文。
 * 只做确定性选择，不拼接——拼接会造出怪句子（16 §8.2.1 第 2 条）。
 */
export function pickMergedBody(primaryBody, incomingBody) {
  const a = String(primaryBody || '').trim()
  const b = String(incomingBody || '').trim()
  if (!a) return b
  if (!b) return a
  // 用字符级包含度判断"谁更具体"：bigram 在"中间插入新字"时会误判（早体 vs 早去）。
  const aInB = charContainment(a, b)
  const bInA = charContainment(b, a)
  if (b.length >= a.length && aInB >= 0.9) return b
  if (a.length >= b.length && bInA >= 0.9) return a
  return a
}
