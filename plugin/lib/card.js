// 记忆卡片：Markdown 真相 + frontmatter。
// 规则依据：01 §5.4 / §5.5，11（字段唯一口径）。
// frontmatter 为 YAML 的受控子集：普通标量走 `key: value`；数组/对象走 JSON。
// 这样人可读可手改，机器解析又不需要 YAML 依赖。

import { ulid, nowIso } from './util.js'

export const SCHEMA_VERSION = 2

export const TYPES = ['fact', 'preference', 'agreement', 'event', 'self', 'relation']
export const DOMAINS = ['user', 'self', 'relation']
// 状态只表示有效性变化；活跃度是派生 freshness，不入库。
// v0.4.0（D119/D135）：新增 dormant——遗忘是休眠，不是删除；low 用于积压降置信（D118）。
export const STATUSES = ['active', 'disabled', 'refuted', 'archived', 'disputed', 'revised', 'merged', 'dormant']
export const CONFIDENCES = ['verified', 'inferred', 'hypothesized', 'disputed', 'low']
export const PRIVACIES = ['unknown', 'normal', 'sensitive', 'secret']
export const EMOTION_PRESENCE = ['unknown', 'calm', 'present']
export const EMOTION_VALENCE = ['positive', 'negative', 'mixed', 'neutral']
export const AGREEMENT_STATES = ['pending', 'active', 'fulfilled', 'revised', 'cancelled', 'needs_review']
// v0.4.0（D117/D119）：重要性锚点状态与关键词来源。
// importance_status：candidate=仅是候选分，acknowledged=多次独立高分后确认，revoked=被否定后清空。
export const IMPORTANCE_STATUSES = ['candidate', 'acknowledged', 'revoked']
export const KEYWORDS_SOURCES = ['rules', 'model', 'manual']

// 类型 → 域（D133/D134）：relation/agreement 进关系域、self 进自我域、其余用户域。
export function domainOfType(type) {
  if (type === 'relation' || type === 'agreement') return 'relation'
  if (type === 'self') return 'self'
  return 'user'
}

const SCALAR_KEYS = [
  'id',
  'schema_version',
  'type',
  'domain',
  'status',
  'confidence',
  'importance_user',
  'importance_self',
  'privacy',
  'version',
  'created_at',
  'updated_at',
  'previous_version',
  'supersedes',
  'merged_into',
  'deleted_at',
  'disputed_with',
  'origin',
  'importance_status',
  'starred',
  'dormant_at',
  'keywords_source',
]
const JSON_KEYS = ['situation', 'topic_keys', 'sources', 'emotion', 'agreement', 'keywords']

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/
const BANNED_ELLIPSIS = ['…', '...']

export function newCard(input = {}) {
  const at = input.created_at || nowIso()
  return {
    id: input.id || ulid(),
    schema_version: SCHEMA_VERSION,
    type: input.type || 'fact',
    domain: input.domain || 'user',
    status: input.status || 'active',
    confidence: input.confidence || 'inferred',
    importance_user: input.importance_user ?? null,
    importance_self: input.importance_self ?? null,
    privacy: input.privacy || 'unknown',
    version: input.version || 1,
    created_at: at,
    updated_at: input.updated_at || at,
    situation: input.situation || [],
    topic_keys: input.topic_keys || [],
    sources: input.sources || [],
    emotion: input.emotion || null,
    agreement: input.agreement || null,
    previous_version: input.previous_version ?? null,
    supersedes: input.supersedes ?? null,
    merged_into: input.merged_into ?? null,
    deleted_at: input.deleted_at ?? null,
    disputed_with: input.disputed_with ?? null,
    origin: input.origin ?? null,
    // v0.4.0（D117/D119/D133）：以下字段为增量兼容字段，老卡加载时由 normalize 补默认值。
    importance_status: input.importance_status || 'candidate',
    starred: input.starred === true,
    dormant_at: input.dormant_at ?? null,
    keywords: input.keywords || [],
    keywords_source: input.keywords_source || 'rules',
    body: input.body || '',
  }
}

