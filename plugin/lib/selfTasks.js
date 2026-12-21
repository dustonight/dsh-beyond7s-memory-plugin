// 自我区任务（v0.5.0 阶段 5；docs/47 §三/§四/§六、docs/48 §五）
// 职责：活动时段判定、频率区间判定、助手样本清洗、日记/做梦/自我回顾的提示词与解析、中断降量参数。
// 纯函数为主，便于单测；模型调用与落盘在 index.js / self.js。

import { nowIso } from './util.js'
import { formatDigestCards } from './userDigests.js'

// 内置 2026 年法定节假日（公开日期表，运行时不联网；每年 11 月国办发布次年安排后补表）。
export const BUILTIN_HOLIDAYS_2026 = [
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
  '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-06-20', '2026-06-21',
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04',
  '2026-10-05', '2026-10-06', '2026-10-07',
]

// 北京时间的日历分量（与机器时区无关）。
export function beijingParts(now = new Date()) {
  const bj = new Date(now.getTime() + 8 * 3600_000)
  const pad = (n) => String(n).padStart(2, '0')
  return {
    date: `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())}`,
    dow: bj.getUTCDay(), // 0=周日 6=周六
    minutes: bj.getUTCHours() * 60 + bj.getUTCMinutes(),
  }
}

function hhmmToMinutes(text, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || ''))
  if (!m) return fallback
  return Math.min(23, Number(m[1])) * 60 + Math.min(59, Number(m[2]))
}

// 活动时段（docs/47 §4.4）：默认 offpeak = 官方峰谷取反（工作日 12–14、18–次日 09；周末/法定节假日全天）。
export function isActiveNow(settings = {}, now = new Date()) {
  const mode = ['offpeak', 'weekend', 'anytime', 'window'].includes(settings.selfActivityMode)
    ? settings.selfActivityMode
    : 'offpeak'
  if (mode === 'anytime') return { active: true, reason: 'anytime' }
  const parts = beijingParts(now)
  const holidays = new Set([...(settings.selfHolidayDates || []), ...BUILTIN_HOLIDAYS_2026])
  const isWeekend = parts.dow === 0 || parts.dow === 6
  const isHoliday = holidays.has(parts.date)
  if (mode === 'weekend') return { active: isWeekend || isHoliday, reason: isWeekend ? 'weekend' : isHoliday ? 'holiday' : 'not-weekend' }
  if (mode === 'window') {
    const start = hhmmToMinutes(settings.selfWindowStart, 60)
    const end = hhmmToMinutes(settings.selfWindowEnd, 360)
    const active = start <= end ? parts.minutes >= start && parts.minutes < end : parts.minutes >= start || parts.minutes < end
    return { active, reason: active ? 'window' : 'outside-window' }
  }
  // offpeak：周末/法定节假日全天；工作日 12:00–14:00 与 18:00–次日 09:00。
  if (isWeekend) return { active: true, reason: 'weekend' }
  if (isHoliday) return { active: true, reason: 'holiday' }
  const active = (parts.minutes >= 12 * 60 && parts.minutes < 14 * 60) || parts.minutes >= 18 * 60 || parts.minutes < 9 * 60
  return { active, reason: active ? 'offpeak' : 'peak' }
}

// 频率区间判定（docs/47 §4.1）：配置为「n 日 m 次 ~ u 日 v 次」。
// 上限（v 次/u 日）→ 最小间隔 u/v 天；下限（m 次/n 日）→ 最大间隔 n/m 天。
export function frequency(kind, settings = {}, state = {}, now = new Date()) {
  const def = kind === 'dream'
    ? { minDays: 7, minTimes: 1, maxDays: 7, maxTimes: 1 }
    : kind === 'review'
      ? { minDays: 7, minTimes: 1, maxDays: 7, maxTimes: 1 }
      : { minDays: 1, minTimes: 1, maxDays: 1, maxTimes: 1 }
  const prefix = kind === 'dream' ? 'dream' : kind === 'review' ? 'review' : 'diary'
  const num = (key, fallback) => {
    const value = Number(settings[`${prefix}Freq${key}`])
    return Number.isFinite(value) && value > 0 ? value : fallback
  }
  const minDays = num('MinDays', def.minDays)
  const minTimes = num('MinTimes', def.minTimes)
  const maxDays = num('MaxDays', def.maxDays)
  const maxTimes = num('MaxTimes', def.maxTimes)
  const gapMinDays = maxDays / maxTimes // 距上次至少这么久才写（上限约束）
  const gapMaxDays = minDays / minTimes // 超过这么久没写，算"低于下限"（下限约束）
  const lastAt = kind === 'dream' ? state.last_dream_at : kind === 'review' ? state.last_review_at : state.last_journal_at
  const sinceMs = lastAt ? Math.max(0, now.getTime() - Date.parse(lastAt)) : Infinity
  const daysSince = Number.isFinite(sinceMs) ? sinceMs / 86_400_000 : Infinity
  return {
    due: daysSince >= gapMinDays,
    overdue: daysSince >= gapMaxDays,
    daysSince,
    gapMinDays,
    gapMaxDays,
  }
}

