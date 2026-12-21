// 召回权重（salience）：冻结公式 + 退化输入规则。
// 设计依据：01 §7.4；02 D51/D65/D68。
// 公式：0.45×重要性 + 0.25×近因 + 0.20×提及 + 0.10×活跃度

import { clamp } from './util.js'

const DAY_MS = 24 * 60 * 60 * 1000

// 活跃度派生（不入库）：只影响排序与复核提示，不改变有效性。
export function deriveFreshness(card, now = Date.now()) {
  const base = Date.parse(card.updated_at || card.created_at || '') || now
  const days = (now - base) / DAY_MS
  if (days <= 14) return 'current'
  if (days <= 60) return 'dormant'
  return 'stale'
}

const FRESHNESS_BONUS = { current: 1, dormant: 0.5, stale: 0 }

export function scoreCard(card, stats = {}, now = Date.now()) {
  const explicit = card.importance_user
  const inferred = stats.importance_user_inferred
  const importanceRaw = explicit ?? inferred ?? 0
  const importance = clamp(Number(importanceRaw) / 5, 0, 1)

  const lastMention = stats.last_mentioned_at || card.created_at
  const lastMs = Date.parse(lastMention)
  const days = clamp(Number.isFinite(lastMs) ? (now - lastMs) / DAY_MS : 0, 0, 3650)
  const recency = Math.exp(-days / 30)

  const mentions = Math.min(1, Math.log(1 + Math.max(0, stats.mention_count || 0)) / Math.log(11))
  const freshness = FRESHNESS_BONUS[deriveFreshness(card, now)] ?? 0

  const score = 0.45 * importance + 0.25 * recency + 0.2 * mentions + 0.1 * freshness
  return {
    score: Math.round(score * 1000) / 1000,
    components: { importance, recency, mentions, freshness },
    policyVersion: 'salience-v1',
  }
}