// 校验：结构性错误 -> errors（拒绝写入）；可提示问题 -> warnings（照写并记录）。
export function validateCard(card) {
  const errors = []
  const warnings = []
  const must = (cond, msg) => {
    if (!cond) errors.push(msg)
  }
  if (!card || typeof card !== 'object') return { errors: ['卡片必须是对象'], warnings }
  must(typeof card.id === 'string' && ULID_RE.test(card.id), `id 非法: ${card.id}`)
  must(card.schema_version === SCHEMA_VERSION, `schema_version 必须为 ${SCHEMA_VERSION}`)
  must(TYPES.includes(card.type), `type 非法: ${card.type}`)
  must(DOMAINS.includes(card.domain), `domain 非法: ${card.domain}`)
  must(STATUSES.includes(card.status), `status 非法: ${card.status}`)
  must(CONFIDENCES.includes(card.confidence), `confidence 非法: ${card.confidence}`)
  must(PRIVACIES.includes(card.privacy), `privacy 非法: ${card.privacy}`)
  must(card.origin === null || card.origin === undefined || (typeof card.origin === 'string' && card.origin.length <= 40), 'origin 必须是字符串或 null')
  must(Number.isInteger(card.version) && card.version >= 1, 'version 必须为正整数')
  must(typeof card.created_at === 'string' && typeof card.updated_at === 'string', 'created_at/updated_at 必须是字符串')
  must(Array.isArray(card.situation), 'situation 必须是数组')
  must(Array.isArray(card.topic_keys), 'topic_keys 必须是数组')
  must(Array.isArray(card.sources) && card.sources.length > 0, 'sources 至少一条（记忆必须有出处）')
  for (const s of card.sources || []) {
    must(s && typeof s.session_id === 'string' && s.session_id.length > 0, 'source.session_id 必填')
    must(s && Number.isInteger(s.event_seq) && s.event_seq >= 0, 'source.event_seq 必须为非负整数')
    must(s && typeof s.quote === 'string' && s.quote.length > 0, 'source.quote 必填')
    must(s && typeof s.occurred_at === 'string' && s.occurred_at.length > 0, 'source.occurred_at 必填')
    if (s && typeof s.quote === 'string') {
      if (BANNED_ELLIPSIS.some((x) => s.quote.includes(x))) warnings.push('quote 含省略号，建议改为单个连续子串（D69/D76）')
      if (s.quote.length > 500) warnings.push('quote 过长，建议 ≤500 字符')
    }
  }
  if (card.emotion) {
    must(EMOTION_PRESENCE.includes(card.emotion.presence), 'emotion.presence 非法')
    if (card.emotion.presence === 'present') {
      must(EMOTION_VALENCE.includes(card.emotion.valence), 'emotion.valence 非法')
      must(Number.isInteger(card.emotion.intensity) && card.emotion.intensity >= 0 && card.emotion.intensity <= 5, 'emotion.intensity 必须为 0-5 整数')
      must(typeof card.emotion.evidence === 'string' && card.emotion.evidence.length > 0, 'emotion.present 必须有 evidence')
    }
    if (card.emotion.presence === 'calm') {
      must(typeof card.emotion.evidence === 'string' && card.emotion.evidence.length > 0, 'emotion.calm 必须有 evidence')
    }
  }
  if (card.agreement) {
    must(AGREEMENT_STATES.includes(card.agreement.state), 'agreement.state 非法')
    must(typeof card.agreement.text === 'string' && card.agreement.text.length > 0, 'agreement.text 必填')
  }
  must(typeof card.body === 'string' && card.body.trim().length > 0, 'body（命题正文）不能为空')
  if (card.importance_user !== null && card.importance_user !== undefined) {
    must(Number.isInteger(card.importance_user) && card.importance_user >= 0 && card.importance_user <= 5, 'importance_user 必须为 0-5 或 null')
  }
  // v0.4.0 字段校验（D117/D119/D133）。
  must(IMPORTANCE_STATUSES.includes(card.importance_status), `importance_status 非法: ${card.importance_status}`)
  must(typeof card.starred === 'boolean', 'starred 必须是布尔')
  must(card.dormant_at === null || card.dormant_at === undefined || typeof card.dormant_at === 'string', 'dormant_at 必须是字符串或 null')
  if (card.status === 'dormant') must(typeof card.dormant_at === 'string' && card.dormant_at.length > 0, 'dormant 状态必须有 dormant_at')
  must(KEYWORDS_SOURCES.includes(card.keywords_source), `keywords_source 非法: ${card.keywords_source}`)
  must(Array.isArray(card.keywords), 'keywords 必须是数组')
  if (Array.isArray(card.keywords)) {
    if (card.keywords.length > 8) warnings.push('keywords 超过 8 条，建议精简')
    for (const key of card.keywords) {
      must(typeof key === 'string' && key.trim().length > 0, 'keywords 每一项必须是非空字符串')
      if (typeof key === 'string' && key.length > 40) warnings.push('keywords 单项过长（>40 字符）')
    }
  }
  return { errors, warnings }
}

