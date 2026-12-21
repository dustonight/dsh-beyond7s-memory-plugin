// 巩固引擎（v0.4.0 整理记忆 2.0，D117-D140 / docs/31 §2）。
//
// 一轮巩固 = 确定性体检 → 本地去重 → 模型判断（L2 归纳 + 合并判断）→ 执行 → 收尾。
//
// 设计约束（docs/29 Q1-Q8 / D134）：
//   - 不依赖 session/disposed（P49）：输入来自 L3 游标 + 启动扫描补跑 + 空闲计时 + 每日窗口 + 手动；
//   - L3 只是缓存：巩固时用 sessionId+seq 回 L0 取原文（本批先读 L3 摘录；L0 直读在下一步接入）；
//   - 每轮写入 memory/runs/<runId>.json（append-only 操作记录 + 水位），支持撤销；
//   - 模型调用有预算上限（D138）：普通 4 次/10000 token/120s；冷启动 2 次/30000/180s；
//   - 每步留痕：run.steps / run.actions / organize.* 事件。
//
// 权限（D128）：L2 是 AI 自己的记忆，写入默认可逆；合并/归档/降置信等走 autonomy 矩阵。

import path from 'node:path'
import { readdir } from 'node:fs/promises'
import { atomicWrite, ensureDir, nowIso, readText, ulid, normalizeCompletion } from './util.js'
import { domainOfType } from './card.js'
import { decide } from './autonomy.js'
import { planRepairs, applyRepairs } from './tidy.js'
import { AUTO_MERGE_THRESHOLD, findMergeCandidate, similarityOf } from './merge.js'
import { isExpiredEvent } from './inject.js'
import { shouldAutoRewrite } from './l2.js'

export const RUNS_DIR = 'runs'
const KIND_ORDER = ['profile-outward', 'profile-inward', 'relation', 'work', 'state']
const L1_TYPES = new Set(['fact', 'preference', 'agreement', 'event', 'self', 'relation'])

export const L2_SYSTEM = `你是"记忆整理助手"。任务：从用户与 AI 的历史互动证据里，归纳出关于用户、AI 自我与关系的稳定理解（L2），并找出明显冲突。
规则：
1. 只输出 JSON，不要解释、不要 Markdown 代码块之外的内容。
2. 每条理解必须能从给定证据推出；evidence 里填证据标识（卡片 id，或 L0:会话id#seq）。
3. 不写诊断结论（如"用户有抑郁症"）；写可观察、可修正的理解。
4. 区分"表画像"（日常可自然提及的常规信息）与"里画像"（敏感、深刻、只在必要时谨慎使用）。
5. 拿不准的标 hypothesized；有明确证据的标 inferred；用户明确说过的标 verified。
6. 敏感内容仍然要记（为了不踩雷、照顾情绪），但放在 inward 里，正文保持克制、不点破细节。
7. 只有**同一对象、同一属性、不能同时成立**才算冲突（例如"用户喜欢美式" vs "用户从不喝美式"）。分类归属（"这条该算 work 还是 outward"）、措辞不同、长期特征 vs 临时状态，都不算冲突；这类放 maintenance（维护建议）。
8. 每条理解尽量短（一句话），不要复述整段对话。
9. 输出规模受限：每份画像最多 8 条、五份合计不超过 40 条；只保留最重要、最有证据的，宁可少写。
10. 每份画像必须给一段 overview：v0.6.0（D185）起是整页叙述，3-6 句、约 600-900 字（按材料够不够，不硬凑），说明这类信息合起来意味着什么，供面板概览页直接阅读；没有内容时给空字符串。
11. 每条理解尽量跨 ≥2 条证据、或跨时间/情境归纳；只有单条证据时 confidence 必须用 hypothesized，并在正文里标明"仅凭一次说法，待观察"。
12. 写行为模式、条件与例外（例如"通常……；但如果……则……"），不要只复述某张卡片的原文；无法归纳出模式时宁可少写。
13. 如果本轮 L3 线索里有值得长期保留、但 L1 里还没有的具体事实（"当时发生了什么"），放进 l1：最多 10 条，每条给 text/type/topic_keys/evidence；已经在 L1 或 L2 里能覆盖的不要重复。l1 是证据层，用尽量接近原话的第三人称命题；没有就输出空数组。
14. 分类要严格（v0.5.0 P155，v0.5.6 定名）：work 是「DSH项目」，只放用户在 **DSH 各工作区里推进的项目**——写项目名、当前阶段、最近进展、下一步；宁缺勿浅，不了解就不写。人生规划（换工作、学习、职业方向）、生活事件放 outward 或 state，不要放进 work。state 放**近期**（约 7 天内）的状态与短期安排。已经发生完、一次性的事件（例如"参加了一次行业会议"）不要写进 work。
15. 证据里标注「事件日期 X，已过期」的卡片只作历史参考，不要据此推断用户当前的状态或正在做的项目。
16. 本提示词会分两次调用：一次只让你输出 overviews/l1/conflicts/maintenance，一次只让你输出五份画像条目；严格按当次要求输出，不要输出无关字段。输出必须是单行合法 JSON：字符串内不得出现未转义的双引号或换行，不要用省略号，不确定的字段直接省略。

输出 JSON 结构：
{"overviews":{"outward":"1-3 句整体理解","inward":"...","relation":"...","work":"...","state":"..."},
 "outward":[{"text":"...","evidence":["..."],"confidence":"hypothesized|inferred|verified"}],
 "inward":[...],"relation":[...],"work":[...],"state":[...],
 "l1":[{"text":"用户……","type":"fact|preference|agreement|event|self|relation","topic_keys":["..."],"evidence":["L0:会话id#seq"]}],
 "conflicts":[{"subject":"...","cards":["<id>","<id>"],"reason":"..."}],
 "maintenance":[{"subject":"...","cards":["<id>","<id>"],"reason":"..."}]}`

// v0.5.6（D170）：整段重写是一次调用输出 overviews + 五份条目，不能沿用“分两次调用”的第 16 条。
const L2_REWRITE_SYSTEM = L2_SYSTEM.replace(
  /16\. 本提示词会分两次调用[^\n]*/,
  '16. 本次是整段重写：一次输出 overviews 与五份画像条目；输出必须是单行合法 JSON：字符串内不得出现未转义的双引号或换行，不要用省略号，不确定的字段直接省略。',
)

export const MERGE_SYSTEM = `你是"记忆合并判断助手"。输入是若干对候选记忆（同一用户的两条记忆）。
判断每对是否应该合并为一条（同一件事的不同说法/细化了同一点）：
- merge：语义相同或一条是另一条的细化，可以合成一条；
- keep：两条是不同的事，保留；
- conflict：两条互相矛盾，不能合并。
只输出 JSON 数组：[{"a":"<id>","b":"<id>","decision":"merge|keep|conflict","reason":"..."}]
不要解释，不要额外文字。`

function clampText(value, max = 200) {
  const text = String(value || '').replace(/\s+/g, ' ').trim()
  return text.length > max ? text.slice(0, max) + '…' : text
}

