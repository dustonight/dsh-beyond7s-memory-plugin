// 记忆状态契约（M1.2）：五态语义与 system 段文案，集中在一处，避免"读关闭/写关闭/全关"文案不一致。
// 设计依据：01 §8.3（记忆状态契约）、D89（全关完全隐藏）、D90（请勿打扰）、M1 复盘 B03/B04、
//   P19（enabled=true 但读写皆关曾被误判为 off/总开关关闭——M1.2 扩为 silent 五态）。
//
// 五态：
//   full      全开（读+写）
//   read-only 只读（写关闭）
//   write-only 只写（读关闭）
//   silent    总开关开着但读写都关——等同暂停（隐藏 system 段，但记录请求仍给"读写已关闭"提示）
//   disabled  总开关关闭（enabled=false）——完全隐藏

export const MEMORY_STATES = ['full', 'read-only', 'write-only', 'silent', 'disabled']

export function memoryState(settings = {}) {
  if (settings.enabled === false) return 'disabled'
  const read = settings.readEnabled !== false
  const write = settings.writeEnabled !== false
  if (read && write) return 'full'
  if (read && !write) return 'read-only'
  if (!read && write) return 'write-only'
  return 'silent'
}

export function isHiddenState(state) {
  return state === 'disabled' || state === 'silent'
}

export function stateLabel(state) {
  if (state === 'full') return '全开'
  if (state === 'read-only') return '只读'
  if (state === 'write-only') return '只写'
  if (state === 'silent') return '读写均关'
  return '总开关关闭'
}

// system 段：极短（≤80 token），只描述"当前能做什么"，不解释设计。
// 全关/暂停时返回空串 = 完全不出现（D89）。
export function renderSystemStatus(snapshot, settings = {}) {
  const state = memoryState(settings)
  if (isHiddenState(state)) return ''
  const total = snapshot.total || 0
  const byDomain = snapshot.byDomain || {}
  const counts = `用户 ${byDomain.user || 0} / 自我 ${byDomain.self || 0} / 关系 ${byDomain.relation || 0}`
  if (state === 'read-only') {
    return `长期记忆：只读模式（已存 ${total} 条：${counts}）。可按需引用已有记忆并说明依据；写入已关闭——不要主动提及记录，也不要请求写权限。`
  }
  if (state === 'write-only') {
    return `长期记忆：写入模式（已存 ${total} 条：${counts}）。读取已关闭——不要引用记忆内容，也不要声称记得。`
  }
  return `长期记忆：已存 ${total} 条（${counts}）。引用记忆时说明依据；不确定是否记得时如实说不确定，不要编造「我记得」。`
}

// 命题是第三人称（"用户明早体检"），但回复模板是对用户说话：
// 转成第二人称更自然（"记下了，你明早体检"），避免模型照抄出"记下了：用户明早体检"这种生硬句子（P26④）。
export function toSecondPerson(text) {
  return String(text || '')
    .replace(/用户的/g, '你的')
    .replace(/用户/g, '你')
    .trim()
}

// 显式记录请求的标准回复模板（D88）：模型只需照说一句，不展开、不追问。
// 模板用第二人称，读起来像助手在跟用户说话，而不是在复述卡片。
export function recordNoticeText(state, items) {
  const list = Array.isArray(items) ? items : []
  if (state === 'disabled') {
    return '记忆总开关已关闭，这条没有记。需要的话用 /memory on 打开。'
  }
  if (state === 'silent') {
    // enabled=true 但读写都关：不能说"总开关已关闭"（P19）。
    return '记忆读取与写入都已关闭，这条没有记。需要的话用 /memory read on 或 /memory write on 打开。'
  }
  if (state === 'read-only') {
    // 写关闭（用户的明确表态，D90 请勿打扰）：只用一句话告知，不劝说、不试探。
    return '写入已关闭，这条没有记。需要的话用 /memory write on 打开。'
  }
  if (list.length <= 0) return ''
  if (list.length === 1) return `记下了：${toSecondPerson(list[0])}`
  return `记下了 ${list.length} 条：${list.map((item, index) => `${index + 1}. ${toSecondPerson(item)}`).join(' ')}`
}

// 发回给模型的通知正文：要求它只用一句话回复模板。
// P62/D121：显式捕获时"拿不准是不是长期信息"的条目进了候选区，通知里如实说一句，不把它算进"已记好"。
export function noticeInstruction(state, items, options = {}) {
  const list = Array.isArray(items) ? items : []
  const count = list.length
  const uncertainCount = Number.isInteger(options.uncertainCount) ? options.uncertainCount : 0
  const ignoredCount = Number.isInteger(options.ignoredCount) ? options.ignoredCount : 0
  const template = recordNoticeText(state, list)
  const written = !isHiddenState(state) && state !== 'read-only'
  // P95（v0.3.11）：通知不能劫持整轮对话。用户一条消息里可能既有一条记忆请求，
  // 又同时安排了别的任务（例如"先读文档、再执行测试"）；通知只约束"怎么确认记忆"，
  // 不能要求模型"只回一句"而丢掉其它任务。
  // P97（v0.3.12）：通知只负责"如实告知记忆发生了什么"，不规定回复长度、不抢回复主导权。
  // 之前"请用一句话自然确认"会让模型把整轮压成一句确认，甚至丢掉用户同时安排的其它任务。
  const otherTasksLine =
    '如果用户这条消息同时还有别的任务或问题，请照常处理，不要只回确认、不要解释记忆机制、不要复述卡片内容。'
  if (!template) {
    // 没有直接落卡的条目、但有"拿不准"的条目：也要如实告知，不能假装没看见。
    if (written && list.length === 0 && uncertainCount > 0) {
      return `[[MEMORY_NOTICE]] 用户上一条消息像在要求记住信息，但内容拿不准是不是关于用户的长期信息，已放进待确认区（${uncertainCount} 条），没有直接写入。如果用户只是在让你记信息，请自然说明"这几条拿不准，先放待确认里了，可在面板复核"，不要假装已经记好；不必为此压缩回复。${otherTasksLine}`
    }
    // v0.5.14.2：全部条目被任务书/元信息规则忽略时，不能再提示“已记好”。
    if (written && ignoredCount > 0) {
      return `[[MEMORY_NOTICE]] 用户上一条消息看起来像任务书或操作指令，相关内容已自动忽略，没有写入记忆。如果用户只是在让你记信息，自然说明即可，不要假装已经记好；不必为此压缩回复。${otherTasksLine}`
    }
    return ''
  }
  if (written) {
    const uncertainLine =
      uncertainCount > 0
        ? `另有 ${uncertainCount} 条拿不准是不是关于你的长期信息，已放进待确认区，可在面板复核。`
        : ''
    const ignoredLine =
      ignoredCount > 0
        ? `另有 ${ignoredCount} 条像任务书/操作指令，已自动忽略，没有写入记忆。`
        : ''
    return `[[MEMORY_NOTICE]] 用户上一条消息要求记住${count > 1 ? ` ${count} 条信息` : '一条信息'}，记忆插件已按标准流程记好。${uncertainLine}${ignoredLine}如果用户只是在让你记信息，自然确认即可（不必把整轮压缩成一句确认），以"你"称呼用户；${otherTasksLine}参考句式：「${template}」。`
  }
  return `[[MEMORY_NOTICE]] 用户上一条消息要求记住信息，但记忆写入当前关闭（用户自己关闭的）。如果用户只是在让你记信息，请自然说明「${template}」，不要劝说、不要追问、不要建议开启；${otherTasksLine}不要解释插件。`
}