function renderScalar(key, value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    // 含特殊字符时用 JSON 引号，避免破坏行结构。
    return /^[A-Za-z0-9_\-./:+Z]+$/.test(value) ? value : JSON.stringify(value)
  }
  return String(value)
}

export function serializeCard(card) {
  const lines = ['---']
  for (const key of SCALAR_KEYS) {
    const rendered = renderScalar(key, card[key])
    if (rendered !== null) lines.push(`${key}: ${rendered}`)
  }
  for (const key of JSON_KEYS) {
    const value = card[key]
    if (value === null || value === undefined) continue
    if (Array.isArray(value) && value.length === 0) continue
    lines.push(`${key}: ${JSON.stringify(value)}`)
  }
  lines.push('---')
  lines.push(`# ${card.type} · ${card.domain}`)
  lines.push('')
  lines.push(card.body.trim())
  lines.push('')
  return lines.join('\n')
}

function parseScalar(raw) {
  const value = raw.trim()
  if (value === '') return null
  if (value === 'null' || value === '~') return null
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^-?\d+$/.test(value)) return Number(value)
  if (/^-?\d+\.\d+$/.test(value)) return Number(value)
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('[') && value.endsWith(']')) || (value.startsWith('{') && value.endsWith('}'))) {
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }
  return value
}

export function parseCard(text) {
  if (typeof text !== 'string' || !text.startsWith('---')) return null
  const end = text.indexOf('\n---', 3)
  if (end < 0) return null
  const head = text.slice(3, end).trim()
  // 正文可能以一级标题开头（人类可读的摘要行），解析时去掉。
  const body = text.slice(end + 4).replace(/^\s*#[^\n]*\n?/, '').trim()
  const card = { schema_version: SCHEMA_VERSION, sources: [], situation: [], topic_keys: [] }
  for (const line of head.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const idx = trimmed.indexOf(':')
    if (idx <= 0) continue
    const key = trimmed.slice(0, idx).trim()
    const raw = trimmed.slice(idx + 1)
    if (SCALAR_KEYS.includes(key) || JSON_KEYS.includes(key)) card[key] = parseScalar(raw)
    else card[key] = parseScalar(raw)
  }
  card.body = body
  // v0.4.0 兼容：老卡片没有增量字段，加载时补默认值（不立即回写磁盘，下一次写入时自然带上）。
  if (card.importance_status === undefined) card.importance_status = 'candidate'
  if (card.starred === undefined) card.starred = false
  if (card.dormant_at === undefined) card.dormant_at = null
  if (card.keywords === undefined) card.keywords = []
  if (card.keywords_source === undefined) card.keywords_source = 'rules'
  return card
}
