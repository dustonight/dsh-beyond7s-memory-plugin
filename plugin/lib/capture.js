// M1.2 规则版显式记忆捕获（重写 2）。
// 设计依据：01 §7.1、§7.1.4（命题规范：第三人称"用户"主语 + 落卡前查重）；D99（人称硬约定）；
//   M1 复盘 B01/B02/B05；M1.2 P0（P16 触发词变体、P17 编号误伤日期、P24 人称/类型/话题键）。
//
// 相对 M1.1 的变化：
// 1) 命题归一化：body 一律第三人称（"我明早体检" → "用户明早体检"），quote 保留原文第一人称；
// 2) 触发词补变体：记录 / 记一笔 / 帮我记 / 帮我记住 / 把…记下来 等；
// 3) P17 修复：编号标记后紧跟数字时不拆分（"11.6下午"不被当成"11." + "6下午"）；
// 4) inferType 识别时间计划（"明早/明天/后天/这周" → event）；
// 5) topic_keys 过滤英文停用词，保留中文短语。

import { extractTopicKeys, annotateRelativeTime, markEventDate } from './topics.js'

const TRIGGER_CORE =
  '(?:记住|记一下|记下|记下来|记录下来|记录一下|记录下|记录|记一笔|别忘了|不要忘记|remember)'
const TRIGGER_PREFIX = '(?:请|帮我|麻烦你?|你|能不能|可以|劳驾|烦请|顺便|另外|还有|再|也)?'
const TRIGGER_RE = new RegExp(
  `^\\s*${TRIGGER_PREFIX}\\s*${TRIGGER_CORE}\\s*(?:以下(?:的)?(?:信息|内容|这几点|几点|几点内容)?|这些|这几点)?\\s*[:：,，]?\\s*`,
  'i',
)

// 反向/非祈使：这些话里出现"记住"不代表要求记录
const NON_IMPERATIVE_RE =
  /(?:记住的|记住了|记住过|还记得|记得吗|不记得|忘了|别记|不用记|不要记|不想记|不希望记住|帮我回忆|回忆一下)/

// 引用/讨论"记住"这个词本身（元话语）
const META_DISCOURSE_RE = /(?:[「“"'']记住[」”"'']|说(?:过|了)?(?:要|让我)?记住|要求我记住|怎么写|这句话|这个词|聊天记录)/