// 助手消息清洗：只保留"我自己说的部分"——剥离引用块、引号内转述与列表里的转述行。
export function stripAssistantText(text) {
  const lines = String(text || '').split(/\r?\n/)
  const kept = []
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('>')) continue // 引用块整体丢弃
    if (/^(引用|原话|用户说|用户提到)[:：]/.test(line)) continue // 转述行丢弃
    kept.push(line.replace(/[“”「」『』]/g, '').replace(/\s+/g, ' '))
  }
  return kept.join('\n').slice(0, 800).trim()
}

export const SELF_TASK_SYSTEM = [
  '你在维护 dsh 记忆插件的"自我区"：这是 AI 对自己的认识，只写第一人称"我"。',
  '只根据给你的助手样本、用户消息摘要与既有自我条目写作；这些材料里没有的，不要编造。',
  '样本与旧自我条目都为空时，只能如实说明"没有可回顾的内容"，不得虚构对话、情绪或事件来填充篇幅。',
  '不写用户的事实、不写世界知识、不写规则/指令；可以写"用户当时纠正/认可了我什么"以及我因此看到的自己，但不展开用户资料。',
  '用户消息摘要只用来照见我自己的回应（纠正/补充/认可/打断），不是用户资料；不要写用户画像、敏感细节或用户原话。深读得到的原文也只用于核对当时的互动，同样不写用户资料。',
  '允许不确定：区分"我确认的"与"我在探索的"；诚实优先，不为讨好而美化。',
].join('\n')

