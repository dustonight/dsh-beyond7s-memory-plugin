// 话题键与相对时间归一化（M1.1）：替代"整句当 topic_keys"的粗糙做法。
// 设计依据：01 §7.4（检索卫生）、M1 复盘 B05（话题标签过泛/整句）、用户拍板 6 问第 1 条。
// 原则：不引入分词/向量，只做小而确定的规则；能推导的不落库。

const STOP_WORDS = new Set([
  '用户', '我', '你', '他', '她', '我们', '你们', '他们', '的', '了', '是', '不', '有',
  '在', '和', '也', '都', '就', '要', '会', '能', '把', '被', '让', '给', '说', '想',
  '觉得', '一下', '东西', '信息', '内容', '这个', '那个', '什么', '怎么', '可以',
  '现在', '然后', '因为', '所以', '如果', '但是', '还是', '已经', '准备', '希望',
  '其实', '比较', '非常', '特别', '一直', '真的', '可能', '应该', '需要', '记得',
  '以后', '之前', '之后', '一个', '一点', '有些', '还有', '并且', '而且', '或者',
  '以及', '对于', '关于', '通过', '进行', '方面', '问题', '情况', '时候', '今天',
  '昨天', '明天', '上午', '下午', '晚上', '早上', '中午',
])

const TIME_WORDS = /(今天|今日|昨天|昨日|明天|明日|后天|前天)/
const RELATIVE_DAYS = { 今天: 0, 今日: 0, 昨天: -1, 昨日: -1, 前天: -2, 明天: 1, 明日: 1, 后天: 2 }

