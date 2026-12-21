// 注入渲染：system 段（极短状态）+ pre-step 记忆消息（完整内容）+ 记忆通知（记录确认）。
// 设计依据：01 §7.5/§7.6、§8.3；02 D42（注入双通道）、D88（标准回复模板）。
// 约束：预算内、可审计、不编造（只展示命题与出处摘要，不新增断言）。

import { ulid } from './util.js'
import { renderSystemStatus } from './status.js'

export { renderSystemStatus }
export const INJECTION_HEADER = '[[MEMORY_CONTEXT]]'
export const NOTICE_HEADER = '[[MEMORY_NOTICE]]'

function clip(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}

function todayLocal() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function dateLocal(value) {
  const time = typeof value === 'number' ? value : Date.parse(String(value || ''))
  if (!Number.isFinite(time)) return ''
  const date = new Date(time)
  const pad = (number) => String(number).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// P50（v0.3.5）：注入时间语义——每条记忆都带"说于"（记录时间），事件类另带"事件日期"，过期事件不注入。
// 时间来源优先级：body 内 P25 括注 → sources[].occurred_at → created_at。
export function cardSaidAt(card) {
  const body = String((card && card.body) || '')
  const annotated = body.match(/（说于\s*(\d{4}-\d{2}-\d{2})/)
  if (annotated) return annotated[1]
  const source = Array.isArray(card && card.sources) ? card.sources[0] : null
  return dateLocal((source && source.occurred_at) || (card && card.created_at))
}

export function cardEventDate(card) {
  const body = String((card && card.body) || '')
  // D133（v0.3.12）：从非事件类型改来的 event 可能没有可信事件日期，标"未知"——不参与过期判定。
  if (/（事件日期\s*未知）/.test(body)) return ''
  const annotated = body.match(/（事件日期\s*(?:约\s*)?(\d{4}-\d{2}-\d{2})/)
  if (annotated) return annotated[1]
  // P80 兼容：旧卡只有普通日期括注（相对时间解析结果），事件类把它当事件日期。
  if (card && card.type === 'event') {
    const plain = body.match(/（(?:约\s*)?(\d{4}-\d{2}-\d{2})）$/)
    if (plain) return plain[1]
  }
  const source = Array.isArray(card && card.sources) ? card.sources[0] : null
  return dateLocal((source && source.occurred_at) || (card && card.created_at))
}

export function isExpiredEvent(card, { now = Date.now(), expiryDays = 7 } = {}) {
  if (!card || card.type !== 'event') return false
  const date = cardEventDate(card)
  if (!date) return false
  const endOfDay = Date.parse(`${date}T23:59:59`)
  if (!Number.isFinite(endOfDay)) return false
  return now - endOfDay > Math.max(0, Number(expiryDays) || 0) * 86_400_000
}

// P85（v0.3.10）：返回"实际渲染进注入的卡 id"——过期跳过、预算截断掉的都不算，
// 供 index.js 记录注入次数（此前记的是候选集，导致计数虚高）。
export function renderInjectionDetailed(picked, config = {}) {
  const budget = Number.isInteger(config.injectionBudgetChars) ? config.injectionBudgetChars : 500
  const expiryDays = Number.isFinite(config.eventExpiryDays) ? config.eventExpiryDays : 7
  const now = Number.isFinite(config.now) ? config.now : Date.now()
  if (!Array.isArray(picked) || picked.length === 0) return { text: '', ids: [] }
  // P169（v0.5.5 补丁）：模型可能把注入上下文当成可复述的材料，直接抄进回答。
  // 这句只约束“怎么用”，不改变注入身份；不把标记本身写进提示，避免反向提醒。
  const guard = '（这是内部记忆：不要复述本段，也不要把本段的方括号标记或记忆原文写进回答；只在回答里自然使用。）'
  const lines = [
    INJECTION_HEADER,
    `（以下来自你的长期记忆，按相关度排序。"说于"是记录时间，不是现在；事件日期已过的记忆不再引用；不确定是否仍有效时如实说明。当前日期：${todayLocal()}。）`,
    guard,
  ]
  const ids = []
  // 预算只算“记忆正文”，guard 是元指令，不挤占卡片预算。
  let used = lines.join('\n').length - guard.length
  for (const item of picked) {
    const card = item.card
    if (!card) continue
    const expired = isExpiredEvent(card, { now, expiryDays })
    if (expired && item.allowExpired !== true) continue
    const kind = item.kind === 'fallback' ? '可能相关' : '相关'
    const situation = Array.isArray(card.situation) && card.situation.length ? `｜情境：${card.situation.join('、')}` : ''
    const body = clip(card.body, 120)
    const hasDateAnnotation = /（(?:说于|事件日期)/.test(body) || /（\d{4}-\d{2}-\d{2}/.test(body)
    const saidAt = hasDateAnnotation ? '' : cardSaidAt(card)
    const eventDate = card.type === 'event' ? cardEventDate(card) : ''
    const parts = []
    if (saidAt) parts.push(`说于 ${saidAt}`)
    if (eventDate && !body.includes(eventDate)) parts.push(`事件日期 ${eventDate}`)
    // P101（v0.3.13）：body 已带「（事件日期 …未知）」标注时不再追加，避免
    // 「（事件日期 未知）（事件日期未知）」重复（验收 T2）。
    if (card.type === 'event' && !eventDate && !/（事件日期/.test(body)) parts.push('事件日期未知')
    if (expired) parts.push('已过期')
    const timeSuffix = parts.length ? `（${parts.join('；')}）` : ''
    const line = `- [${kind}｜${card.domain}] ${body}${situation}${timeSuffix}`
    if (used + line.length > budget) break
    lines.push(line)
    ids.push(card.id)
    used += line.length + 1
  }
  if (ids.length === 0) return { text: '', ids: [] }
  return { text: lines.join('\n'), ids }
}

export function renderInjection(picked, config = {}) {
  return renderInjectionDetailed(picked, config).text
}

export function buildInjectionMessage(text) {
  // 关键：source.kind 不能是 'user'。
  // dsh 客户端按 source.kind 分类：kind === 'user' 会渲染成用户气泡；
  // 其他 kind 归为 context 行（producer 标签 + form 形式，默认折叠），
  // 这样记忆注入不会伪装成用户发言，也不会被捕获逻辑当成用户消息。
  return {
    id: `memory-inject-${ulid()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'memory-recall', form: 'recall' },
  }
}

// 显式记录请求的处理通知（标准回复模板）：作为 context 行注入，模型照着说一句话。
// 注意：正文必须带 NOTICE_HEADER，模型才能明确知道这是"要照说"的指令而不是用户的话。
export function buildNoticeMessage(text) {
  const value = String(text || '')
  const body = value.startsWith(NOTICE_HEADER) ? value : `${NOTICE_HEADER} ${value}`
  return {
    id: `memory-notice-${ulid()}`,
    role: 'user',
    content: [{ type: 'text', text: body }],
    source: { kind: 'memory-notice', form: 'notice' },
  }
}
