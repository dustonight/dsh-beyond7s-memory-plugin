// /memory 控制命令：解析参数、读写 settings、生成中文回复。
// 设计依据：01 §8（控制面：三级作用域 + 读写分离）、D35 开关矩阵、D10 子代理排除。
// M1 只做全局级开关；开关立即生效（注入/捕获每一轮都读 settings.get()）。

import { DEFAULT_SETTINGS } from './settings.js'
import { versionLine } from './version.js'

export const MEMORY_COMMAND = {
  name: 'memory',
  description: '查看或切换长期记忆开关：/memory、/memory on|off、/memory read on|off、/memory write on|off、/memory observe on|off、/memory subagents on|off、/memory panel',
  // 关键：必须声明 input。Web GUI 客户端对"没有 input 的宿主命令"只在裸 token（/memory）时执行，
  // 带参数会回退成普通提示词（见 dsh-client-ui-commands 的 matchEnter：desc.input 为空且非 bare 时 return undefined）。
  input: { hint: '[status | on | off | read on|off | write on|off | observe on|off | subagents on|off | effort economy|balanced|thorough | panel]' },
}

const HELP = [
  '用法：',
  '  /memory                 查看状态',
  '  /memory on | off        总开关（关 = 不读不写）',
  '  /memory read on | off   只读开关（检索与注入）',
  '  /memory write on | off  写入开关（捕获）',
  '  /memory observe on | off  后台观察（隐式候选记忆，M1.1）',
  '  /memory subagents on | off  是否把子代理纳入记忆',
  '  /memory effort economy|balanced|thorough  检索力度',
  '  /memory panel           显示面板地址（可在应用内侧边栏打开）',
].join('\n')

const ON = new Set(['on', 'true', '1', '开', '开启', '启用'])
const OFF = new Set(['off', 'false', '0', '关', '关闭', '停用'])

function flag(value) {
  return value ? '开' : '关'
}

export function formatStatus(state, stats, panelUrl, extra = {}) {
  const lines = []
  lines.push(versionLine())
  lines.push(
    `长期记忆：总开关 ${flag(state.enabled)}${state.enabled ? '' : '（已暂停，不读不写）'}；读 ${flag(state.readEnabled)}；写 ${flag(state.writeEnabled)}；观察 ${flag(state.observeEnabled !== false)}；子代理 ${flag(state.includeSubagents)}；检索档 ${state.retrievalEffort}`,
  )
  lines.push(
    `已存 ${stats.total} 条（用户 ${stats.byDomain?.user || 0} / 自我 ${stats.byDomain?.self || 0} / 关系 ${stats.byDomain?.relation || 0}）`,
  )
  // P86：启动时发现未完成写入（卡片与事件可能对不上），在状态行里如实提示。
  const pendingOps = Number(extra.pendingOps) || 0
  if (pendingOps > 0) lines.push(`⚠ 有 ${pendingOps} 项未完成写入待核对（打开面板可查看并修复）`)
  if (panelUrl) lines.push(`面板：${panelUrl}`)
  return lines.join('\n')
}

function describeKey(key) {
  if (key === 'enabled') return '总开关'
  if (key === 'readEnabled') return '只读开关'
  if (key === 'writeEnabled') return '写入开关'
  if (key === 'includeSubagents') return '子代理'
  return key
}

/**
 * 执行 /memory 的文本参数。返回 { text }；写操作会落 settings.json。
 * @param {string} rawInput 命令名之后的原始文本
 * @param {{ store: { snapshot: () => any, pendingOps?: any[] }, settings: { get: () => any, update: (patch: object) => Promise<any> } }} deps
 */
export async function runMemoryCommand(rawInput, { store, settings, getPanelUrl }) {
  const panelUrl = typeof getPanelUrl === 'function' ? getPanelUrl() : ''
  const statusText = () => formatStatus(settings.get(), store.snapshot(), panelUrl, {
    pendingOps: Array.isArray(store.pendingOps) ? store.pendingOps.length : 0,
  })
  const args = String(rawInput || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((s) => s.toLowerCase())

  if (args.length === 0 || args[0] === 'status' || args[0] === '状态') {
    return { text: statusText() }
  }
  if (args[0] === 'help' || args[0] === '帮助') return { text: HELP }
  if (args[0] === 'panel' || args[0] === '面板') {
    if (!panelUrl) {
      return { text: '面板服务尚未启动（可能当前 profile 没有 webServer，或刚才启动失败）。可查看记忆目录下 logs/plugin.log 的 panel.failed。' }
    }
    return {
      text: `面板地址：${panelUrl}\n可直接粘到浏览器，或在应用内侧边栏浏览器中打开（该地址用的是独立端口，不会被桌面端拦截）。`,
    }
  }

  // /memory on|off → 总开关
  if (ON.has(args[0]) || OFF.has(args[0])) {
    const key = 'enabled'
    const value = ON.has(args[0])
    await settings.update({ [key]: value })
    return {
      text: `${describeKey(key)}已${value ? '开启' : '关闭'}。${value ? '下一轮对话起恢复读/写。' : '从下一步起不再注入、不再记录。'}\n${statusText()}`,
    }
  }

  // /memory read|write|observe|subagents on|off
  const keyByWord = { read: 'readEnabled', write: 'writeEnabled', observe: 'observeEnabled', subagents: 'includeSubagents' }
  const key = keyByWord[args[0]]
  if (key) {
    if (args.length < 2) {
      return { text: `${describeKey(key)}当前 ${flag(settings.get()[key])}。用法：/memory ${args[0]} on|off` }
    }
    if (!ON.has(args[1]) && !OFF.has(args[1])) {
      return { text: `无法识别的取值「${args[1]}」。\n${HELP}` }
    }
    const value = ON.has(args[1])
    await settings.update({ [key]: value })
    return {
      text: `${describeKey(key)}已${value ? '开启' : '关闭'}。\n${statusText()}`,
    }
  }

  // /memory effort economy|balanced|thorough
  if (args[0] === 'effort') {
    const effort = args[1]
    if (!['economy', 'balanced', 'thorough'].includes(effort)) {
      return { text: `用法：/memory effort economy|balanced|thorough（当前 ${settings.get().retrievalEffort}）` }
    }
    await settings.update({ retrievalEffort: effort })
    return { text: `检索档已设为 ${effort}。\n${statusText()}` }
  }

  return { text: `无法识别的参数「${args.join(' ')}」。\n${HELP}` }
}

export { HELP as MEMORY_COMMAND_HELP, DEFAULT_SETTINGS }