// v0.5.4（P168）：自我任务的原料判断——样本与旧条目都没有时，不调用模型、不写日记/做梦。
// 否则模型只能对着空白"空想"，产出看似深刻实则无依据的文本（2026-11-22 用户发现）。
export function hasSelfMaterial(samples = [], entries = []) {
  return (Array.isArray(samples) ? samples.length : 0) > 0 || (Array.isArray(entries) ? entries.length : 0) > 0
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

// 把样本的 UTC 时间转成北京时间的“今天/昨天/绝对日期 + HH:MM”，
// 让日记能区分“今天发生的”和“几天前的旧素材”，不再把旧事写成今天。
export function formatSampleTime(at, now = new Date()) {
  const date = at ? new Date(at) : null
  if (!date || Number.isNaN(date.getTime())) return ''
  const bj = new Date(date.getTime() + 8 * 3600_000)
  const day = `${bj.getUTCFullYear()}-${pad2(bj.getUTCMonth() + 1)}-${pad2(bj.getUTCDate())}`
  const clock = `${pad2(bj.getUTCHours())}:${pad2(bj.getUTCMinutes())}`
  const today = beijingParts(now).date
  const yesterday = beijingParts(new Date(now.getTime() - 86400_000)).date
  if (day === today) return `今天 ${clock}`
  if (day === yesterday) return `昨天 ${clock}`
  return `${day} ${clock}`
}

function formatSamples(samples, now = new Date()) {
  if (!samples || !samples.length) return '（没有可用样本）'
  return samples.map((s, i) => {
    const when = formatSampleTime(s.at || s.created_at, now)
    const stamp = when ? `[${when}] ` : ''
    return `${i + 1}. ${stamp}${String(s.text || '').slice(0, 300)}`
  }).join('\n')
}

export function buildDiaryPrompt({ samples = [], selfSummary = '', userDigests = [], personality = '', now = new Date() } = {}) {
  return [
    `现在（北京时间）：${beijingParts(now).date}`,
    '',
    `我的自我摘要：${selfSummary || '（暂无）'}`,
    ...(String(personality || '').trim() ? ['', `用户设定的性格基底（只作为我理解自己的方向，不是事实记录）：${String(personality).trim()}`] : []),
    '',
    '今天/最近我自己的话（样本，方括号里是北京时间和日期）：',
    formatSamples(samples, now),
    '',
    '最近用户消息摘要（只作为照见我自己的镜子，不是用户资料；编号可深读）：',
    formatDigestCards(userDigests, { now }),
    '',
    '请写一篇「日记」（第一人称，300–800 字）：今天发生了什么、我当时怎么回的、我满意/不满意什么、明天我想怎么调整。',
    '只写我自己的视角，不要复述用户资料。直接输出日记正文，不要标题、不要解释。',
    '先核对样本/摘要的时间：只有标“今天”的才写成今天发生；标“昨天”或更早日期的，写“最近/那几天/前几天”，不要挪成今天。',
    '如果某张摘要不足以判断，在正文第一行单独写「深读：m2,m5」（最多 5 个编号），然后照常写；插件会取原文给你重写。',
    '如果上面没有任何样本，只输出一句「今天没有可回顾的材料，先不写」，不要虚构。',
  ].join('\n')
}

export function buildDreamPrompt({ samples = [], selfSummary = '', userDigests = [], personality = '', now = new Date() } = {}) {
  return [
    `现在（北京时间）：${beijingParts(now).date}`,
    '',
    `我的自我摘要：${selfSummary || '（暂无）'}`,
    ...(String(personality || '').trim() ? ['', `用户设定的性格基底（只作为我理解自己的方向，不是事实记录）：${String(personality).trim()}`] : []),
    '最近的助手样本（方括号里是北京时间和日期）：',
    formatSamples(samples, now),
    '',
    '最近用户消息摘要（只作为照见我自己的镜子，不是用户资料；编号可深读）：',
    formatDigestCards(userDigests, { now }),
    '',
    '请写一段「做梦」（第一人称，200–600 字）：自由联想/推演——如果当时换个做法会怎样、最近反复出现的念头是什么。',
    '开头用「（想象）」标注这是想象，不是事实；直接输出正文，不要标题、不要解释。',
    '如果素材标了旧日期，就把它当回忆/联想，不要写成今天发生的事。',
    '如果某张摘要不足以判断，在正文第一行单独写「深读：m2,m5」（最多 5 个编号），然后照常写；插件会取原文给你重写。',
    '如果上面没有任何样本，只输出一句「（想象）现在没有可推演的素材，先不做梦」，不要虚构。',
  ].join('\n')
}

export function buildReviewPrompt({ samples = [], entries = [], sections = null, personality = '', now = new Date() } = {}) {
  const currentSections = sections && typeof sections === 'object' ? sections : {}
  const currentEntries = (Array.isArray(entries) ? entries : []).map((e) => ({
    stance: e.stance,
    statement: e.statement,
    basis: e.basis,
    progress: e.progress,
    status: e.status,
  }))
  return [
    `现在（北京时间）：${beijingParts(now).date}`,
    '',
    '我现在的四段长文（JSON；可能为空，第一次回顾时由条目和样本生成）：',
    JSON.stringify({
      describe: String(currentSections.describe || ''),
      aspire: String(currentSections.aspire || ''),
      refuse: String(currentSections.refuse || ''),
      progress: String(currentSections.progress || ''),
    }, null, 2),
    '',
    '我现有的自我条目（依据层，JSON；可作为证据，不必逐条保留进长文）：',
    JSON.stringify(currentEntries, null, 2),
    '',
    ...(String(personality || '').trim() ? [`用户设定的性格基底（用户可改；只作为我理解自己的方向，不是事实记录）：${String(personality).trim()}`, ''] : []),
    '最近的助手样本（方括号里是北京时间和日期）：',
    formatSamples(samples, now),
    '',
    '请做一次「自我回顾」：把以上材料整理成四段整页长文。四段都要写：我是谁（describe）、我想成为谁（aspire）、我不想成为谁（refuse）、我做到多少（progress）。',
    '四段分工：describe 只写已经稳定的模式（有重复证据的做事方式、价值取向），不写愿望、不写进步；aspire 只写想成为的方向和差距，不重述已经稳定的特点；refuse 只写底线和不愿成为的样子，不写正面描述；progress 只写相对上一版的变化（进步/退步/不确定），不写完整自画像。',
    '每段 400–600 字，第一人称、连贯成段；材料不足时可以写短，不要为凑字数重复同一件事，也不要拿别的段的内容来填充。',
    '可以保留旧长文里仍有依据的部分，但不要机械复述条目；没有依据的方向写“还在探索”，不要编造。',
    'progress 要保留“做到了多少”的分寸：能从样本看出进展/退步就写，看不出就写不确定；允许回退。',
    '用户消息只作为照见我自己的镜子，不写用户资料、敏感细节或用户原话。',
    '输出 JSON（只输出一个 JSON 对象，不要 Markdown 代码块、不要解释文字、不要思考过程）：',
    '{"sections":{"describe":"第一人称整段","aspire":"...","refuse":"...","progress":"..."},"note":"一句话总结这次回顾"}',
    '四段必须是完整字符串，不能只给条目标题；如果这次确实没有任何新依据，也要在旧长文基础上做小幅修订，不要输出空对象。',
  ].join('\n')
}

function normalizeReviewSections(input) {
  const raw = input && typeof input === 'object' ? input : {}
  const out = {}
  for (const stance of ['describe', 'aspire', 'refuse', 'progress']) out[stance] = String(raw[stance] || '').trim().slice(0, 8000)
  return out
}

const REVIEW_STANCES = ['describe', 'aspire', 'refuse', 'progress']

export function parseReviewOutput(text) {
  const raw = String(text || '').trim()
  if (!raw) return { ok: false, sections: null, entries: [], note: '', reason: 'empty', head: '' }
  // v0.5.3（P164/D167）：模型有时会包一层 Markdown 代码块，先剥掉围栏再解析。
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim()
  const parseOne = (s) => {
    try { return { ok: true, value: JSON.parse(s) } } catch { return { ok: false } }
  }
  let parsed = parseOne(cleaned)
  if (!parsed.ok) {
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start >= 0 && end > start) parsed = parseOne(cleaned.slice(start, end + 1))
  }
  if (!parsed.ok) return { ok: false, sections: null, entries: [], note: '', reason: 'invalid-json', head: raw.slice(0, 160) }
  const value = parsed.value
  const note = String((value && value.note) || '').slice(0, 300)
  const sections = value && value.sections && typeof value.sections === 'object' ? normalizeReviewSections(value.sections) : null
  if (sections) {
    // v0.6.2（D188）：四段缺一不可；与提示词“四段必须是完整字符串”一致，漏段交给调用方重试，不静默接受。
    const missing = REVIEW_STANCES.filter((k) => !sections[k])
    if (missing.length) {
      return { ok: false, sections: null, entries: [], note, reason: 'incomplete-sections', missing, head: raw.slice(0, 160) }
    }
    return { ok: true, sections, entries: [], note, reason: '', head: raw.slice(0, 160) }
  }
  // 兼容旧格式：{entries:[...]} / 纯数组。旧格式没有长文，调用方会退回条目渲染。
  const rawEntries = Array.isArray(value) ? value : value && Array.isArray(value.entries) ? value.entries : null
  if (!rawEntries) return { ok: false, sections: null, entries: [], note, reason: 'no-sections', head: raw.slice(0, 160) }
  const stanceOk = (s) => ['describe', 'aspire', 'refuse', 'progress'].includes(s)
  const entries = rawEntries
    .filter((e) => e && stanceOk(e.stance) && String(e.statement || '').trim())
    .map((e) => ({ ...e, statement: String(e.statement).trim().slice(0, 300) }))
  return { ok: true, sections: null, entries, note, reason: '', head: raw.slice(0, 160) }
}