// ---- P62/D121 语境守卫（v0.3.7）----
// 问题：触发词（尤其宽泛的"记录"）也出现在任务清单/验收提示词里，整段被当成显式记忆。
// 方案（D121）：不改触发位置（保留 B01 句中捕获），而是在触发之后做语义分级——
//   normal    = 正常落卡；
//   uncertain = 拿不准（例如触发词在，但内容既无人称也无可指认的生活事件）→ 进候选区等用户复核；
//   rejected  = 确定不是记忆（技术串/文档指针/任务残留）→ 直接丢弃，只记 capture.rejected 日志。
const TECH_TOKEN_RE = /(?:`[^`]*`|§\s*\d|\b(?:docs|memory|plugin|test|src)\/|\b[\w-]+\.(?:js|mjs|cjs|json|jsonl|md|html|css|zip|txt|log|ps1|sh)\b|\b[A-Za-z_$][\w$]*\.[A-Za-z0-9_$]+\b|\b[A-Za-z0-9]+_[A-Za-z0-9_]+\b|\bv?\d+\.\d+\.\d+\b|\bL\d+\b|->|=>|\bhttps?:\/\/|\b127\.0\.0\.1|\/api\/|\b(?:audit|observe|capture|inject|prestep|bigram|bodyOverlap|topic_keys|textChars|schema)\b)/i
// 驼峰标识符要区分大小写，不能放进上面的 /i 正则（否则普通英文单词也会命中）。
const CAMEL_CASE_RE = /\b[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*\b/
const DOC_POINTER_RE = /^(?:[-*•·]\s*)?(?:docs|memory|plugin|test|src)\/|§\s*(?:\d|[一二三四五六七八九十百]+)|\.(?:md|json|js|mjs|html|txt|log)\b/u
// 任务式写法（"记录到文档/清单"）：触发词后接落笔目标，不是在说关于人的事。
const TASK_WRITE_RE = /^(?:到|入|进|在)(?:文档|文件|清单|表格|日志|备忘录|笔记)/u
const META_WORD_RE = /(?:插件|面板|日志|字段|参数|配置|版本|接口|路由|命令|提示词|观察器|候选|注入|检索|去重|落卡|记忆卡|验收|部署|回归|单测|测试|修复|缺陷|报告|文档|清单|表格|路径|目录|文件|代码|脚本|审计|置信|兼容|token|API)/i
// 生活谓词/人称线索：出现其一才认为"这条在说人/人的事"。刻意不把裸"用户"算进来。
const LIFE_PRED_RE = /(?:喜欢|不喜欢|讨厌|爱喝|爱吃|爱吃|想要|想|要|需要|希望|要求|习惯|平时|经常|每天|每周|每月|周末|今天|明天|明日|明早|明晚|昨天|后天|前天|这周|下周|上周|月底|月初|早上|上午|中午|下午|晚上|今晚|最近|打算|准备|计划|觉得|感到|开心|累|难过|生气|焦虑|过敏|疼|痛|吃|喝|住|去|来|做|买|卖|学|工作|上班|加班|考试|体检|开会|出差|旅游|玩|看|听|读|写|养|睡|起床|生日|年龄|名字|住址|电话|家人|爸爸|妈妈|孩子|朋友|同事|身体|健康|心情|情绪|工资|辞职|搬家|结婚|恋爱|运动|健身|\b(?:I|my|me)\b)/i
// P160（v0.5.0）：记忆归类元指令——"人生规划属于表画像/现状"是在给记忆分类，不是生活事实。
// 三重命中才判：归类动词 + 记忆类目词 + 记忆语境词，避免误伤"这件事属于我们之间的约定"之类的正常表达。
const CLASSIFICATION_VERB_RE = /(?:属于|归入|归为|归类|算作|算进|记为|记录为|放进|放在|放到|划到|划入|分到|分进|应该算|应归)/u
const CLASSIFICATION_TARGET_RE = /(?:表画像|里画像|画像|现状|类目|分类|归类|工作类|关系域|自我域|\b(?:user|self|relation|work|state)\b)/i
const CLASSIFICATION_CONTEXT_RE = /(?:记忆|记忆卡|卡片|一类|类里|类别|归类|分类|域里|画像|工作区|插件)/u

export function isClassificationMeta(text) {
  const source = String(text || '')
  return (
    CLASSIFICATION_VERB_RE.test(source) &&
    CLASSIFICATION_TARGET_RE.test(source) &&
    CLASSIFICATION_CONTEXT_RE.test(source)
  )
}
// 引导语（"记住以下三点："）→ 只有引导语触发句才允许把后面的列表并入记忆。
const LEAD_IN_PREFIX_RE = /^(?:以下|这些|这几点|几点|三点|四点|五点|下面|如下|这次|任意|全部|所有)(?:任意|全部|所有)?(?:信息|内容|几点|件事|条)?[:：]?\s*/
const LEAD_IN_ONLY_RE = /^(?:以下|这些|这几点|几点|三点|四点|五点|下面|如下|这次)?(?:信息|内容|几点|件事)?[:：]?\s*$/

/**
 * P62/D121 语境分级。
 * @returns {{ kind: 'normal'|'uncertain'|'rejected', reason?: string }}
 */
export function classifyRememberItem(rawBody) {
  const text = String(rawBody || '').trim()
  if (!text) return { kind: 'rejected', reason: 'empty' }
  if (DOC_POINTER_RE.test(text)) return { kind: 'rejected', reason: 'doc-pointer' }
  if (TECH_TOKEN_RE.test(text)) return { kind: 'rejected', reason: 'technical' }
  if (TASK_WRITE_RE.test(text)) return { kind: 'rejected', reason: 'task-write' }
  // P160（v0.5.0）：归类元指令不落卡——它是在教插件怎么分类记忆，不是关于用户的事实。
  if (isClassificationMeta(text)) return { kind: 'rejected', reason: 'meta-instruction' }
  // P68（m08602）：自我陈述型（"我记下了/我记住了 + 内容"）先收进候选，由整理阶段/用户判断。
  if (SELF_STATEMENT_RE.test(text)) return { kind: 'uncertain', reason: 'no-imperative' }
  if (META_WORD_RE.test(text) && !LIFE_PRED_RE.test(text)) return { kind: 'rejected', reason: 'task-meta' }
  if (!LIFE_PRED_RE.test(text)) return { kind: 'uncertain', reason: 'no-person' }
  return { kind: 'normal' }
}

const LIST_MARKER_RE = /^\s*(?:\d{1,2}[.、)）](?!\d)|[-*•·])\s*/
const PLACEHOLDER_RE = /^(?:以下|这些|这几点|几点|信息|内容|东西|它们|以上)(?:信息|内容)?[:：]?$/
// 编号标记：后面不能紧跟数字（P17："11.6"、"v1.2"、"3.5元" 不拆分）。
const INLINE_MARKER_RE = /([：:；;，,、\s])(\d{1,2}[.、)）])(?!\d)\s*/g
const MAX_ITEMS = 5

function cleanItem(raw) {
  const rawText = String(raw || '').trim()
  let text = rawText.replace(LIST_MARKER_RE, '').trim()
  // 成对引号/括号（用户把内容括起来说："记住「我对花生过敏」"）两头都去掉；
  // 只在"开头确实有左引号"时才去掉结尾的右引号，避免误伤普通括号收尾。
  const hadLeadQuote = /^["'“”‘’「」《》(\[]/u.test(text)
  text = text
    .replace(/^["'“”‘’「」《》(\[]+/u, '')
    .replace(/^(?:这个|如下|这些|以下|内容是|内容|信息)[:：]?\s*/u, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (hadLeadQuote) text = text.replace(/["'“”‘’「」《》)】\]]+$/u, '')
  text = text.replace(/[。；;，,、\s]+$/u, '').trim()
  return text
}

function isUsableItem(text) {
  if (!text || text.length < 2 || text.length > 200) return false
  if (PLACEHOLDER_RE.test(text)) return false
  if (!/[\p{L}\p{N}]/u.test(text)) return false
  if (/^[\d\s./、-]+$/.test(text)) return false
  if (/^(?:的|了|过|着|被|把|让|给)/.test(text)) return false
  return true
}

// ---- 命题归一化（D99）：一律第三人称"用户"；quote 仍保留原文第一人称 ----
const FIRST_PERSON_POSSESSIVE = /我的/g
const FIRST_PERSON = /我(?![们])/g
const LEADING_VERB_PREFIX = /^(?:想要|想|打算|准备|计划|希望)/

export function normalizeProposition(text) {
  let body = String(text || '').trim()
  // "我的" 先替换，避免 "我的" 变成 "用户的" 后又被 "我" 规则二次处理。
  body = body.replace(FIRST_PERSON_POSSESSIVE, '用户的')
  body = body.replace(FIRST_PERSON, '用户')
  // 句首 "用户" 后接动词短语时补一个自然的连接词（"用户明早体检" 已经通顺，无需处理）。
  // 去除可能残留的祈使前缀。
  body = body.replace(/^(?:请|帮我|麻烦你?|你|能不能|可以|劳驾|烦请)\s*/u, '')
  body = body.replace(/^用户用户/u, '用户')
  // P26②：无主语的片段补"用户"，保证注入时每条命题都能独立读懂
  //（"下周学校开运动会" → "用户下周学校开运动会"）。
  // P26②：无主语时补"用户"。只对中文命题补——英文（"I play badminton…"）加中文主语反而更怪。
  if (body && !/用户/.test(body) && body.length >= 4 && /[\u4e00-\u9fff]/.test(body)) body = `用户${body}`
  return body.trim()
}

// 把"记住以下信息：1. A 2. B"这类单行编号列表拆成多行。
function expandInlineList(text) {
  return String(text || '').replace(INLINE_MARKER_RE, (match, lead, marker) => `${lead}\n${marker} `)
}

// P99（v0.3.12）：顿号/分号列表。用户说"记住以下三点：A、B、C"时，中文顿号不是句子边界，
// 旧逻辑会把整串当成一条；但也不能见到顿号就拆（"我喜欢美式、拿铁和卡布奇诺"是同一条偏好）。
// 规则：①前面有明确引导语（以下三点/这几点…）→ 直接按顿号拆；
//       ②没有引导语时，只有每个片段都像独立命题（以"我/我们/咱/用户"开头）才拆。
function splitEnumeration(text, options = {}) {
  const source = String(text || '').trim()
  if (!/[、；;]/.test(source)) return [source]
  const parts = source
    .split(/[、；;]/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length < 2) return [source]
  const everyProposition = parts.every((part) => /^(?:我|我们|咱|咱们|用户)/.test(part) && part.length >= 4)
  if (!options.force && !everyProposition) return [source]
  return parts
}

// 只按句读/换行切分；例外：标点后紧跟祈使触发词时先断开（B01 句中偏后触发）。
const TRIGGER_LEAD_RE = new RegExp(
  `(?<=[，,；;。！？!?\\s])(?=${TRIGGER_PREFIX}\\s*${TRIGGER_CORE})`,
  'gi',
)

// ---- P68（v0.3.8）：句中任意位置触发 ----
// 问题：B5「今天开会时我顺便记下：下周一交报告」里触发词前是"时我"（无标点），
//   TRIGGER_RE 只认句首、TRIGGER_LEAD_RE 只认标点前 → 整句不命中。
// 口径（用户 m08602）：不把触发位置收窄回句首；触发词前允许短前缀（≤30 字）——
//   把前缀当叙述上下文丢弃，命题从触发词后算起；前缀过长视为正文里偶然出现的词（不切）。
const TRIGGER_ANY_RE = new RegExp(`(?:${TRIGGER_PREFIX}\\s*)?${TRIGGER_CORE}`, 'i')
// 允许"句中触发"的前缀结尾：这些词/字说明说话人在对助手说话，而不是"会议记录"这类名词组合。
const TRIGGER_CONTEXT_RE =
  /(?:^|[我你他她它咱俺们]|顺便|另外|还有|再|也|请|帮我|麻烦你?|能不能|可以|劳驾|烦请|今天|昨天|明天|刚才|刚刚|之前|之后|时|后|完|了|着|过|说|讲|聊)$/u
// 自我陈述型（m08602）：「我记下了，下周一交报告」→ 进候选区（uncertain），不直接建卡。
const SELF_STATEMENT_RE =
  /^(?:我|咱|咱们|我们)\s*(?:记下(?:了|啦)?|记住(?:了|啦)?|记过|记着呢|都记着|记好了)[\s:：,，、。]*/u
const MAX_TRIGGER_PREFIX_CHARS = 30

// P77（v0.3.9）：判断触发词是否落在路径/文件名 token 里（"验证记录.md" 里的「记录」不是记忆请求）。
function isInsidePathToken(clause, index) {
  const boundary = /[\s，。；;、！？!?（）()「」『』【】"'“”‘’]/u
  let start = index
  while (start > 0 && !boundary.test(clause[start - 1])) start -= 1
  let end = index
  while (end < clause.length && !boundary.test(clause[end])) end += 1
  const token = clause.slice(start, end)
  return /[\/\\]/u.test(token) || /\.(?:md|json|js|mjs|html|txt|log|zip)\b/iu.test(token)
}

// P94（v0.3.11）：触发词落在引号/代码块的"引用内容"里不算记忆请求。
// 典型场景：把含测试用例的提示词整段贴进来（"C1 「…我顺便记下：下周一交报告」→1 卡"），
// 引号里是在"引用一句话"，不是在要求助手记住。真实请求里触发词通常在引号外：
// "记住「我对花生过敏」"——引号内是内容，触发词在引号外，仍会正常捕获。
function isInsideQuotedSpan(text, index) {
  const source = String(text || '')
  let fenceOpen = -1
  let cursor = 0
  while ((cursor = source.indexOf('```', cursor)) !== -1) {
    if (fenceOpen < 0) fenceOpen = cursor
    else {
      if (index > fenceOpen && index < cursor) return true
      fenceOpen = -1
    }
    cursor += 3
  }
  for (const [open, close] of [
    ['「', '」'],
    ['『', '』'],
    ['“', '”'],
  ]) {
    let pos = -1
    while ((pos = source.indexOf(open, pos + 1)) !== -1) {
      const end = source.indexOf(close, pos + 1)
      if (end === -1) break
      if (index > pos && index < end) return true
      pos = end
    }
  }
  let straight = 0
  for (let i = 0; i < index && i < source.length; i += 1) if (source[i] === '"') straight += 1
  if (straight % 2 === 1 && source.indexOf('"', index) !== -1) return true
  return false
}

