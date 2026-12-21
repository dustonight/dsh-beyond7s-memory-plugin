// v0.5.10（D175）：待确认候选的零模型分诊。
// v0.5.11（D176）：不再把 session 单列成「本次对话」——它只是低优先队列的一种来源。
//   - needs_review：长期候选，值得用户看一眼；
//   - low_priority：session / 无逐字原文 / 语气不确定，默认折叠，可恢复、不删除。
// 自动转正只认最保守的一小撮：长期、逐字原文、事实/偏好/约定、非敏感、无关联冲突。
// 所有分类都是只读的；删除和改状态永远不在这里发生。

export const TRIAGE_GROUP_LABELS = {
  needs_review: '需要我看',
  low_priority: '低优先',
}

const AUTO_TYPES = new Set(['fact', 'preference', 'agreement'])
const AUTO_KINDS = new Set(['fact', 'preference', 'agreement'])
const UNCERTAIN_TONES = new Set(['uncertain', 'rhetorical'])

// 敏感类别只影响“自动转正”，不影响展示。宁可漏掉一些可自动的，也不把隐私/健康/财务
// 这类内容在不经用户确认时写成长期事实。
const SENSITIVE_PATTERNS = [
  '病历', '病史', '疾病', '诊断', '药物', '服药', '手术', '怀孕', '月经',
  '抑郁', '焦虑症', '自杀', '自残', '心理治疗', '精神科',
  '性取向', '性生活', '宗教', '信仰', '政治', '党派',
  '身份证', '护照', '银行卡', '信用卡', '密码', '验证码', '住址', '家庭住址',
  '工资', '收入', '存款', '债务', '欠款', '贷款', '征信',
  '诉讼', '案件', '犯罪', '处分', '报警', '律师',
]

function textOf(candidate) {
  if (!candidate || typeof candidate !== 'object') return ''
  return [
    candidate.claim,
    candidate.quote,
    candidate.rationale,
    candidate.durability_evidence,
    ...(Array.isArray(candidate.topic_keys) ? candidate.topic_keys : []),
  ]
    .filter(Boolean)
    .map((value) => String(value))
    .join(' ')
}

export function isSensitiveCandidate(candidate) {
  const text = textOf(candidate)
  return SENSITIVE_PATTERNS.some((word) => text.includes(word))
}

function hasVerbatimQuote(candidate) {
  const quote = String((candidate && candidate.quote) || '').trim()
  return quote.length >= 8 && candidate.quote_source === 'model'
}

// 返回 { eligible, reason }。reason 只用于解释，不参与状态判断。
export function autoAcceptCheck(candidate) {
  if (!candidate || candidate.status !== 'hypothesized') return { eligible: false, reason: 'not_pending' }
  if (candidate.scope !== 'durable') return { eligible: false, reason: 'session' }
  if (candidate.related_to) return { eligible: false, reason: 'related_to_card' }
  if (!hasVerbatimQuote(candidate)) return { eligible: false, reason: 'no_verbatim_quote' }
  if (!AUTO_TYPES.has(candidate.type)) return { eligible: false, reason: 'type_not_allowed' }
  const kind = candidate.claim_kind || 'fact'
  if (!AUTO_KINDS.has(kind)) return { eligible: false, reason: 'claim_kind_not_allowed' }
  if (UNCERTAIN_TONES.has(candidate.tone)) return { eligible: false, reason: 'uncertain_tone' }
  if (isSensitiveCandidate(candidate)) return { eligible: false, reason: 'sensitive' }
  return { eligible: true, reason: 'high_confidence' }
}

export function triageCandidate(candidate) {
  const check = autoAcceptCheck(candidate)
  let group = 'needs_review'
  let reason = check.eligible ? 'auto_eligible' : check.reason
  if (candidate && candidate.scope === 'session') {
    group = 'low_priority'
    reason = 'session_scope'
  } else if (!candidate || !String(candidate.quote || '').trim() || candidate.quote_source === 'missing') {
    group = 'low_priority'
    reason = 'missing_quote'
  } else if (candidate && (UNCERTAIN_TONES.has(candidate.tone) || candidate.tone === 'hypothetical')) {
    group = 'low_priority'
    reason = 'uncertain_tone'
  }
  return {
    id: candidate && candidate.id ? String(candidate.id) : '',
    group,
    autoEligible: Boolean(check.eligible),
    reason,
    claim: candidate && candidate.claim ? String(candidate.claim) : '',
  }
}

export function triageCandidates(candidates, { now = new Date(), autoAcceptEnabled = false } = {}) {
  const list = Array.isArray(candidates) ? candidates.filter((item) => item && item.status === 'hypothesized') : []
  const groups = { needs_review: [], low_priority: [] }
  const records = []
  const eligible = []
  for (const candidate of list) {
    const record = triageCandidate(candidate)
    records.push(record)
    if (groups[record.group]) groups[record.group].push(record.id)
    if (record.autoEligible) eligible.push(record.id)
  }
  return {
    generatedAt: now.toISOString(),
    total: list.length,
    counts: {
      needs_review: groups.needs_review.length,
      low_priority: groups.low_priority.length,
    },
    groups,
    records,
    auto: {
      enabled: Boolean(autoAcceptEnabled),
      eligible,
      count: eligible.length,
    },
  }
}

// 北京时间自然日（UTC+8，无夏令时）。返回 YYYY-MM-DD；无法解析返回空串。
export function beijingDay(iso) {
  const ms = Date.parse(String(iso || ''))
  if (!Number.isFinite(ms)) return ''
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10)
}