// v0.4.6（P113）：从正文括注里取事件日期，供证据标注"已过期"。
function eventDateOf(body) {
  const match = /（事件日期\s*(?:约)?\s*(\d{4}-\d{2}-\d{2})）/.exec(String(body || ''))
  return match ? match[1] : ''
}

// v0.4.7（P118b）：模型 JSON 容错修复。
// 常见畸形：字符串里的字面换行/制表符、字符串内未转义的英文双引号、对象/数组末尾多余逗号、输出被截断。
// 只做"确定安全"的修复，最后仍交给 JSON.parse 校验；修不好就返回 null，宁可失败也不接受脏数据。
export function repairJson(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  let source = text
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  if (fence) source = fence[1]
  const start = source.search(/[[{]/)
  if (start < 0) return null
  source = source.slice(start)
  const fixes = []
  let out = ''
  let inString = false
  let escaped = false
  const stack = []
  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index]
    if (inString) {
      if (escaped) {
        out += ch
        escaped = false
        continue
      }
      if (ch === '\\') {
        out += ch
        escaped = true
        continue
      }
      if (ch === '"') {
        // 判断这个双引号是"字符串结束"还是"字符串内部未转义的引号"：
        // 后面（跳过空白）是 , : } ] 或文本结束，才算结束；否则当作内容里的引号转义掉。
        let look = index + 1
        while (look < source.length && /\s/.test(source[look])) look += 1
        const next = source[look]
        if (next === undefined || next === ',' || next === ':' || next === '}' || next === ']') {
          out += '"'
          inString = false
        } else {
          out += '\\"'
          fixes.push('escaped-inner-quote')
        }
        continue
      }
      if (ch === '\n') {
        out += '\\n'
        fixes.push('escaped-newline')
        continue
      }
      if (ch === '\r') {
        out += '\\r'
        fixes.push('escaped-carriage-return')
        continue
      }
      if (ch === '\t') {
        out += '\\t'
        fixes.push('escaped-tab')
        continue
      }
      out += ch
      continue
    }
    if (ch === '"') {
      inString = true
      out += '"'
      continue
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch)
      out += ch
      continue
    }
    if (ch === '}' || ch === ']') {
      stack.pop()
      out += ch
      continue
    }
    if (ch === ',') {
      let look = index + 1
      while (look < source.length && /\s/.test(source[look])) look += 1
      const next = source[look]
      if (next === '}' || next === ']') {
        fixes.push('removed-trailing-comma')
        continue
      }
      out += ','
      continue
    }
    out += ch
  }
  if (inString) {
    out += '"'
    fixes.push('closed-string')
  }
  while (stack.length > 0) {
    const opener = stack.pop()
    out += opener === '{' ? '}' : ']'
    fixes.push('closed-bracket')
  }
  out = out.replace(/,\s*([}\]])/g, '$1')
  try {
    return { value: JSON.parse(out), fixes: [...new Set(fixes)] }
  } catch {
    return null
  }
}

// v0.4.7（P118b）：先直接解析（快路径），失败再走容错修复；返回修复痕迹供日志。
export function parseModelJson(text) {
  const raw = String(text || '').trim()
  const candidates = []
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)
  if (fence) candidates.push(fence[1].trim())
  candidates.push(raw)
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      return { value: JSON.parse(candidate), fixes: [], direct: true }
    } catch {
      /* 尝试括号截取与修复 */
    }
    const firstBrace = candidate.search(/[[{]/)
    if (firstBrace >= 0) {
      const opener = candidate[firstBrace]
      const closer = opener === '[' ? ']' : '}'
      const last = candidate.lastIndexOf(closer)
      if (last > firstBrace) {
        try {
          return { value: JSON.parse(candidate.slice(firstBrace, last + 1)), fixes: [], direct: true }
        } catch {
          /* 继续修复 */
        }
      }
    }
    const repaired = repairJson(candidate)
    if (repaired) return { value: repaired.value, fixes: repaired.fixes, direct: false }
  }
  return null
}

// 从模型输出里稳健地取 JSON（允许 ```json 围栏、前后闲聊、可修复的畸形）。
export function extractJson(text) {
  const parsed = parseModelJson(text)
  return parsed ? parsed.value : null
}

export class Consolidator {
  constructor({ store, settings, l3, l2, conflictStore = null, complete = null, getRoute = null, debug = () => {}, reviewStore = null }) {
    this.store = store
    this.settings = settings
    this.l3 = l3
    this.l2 = l2
    this.conflictStore = conflictStore
    this.complete = complete
    this.getRoute = typeof getRoute === 'function' ? getRoute : null
    this.debug = debug
    this.reviewStore = reviewStore
    this.runsDir = path.join(store.root, RUNS_DIR)
    // v0.4.0 检查修复：进程内并发守卫（HTTP 手动触发与定时器可能重叠）。
    this.running = false
  }

  async ensureDirs() {
    await ensureDir(this.runsDir)
  }

  // ---------- run 记录（append-only） ----------
  async writeRun(record) {
    await this.ensureDirs()
    const file = path.join(this.runsDir, `${record.runId}.json`)
    await atomicWrite(file, JSON.stringify(record, null, 2) + '\n')
    return record
  }

  async readRun(runId) {
    if (!/^run-[A-Za-z0-9._-]{1,80}$/.test(String(runId || ''))) return null
    const text = await readText(path.join(this.runsDir, `${runId}.json`), '')
    if (!text) return null
    try {
      return JSON.parse(text)
    } catch {
      return null
    }
  }

  async listRuns(limit = 20) {
    await this.ensureDirs()
    let names = []
    try {
      names = await readdir(this.runsDir)
    } catch {
      return []
    }
    const runs = []
    for (const name of names.filter((item) => item.endsWith('.json')).sort().reverse().slice(0, limit)) {
      const text = await readText(path.join(this.runsDir, name), '')
      if (!text) continue
      try {
        runs.push(JSON.parse(text))
      } catch {
        /* skip corrupt */
      }
    }
    return runs
  }

