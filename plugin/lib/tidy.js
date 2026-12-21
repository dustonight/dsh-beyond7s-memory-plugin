// 确定性体检（v0.4.0 整理记忆 2.0 第 1 步，D117 / docs/31 §2）。
//
// 目标：在调用任何模型之前，用零 token 的规则把"能确定修好"的问题修掉：
//   - 人称归一（正文开头的"我"→"用户"）；
//   - 类型/域不一致（relation/agreement→关系域、self→自我域）；
//   - 事件卡补"事件日期"标注（P80 规则，幂等）；
//   - topic_keys 去重、去空、截断到 8 条；
//   - 正文首尾空白。
//
// 约束：只做确定性、可逆、幂等的修正；语义判断（该不该合并/该不该归档）不在这里做。
// 所有修正都走 store.updateCard（version+1、写历史、记 card.updated 事件），可回退。

import { domainOfType } from './card.js'
import { markEventDate } from './topics.js'

export const REPAIRABLE_STATUSES = ['active', 'dormant']

const LEAD_PRONOUN_RE = /^我(?!们)(?=[^，。！？、；：\s]{0,20})/
const TRAILING_DATE_RE = /（(约)?\s*(\d{4}-\d{2}-\d{2})\s*）\s*$/
const EVENT_DATE_RE = /（事件日期/

function normalizePerson(body) {
  if (typeof body !== 'string') return null
  const trimmed = body.trim()
  if (!LEAD_PRONOUN_RE.test(trimmed)) return null
  return trimmed.replace(LEAD_PRONOUN_RE, '用户')
}

function cleanTopicKeys(topicKeys) {
  if (!Array.isArray(topicKeys)) return null
  const seen = new Set()
  const cleaned = []
  let changed = false
  for (const key of topicKeys) {
    if (typeof key !== 'string') {
      changed = true
      continue
    }
    const value = key.trim()
    if (!value || seen.has(value)) {
      changed = true
      continue
    }
    seen.add(value)
    cleaned.push(value)
  }
  if (cleaned.length > 8) changed = true
  const finalKeys = cleaned.slice(0, 8)
  if (!changed && finalKeys.length === topicKeys.length) return null
  return finalKeys
}

// 只产出计划，不写盘（便于 dry-run 与测试）。
export function planRepairs(cards) {
  const changes = []
  for (const card of cards || []) {
    if (!REPAIRABLE_STATUSES.includes(card.status)) continue
    const body = typeof card.body === 'string' ? card.body : ''
    // 1) 正文修正合并成一次改动（避免 groupChanges 里 body 多次覆盖、trim 把前两项冲掉）。
    //    依次：首尾空白 → 人称归一 → 事件日期标注（只对 event）。
    let nextBody = body.trim()
    let rule = nextBody !== body ? 'body-trim' : null
    if (LEAD_PRONOUN_RE.test(nextBody)) {
      nextBody = nextBody.replace(LEAD_PRONOUN_RE, '用户')
      rule = 'person-normalize'
    }
    if (card.type === 'event' && TRAILING_DATE_RE.test(nextBody) && !EVENT_DATE_RE.test(nextBody)) {
      const marked = markEventDate(nextBody)
      if (marked && marked !== nextBody) {
        nextBody = marked
        rule = rule === 'person-normalize' ? 'person-normalize+event-date' : 'event-date'
      }
    }
    if (nextBody !== body && rule) {
      changes.push({ id: card.id, field: 'body', from: body, to: nextBody, rule })
    }
    // 2) 类型/域一致
    const expectedDomain = domainOfType(card.type)
    if (card.domain !== expectedDomain) {
      changes.push({ id: card.id, field: 'domain', from: card.domain, to: expectedDomain, rule: 'domain-fix' })
    }
    // 3) topic_keys 清洗
    const cleanedKeys = cleanTopicKeys(card.topic_keys)
    if (cleanedKeys) {
      changes.push({ id: card.id, field: 'topic_keys', from: card.topic_keys, to: cleanedKeys, rule: 'topic-keys-clean' })
    }
  }
  return { changes }
}

// 把计划合并成每张卡一次更新（避免同一卡因多条规则多次 version+1）。
export function groupChanges(changes) {
  const byCard = new Map()
  for (const change of changes || []) {
    if (!byCard.has(change.id)) byCard.set(change.id, { id: change.id, patch: {}, reasons: [] })
    const group = byCard.get(change.id)
    group.patch[change.field] = change.to
    group.reasons.push(change.rule)
  }
  return [...byCard.values()]
}

export async function applyRepairs(store, changes, { reason = 'tidy' } = {}) {
  const groups = groupChanges(changes)
  const applied = []
  const failed = []
  for (const group of groups) {
    try {
      const card = await store.updateCard(group.id, group.patch)
      applied.push({ id: group.id, fields: Object.keys(group.patch), reasons: group.reasons, version: card.version })
    } catch (err) {
      failed.push({ id: group.id, error: String(err && err.message ? err.message : err) })
    }
  }
  return { applied, failed, reason }
}

// 一站式：体检 + 应用（巩固流水线第 1 步用）。
export async function repairCards(store, cards, options = {}) {
  const { changes } = planRepairs(cards)
  if (changes.length === 0) return { changes: [], applied: [], failed: [] }
  const result = await applyRepairs(store, changes, options)
  return { changes, ...result }
}