function splitClauses(text) {
  const prepared = String(text || '').replace(TRIGGER_LEAD_RE, '\n')
  return prepared
    .split(/\r?\n|(?<=[。！？!?；;])/u)
    .map((part) => part.trim())
    .filter(Boolean)
}

function looksLikeListClause(clause) {
  return LIST_MARKER_RE.test(clause) || /^\s*[（(]\d{1,2}[)）]/.test(clause)
}

const TYPE_RULES = [
  {
    // 约定 = 双方明确说好/承诺；"每天/每周"是习惯，不是约定（P26③）。
    type: 'agreement',
    re: /(?:约定|说好|答应|以后.*(?:都|一起)|从此|不再(?:喝|吃|去|做|买))/,
  },
  {
    type: 'preference',
    re: /(?:喜欢|不喜欢|爱喝|爱吃|讨厌|偏好|习惯|口味|更愿意|最爱|每天|每周|每星期|每月)/,
  },
  {
    type: 'event',
    re: /(?:今天|今日|今天|明天|明日|明早|明晚|昨天|昨日|后天|前天|这周|本周|下周|上周|月底|月初|上午|下午|晚上|今晚|早上|中午|准备|打算|计划|要去|行程|出发|抵达)/,
  },
]

export function inferType(body) {
  const text = String(body || '')
  for (const rule of TYPE_RULES) {
    if (rule.re.test(text)) return rule.type
  }
  return 'fact'
}