  // ---------- 预算守卫 ----------
  createBudget({ coldStart = false, settings }) {
    const calls = coldStart ? settings.coldStartMaxCalls : settings.maxModelCalls
    const tokens = coldStart ? settings.coldStartMaxTokens : settings.maxModelTokens
    const seconds = coldStart ? settings.coldStartMaxSeconds : settings.maxModelSeconds
    const started = Date.now()
    return {
      callsLimit: calls,
      tokensLimit: tokens,
      secondsLimit: seconds,
      calls: 0,
      tokens: 0,
      usage: {},
      started,
      canCall(estimatedTokens = 1200) {
        if (this.calls + 1 > this.callsLimit) return { ok: false, reason: `每轮最多 ${this.callsLimit} 次模型调用` }
        if (this.tokens + estimatedTokens > this.tokensLimit) return { ok: false, reason: `每轮 token 上限 ${this.tokensLimit}` }
        if (Date.now() - this.started > this.secondsLimit * 1000) return { ok: false, reason: `每轮时长上限 ${this.secondsLimit}s` }
        return { ok: true }
      },
      consume(actualTokens, usage = null) {
        this.calls += 1
        this.tokens += Math.max(0, Number(actualTokens) || 0)
        if (usage && typeof usage === 'object') {
          for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
            if (typeof usage[key] === 'number' && Number.isFinite(usage[key])) {
              this.usage[key] = Number(this.usage[key] || 0) + usage[key]
            }
          }
        }
      },
    }
  }

  async #callModel({ system, prompt, budget, maxTokens = 5000, route = null, signal = null, usageKind = 'organize.other' }) {
    if (!this.complete) return { ok: false, error: '模型未就绪' }
    const resolvedRoute = route && route.provider && route.model ? route : (this.getRoute ? this.getRoute() : null)
    if (!resolvedRoute || !resolvedRoute.provider || !resolvedRoute.model) {
      return { ok: false, error: '模型路由未就绪：请先在对话里发一条消息，再点「生成画像」', aborted: true }

    }
    // v0.4.6（P110）：预算估算不能用 1500 封顶（否则 4000 的输出被严重低估）。
    // v0.4.8.5（D148）：后台调用默认 5000，预算按调用上限估算。
    const check = budget.canCall(Math.min(maxTokens, 8000))
    if (!check.ok) return { ok: false, error: check.reason, aborted: true }
    const timeout = AbortSignal.timeout(Math.max(5, budget.secondsLimit) * 1000)
    try {
      const result = await this.complete({
        system,
        prompt,
        provider: resolvedRoute.provider,
        model: resolvedRoute.model,
        maxTokens,
        signal: signal || timeout,
        usageKind,
      })
      // v0.5.0（P140/D162）：优先用真实 usage 记账；老实现/假 complete 回退到字符估算。
      const { text, usage } = normalizeCompletion(result)
      const actualTokens = usage && (usage.totalTokens || usage.outputTokens)
        ? Number(usage.totalTokens || usage.outputTokens)
        : Math.ceil(String(text || '').length / 2)
      budget.consume(actualTokens, usage)
      if (!String(text || '').trim()) {
        return { ok: false, error: '模型没有返回内容（可能是路由未就绪或请求被中断），请稍后重试', aborted: true }
      }
      return { ok: true, text, usage }
    } catch (err) {
      // v0.4.7（P118c）：空响应要带上诊断信息（chunks/推理字符数），便于判断是路由未就绪还是模型把额度花在推理上。
      return {
        ok: false,
        error: String(err && err.message ? err.message : err),
        empty: Boolean(err && err.empty),
        stats: err && err.stats ? err.stats : null,
        aborted: Boolean(err && err.empty),
      }
    }
  }

  // ---------- 证据构建 ----------
  buildEvidence(cards, sessions, { coldStart = false, maxCards = 80, maxClues = 40 } = {}) {
    const lines = []
    const usable = cards.filter((card) => {
      if (coldStart) return true // D137：冷启动用全部卡（含 disabled/archived），历史参考也要看
      return card.status === 'active' || card.status === 'dormant'
    })
    const sorted = [...usable].sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
    lines.push('## 已有记忆（L1）')
    const today = nowIso().slice(0, 10)
    for (const card of sorted.slice(0, maxCards)) {
      const status = card.status === 'active' ? '' : `[${card.status}]`
      // v0.4.6（P113）：事件卡标注事件日期；已过期的事件只作历史参考。
      const eventDate = eventDateOf(card.body)
      const expired = eventDate && eventDate < today
      const dateTag = eventDate ? ` [事件日期 ${eventDate}${expired ? '，已过期' : ''}]` : ''
      lines.push(`- ${status}[${card.id}] (${card.type}/${card.domain})${dateTag} ${clampText(card.body, 160)}`)
    }
    const clueLines = []
    for (const session of sessions) {
      for (const clue of (session.clues || []).slice(-10)) {
        if (!clue || !clue.text) continue
        clueLines.push(`- [L0:${session.sessionId}#${clue.seq ?? '?'}] ${clampText(clue.text, 160)}`)
      }
    }
    if (clueLines.length > 0) {
      lines.push('')
      lines.push('## 最近对话线索（L3，未巩固）')
      lines.push(...clueLines.slice(-maxClues))
    }
    return lines.join('\n')
  }

  // ---------- 主流程 ----------
  // v0.4.0 检查修复：同一时刻只允许一轮整理（手动/定时/HTTP 共用）。
  async run(options = {}) {
    if (this.running) return { ok: false, busy: true, error: '已有一轮整理正在进行中', runId: null }
    this.running = true
    try {
      return await this.#runInner(options)
    } finally {
      this.running = false
    }
  }

  async #runInner({ trigger = 'manual', coldStart = false, dryRun = false } = {}) {
    const settings = this.settings.get()
    if (!settings.enabled || !settings.writeEnabled) {
      return { ok: false, error: '记忆写入已关闭', runId: null }
    }
    const auto = !coldStart && trigger !== 'manual'
    if (auto && !settings.organizeAutoEnabled) {
      return { ok: false, error: '自动整理已关闭（organizeAutoEnabled=false）', runId: null }
    }
    if (coldStart && !this.complete) return { ok: false, error: '模型未就绪，无法冷启动', runId: null }

    const runId = `run-${ulid()}`
    const budget = this.createBudget({ coldStart, settings })
    const startedAt = nowIso()
    const record = {
      runId,
      trigger,
      coldStart,
      dryRun: Boolean(dryRun),
      autonomy: settings.memoryAutonomy,
      started_at: startedAt,
      finished_at: null,
      steps: [],
      actions: [],
      model: { calls: 0, tokens: 0, usage: {} },
      aborted: false,
      abortReason: null,
      watermarks: {},
    }
    const step = (name, data = {}) => {
      record.steps.push({ name, at: nowIso(), ...data })
      this.debug('organize.step', { runId, name, ...data })
    }
    // 只有 L2 归纳真正落盘后才推进 L3 水位；否则失败/解析失败会吞掉线索，永远不再重试。
    let l2Ok = false
    // v0.4.8.2（P133）：本轮是否真的产生新证据（新沉淀 L1 卡 / 消费 L3 线索），
    // 作为 L2 条目停滞守卫的 run 级判据——避免"引用旧证据也算新证据"导致条目越滚越多。
    const runEvidenceIds = new Set()
    let hasNewClues = false

    try {
      // 第 1 步：确定性体检
      const cards = this.store.listCards()
      const { changes } = planRepairs(cards)
      let applied = []
      if (!dryRun && changes.length > 0) {
        const result = await applyRepairs(this.store, changes, { reason: `organize ${runId}` })
        applied = result.applied
        record.actions.push({
          action: 'tidy.repair',
          count: applied.length,
          fields: changes.map((change) => ({ id: change.id, field: change.field, from: change.from, to: change.to, rule: change.rule })),
        })
      }
      step('tidy', { planned: changes.length, applied: applied.length })

      // 第 2 步：准备输入（L3 水位之后 + 冷启动全量）
      const sessions = await this.l3.listSessions()
      const pendingSessions = []
      for (const session of sessions) {
        const pending = this.l3.pendingClues(session)
        if (pending.length > 0) pendingSessions.push({ ...session, clues: pending })
      }
      if (coldStart) {
        // 冷启动额外把"所有有线索的会话"都纳入（不看水位），但裁掉已巩固的重复也无妨。
        for (const session of sessions) {
          if (!pendingSessions.some((item) => item.sessionId === session.sessionId)) pendingSessions.push(session)
        }
      }
      step('l3', { sessions: pendingSessions.length, clues: pendingSessions.reduce((sum, item) => sum + (item.clues || []).length, 0) })
      // P133：本轮确实消费了 L3 线索才算"有新证据"。
      hasNewClues = pendingSessions.some((item) => (item.clues || []).length > 0)

      if (coldStart && cards.length === 0) {
        record.aborted = true
        record.abortReason = '记忆库为空，没有可归纳的素材'
      }

      // 第 3 步：L2 归纳（v0.4.7/P118a：分片生成——先概览+沉淀+冲突，再画像条目）
      if (!record.aborted && !dryRun) {
        const evidence = this.buildEvidence(cards, pendingSessions, { coldStart, maxCards: coldStart ? 200 : 80 })
        const currentL2 = await this.l2.readAll()
        const currentEntriesText = KIND_ORDER.map((kind) => {
          const entries = currentL2[kind] && currentL2[kind].entries ? currentL2[kind].entries : []
          if (entries.length === 0) return null
          return `### ${kind}\n` + entries.map((entry) => `- ${clampText(entry.text, 120)}`).join('\n')
        }).filter(Boolean).join('\n')
        const currentOverviewsText = KIND_ORDER.map((kind) => {
          const overview = currentL2[kind] && currentL2[kind].overview ? String(currentL2[kind].overview).trim() : ''
          if (!overview) return null
          return `### ${kind}\n${clampText(overview, 900)}`
        }).filter(Boolean).join('\n')
        const expireDays = Number.isFinite(Number(settings.eventExpiryDays)) ? Number(settings.eventExpiryDays) : 7
        const formatGuard = '\n\n输出格式（硬性要求）：只输出单行合法 JSON；字符串内不要出现未转义的双引号或换行；'
          + '不要用省略号；不确定的字段直接省略。'
        const basePrompt = [evidence]
        if (currentOverviewsText) basePrompt.push('\n## 当前 L2 概览（请增量修正，不要整段丢掉已有理解）\n' + currentOverviewsText)
        const overviewPrompt = [...basePrompt,
          '\n请只输出 JSON，且只输出 overviews / l1 / conflicts 三个字段（不要输出五份画像条目数组）：',
          '{"overviews":{"outward":"1-3 句整体理解","inward":"","relation":"","work":"","state":""},'
            + '"l1":[{"text":"用户……","type":"fact","topic_keys":["..."],"evidence":["L0:会话id#seq"]}],'
            + '"conflicts":[{"subject":"...","cards":["<卡片id>","<卡片id>"],"reason":"..."}]}',
          '\noverviews 必须包含五份（outward/inward/relation/work/state），每份 3-6 句、约 600-900 字，写成整页叙述而不是复述单条记忆；',
          'l1 最多 10 条，没有就空数组；conflicts 没有就空数组。',
          formatGuard,
        ].join('\n')
        const entriesPrompt = [...basePrompt,
          currentEntriesText ? '\n## 当前 L2 条目（请在其基础上增量更新；没有变化就不输出）\n' + currentEntriesText : '',
          '\n请只输出 JSON，且只输出五份画像的新增/修正条目（不要输出 overviews / l1 / conflicts）：',
          '{"outward":[{"text":"...","evidence":["<卡片id> 或 L0:会话id#seq"],"confidence":"hypothesized|inferred|verified"}],'
            + '"inward":[],"relation":[],"work":[],"state":[]}',
          '\n每份最多 6 条、五份合计不超过 30 条，只保留最重要、最有证据的；每条一句话，写模式/条件/例外，不要复述单卡原文。',
          formatGuard,
        ].filter(Boolean).join('\n')

        const runL2Call = async (part, prompt, { maxTokens }) => {
          let call = await this.#callModel({ system: L2_SYSTEM, prompt, budget, maxTokens, usageKind: `organize.${part}` })
          let parsed = call.ok ? parseModelJson(call.text) : null
          if (call.ok && parsed && !parsed.direct && parsed.fixes && parsed.fixes.length > 0) {
            record.actions.push({ action: 'l2.repaired', part, fixes: parsed.fixes })
            this.debug('l2.repaired', { runId: record.runId, part, fixes: parsed.fixes.length })
          }
          const retryable = call.ok
            ? (!parsed || typeof parsed.value !== 'object')
            : Boolean(call.empty) || /没有返回内容/.test(String(call.error || ''))
          if (retryable && budget.calls + 1 <= budget.callsLimit) {
            if (call.empty) {
              record.actions.push({ action: 'l2.empty', part, stats: call.stats || null })
              this.debug('l2.empty', { runId: record.runId, part, retry: true, stats: call.stats || null })
            }
            const retryPrompt = prompt
              + '\n\n注意：上一次输出为空或不合法。这次务必只输出单行合法 JSON：'
              + '先直接输出 JSON，不要写分析过程；每份最多 3 条、合计不超过 12 条；不要解释、不要代码块；不确定的字段省略。'
            // 空响应通常是推理耗尽额度；重试时给更大预算（比上一轮至少多 1000），而不是降低。
            call = await this.#callModel({ system: L2_SYSTEM, prompt: retryPrompt, budget, maxTokens: call.empty ? Math.max(maxTokens, 6000) : maxTokens, usageKind: `organize.${part}` })
            parsed = call.ok ? parseModelJson(call.text) : null
            if (call.ok && (!parsed || typeof parsed.value !== 'object')) {
              record.actions.push({ action: 'l2.retry_failed', part, head: clampText(call.text, 120), textChars: String(call.text || '').length })
              this.debug('l2.retry_failed', { runId: record.runId, part, textChars: String(call.text || '').length })
            }
          }
          if (!call.ok) {
            if (call.empty) {
              record.actions.push({ action: 'l2.empty', part, stats: call.stats || null })
              this.debug('l2.empty', { runId: record.runId, part, retry: false, stats: call.stats || null })
            }
            return { ok: false, error: call.error || '模型调用失败' }
          }
          if (!parsed || typeof parsed.value !== 'object') {
            record.actions.push({ action: 'l2.parse_failed', part, head: clampText(call.text, 120), textChars: String(call.text || '').length })
            this.debug('l2.parse_failed', { runId: record.runId, part, textChars: String(call.text || '').length })
            return { ok: false, error: '输出无法解析为 JSON' }
          }
          return { ok: true, value: parsed.value }
        }

        const applyPart = async (part, value) => {
          // P133：本轮有无新证据决定 L2 条目能否增长（run 级判据，不再看条目引用集合）。
          const allowGrowth = coldStart || runEvidenceIds.size > 0 || hasNewClues
          const result = await this.#applyL2(value, { coldStart, expireDays, allowGrowth })
          record.actions.push({ action: 'l2.updated', part, kinds: result.kinds, entries: result.entries, overviews: result.overviews, conflicts: result.conflicts, cap: result.cap })
          this.debug('l2.updated', { runId: record.runId, part, kinds: result.kinds.length, entries: result.entries, conflicts: result.conflicts })
          // v0.4.8（P121/P123）：条目生命周期统计进 run + plugin.log。
          // v0.4.8.1（T3）：全 0 也记录，否则无法验证"没有可退场条目"是正常还是根本没跑。
          const lc = result.lifecycle || {}
          const lifecycleRecord = {
            action: 'l2.lifecycle',
            part,
            expired: lc.expired || 0,
            deduped: lc.deduped || 0,
            trimmed: lc.trimmed || 0,
            stagnant: lc.stagnant || 0,
            before: lc.before || 0,
            after: lc.after || 0,
            cap: result.cap,
          }
          record.actions.push(lifecycleRecord)
          this.debug('l2.lifecycle', { runId: record.runId, ...lifecycleRecord })
          step(`l2-${part}`, result)
          if (part === 'overviews' && Array.isArray(value.l1) && value.l1.length > 0) {
            // v0.4.5（P109/D141）：L3→L1 出口。失败不影响 L2 已落盘的结果，但要留痕。
            try {
              const l1Result = await this.#applyL1(value.l1, { sessions: pendingSessions })
              record.actions.push({ action: 'l1.updated', ...l1Result })
              step('l1', l1Result)
              // P133：新沉淀的 L1 卡是"本轮新证据"，允许 L2 条目增长。
              for (const id of l1Result.ids || []) runEvidenceIds.add(id)
            } catch (err) {
              record.actions.push({ action: 'l1.failed', error: String(err && err.message ? err.message : err).slice(0, 200) })
            }
          }
          if (result.conflictCases && result.conflictCases.length > 0 && this.conflictStore) {
            record.actions.push({ action: 'conflicts.created', count: result.conflictCases.length })
          }
          if (result.filtered > 0) record.actions.push({ action: 'l2.filtered', part, count: result.filtered })
          return result
        }

        // 3a：概览 + l1 + conflicts（输出短，成功率高）
        // v0.4.8.5（D148）：推理与正文共用 maxTokens，冷启动/日常都留足余量。
        const overviewCall = await runL2Call('overviews', overviewPrompt, { maxTokens: coldStart ? 6000 : 5000 })
        if (overviewCall.ok) await applyPart('overviews', overviewCall.value)
        // 3b：五份画像条目（输出长，单独一次调用）
        const entriesCall = await runL2Call('entries', entriesPrompt, { maxTokens: coldStart ? 7000 : 6000 })
        if (entriesCall.ok) await applyPart('entries', entriesCall.value)
        record.model.calls = budget.calls
        record.model.tokens = budget.tokens
        record.model.usage = budget.usage
        if (!overviewCall.ok && !entriesCall.ok) {
          record.aborted = true
          record.abortReason = `L2 生成失败：${overviewCall.error || entriesCall.error || '未知原因'}`
        } else {
          // v0.5.11（D176/B-4）：只有概览与条目都成功才推进 L3 水位。
          // 任何一半失败都保留线索，下一轮可重试；已成功的部分照常落盘，不回滚。
          l2Ok = overviewCall.ok && entriesCall.ok
          if (!overviewCall.ok || !entriesCall.ok) {
            record.actions.push({ action: 'l2.partial', overviews: overviewCall.ok, entries: entriesCall.ok, watermarkHeld: true })
            this.debug('l2.partial', { runId: record.runId, overviews: overviewCall.ok, entries: entriesCall.ok, watermarkHeld: true })
          }
        }
      }

      // v0.5.11（D176/B-8）：首次成功写出 L2 时只记“重写基线”，不立刻做自动重写；
      // 之后至少等 l2RewriteMinDays 天才允许第一次自动重写，避免装机/新建库当天就整段重写。
      if (!record.aborted && !dryRun && l2Ok) {
        const baseline = await this.l2.readRewriteState()
        if (!baseline.lastAt) {
          await this.l2.writeRewriteState({ lastAt: nowIso(), runId: record.runId, baseline: true })
          record.actions.push({ action: 'l2.rewrite_baseline' })
        }
      }

      // 第 3c 步：画像自动重写（v0.5.6/D170；默认关，只在谷时 daily 整理里跑）。
      // 启动扫描也属于 auto，但它可能在白天发生；D170 明确“挂在谷时整理”，所以这里只认 daily。
      if (!record.aborted && !dryRun && auto && trigger === 'daily' && settings.l2AutoRewriteEnabled) {
        const rewriteState = await this.l2.readRewriteState()
        const lastAt = rewriteState.lastAt || null
        const freshCards = this.store.listCards()
        const lastMs = lastAt ? Date.parse(lastAt) : null
        const newCards = Number.isFinite(lastMs)
          ? freshCards.filter((card) => {
            const at = Date.parse(card && card.created_at)
            return Number.isFinite(at) && at > lastMs
          }).length
          : freshCards.length
        const due = shouldAutoRewrite({
          lastAt,
          minDays: Number(settings.l2RewriteMinDays) || 7,
          minNewCards: Number(settings.l2RewriteMinNewCards) || 20,
          newCards,
        })
        if (due && budget.calls + 1 <= budget.callsLimit) {
          const currentL2 = await this.l2.readAll()
          const currentText = KIND_ORDER.map((kind) => {
            const active = (currentL2[kind] && currentL2[kind].entries ? currentL2[kind].entries : [])
              .filter((entry) => entry.lifecycle !== 'archived' && entry.confidence !== 'stale')
            if (active.length === 0) return null
            return `### ${kind}\n` + active.map((entry) => `- ${clampText(entry.text, 160)}（${entry.confidence}）`).join('\n')
          }).filter(Boolean).join('\n')
          const recentL1 = freshCards.slice(-60)
            .map((card) => `- [${card.id}] ${card.type}/${card.domain}：${clampText(card.body, 160)}`).join('\n')
          const formatGuard = '\n\n输出格式（硬性要求）：只输出单行合法 JSON；字符串内不要出现未转义的双引号或换行；'
            + '不要用省略号；不确定的字段直接省略。'
          const rewritePrompt = [
            '## 当前画像（请整段重写，不要只做增量）',
            currentText || '（当前五份画像为空）',
            '',
            '## 最近新增/活跃的 L1 证据卡',
            recentL1 || '（没有可用 L1）',
            '',
            '## 任务',
            '重新审视五份画像：保留仍然成立、有证据的理解；合并重复条目；删掉明显过时、已不再成立或与近期证据冲突的条目；',
            '把“很久没提到”的信息降为更低置信或直接省略，不要编造新事实，也不要写用户画像以外的推测。',
            '每条必须给 evidence（卡片 id）；overviews 给 1-3 句整体理解。',
            '只输出单行合法 JSON，不要代码块/分析：',
            '{"overviews":{"outward":"","inward":"","relation":"","work":"","state":""},'
              + '"outward":[{"text":"","evidence":[""],"confidence":"hypothesized|inferred|verified"}],'
              + '"inward":[],"relation":[],"work":[],"state":[]}',
            formatGuard,
          ].join('\n')
          const call = await this.#callModel({ system: L2_REWRITE_SYSTEM, prompt: rewritePrompt, budget, maxTokens: 6000, usageKind: 'organize.rewrite' })
          let parsed = call.ok ? parseModelJson(call.text) : null
          if (parsed && !parsed.direct && parsed.fixes && parsed.fixes.length > 0) {
            record.actions.push({ action: 'l2.repaired', part: 'rewrite', fixes: parsed.fixes })
          }
          if (call.ok && parsed && parsed.value && typeof parsed.value === 'object') {
            const rewrite = await this.#applyL2(parsed.value, {
              coldStart: false,
              expireDays: Number(settings.eventExpiryDays) || 7,
              allowGrowth: true,
              replace: true,
            })
            await this.l2.writeRewriteState({ lastAt: nowIso(), runId: record.runId })
            record.actions.push({ action: 'l2.rewrite', kinds: rewrite.kinds, entries: rewrite.entries, newCards })
            step('l2-rewrite', { kinds: rewrite.kinds.length, entries: rewrite.entries, newCards })
            this.debug('l2.rewrite', { runId: record.runId, kinds: rewrite.kinds.length, entries: rewrite.entries, newCards })
          } else {
            record.actions.push({ action: 'l2.rewrite_failed', error: call.error || '输出无法解析为 JSON' })
            this.debug('l2.rewrite_failed', { runId: record.runId, error: call.error || 'parse_failed' })
          }
          record.model.calls = budget.calls
          record.model.tokens = budget.tokens
          record.model.usage = budget.usage
        } else if (due) {
          record.actions.push({ action: 'l2.rewrite_skipped', reason: 'budget', calls: budget.calls, limit: budget.callsLimit })
        }
      }

      // 第 4 步：合并判断（模型调用 2；有候选对才跑）
      if (!record.aborted && !dryRun) {
        const mergePlan = this.#planMerges(this.store.listCards(), settings)
        step('merge-plan', { pairs: mergePlan.length })
        if (mergePlan.length > 0) {
          // D138：本轮对数受 mergeBatchSize 限制；单次调用对数受 mergePairsPerCall 限制（取较小值）。
          const perRound = Math.max(1, Number(settings.mergeBatchSize) || 10)
          const perCall = Math.max(1, Number(settings.mergePairsPerCall) || 10)
          const batch = mergePlan.slice(0, Math.min(perRound, perCall))
          const pairsText = batch
            .map((pair, index) => `${index + 1}. a=${pair.a.id}（${pair.a.type}/${pair.a.domain}）：${clampText(pair.a.body, 120)}｜b=${pair.b.id}（${pair.b.type}/${pair.b.domain}）：${clampText(pair.b.body, 120)}｜相似度=${pair.score.toFixed(2)}`)
            .join('\n')
          const call = await this.#callModel({ system: MERGE_SYSTEM, prompt: pairsText, budget, maxTokens: 2500, usageKind: 'organize.merge' })
          record.model.calls = budget.calls
          record.model.tokens = budget.tokens
          record.model.usage = budget.usage
          if (call.ok) {
            const parsed = extractJson(call.text)
            if (Array.isArray(parsed)) {
              const mergeResult = await this.#applyMerges(parsed, batch, settings, { dryRun })
              record.actions.push({ action: 'merge.judged', ...mergeResult })
            } else {
              record.actions.push({ action: 'merge.parse_failed', head: clampText(call.text, 120) })
            }
          } else {
            record.aborted = true
            record.abortReason = call.error
          }
        }
      }

      // 第 5 步：推进 L3 水位（只有 L2 成功落盘后才推进，避免线索被吞掉）
      if (!record.aborted && !dryRun && l2Ok) {
        let trimmedTotal = 0
        for (const session of pendingSessions) {
          const maxSeq = Math.max(0, ...(session.clues || []).map((clue) => (Number.isInteger(clue.seq) ? clue.seq : 0)))
          if (maxSeq > 0) {
            await this.l3.markConsolidated(session.sessionId, maxSeq)
            // v0.4.5（P108/D141）：巩固成功后清掉已处理线索，L3 不再无限积压。
            const retainSetting = Number(settings.l3RetainConsolidated)
            const trimmed = await this.l3.trimConsolidated(session.sessionId, {
              retain: Number.isInteger(retainSetting) ? retainSetting : 5,
            })
            trimmedTotal += trimmed.removed
            record.watermarks[session.sessionId] = maxSeq
          }
        }
        step('watermark', { sessions: Object.keys(record.watermarks).length })
        if (trimmedTotal > 0) step('l3-trim', { removed: trimmedTotal })
      }
    } catch (err) {
      record.aborted = true
      record.abortReason = String(err && err.message ? err.message : err)
      step('error', { message: record.abortReason })
    }

    record.finished_at = nowIso()
    record.model.calls = budget.calls
    record.model.tokens = budget.tokens
    record.model.usage = budget.usage
    record.duration_ms = Date.now() - budget.started
    if (!dryRun) await this.writeRun(record)
    this.debug(record.aborted ? 'organize.aborted' : 'organize.run', {
      runId,
      trigger,
      coldStart,
      calls: record.model.calls,
      tokens: record.model.tokens,
      usage: record.model.usage,
      actions: record.actions.length,
      reason: record.abortReason,
    })
    return { ok: !record.aborted, runId, record }
  }

  // v0.4.7（P119）：work/state 写入前按证据做一次确定性过滤，
  // 避免把"一次性已结束的事件""已过期的安排"当成当前现状写进 L2。
  #filterCurrentEntries(kind, items, expireDays) {
    if (kind !== 'work' && kind !== 'state') return { items, filtered: 0 }
    const now = Date.now()
    const recentCue = /(最近|近期|正在|目前|这周|本周|下周|接下来|这段时间|最近几天)/
    const kept = []
    let filtered = 0
    for (const item of items) {
      const cardIds = (Array.isArray(item.evidence) ? item.evidence : [])
        .filter((id) => typeof id === 'string' && !id.startsWith('L0:'))
      const cards = cardIds.map((id) => this.store.getCard(id)).filter(Boolean)
      if (cards.length === 0) {
        kept.push(item)
        continue
      }
      const allEvents = cards.every((card) => card.type === 'event')
      const allExpired = allEvents && cards.every((card) => isExpiredEvent(card, { now, expiryDays: expireDays }))
      if (!allExpired) {
        kept.push(item)
        continue
      }
      if (kind === 'work') {
        // 证据全是已过期事件：这是过去的一次性活动，不是长期推进的工作/项目。
        filtered += 1
        continue
      }
      // state：证据全过期但正文明确写了"最近/正在/本周"等线索时，保留（可能是近期动态）。
      if (recentCue.test(item.text)) {
        kept.push(item)
        continue
      }
      filtered += 1
    }
    return { items: kept, filtered }
  }

  async #applyL2(parsed, { coldStart = false, expireDays = 7, allowGrowth, replace = false } = {}) {
    const map = {
      'profile-outward': parsed.outward,
      'profile-inward': parsed.inward,
      relation: parsed.relation,
      work: parsed.work,
      state: parsed.state,
    }
    const overviewKeys = {
      'profile-outward': 'outward',
      'profile-inward': 'inward',
      relation: 'relation',
      work: 'work',
      state: 'state',
    }
    const overviews = parsed && typeof parsed.overviews === 'object' && parsed.overviews ? parsed.overviews : {}
    const overviewsGiven = Boolean(parsed && typeof parsed.overviews === 'object' && parsed.overviews)
    const kinds = []
    let entries = 0
    let overviewCount = 0
    let filtered = 0
    // v0.4.8（P121/D144）：条目生命周期统计（过期退场/近重复压缩/超上限裁剪/停滞压回）。
    const lifecycle = { expired: 0, deduped: 0, trimmed: 0, stagnant: 0, aged: 0, archived: 0, revived: 0, before: 0, after: 0 }
    let cap = null
    const allCards = this.store.listCards()
    for (const kind of KIND_ORDER) {
      const list = Array.isArray(map[kind]) ? map[kind] : []
      const usable = list
        .filter((item) => item && typeof item.text === 'string' && item.text.trim())
        .map((item) => ({
          text: clampText(item.text, 240),
          confidence: item.confidence || 'hypothesized',
          evidence: Array.isArray(item.evidence) ? item.evidence.slice(0, 12) : [],
          updated_at: nowIso(),
        }))
      // v0.4.7（P119）：work/state 按证据过期情况过滤后再落盘。
      const current = this.#filterCurrentEntries(kind, usable, expireDays)
      const kept = current.items
      filtered += current.filtered
      // v0.4.4：每份画像的 overview 是一段整体理解（1-3 句），与条目一起落盘。
      const overviewText = clampText(overviews[overviewKeys[kind]] || '', 900)
      // 整段重写时允许“这一份清空”（模型明确给了空数组）；增量更新时仍跳过空段，避免误清。
      const sectionKey = overviewKeys[kind]
      const sectionPresent = replace && parsed && Object.prototype.hasOwnProperty.call(parsed, sectionKey)
      if (kept.length === 0 && !overviewText && !sectionPresent) continue
      const agingSettings = this.settings.get()
      const saved = await this.l2.upsertEntries(kind, kept, {
        reason: coldStart ? 'cold-start' : 'consolidate',
        by: 'ai',
        overview: replace && overviewsGiven ? overviewText : (overviewText || undefined),
        cards: allCards,
        expireDays,
        allowGrowth,
        replace,
        // v0.5.6（D170）：两段式老化在每次画像落盘时确定性执行。
        aging: {
          enabled: agingSettings.l2AgingEnabled !== false,
          staleDays: Number(agingSettings.l2StaleDays) || 60,
          archiveDays: Number(agingSettings.l2ArchiveDays) || 120,
          mentionBoost: Number(agingSettings.l2MentionBoost) || 1.5,
          mentionDecay: Number(agingSettings.l2MentionDecay) || 0.75,
        },
      })
      if (saved && saved.removed) {
        lifecycle.expired += saved.removed.expired || 0
        lifecycle.deduped += saved.removed.deduped || 0
        lifecycle.trimmed += saved.removed.trimmed || 0
        lifecycle.stagnant += saved.removed.stagnant || 0
      }
      if (saved && saved.aging) {
        lifecycle.aged += saved.aging.aged || 0
        lifecycle.archived += saved.aging.archived || 0
        lifecycle.revived += saved.aging.revived || 0
      }
      if (saved) {
        lifecycle.before += Number(saved.before) || 0
        lifecycle.after += Number(saved.after) || 0
      }
      if (saved && Number.isInteger(saved.cap)) cap = saved.cap
      if (kept.length > 0) kinds.push(kind)
      entries += kept.length
      if (overviewText) overviewCount += 1
    }
    const conflictCases = []
    if (this.conflictStore && Array.isArray(parsed.conflicts)) {
      for (const conflict of parsed.conflicts.slice(0, 10)) {
        if (!conflict || typeof conflict.subject !== 'string') continue
        const cardIds = Array.isArray(conflict.cards) ? conflict.cards.filter((id) => typeof id === 'string').slice(0, 6) : []
        if (cardIds.length < 2) continue
        const cards = cardIds
          .map((id) => this.store.getCard(id))
          .filter(Boolean)
          .map((card) => ({ id: card.id, body: card.body, type: card.type, status: card.status }))
        if (cards.length < 2) continue
        // v0.5.0（P159）：分类归属类争议在 add() 里被确定性过滤，返回 {skipped:'misuse'}；
        // 建案失败也不能中断整轮整理。
        let created = null
        try {
          created = await this.conflictStore.add({
            subject: clampText(conflict.subject, 120),
            cards,
            source: coldStart ? 'cold-start' : 'consolidate',
            reason: clampText(conflict.reason, 240),
          })
        } catch (err) {
          this.debug('conflict.create_failed', { subject: clampText(conflict.subject, 60), error: String(err && err.message ? err.message : err) })
          continue
        }
        if (!created || !created.id) {
          if (created && created.skipped) this.debug('conflict.misuse.skipped', { subject: clampText(conflict.subject, 60) })
          continue
        }
        conflictCases.push(created.id)
      }
    }
    // v0.5.0（P159）：maintenance 是"归类/维护建议"，不进冲突页；先记日志，后续整理 2.0 再消费。
    if (Array.isArray(parsed.maintenance) && parsed.maintenance.length > 0) {
      this.debug('l2.maintenance', { count: parsed.maintenance.length, subjects: parsed.maintenance.slice(0, 3).map((item) => clampText(item && item.subject, 30)) })
    }
    return { kinds, entries, overviews: overviewCount, conflicts: conflictCases.length, conflictCases, filtered, lifecycle, cap }
  }

  // v0.4.5（P109/D141）：把 L3 线索里沉淀下来的事实写进 L1（证据层），补上"暂存→长期"的出口。
  // 边界：①只写能指回原文的条目（没有 L0 指针不进 L1，L1 的底线）；②与已有卡高度相似时不重复造卡；
  // ③confidence 一律 hypothesized（观察得来的，不是用户显式确认的事实），等后续证据或用户核对再升级。
  async #applyL1(items, { sessions = [] } = {}) {
    const clueIndex = new Map()
    for (const session of sessions) {
      for (const clue of session.clues || []) {
        if (Number.isInteger(clue.seq)) {
          clueIndex.set(`${session.sessionId}#${clue.seq}`, { sessionId: session.sessionId, clue })
        }
      }
    }
    const created = []
    const linked = []
    const skipped = []
    for (const raw of Array.isArray(items) ? items.slice(0, 10) : []) {
      if (!raw || typeof raw.text !== 'string' || !raw.text.trim()) continue
      const type = L1_TYPES.has(raw.type) ? raw.type : 'fact'
      const domain = domainOfType(type)
      const body = clampText(raw.text, 240)
      const topicKeys = Array.isArray(raw.topic_keys) ? raw.topic_keys.slice(0, 8).map(String) : []
      const match = findMergeCandidate(this.store, { body, type, domain, topic_keys: topicKeys }, { threshold: AUTO_MERGE_THRESHOLD })
      if (match) {
        linked.push({ id: match.card.id, score: Number(match.score.toFixed(2)) })
        continue
      }
      const sources = []
      for (const pointer of Array.isArray(raw.evidence) ? raw.evidence : []) {
        const parsedPointer = /^L0:([^#]+)#(\d+)$/.exec(String(pointer))
        if (!parsedPointer) continue
        const sessionId = parsedPointer[1]
        const seq = Number(parsedPointer[2])
        const found = clueIndex.get(`${sessionId}#${seq}`)
        if (!found) continue
        sources.push({
          session_id: sessionId,
          event_seq: seq,
          quote: String(found.clue.text || '').slice(0, 200),
          occurred_at: found.clue.at || nowIso(),
        })
        if (sources.length >= 3) break
      }
      if (sources.length === 0) {
        skipped.push({ reason: 'no-l0-pointer' })
        continue
      }
      const card = await this.store.addCard({
        type,
        domain,
        status: 'active',
        confidence: 'hypothesized',
        importance_user: null,
        situation: ['AI 巩固（L3→L1）'],
        topic_keys: topicKeys,
        sources,
        body,
        origin: 'ai_observed',
      })
      created.push({ id: card.id, type })
    }
    return {
      created: created.length,
      linked: linked.length,
      skipped: skipped.length,
      ids: created.map((item) => item.id),
    }
  }

  // 本地筛候选对：同域、非 merged/archived、相似度 ≥ 0.82，避开已合并/已撤销链。
  #planMerges(cards, settings) {
    const usable = cards.filter((card) => card.status === 'active' || card.status === 'dormant')
    const pairs = []
    const seen = new Set()
    for (let i = 0; i < usable.length; i += 1) {
      for (let j = i + 1; j < usable.length; j += 1) {
        const a = usable[i]
        const b = usable[j]
        if (a.domain !== b.domain) continue
        if (a.merged_into || b.merged_into) continue
        const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`
        if (seen.has(key)) continue
        seen.add(key)
        const score = similarityOf(a, b).score
        if (score >= AUTO_MERGE_THRESHOLD) pairs.push({ a, b, score })
      }
    }
    pairs.sort((x, y) => y.score - x.score)
    return pairs.slice(0, Math.max(1, settings.mergeBatchSize))
  }

  async #applyMerges(judgements, batch, settings, { dryRun = false } = {}) {
    const byPair = new Map()
    for (const item of batch) {
      byPair.set(`${item.a.id}|${item.b.id}`, item)
      byPair.set(`${item.b.id}|${item.a.id}`, item)
    }
    let merged = 0
    let kept = 0
    let conflicts = 0
    const suggestions = []
    const undo = []
    for (const judgement of judgements.slice(0, batch.length)) {
      if (!judgement || typeof judgement.a !== 'string' || typeof judgement.b !== 'string') continue
      const pair = byPair.get(`${judgement.a}|${judgement.b}`) || byPair.get(`${judgement.b}|${judgement.a}`)
      if (!pair) continue
      const decision = judgement.decision
      if (decision === 'merge') {
        const autonomyDecision = decide('organize.merge', {
          autonomy: settings.memoryAutonomy,
          starred: pair.a.starred === true || pair.b.starred === true,
        })
        const wantsApply = autonomyDecision.decision === 'apply' && !dryRun
        if (!wantsApply) {
          // 语义合并未被自动应用时，至少把"建议"记进 run，避免在默认 balanced 档下静默消失。
          suggestions.push({
            a: pair.a.id,
            b: pair.b.id,
            decision: 'merge',
            applied: false,
            reason: clampText(judgement.reason, 80),
          })
          continue
        }
        try {
          await this.store.mergeCards({
            primaryId: pair.a.id,
            mergedIds: [pair.b.id],
            body: pair.a.body,
            reason: `organize merge: ${clampText(judgement.reason, 80)}`,
            by: 'ai',
            similarity: pair.score,
          })
          merged += 1
          undo.push({ primaryId: pair.a.id, mergedIds: [pair.b.id] })
        } catch {
          /* 单对失败不阻塞整轮 */
        }
      } else if (decision === 'conflict') {
        // v0.5.0（P159）：合并判断可能把"分类归属"误判成冲突；add() 内会确定性过滤，
        // 且这里必须兜住异常——否则一次写盘失败就中断整轮整理。
        if (this.conflictStore && !dryRun) {
          try {
            const created = await this.conflictStore.add({
              subject: clampText(`疑似冲突：${pair.a.body.slice(0, 20)} / ${pair.b.body.slice(0, 20)}`, 120),
              cards: [
                { id: pair.a.id, body: pair.a.body, type: pair.a.type, status: pair.a.status },
                { id: pair.b.id, body: pair.b.body, type: pair.b.type, status: pair.b.status },
              ],
              source: 'merge-judge',
              reason: clampText(judgement.reason, 240),
            })
            if (!created || created.skipped) this.debug('conflict.misuse.skipped', { source: 'merge-judge' })
            else conflicts += 1
          } catch (err) {
            this.debug('conflict.create_failed', { source: 'merge-judge', error: String(err && err.message ? err.message : err) })
          }
        } else {
          conflicts += 1
        }
      } else {
        kept += 1
      }
    }
    return { merged, kept, conflicts, suggestions: suggestions.slice(0, 20), undo }
  }

  // ---------- 撤销 ----------
  async undoRun(runId) {
    const record = await this.readRun(runId)
    if (!record) throw new Error(`没有这轮整理记录: ${runId}`)
    const undone = []
    const failed = []
    // 1) 合并：撤销综合卡（恢复原卡）。
    for (const action of record.actions || []) {
      if (action.action !== 'merge.judged' || !Array.isArray(action.undo)) continue
      for (const item of action.undo) {
        if (!item || typeof item.primaryId !== 'string') continue
        try {
          await this.store.undoMerge(item.primaryId)
          undone.push({ kind: 'merge', id: item.primaryId, mergedIds: item.mergedIds || [] })
        } catch (err) {
          failed.push({ kind: 'merge', id: item.primaryId, error: String(err && err.message ? err.message : err) })
        }
      }
    }
    // 2) 体检修正：把 from 写回（只回退仍在当前版本的字段）。
    for (const action of record.actions || []) {
      if (action.action !== 'tidy.repair' || !Array.isArray(action.fields)) continue
      const byCard = new Map()
      for (const change of action.fields) {
        if (!byCard.has(change.id)) byCard.set(change.id, {})
        byCard.get(change.id)[change.field] = change.from
      }
      for (const [id, patch] of byCard) {
        try {
          await this.store.updateCard(id, patch)
          undone.push({ id, fields: Object.keys(patch) })
        } catch (err) {
          failed.push({ id, error: String(err && err.message ? err.message : err) })
        }
      }
    }
    // 3) L2：回退到上一版本。
    for (const action of record.actions || []) {
      if (action.action !== 'l2.updated' || !Array.isArray(action.kinds)) continue
      for (const kind of action.kinds) {
        const versions = await this.l2.versions(kind)
        if (versions.length === 0) continue
        try {
          await this.l2.revert(kind, versions[0])
          undone.push({ kind, revertedTo: versions[0] })
        } catch (err) {
          failed.push({ kind, error: String(err && err.message ? err.message : err) })
        }
      }
    }
    const next = { ...record, undone_at: nowIso(), undone, failed }
    await this.writeRun(next)
    this.debug('organize.undo', { runId, undone: undone.length, failed: failed.length })
    return { ok: true, undone, failed }
  }
}
