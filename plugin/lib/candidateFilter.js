// v0.5.13（D178）：候选写入前的零模型“明显低价值”过滤。
// 两条保守规则：
//   1) 没有逐字原话、没有关联卡、非敏感 —— 直接软忽略；不再要求短句/元信息词。
//   2) 本次会话里“要求助手怎么做”的任务指令 —— 即使有原话也软忽略。
// 命中后不删除候选文件，只落 rejected + ignore_reason/rule/signals，面板「已忽略」可恢复。
// 敏感候选不自动忽略，留给用户判断。

import { isSensitiveCandidate } from './triage.js'

export const CANDIDATE_IGNORE_RULE = 'v0.5.13/no_quote_or_session_task'

// 任务书、验收步骤、课件/文案制作要求、交付方式。命中这些词的“本次会话”候选，
// 通常是用户对助手这一次任务的指令，不是用户对自己的长期陈述。
const TASK_INSTRUCTION_RE =
  /(要求助手|让助手|请助手|不要(?:亲自动手|直接改|自己动手|上手)|不必(?:亲自动手|自己动手)|按(?:照)?(?:步骤|要求|格式|清单)|验收|检查项|任务书|提示词|方案|整理资料|课件|嵌入|超链接|交给其他|其他\s*Agent|本次任务|这次任务|按.*执行|拟定|修改课件|改动课件)/i

// 显式捕获（parseRememberIntent 的 uncertain 分支）只拦“强任务/元信息碎片”，
// 不套“无原话就忽略”——否则会把用户“记一下这件事”的待确认项也误杀。
const EXPLICIT_META_RE =
  /(失败|用例|测试|验收|检查|任务|报告|原文|字段|数量|计数|截图|证据|对照|反馈|命令行|接口|配置|参数|日志|行号|版本|部署|重启|提交|推送|合并|候选|entries|counts|lastAt|provider|model|DOM|console|API|PASS|FAIL)/i

export const EXPLICIT_IGNORE_RULE = 'v0.5.14.1/explicit_task_source'

function textOf(value) {
  return String(value == null ? '' : value).trim()
}

/**
 * @param {object} candidate 观察器解析出的候选，或已落盘候选
 * @returns {{ignore:boolean, reason:string, rule:string, signals:string[]}}
 */
export function classifyCandidate(candidate) {
  const claim = textOf(candidate && candidate.claim)
  const quote = textOf(candidate && candidate.quote)
  const noQuote = !quote || (candidate && candidate.quote_source === 'missing')
  const noRelated = !(candidate && candidate.related_to)
  const sessionTask = !noQuote && candidate && candidate.scope === 'session' && TASK_INSTRUCTION_RE.test(claim)
  const sensitive = isSensitiveCandidate(candidate)
  const signals = []
  if (noQuote) signals.push('no_quote')
  if (noRelated) signals.push('no_related')
  if (sessionTask) signals.push('session_task')
  if (sensitive) signals.push('sensitive')

  // 无原话的条目无法回溯，先软忽略；任务指令只处理本次会话，避免误伤长期偏好。
  const ignore = !sensitive && noRelated && (noQuote || sessionTask)
  return {
    ignore,
    reason: ignore ? (noQuote ? 'no_quote_fragment' : 'session_task_instruction') : sensitive ? 'sensitive_keep' : 'keep',
    rule: CANDIDATE_IGNORE_RULE,
    signals,
  }
}

export function filterIgnoreCandidates(candidates) {
  const list = Array.isArray(candidates) ? candidates : []
  const ignored = []
  for (const candidate of list) {
    if (!candidate || candidate.status !== 'hypothesized') continue
    const check = classifyCandidate(candidate)
    if (check.ignore) ignored.push({ id: candidate.id, claim: candidate.claim, ...check })
  }
  return ignored
}

/**
 * 显式捕获（直接落卡 + uncertain 分支）的过滤：只拦“任务书/元信息碎片”形状。
 * 与观察器规则的区别：不因为“没有逐字原话”就忽略；但来源消息本身是任务书时，
 * 即使候选带着整段 quote，也不能直接把任务要求写成用户长期记忆。
 * @param {object} candidate 形如 { claim, type, quote, quote_source, related_to, scope, tone }
 * @param {{sourceText?: string}} [context] 来源消息正文；用于识别“整条消息都是任务书”
 */
export function classifyExplicitCandidate(candidate, { sourceText = '' } = {}) {
  const claim = textOf(candidate && candidate.claim)
  const quote = textOf(candidate && candidate.quote)
  const noRelated = !(candidate && candidate.related_to)
  const sensitive = isSensitiveCandidate(candidate)
  const taskSource = TASK_INSTRUCTION_RE.test(textOf(sourceText))
  const taskInstruction = TASK_INSTRUCTION_RE.test(claim)
  const metaFragment = EXPLICIT_META_RE.test(claim)
  const signals = []
  if (taskSource) signals.push('task_source')
  if (taskInstruction) signals.push('task_instruction')
  if (metaFragment) signals.push('meta_fragment')
  if (sensitive) signals.push('sensitive')
  const ignore = !sensitive && noRelated && (taskSource || taskInstruction || (metaFragment && !quote))
  return {
    ignore,
    reason: ignore ? (taskSource || taskInstruction ? 'explicit_task_instruction' : 'explicit_meta_fragment') : 'keep',
    rule: EXPLICIT_IGNORE_RULE,
    signals,
  }
}