/**
 * 解析显式记忆意图。
 * @param {string} text 用户消息正文
 * @param {{ occurredAt?: string }} [options] 消息发生时间（用于相对的日期归一化）
 * @returns {{ items: Array<{body:string,raw_body:string,type:string,topic_keys:string[],situation:string[],verbatim:boolean}>, quote: string } | null}
 */
export function parseRememberIntent(text, options = {}) {
  const original = String(text || '')
  // P94（v0.3.11）：代码块整体视为引用内容，先剔除再解析——粘贴的提示词/脚本/示例不算记忆请求。
  const source = original.replace(/```[\s\S]*?```/g, '\n')
  if (!source.trim()) return null
  const occurredAt = options.occurredAt
  const clauses = splitClauses(source)
  const bodies = []
  const forcedUncertain = new Set()

  for (let index = 0; index < clauses.length; index += 1) {
    let clause = clauses[index]
    let selfStatement = false

    // P68（m08602）：自我陈述型先剥前缀（"我记下了，"），内容归候选区。
    const selfMatch = clause.match(SELF_STATEMENT_RE)
    if (selfMatch) {
      const rest = clause.slice(selfMatch[0].length).trim()
      if (!rest) continue
      clause = rest
      selfStatement = true
    }

    if (!selfStatement) {
      if (NON_IMPERATIVE_RE.test(clause) || META_DISCOURSE_RE.test(clause)) continue
      if (!TRIGGER_RE.test(clause)) {
        // P68：非锚定搜索——句中触发词（B5「今天开会时我顺便记下：…」）。
        const found = clause.match(TRIGGER_ANY_RE)
        if (!found || found.index === undefined || found.index <= 0) continue
        // P77（v0.3.9）：触发词在路径/文件名里（如 docs/13-…验证记录.md）不算记忆请求。
        if (isInsidePathToken(clause, found.index)) continue
        // P94（v0.3.11）：触发词在引号/代码块引用内容里，或这句在描述"用例/流程"（带箭头），不算记忆请求。
        if (isInsideQuotedSpan(clause, found.index)) continue
        if (/[→➡]/.test(clause)) continue
        const prefix = clause.slice(0, found.index).trim()
        const rest = clause.slice(found.index)
        if (/(?:不想|不要|不用|不必|无需|别|勿)/.test(prefix)) continue
        if (prefix.length > MAX_TRIGGER_PREFIX_CHARS) {
          // 前缀过长：视为正文里偶然出现的词，只把触发词后的内容收进候选区。
          const longInline = cleanItem(rest.replace(TRIGGER_RE, '').trim())
          if (isUsableItem(longInline)) {
            bodies.push(longInline)
            forcedUncertain.add(longInline)
          }
          continue
        }
        // 前缀必须像"说话人对助手说话"（我今天…、顺便…、让你…），否则可能是"会议记录"这种名词组合。
        if (!TRIGGER_CONTEXT_RE.test(prefix)) continue
        clause = rest
      }
    }

    let inline = clause.replace(TRIGGER_RE, '').trim()
    const bodyStart = bodies.length
    // 引导语前缀（"以下三点："/"这几点："）先剥掉，剩下的才是内容或内联列表。
    const leadMatch = inline.match(LEAD_IN_PREFIX_RE)
    if (leadMatch) inline = inline.slice(leadMatch[0].length).trim()
    const leadIn = !inline || PLACEHOLDER_RE.test(inline) || LEAD_IN_ONLY_RE.test(inline)
    if (!leadIn) {
      // 触发行本身带内容：先尝试内联列表，否则整段作为一条
      const expanded = expandInlineList(inline)
      let lines = expanded.split(/\r?\n/).map(cleanItem).filter(isUsableItem)
      // P99：带引导语（"以下三点："）的顿号列表按顿号拆分；无引导语时仅拆"每段都是独立命题"的情况。
      if (lines.length === 1) lines = splitEnumeration(lines[0], { force: Boolean(leadMatch) })
      if (lines.length > 1) bodies.push(...lines)
      else bodies.push(cleanItem(inline))
    }

    // P62：列表并入只发生在"引导语"触发句上（"记住以下三点：1.…2.…"）。
    // 非引导语触发句（"记录：今天完成了三件事"）不再吞后面的任务清单。
    if (leadIn) {
      let cursor = index + 1
      while (cursor < clauses.length && looksLikeListClause(clauses[cursor])) {
        const cleaned = cleanItem(clauses[cursor])
        if (isUsableItem(cleaned)) bodies.push(cleaned)
        cursor += 1
      }
      if (cursor > index + 1) index = cursor - 1
    }
    // P68：自我陈述型本轮收集到的内容全部强制归候选（"我记下了，下周一交报告"）。
    if (selfStatement) for (const body of bodies.slice(bodyStart)) forcedUncertain.add(body)
    if (bodies.length >= MAX_ITEMS) break
  }

  const seen = new Set()
  const items = []
  const uncertain = []
  const rejected = []
  for (const entry of bodies) {
    const raw = String(entry || '').trim()
    if (!raw || seen.has(raw)) continue
    seen.add(raw)
    // P62/D121：先分级，再决定落卡 / 进候选 / 丢弃；P68 自我陈述型强制归候选。
    const verdict = forcedUncertain.has(raw)
      ? { kind: 'uncertain', reason: 'no-imperative' }
      : classifyRememberItem(raw)
    if (verdict.kind === 'rejected') {
      rejected.push({ raw_body: raw.slice(0, 120), reason: verdict.reason })
      continue
    }
    const normalized = normalizeProposition(raw)
    if (!isUsableItem(normalized)) continue
    // P25：句尾补相对时间锚点（"明早" → "（2026-11-09）"）；quote 仍保留原话。
    // P80（v0.3.10）：事件类写成「事件日期」括注，供注入/过期判定使用。
    let body = annotateRelativeTime(normalized, occurredAt)
    if (!isUsableItem(body)) continue
    const type = inferType(body)
    if (type === 'event') body = markEventDate(body)
    const item = {
      body,
      raw_body: raw,
      type,
      topic_keys: extractTopicKeys(body, occurredAt),
      situation: [],
    }
    if (verdict.kind === 'uncertain') uncertain.push({ ...item, reason: verdict.reason })
    else items.push(item)
    if (items.length >= MAX_ITEMS) break
  }
  if (items.length === 0 && uncertain.length === 0 && rejected.length === 0) return null
  return { items, uncertain, rejected, quote: original.slice(0, 300) }
}

// 未命中但疑似"想让你记住"的消息：只用于日志观测，不做任何写入。
export function looksLikeRememberAttempt(text) {
  const source = String(text || '')
  if (!source) return false
  const attempts = /(?:记住|记一下|记下|记下来|记录下来|记录一下|记录下|记录|记一笔|别忘|不要忘记|remember)/i
  if (!attempts.test(source)) return false
  return parseRememberIntent(source) === null
}