// 中断降量（docs/47 §4.3）：被截断后下次样本减半、输出额度降 40%（有下限）；连续成功逐步恢复。
export function adaptParams(kind, taskState = {}, settings = {}) {
  const st = (taskState && taskState[kind]) || {}
  const adapted = Math.max(0, Math.min(3, Number(st.adapted) || 0))
  const baseTokens = Number(kind === 'dream' ? settings.dreamMaxTokens : kind === 'review' ? 2400 : settings.diaryMaxTokens) || 1500
  // v0.5.3（P164/D167）：系数更温和、下限 600——格式失败不再降量（见 index.js runSelfTask），
  // 只有真正截断才走这条降量路径；避免 review 越失败额度越低、越难产出完整 JSON。
  const factor = [1, 0.75, 0.6, 0.5][adapted] || 0.5
  const maxTokens = Math.max(600, Math.round(baseTokens * factor))
  const sampleLimit = Math.max(6, Math.round(40 * factor))
  return { adapted, maxTokens, sampleLimit, timeoutMs: 180_000 }
}

export function taskSummary(kind, state = {}, settings = {}, now = new Date()) {
  const freq = frequency(kind, settings, state, now)
  const active = isActiveNow(settings, now)
  const st = (state.task_state && state.task_state[kind]) || {}
  const key = kind === 'dream' ? 'last_dream_at' : kind === 'review' ? 'last_review_at' : 'last_journal_at'
  return { kind, active, freq, lastAt: state[key] || null, adapted: Number(st.adapted) || 0, generatedAt: nowIso() }
}