// 把"今天/明天/昨天"按消息发生时间转成绝对日期，避免注入时"下午"这种过泛标签。
// 例：occurredAt=2026-11-05T…，"今天下午准备前往车展" → "2026-11-05 下午准备前往车展"
export function normalizeRelativeTime(text, occurredAt) {
  const source = String(text || '')
  const base = occurredAt ? new Date(occurredAt) : new Date()
  if (Number.isNaN(base.getTime())) return source
  return source.replace(new RegExp(TIME_WORDS.source, 'g'), (word) => {
    const offset = RELATIVE_DAYS[word]
    if (offset === undefined) return word
    const date = new Date(base.getTime() + offset * 86400000)
    const y = date.getFullYear()
    const m = String(date.getMonth() + 1).padStart(2, '0')
    const d = String(date.getDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  })
}

// P2：泛词黑名单——这些词不适合做话题键，也不该触发检索命中。
// 案例：讨论面板时因为旧卡 topic_keys 含"下午"，把车展卡错误注入。
const VAGUE_KEY_RE =
  /^(?:今天|今日|昨天|昨日|明天|明日|后天|前天|今晚|今早|明早|明晚|上午|下午|晚上|早上|中午|这周|本周|下周|上周|周末|月底|月初|月|周|年|号|点|时间|时候|一点|一些|大概|可能|应该|事情|东西|情况|问题|内容|信息|记录|记忆)$/

export function isVagueKey(word) {
  return VAGUE_KEY_RE.test(String(word || '').trim())
}

// 抽话题键：去停用词、按标点/常用虚词切分、保留 2~8 字的片段，最多 6 个。
// 目的：把"整句当标签"改成 2-6 个可检索的短语；不做分词，只做小而确定的切分。
const DATE_RE = /\d{4}-\d{2}-\d{2}/g
const SPLIT_WORDS_RE =
  /(?:准备|打算|计划|前往|去|来|在|的|了|和|与|以及|跟|对|把|被|让|给|觉得|希望|想要|想吃|想喝|喜欢|不喜欢|讨厌|爱喝|爱吃|习惯|口味|以后|之前|之后|然后|还是|就是|因为|所以|如果|但是|已经|每个?周|每天|每月|都|明早|今早|明晚|今晚|明天早上|明天晚上|今天早上|今天下午|今天晚上|今天|昨天|明天|后天|前天|昨晚|昨夜|上午|下午|晚上|早上|中午|星期[一二三四五六日天]|周[一二三四五六日天]|礼拜[一二三四五六日天]|周末|这周|本周|下周|上周|月初|月底|这几天|这些天|一会儿|一阵子)/g

export function extractTopicKeys(text, occurredAt, max = 6) {
  const normalized = normalizeRelativeTime(text, occurredAt)
  const prepared = normalized.replace(DATE_RE, ' ').replace(SPLIT_WORDS_RE, ' ')
  const fragments = prepared
    .split(/[，。；、！？,.;!?\s：:（）()\[\]【】「」《》"'“”]+/u)
    .map((part) => part.trim())
    .map((part) => part.replace(/^用户/u, '').trim()) // 公共主语不是话题（P39）
    .map((part) => part.replace(/(?:已经|还是|就是)$/u, '').trim())
    .map((part) => part.replace(/(?:过|了|着|出|来|去)$/u, '').trim()) // "体检过"→"体检"（P39）
    .filter((part) => part.length >= 2 && part.length <= 8)
    .filter((part) => !STOP_WORDS.has(part))
    .filter((part) => !isVagueKey(part))
  const keys = []
  for (const fragment of fragments) {
    if (!keys.includes(fragment)) keys.push(fragment)
    if (keys.length >= max) break
  }
  return keys
}

export function isStopWord(word) {
  return STOP_WORDS.has(word)
}

// ---- P25（用户拍板 2026-11-09）：相对时间 → 句尾括注 ----
// 原则：保留原话（不做改写），在句尾补一个锚点括注。
// - 能解析出确切日期 → "（2026-11-09）"；
// - 近似（月底/下月初）→ "（约 2026-11-30）"；
// - 无法精确（过几天/最近）→ "（说于 2026-11-08）"，不编造日期；
// - 没有可信发言时间（occurredAt 缺失）→ 不括注（宁可不猜）。

const WEEKDAY_INDEX = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 }

// 长词在前，避免"今天下午"被"今天"或"下午"抢先匹配。
const DAY_OFFSETS = [
  ['大后天', 3],
  ['大前天', -3],
  ['明天早上', 1],
  ['明天上午', 1],
  ['明天下午', 1],
  ['明天晚上', 1],
  ['今天早上', 0],
  ['今天上午', 0],
  ['今天下午', 0],
  ['今天晚上', 0],
  ['后天', 2],
  ['前天', -2],
  ['明天', 1],
  ['明日', 1],
  ['明早', 1],
  ['明晚', 1],
  ['今天', 0],
  ['今日', 0],
  ['今晚', 0],
  ['今早', 0],
  ['昨天', -1],
  ['昨日', -1],
  ['昨晚', -1],
  ['上午', 0],
  ['下午', 0],
  ['晚上', 0],
  ['中午', 0],
  ['早上', 0],
]

const WEEK_RE = /(下下|下|这|本|上)周([一二三四五六日天])/
// P76（v0.3.9）：裸写的「周五 / 星期天」——取"下一个该星期几"（今天正好是那天则算今天）。
const BARE_WEEK_RE = /(?<!每)(?:周|星期)([一二三四五六日天])/
const MONTH_END_RE = /(?:这个?月|本?月)(?:底|末)/
const NEXT_MONTH_START_RE = /下个?月(?:初|初头)/
const VAGUE_RE = /(?:过几天|过些天|过阵子|过一阵子|最近|这几天|这些天|改天|回头|有空|下次|以后|将来)/
const HAS_DATE_RE = /\d{4}-\d{2}-\d{2}/

function pad2(value) {
  return String(value).padStart(2, '0')
}

function fmtDate(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function addDays(base, offset) {
  const date = new Date(base.getTime())
  date.setDate(date.getDate() + offset)
  return date
}

/**
 * 解析文本中的相对时间。
 * @returns {{ date: string, approximate: boolean } | { vague: true } | null}
 */
export function resolveRelativeDate(text, occurredAt) {
  const source = String(text || '')
  if (!source.trim()) return null
  if (HAS_DATE_RE.test(source)) return null // 已有完整日期，不重复解析
  const base = occurredAt ? new Date(occurredAt) : null
  if (!base || Number.isNaN(base.getTime())) return null

  const week = WEEK_RE.exec(source)
  if (week) {
    const weekday = WEEKDAY_INDEX[week[2]]
    if (weekday) {
      const mondayOffset = (base.getDay() + 6) % 7 // 距最近一个周一的天数
      const monday = addDays(base, -mondayOffset)
      const shift = week[1] === '下下' ? 14 : week[1] === '下' ? 7 : week[1] === '上' ? -7 : 0
      return { date: fmtDate(addDays(monday, shift + weekday - 1)), approximate: false }
    }
  }
  // P76：没带"下/这/上"等前缀的裸星期——取下一个，避免被后面的「下午/上午」兜底标成今天。
  const bareWeek = BARE_WEEK_RE.exec(source)
  if (bareWeek) {
    const weekday = WEEKDAY_INDEX[bareWeek[1]]
    if (weekday) {
      const baseWeekday = base.getDay() === 0 ? 7 : base.getDay()
      const diff = (weekday - baseWeekday + 7) % 7
      return { date: fmtDate(addDays(base, diff)), approximate: false }
    }
  }
  if (MONTH_END_RE.test(source)) {
    const last = new Date(base.getFullYear(), base.getMonth() + 1, 0)
    return { date: fmtDate(last), approximate: true }
  }
  if (NEXT_MONTH_START_RE.test(source)) {
    const first = new Date(base.getFullYear(), base.getMonth() + 1, 1)
    return { date: fmtDate(first), approximate: true }
  }
  for (const [word, offset] of DAY_OFFSETS) {
    if (source.includes(word)) return { date: fmtDate(addDays(base, offset)), approximate: false }
  }
  if (VAGUE_RE.test(source)) return { vague: true }
  return null
}

export function annotateRelativeTime(text, occurredAt) {
  const source = String(text || '').trim()
  if (!source) return source
  const resolved = resolveRelativeDate(source, occurredAt)
  if (!resolved) return source
  const base = new Date(occurredAt)
  if (Number.isNaN(base.getTime())) return source
  if (resolved.vague) return `${source}（说于 ${fmtDate(base)}）`
  const prefix = resolved.approximate ? '约 ' : ''
  return `${source}（${prefix}${resolved.date}）`
}

// P80（v0.3.10）：事件类记忆的日期括注要写成「事件日期」，与"说于"区分。
// 否则注入时 cardEventDate 只能退化为记录时间，过期判定会错位。
export function markEventDate(body) {
  return String(body || '')
    .replace(/（约\s*(\d{4}-\d{2}-\d{2})）$/, '（事件日期 约 $1）')
    .replace(/（(\d{4}-\d{2}-\d{2})）$/, '（事件日期 $1）')
}

// 通知模板面向用户，日期括注只用于落卡正文；展示时剥掉，避免通知里日期与落卡日期边界不一致。
export function stripTimeAnnotation(text) {
  return String(text || '')
    .replace(/（事件日期\s*未知）$/, '')
    .replace(/（事件日期\s*约?\s*\d{4}-\d{2}-\d{2}）$/, '')
    .replace(/（(?:约 )?\d{4}-\d{2}-\d{2}）$/, '')
    .replace(/（说于 \d{4}-\d{2}-\d{2}）$/, '')
}

