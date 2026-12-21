// 检索与触发（M1）：三档检索力度 + 关键词触发 + 排序。
// 设计依据：01 §7.3/§7.4；02 D62（三档全做进 M1）。
// 说明：M1 的"命中"用 topic_keys / situation 的字符串包含；同义改写命中率靠 M1 实测校准（D40 兜底）。

import { scoreCard } from './salience.js'
import { isVagueKey } from './topics.js'

export const RETRIEVAL_TIERS = ['economy', 'balanced', 'thorough']

export function normalizeTier(value) {
  return RETRIEVAL_TIERS.includes(value) ? value : 'balanced'
}

const PLACEHOLDER_BODY_RE = /^(?:以下|这些|这几点|信息|内容|东西|它们|以上)(?:信息|内容)?[:：]?$/

// 垃圾卡过滤：试用报告指出占位/半截命题（"以下信息："、"的东西记录下来就可以了"）会被注入。
// 规则：正文非空、不是占位词、不是纯标点/编号；能被用户读懂的才算一条记忆。
export function isUsableCard(card) {
  const body = String((card && card.body) || '').replace(/\s+/g, ' ').trim()
  if (body.length < 2 || body.length > 500) return false
  if (PLACEHOLDER_BODY_RE.test(body)) return false
  if (!/[\p{L}\p{N}]/u.test(body)) return false
  if (/^[\d\s./、-]+$/.test(body)) return false
  // 半截命题 / 残句：以虚词开头（"的东西记录下来就可以了"），或过短的"记录/记住"碎句
  if (/^(?:的|了|过|着|被|把|让|给|然后|所以)/.test(body)) return false
  if (/(?:记录下来|记一下|记录一下|以下信息)/.test(body) && body.length < 16) return false
  return true
}

// 中文（及英文）二元组重叠：在没有向量/分词的 M1 里，用字符 bigram 做轻量"关键词命中"。
// 只统计"有信息量"的 bigram：跳过常见虚词/人称组合，避免任何一句话都命中。
const STOP_BIGRAMS = new Set([
  '用户', '我的', '你的', '他的', '她的', '我们', '你们', '他们', '什么', '怎么',
  '可以', '一个', '这个', '那个', '就是', '没有', '现在', '今天', '然后', '因为',
  '所以', '如果', '但是', '还是', '已经', '准备', '希望', '一下', '的话', '时候',
  '不过', '而且', '或者', '以及', '对于', '关于', '一般', '通常', '觉得', '知道',
  // P63：高频偏好/时间词会点燃 bigram 兜底（"用户喜欢…"命中任何含"喜欢"的卡），
  // 它们不能作为"这条记忆和当前话题有关"的证据。
  '喜欢', '户喜', '平时', '经常', '每天', '每周', '想要', '打算', '讨厌', '习惯',
  '爱好', '早上', '晚上', '周末', '自己', '一样', '可能', '应该', '需要',
])

function bigrams(text) {
  const clean = String(text || '').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase()
  const out = new Set()
  for (let i = 0; i < clean.length - 1; i += 1) out.add(clean.slice(i, i + 2))
  return out
}

function informativeOverlap(queryBigrams, text) {
  let shared = 0
  for (const gram of bigrams(text)) {
    if (queryBigrams.has(gram) && !STOP_BIGRAMS.has(gram)) shared += 1
  }
  return shared
}

