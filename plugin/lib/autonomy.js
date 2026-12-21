// 记忆操作权限矩阵（v0.4.0，D128 / docs/31 §2）。
//
// 四个档位（memoryAutonomy）：
//   consult    —— 只出建议：任何操作都进待确认区，等用户点。
//   balanced   —— 平衡（默认）：确定性、可逆、低风险的自动做；语义判断与不可逆操作出建议。
//   autonomous —— 自主：可逆操作自动做；用户星标（starred）的卡仍只出建议。
//   sovereign  —— 全权：连不可逆操作也允许执行（调用方负责快照与审计），不再保护星标。
//
// 与其它分档的关系（D128）：五态开关（读/写）、检索档位（retrievalEffort）、
// 注入分级各自独立；本矩阵只回答一个问题——"模型判断完之后，能自己动手到什么程度"。

export const AUTONOMY_LEVELS = ['consult', 'balanced', 'autonomous', 'sovereign']

// 动作定义：reversible=可撤回；irreversible=不可逆（抹除类）；semantic=语义判断。
export const ACTIONS = {
  'tidy.repair': { reversible: true, semantic: false, label: '确定性体检修正' },
  'capture.merge': { reversible: true, semantic: true, label: '同义捕获合并' },
  'capture.revise': { reversible: true, semantic: true, label: '修订已有记忆' },
  'organize.merge': { reversible: true, semantic: true, label: '合并重复记忆' },
  'organize.retype': { reversible: true, semantic: true, label: '类型复核修正' },
  'organize.archive': { reversible: true, semantic: true, label: '归档过期/失效记忆' },
  'organize.dormant': { reversible: true, semantic: true, label: '转休眠' },
  'organize.dispute': { reversible: true, semantic: true, label: '标记冲突不注入' },
  'organize.downgrade': { reversible: true, semantic: true, label: '降置信不注入' },
  'organize.regen-l2': { reversible: true, semantic: true, label: '重新生成 L2' },
  'card.purge': { reversible: false, semantic: true, label: '抹除记忆' },
}

export function isAutonomyLevel(value) {
  return AUTONOMY_LEVELS.includes(value)
}

// 返回 { decision: 'apply' | 'suggest' | 'deny', reason }。
// 说明：deny 目前不会自动出现——最保守的 consult 也只是"全部建议"；
// 保留 deny 是给未来"用户显式禁止某类操作"留的出口。
export function decide(actionName, options = {}) {
  const action = ACTIONS[actionName]
  if (!action) return { decision: 'suggest', reason: `未知动作 ${actionName}，按建议处理` }
  const autonomy = isAutonomyLevel(options.autonomy) ? options.autonomy : 'balanced'
  const starred = options.starred === true
  const deterministic = action.semantic === false || options.deterministic === true
  const irreversible = action.reversible === false

  if (autonomy === 'sovereign') {
    return { decision: 'apply', reason: 'sovereign：全权执行（调用方需快照与审计）' }
  }
  if (autonomy === 'autonomous') {
    if (irreversible) return { decision: 'suggest', reason: 'autonomous：不可逆操作仍只出建议' }
    if (starred) return { decision: 'suggest', reason: 'autonomous：用户星标记忆只出建议' }
    return { decision: 'apply', reason: 'autonomous：可逆操作自动执行' }
  }
  if (autonomy === 'balanced') {
    if (irreversible) return { decision: 'suggest', reason: 'balanced：不可逆操作只出建议' }
    if (starred) return { decision: 'suggest', reason: 'balanced：用户星标记忆只出建议' }
    if (deterministic) return { decision: 'apply', reason: 'balanced：确定性可逆操作自动执行' }
    return { decision: 'suggest', reason: 'balanced：语义判断进待确认区' }
  }
  // consult
  return { decision: 'suggest', reason: 'consult：一切操作先出建议' }
}

// 把一批动作按矩阵分类，供巩固流水线执行。
export function planActions(actions, { autonomy = 'balanced' } = {}) {
  const plan = { apply: [], suggest: [], deny: [] }
  for (const item of actions || []) {
    const result = decide(item.action, { autonomy, starred: item.starred, deterministic: item.deterministic })
    plan[result.decision].push({ ...item, decisionReason: result.reason })
  }
  return plan
}