// 返回 [{ card, score, components, kind: 'hit'|'fallback' }]
export function rankCandidates(store, text, config = {}) {
  const tier = normalizeTier(config.retrievalEffort)
  if (tier === 'economy') return []

  const active = store.listCards({ status: 'active' }).filter(isUsableCard)
  const lower = String(text || '').toLowerCase()
  const queryBigrams = bigrams(lower)
  const hitIds = new Set()
  // v0.5.15（D182）：有 SQLite 索引时，先用索引召回候选 id，再用原评分精选。
  // 索引不可用/查询失败时退回原 bigram/key 匹配（索引只是加速与统一入口，不是真相源）。
  let indexIds = null
  if (config.index && typeof config.index.search === 'function' && lower) {
    try {
      const found = config.index.search(lower, { limit: 500 })
      if (Array.isArray(found)) indexIds = new Set(found)
    } catch {
      indexIds = null
    }
  }

  if (lower) {
    for (const card of active) {
      if (indexIds) {
        if (indexIds.has(card.id)) hitIds.add(card.id)
        continue
      }
      const keys = [...(card.topic_keys || []), ...(card.situation || [])]
        .filter((key) => typeof key === 'string' && key.trim().length > 0)
        .map((key) => key.trim().toLowerCase())
        // P2：泛词键不能触发命中（旧卡的"下午"等历史标签不参与检索）。
        .filter((key) => !isVagueKey(key))
      if (keys.some((key) => lower.includes(key))) {
        hitIds.add(card.id)
        continue
      }
      // bigram 命中：topic_key 共享 1 个有信息量的二字组合即可；正文兜底更严（P63：2→3），
      // 避免"用户/喜欢"这类高频词把无关卡带进注入。
      // P69（v0.3.8）：门槛按档位分——
      //   balanced（默认）：关键词共享 1 个即算，正文兜底放宽到 2 个有信息量二字组；
      //   thorough：加权 score = key×2 + body×1，≥2 即算（关键词命中权重更高）。
      // P63 的高频词（喜欢/用户/平时…）仍在 STOP_BIGRAMS 里不计数，放宽不会让它们重新点燃注入。
      const keyOverlap = Math.max(0, ...keys.map((key) => informativeOverlap(queryBigrams, key)))
      const bodyOverlap = informativeOverlap(queryBigrams, card.body || '')
      if (tier === 'thorough' ? keyOverlap * 2 + bodyOverlap >= 2 : (keyOverlap >= 1 || bodyOverlap >= 2)) {
        hitIds.add(card.id)
        continue
      }
      if (tier === 'thorough' && card.body) {
        const head = card.body.replace(/\s+/g, '').slice(0, 10).toLowerCase()
        if (head && lower.includes(head)) hitIds.add(card.id)
      }
    }
  }

  const scored = active.map((card) => ({ card, ...scoreCard(card, store.statsFor(card.id)) }))
  // 检索卫生（M1.1）：命中也要过最低分，避免低价值卡片被"碰巧包含"注入。
  const minScore = Number.isFinite(config.retrievalMinScore) ? Number(config.retrievalMinScore) : 0.15
  const hits = scored
    .filter((item) => hitIds.has(item.card.id) && item.score >= minScore)
    .sort((a, b) => b.score - a.score)
  const rest = scored.filter((item) => !hitIds.has(item.card.id)).sort((a, b) => b.score - a.score)

  const maxItems = Number.isInteger(config.maxInjectionItems) && config.maxInjectionItems > 0 ? config.maxInjectionItems : 4
  const picked = []
  for (const item of hits) {
    if (picked.length >= maxItems) break
    picked.push({ ...item, kind: 'hit' })
  }

  // balanced：无命中时给一条高权重索引行兜底（D40）——但默认关闭（allowFallback），
  // 因为无关兜底会污染对话（试用报告问题 1）；需要时由用户在设置里打开。
  if (tier === 'balanced' && config.allowFallback === true && picked.length === 0 && rest.length > 0) {
    picked.push({ ...rest[0], kind: 'fallback' })
  }
  if (tier === 'thorough') {
    // v0.5.11（D176/B-7）：兜底也设最低分，避免“为了填满”把无关卡注进上下文。
    const fallbackMin = Number.isFinite(config.fallbackMinScore) ? Number(config.fallbackMinScore) : 0.15
    for (const item of rest) {
      if (picked.length >= maxItems) break
      if (Number(item.score) < fallbackMin) continue
      picked.push({ ...item, kind: 'fallback' })
    }
  }
  return picked
}
