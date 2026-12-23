// 七秒之外（dsh-beyond7s-memory-plugin）M1.1 入口（host 端）。
// 设计依据：01 §7.1（混合捕获）、§8.3（记忆状态契约）、§10（M1.1 范围）；02 D87-D94；15（复盘）。
//
// 本版（M1.1）相对 M1 的变化：
//   - 捕获：句读级祈使识别 + 边界收敛 + 类型/话题质量（lib/capture.js 重写）；
//   - 状态契约：四态 system 文案，全关完全隐藏（lib/status.js）；
//   - 标准回复模板：显式记录请求由通知消息驱动，模型只回一句话（lib/status.js noticeInstruction）；
//   - 注入账目：所有注入卡片都记 injected 事件（不再只记前 3）；
//   - 检索卫生：最低分过滤（lib/retrieve.js）；
//   - 面板幂等 + 手动建卡语义（lib/http.js）；
//   - 隐式观察：后台轻量模型抽取候选，写 candidates/（lib/observe.js）。

import path from 'node:path'
import { appendFile } from 'node:fs/promises'
import { MemoryStore } from './lib/store.js'
import { SettingsStore } from './lib/settings.js'
import { createMemoryHttp } from './lib/http.js'
import { startPanelServer } from './lib/panel-server.js'
import { parseRememberIntent, looksLikeRememberAttempt } from './lib/capture.js'
import { MEMORY_COMMAND, runMemoryCommand } from './lib/commands.js'
import { rankCandidates } from './lib/retrieve.js'
import { findMergeCandidate, pickMergedBody } from './lib/merge.js'
import { buildInjectionMessage, buildNoticeMessage, INJECTION_HEADER, isExpiredEvent, renderInjectionDetailed } from './lib/inject.js'
import { memoryState, renderSystemStatus, noticeInstruction, isHiddenState } from './lib/status.js'
import { stripTimeAnnotation } from './lib/topics.js'
import { pickRelationCards, renderRelationBlock } from './lib/relation.js'
import { buildObservePrompt, CandidateStore, clampMaxCandidates, createObserver, selectObservationEntries, splitUserQuote } from './lib/observe.js'
import { AUDITOR_SYSTEM, buildAuditPrompt, parseAuditOutput, isEmptyAudit, mergeAuditSuggestions, ReviewStore } from './lib/audit.js'
import { L3Store } from './lib/l3.js'
import { L2Store } from './lib/l2.js'
import { SelfStore, hasSections } from './lib/self.js'
import { UserDigestStore, DIGEST_SYSTEM, buildDigestPrompt, parseDigestOutput, digestKey, parseDeepReadRefs, buildDeepReadPrompt } from './lib/userDigests.js'
import {
  SELF_TASK_SYSTEM,
  buildDiaryPrompt,
  buildDreamPrompt,
  buildReviewPrompt,
  parseReviewOutput,
  stripAssistantText,
  hasSelfMaterial,
  isActiveNow,
  frequency,
  adaptParams,
  taskSummary,
} from './lib/selfTasks.js'
import { ConflictStore } from './lib/backlog.js'
import { Consolidator } from './lib/consolidate.js'
import { planRepairs } from './lib/tidy.js'
import { classifyExplicitCandidate } from './lib/candidateFilter.js'
import { messageText, nowIso, ensureDir, readText, atomicWrite, mergeUsage, normalizeCompletion, sumUsage, hasBackgroundRoute, routeFromSelection, requestFallbackRoute, sessionEventArgs, isSubagentSession } from './lib/util.js'
import { versionLine } from './lib/version.js'
import { UsageStore, buildUsageRow } from './lib/usage.js'
import { SessionFlags } from './lib/sessionFlags.js'
import { createSearchIndexManager } from './lib/indexManager.js'
import { isWriteAllowed } from './lib/writeGate.js'

export const name = 'dsh-memory'
export const inject = ['systemPrompt']

function defaultMemoryRoot() {
  const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
  return process.env.DSH_MEMORY_ROOT || path.join(home, 'memory')
}

function eventTimeIso(event) {
  if (typeof event.time === 'number') return new Date(event.time).toISOString()
  if (typeof event.time === 'string' && event.time) return event.time
  return nowIso()
}

function sessionIdOf(payload) {
  const session = payload && payload.agent && payload.agent.session ? payload.agent.session : null
  return (session && session.id) || (payload && payload.sessionId) || 'unknown'
}

function headerOf(payload) {
  const session = payload && payload.agent && payload.agent.session ? payload.agent.session : null
  return (session && session.header) || session || null
}

export function apply(ctx, config = {}) {
  const root = config.memoryRoot || defaultMemoryRoot()
  const store = new MemoryStore({ root })
  const settings = new SettingsStore({ root })
  const candidates = new CandidateStore({ root })
  const reviews = new ReviewStore({ root })
  // v0.4.0（D134）：L3 暂存层——只缓存未巩固线索，不是事实源。
  const l3 = new L3Store({ root })
  // v0.4.0（D135/D137）：L2 六份画像与冲突案件。
  const l2 = new L2Store({ root })
  const conflicts = new ConflictStore({ root })
  // v0.5.0（D156/D163）：自我区——AI 对自己的认识，独立于 L1/L2，用户只读+一键清空。
  const selfStore = new SelfStore({ root })
  // v0.5.5（D169）：用户消息只记指针；摘要卡在写日记/做梦前补，原文不落盘。
  const userDigests = new UserDigestStore({ root })
  // v0.5.8（D171）：插件后台调用的 token 账本；只记数字，不存提示词/正文。
  const usageStore = new UsageStore({ root })
  // v0.5.9（D174）：会话级记忆开关；只记关闭的会话，默认开。
  const sessionFlags = new SessionFlags({ root })
  const writeAllowed = (state, sessionId = null) => isWriteAllowed(state, sessionId, sessionFlags)
  // v0.5.15（D182）：可重建 SQLite 搜索索引；默认 sqlite，失败运行时回退 legacy。
  const searchIndex = createSearchIndexManager({ root, store, settings, log: (type, data) => debug(type, data) })
  if (typeof ctx.effect === 'function') {
    // 插件卸载/测试清理时关闭 SQLite 句柄，避免 Windows 上仍占用 search.sqlite 导致无法删除临时目录。
    ctx.effect(() => () => {
      try {
        searchIndex.close()
      } catch {
        /* 句柄已关闭时不覆盖卸载流程 */
      }
    })
  }
  let readyError = null
  const initAll = () => Promise.all([store.init(), settings.load(), candidates.init(), reviews.init(), l3.init(), l2.init(), conflicts.init(), selfStore.init(), userDigests.init(), usageStore.init(), sessionFlags.init()]).then(async () => {
    // 启动全量重建：索引是派生物，每次启动都从卡片重建，避免旧索引与真相漂移。
    await searchIndex.init()
    readyError = null
    store.readyError = null
    return undefined
  }).catch((err) => {
    readyError = String(err && err.stack ? err.stack : err)
    store.readyError = readyError
    ctx.logger?.warn?.(`[dsh-memory] 初始化失败: ${readyError}`)
    try { debug('init.failed', { error: readyError }) } catch { /* 日志失败不覆盖初始化错误 */ }
  })
  let ready = initAll()
  const retryInit = () => {
    if (!readyError) return ready
    ready = initAll()
    return ready
  }

  const debug = (event, extra = {}) => {
    const dir = path.join(root, 'logs')
    ensureDir(dir)
      .then(() => appendFile(path.join(dir, 'plugin.log'), JSON.stringify({ at: nowIso(), type: event, ...extra }) + '\n', 'utf8'))
      .catch((err) => {
        // P91（v0.3.10）：日志写入失败不吞错，至少进宿主日志，便于排查"日志缺行"。
        try {
          ctx.logger?.warn?.(`[dsh-memory] 日志写入失败: ${String(err && err.stack ? err.stack : err)}`)
        } catch {
          // 宿主日志不可用时放弃，避免调试代码本身抛错。
        }
      })
  }

  // ---- system 段：五态契约文案（全关/暂停返回空串 = 完全不出现，D89）+ 关系域常驻（M1.2 第二批） ----
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: 'dsh-memory-status',
      order: 300,
      text: () => {
        const state = settings.get()
        const status = renderSystemStatus(store.snapshot(), state)
        if (!status) return ''
        const relationBlock = renderRelationBlock(pickRelationCards(store, state))
        return relationBlock ? `${status}\n${relationBlock}` : status
      },
    })
    // v0.5.0（D163）：自我区摘要——独立预算，不占 500/300 注入预算；只读模式下才出现。
    ctx.systemPrompt.section({
      name: 'dsh-memory-self',
      order: 310,
      text: () => {
        const state = settings.get()
        if (state.selfAreaEnabled === false || state.selfInjectionEnabled === false) return ''
        const mode = memoryState(state)
        if (isHiddenState(mode) || mode === 'write-only') return ''
        const budget = Number.isInteger(state.selfInjectBudgetChars) ? state.selfInjectBudgetChars : 150
        if (budget <= 0) return ''
        const summary = selfStore.summary(budget)
        if (!summary) return ''
        return `[[MEMORY_SELF]]\n我对自己的理解（这是我的理解，可能不准确，可被对话反驳）：\n${summary}`
      },
    })
  }

  // ---- 面板 HTTP（webServer 可选，headless 无此服务） ----
  // complete 用于「合并后接受」thorough 档的融合命题（D123）；llm 未注入时调用会抛错、由 http 回退本地模板。
  // v0.4.0：consolidator 在 complete 定义之后创建，这里用惰性闭包引用（调用发生在 apply 返回之后）。
  let consolidator = null
  const http = createMemoryHttp({
    store,
    settings,
    candidateStore: candidates,
    audit: runAudit,
    reviewStore: reviews,
    l3,
    l2,
    conflictStore: conflicts,
    organize: (options = {}) => {
      if (!consolidator) throw new Error('整理引擎尚未就绪')
      return consolidator.run(options)
    },
    listRuns: () => (consolidator ? consolidator.listRuns() : []),
    undoRun: (runId) => {
      if (!consolidator) throw new Error('整理引擎尚未就绪')
      return consolidator.undoRun(runId)
    },
    complete: (args) => complete(args),
    // v0.5.8（D171）：面板「用量」tab 的 token 账本汇总。
    usageStore,
    // v0.5.9（D174）：会话级记忆开关。
    sessionFlags,
    // v0.5.15（D182）：搜索索引状态 / 重建 / 后端切换。
    searchIndex,
    // v0.5.0（D163）：自我区只读接口 + 一键清空。
    selfStore,
    // v0.5.0 阶段 5（D164）：手动触发日记/做梦/自我回顾。
    selfTask: (kind, trigger) => runSelfTask(kind, trigger || 'manual'),
    // v0.4.8.11（P151）：写操作进 plugin.log，便于复盘"点击有没有到服务端"。
    log: (type, data) => debug(type, data),
    // v0.6.5（P1-1）：初始化失败常驻可见，写入口拒绝，并允许面板重试。
    getReadyError: () => readyError,
    retryInit,
  })
  let panelUrl = ''
  let closePanel = null
  const webServerAtApply = typeof ctx.get === 'function' ? ctx.get('webServer', false) : null
  debug('apply.start', { hasWebServer: Boolean(webServerAtApply), version: versionLine() })
  // 声明要在 ctx.inject 回调之前（依赖可能同步就绪，避免 TDZ）。
  let llmRef = null
  let lastRoute = null


  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scope) => {
      const ws = scope.webServer
      if (!ws || typeof ws.register !== 'function') return
      try {
        scope.effect(() => ws.register({ kind: 'prefix', path: '/dsh-memory', handler: http.handler }))
        debug('route.registered')
      } catch (err) {
        debug('route.failed', { error: String(err) })
      }
      ready
        .then(() => startPanelServer({ handler: http.handler, preferredPort: Number(settings.get().panelPort) || 0 }))
        .then(async (panel) => {
          panelUrl = panel.url
          closePanel = panel.close
          debug('panel.started', { url: panel.url })
          if (settings.get().panelPort !== panel.port) {
            try {
              await settings.update({ panelPort: panel.port })
            } catch {
              /* 端口只用于下次复用 */
            }
          }
        })
        .catch((err) => debug('panel.failed', { error: String(err) }))
      scope.effect(() => () => {
        if (closePanel) closePanel()
      })
    })

    // ---- 控制命令 ----
    ctx.inject(['commands'], (scope) => {
      const commands = scope.commands
      if (!commands || typeof commands.register !== 'function') return
      scope.effect(() =>
        commands.register({
          ...MEMORY_COMMAND,
          handler: async (invocation) => {
            await ready
            const result = await runMemoryCommand(invocation && invocation.rawInput, {
              store,
              settings,
              getPanelUrl: () => panelUrl,
            })
            return { kind: 'success', text: result.text }
          },
        }),
      )
      debug('command.registered')
    })

    // ---- LLM 服务（隐式观察用；可选，取不到就只跳过观察） ----
    ctx.inject(['llm'], (scope) => {
      llmRef = scope.llm || null
      debug('llm.injected', { hasStream: Boolean(llmRef && typeof llmRef.stream === 'function') })
    })
  }

  // v0.4.8.5（P137/D148）：后台模型调用的默认预算。
  // DSH 的 llm.stream 只有共享的 maxTokens（推理+正文共用）和一个 reasoningEffort 档位，
  // 没有"思考 / 输出各 N token"的独立上限（见 02 D148）。默认给足 5000，避免推理把额度吃光。
  const DEFAULT_BACKGROUND_MAX_TOKENS = 5000
  const DEFAULT_REASONING_EFFORT = 'low'
  const effortCache = new Map() // provider/model → 支持的 effort id 列表

  // 先查模型支持哪些思考档位，再决定传不传；查不到或不支持就不传，交给模型默认。
  const pickReasoningEffort = async (provider, model, preferred) => {
    if (!preferred) return undefined
    if (!llmRef || typeof llmRef.resolveModelInfo !== 'function') return undefined
    const key = `${provider}/${model}`
    let ids = effortCache.get(key)
    if (ids === undefined) {
      try {
        const info = await llmRef.resolveModelInfo(provider, model)
        const efforts = info && info.reasoning && Array.isArray(info.reasoning.efforts) ? info.reasoning.efforts : []
        ids = efforts.map((item) => String((item && item.id) || '')).filter(Boolean)
        if (info && info.reasoning && info.reasoning.defaultEffort) ids.push(String(info.reasoning.defaultEffort))
        ids = [...new Set(ids)]
        debug('llm.efforts', { provider, model, efforts: ids, defaultEffort: (info && info.reasoning && info.reasoning.defaultEffort) || null })
      } catch (err) {
        ids = []
        debug('llm.efforts.failed', { provider, model, error: String(err && err.message ? err.message : err) })
      }
      effortCache.set(key, ids)
    }
    if (ids.includes(preferred)) return preferred
    const fallback = ['low', 'medium', 'high', 'max', 'minimal'].find((id) => ids.includes(id))
    if (!fallback) return undefined
    if (fallback !== preferred) debug('llm.effort.fallback', { provider, model, requested: preferred, used: fallback })
    return fallback
  }

  // 模型调用（观察器与自查共用）：llm.stream 取 text-delta；单测里用假 complete 注入。
  // v0.5.0（P140/D162）：同时采集 usage（DSH 在流末尾发 type:'usage' chunk），返回 { text, usage }。
  const complete = async ({ system, prompt, provider, model, maxTokens = DEFAULT_BACKGROUND_MAX_TOKENS, reasoningEffort = DEFAULT_REASONING_EFFORT, temperature = 0.2, signal = AbortSignal.timeout(45_000), usageKind = 'other', usageMeta = null }) => {
    if (!llmRef || typeof llmRef.stream !== 'function') throw new Error('llm 服务不可用')
    const effort = await pickReasoningEffort(provider, model, reasoningEffort)
    if (effort) debug('llm.effort.used', { provider, model, effort })
    const request = {
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : 0.2,
      maxTokens: Number(maxTokens) || DEFAULT_BACKGROUND_MAX_TOKENS,
      signal,
    }
    if (effort) request.reasoningEffort = effort
    let text = ''
    let usage = null
    let streamStarted = false
    let recorded = false
    const stats = { chunks: 0, types: {}, reasoningChars: 0 }
    // D171：一次真实调用记一条账；账本写失败只记调试日志，不影响任务本身。
    const recordUsage = async (ok, error = null) => {
      if (recorded) return
      recorded = true
      try {
        await usageStore.append(buildUsageRow({
          at: nowIso(),
          kind: usageKind,
          provider,
          model,
          usage,
          ok,
          runId: usageMeta && usageMeta.runId ? usageMeta.runId : null,
          sessionId: usageMeta && usageMeta.sessionId ? usageMeta.sessionId : null,
          error,
        }))
      } catch (err) {
        debug('usage.ledger.failed', { kind: usageKind, error: String(err && err.message ? err.message : err) })
      }
    }
    try {
      const chunks = llmRef.stream(request)
      streamStarted = true
      for await (const chunk of chunks) {
        stats.chunks += 1
        const type = chunk && chunk.type ? String(chunk.type) : 'unknown'
        stats.types[type] = (stats.types[type] || 0) + 1
        // usage chunk 的字段可能直接挂在 chunk，也可能在 chunk.usage 里。
        if (chunk && chunk.usage) usage = mergeUsage(usage, chunk.usage)
        else if (chunk && (typeof chunk.inputTokens === 'number' || typeof chunk.outputTokens === 'number' || typeof chunk.totalTokens === 'number')) usage = mergeUsage(usage, chunk)
        if (chunk && typeof chunk.text === 'string') {
          if (type === 'text-delta') text += chunk.text
          if (type === 'reasoning-delta' || type === 'reasoning') stats.reasoningChars += chunk.text.length
        }
      }
      if (!text.trim()) {
        // v0.4.7（P118c）：空响应要带诊断——区分"路由未就绪/请求被中断"与"推理耗尽额度"。
        const typeList = Object.entries(stats.types).map(([name, count]) => `${name}:${count}`).join(',') || 'none'
        const reasoning = stats.reasoningChars > 0 ? `，推理内容 ${stats.reasoningChars} 字符` : ''
        const err = new Error(`模型没有返回内容（chunks ${typeList}${reasoning}；可能是路由未就绪，或模型把输出额度花在推理上）`)
        err.empty = true
        err.stats = { ...stats, usage }
        throw err
      }
      if (usage) debug('llm.usage', { provider, model, usage })
      await recordUsage(true)
      return { text, usage }
    } catch (err) {
      if (err && err.stats && err.stats.usage) usage = err.stats.usage
      if (streamStarted || usage) await recordUsage(false, err && err.message ? err.message : err)
      throw err
    }
  }

  // ---- v0.5.5（D169）：用户消息摘要与按需深读 ----
  // 用户原文只在内存里过一遍；摘要卡落 self/user-digests/digests.jsonl，指针队列落 pending.jsonl。
  const digestReadFailures = new Map()

  function sessionQueryService() {
    try {
      return typeof ctx.get === 'function' ? ctx.get('sessionQuery', false) || null : null
    } catch {
      return null
    }
  }

  async function readUserOriginal(sessionId, seq) {
    const query = sessionQueryService()
    if (!query || typeof query.readEvent !== 'function') return null
    try {
      const window = await query.readEvent({ sessionId, seq }, AbortSignal.timeout(10_000))
      const target = window && window.target
      const text = messageText(target && target.data) || messageText(target)
      return text && text.trim() ? text.trim() : null
    } catch (err) {
      debug('self.digest.read_failed', { session: String(sessionId).slice(-8), seq, error: String(err && err.message ? err.message : err) })
      return null
    }
  }

  async function readDeepReadOriginals(refs, cards) {
    const out = []
    for (let i = 0; i < cards.length; i += 1) {
      const ref = `m${i + 1}`
      if (!refs.includes(ref)) continue
      const card = cards[i]
      const text = await readUserOriginal(card.session, card.seq)
      if (text) out.push({ ref, text })
      else debug('self.deepread.unreadable', { ref, seq: card.seq })
    }
    return out
  }

  // 写日记/做梦前补摘要：成功多少卡、失败多少条都只记日志，绝不阻断主任务。
  async function ensureUserDigests(state) {
    if (!writeAllowed(state)) return { cards: [], added: 0, failed: 0, usage: null }
    const limit = Math.max(1, Math.min(20, Number(state.selfDigestMaxMessages) || 20))
    const recentCards = await userDigests.recent({ limit })
    const pending = await userDigests.pending({ limit })
    if (!pending.length) return { cards: recentCards, added: 0, failed: 0, usage: null }
    const query = sessionQueryService()
    if (!query || typeof query.readEvent !== 'function') {
      debug('self.digest.skipped', { reason: 'no_session_query', pending: pending.length })
      return { cards: recentCards, added: 0, failed: pending.length, usage: null }
    }
    const messages = []
    const failedKeys = []
    let failed = 0
    for (const item of pending) {
      const key = digestKey(item.session, item.seq)
      const text = await readUserOriginal(item.session, item.seq)
      if (!text) {
        failed += 1
        const count = (digestReadFailures.get(key) || 0) + 1
        digestReadFailures.set(key, count)
        if (count >= 3) failedKeys.push(key)
        continue
      }
      digestReadFailures.delete(key)
      messages.push({ session: item.session, seq: item.seq, at: item.at, text })
    }
    if (failedKeys.length) {
      const dropped = await userDigests.dropPending(failedKeys)
      debug('self.digest.dropped', { dropped, keys: failedKeys.length })
    }
    if (!messages.length) return { cards: recentCards, added: 0, failed, usage: null }
    const built = buildDigestPrompt(messages, { maxChars: 12_000, perMessageChars: 1_500 })
    if (!built.used.length) return { cards: recentCards, added: 0, failed, usage: null }
    try {
      const result = await complete({
        system: DIGEST_SYSTEM,
        prompt: built.prompt,
        provider: lastRoute.provider,
        model: lastRoute.model,
        maxTokens: Math.max(100, Math.min(2000, Number(state.selfDigestMaxTokens) || 400)),
        reasoningEffort: 'off',
        signal: AbortSignal.timeout(120_000),
        usageKind: 'self.digest',
      })
      const { text, usage } = normalizeCompletion(result)
      if (!writeAllowed(settings.get())) return { cards: recentCards, added: 0, failed, usage }
      const parsed = parseDigestOutput(text, built.used)
      if (!parsed.records.length) {
        debug('self.digest.failed', { reason: 'no_valid_records', invalid: parsed.invalid, raw: parsed.rawCount, chars: String(text || '').length })
        return { cards: recentCards, added: 0, failed, usage }
      }
      const done = await userDigests.complete(parsed.records)
      for (const record of parsed.records) digestReadFailures.delete(digestKey(record.session, record.seq))
      const cards = await userDigests.recent({ limit })
      debug('self.digest', {
        pending: pending.length,
        used: built.used.length,
        added: done.added,
        failed,
        invalid: parsed.invalid,
        remaining: done.pending,
        usage,
      })
      return { cards, added: done.added, failed, usage }
    } catch (err) {
      debug('self.digest.failed', { error: String(err && err.message ? err.message : err), used: built.used.length })
      return { cards: recentCards, added: 0, failed, usage: null }
    }
  }

  // v0.4.0（D134/D135）：整理流水线——确定性体检 → L3 线索 → L2 归纳 → 合并判断 → 水位。
  consolidator = new Consolidator({
    store,
    settings,
    l3,
    l2,
    conflictStore: conflicts,
    complete: (args) => complete(args),
    // v0.4.0 修复：L2/自查调用必须带上当前会话的 provider/model，否则 llm.stream 会返回空流。
    getRoute: () => (lastRoute && lastRoute.provider && lastRoute.model ? { provider: lastRoute.provider, model: lastRoute.model } : null),
    debug,
    reviewStore: reviews,
  })

  // ---- v0.4.0 整理调度（D122/D134）----
  // 触发矩阵：启动扫描（每次 DSH 启动一次）+ 每日谷时窗口 + 空闲检测 + 手动。
  // 开发期 organizeAutoEnabled 默认 false：只手动；正式发布再默认开（D137）。
  let idleSince = Date.now()
  const organizeState = { running: false, lastRunDay: '' }
  const localDay = () => {
    const now = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  }
  const inOrganizeWindow = (state) => {
    const start = String(state.organizeWindowStart || '03:00')
    const end = String(state.organizeWindowEnd || '06:00')
    const now = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    const current = `${pad(now.getHours())}:${pad(now.getMinutes())}`
    return start <= end ? current >= start && current < end : current >= start || current < end
  }
  const hasOrganizableContent = async () => {
    try {
      const sessions = await l3.listSessions()
      for (const item of sessions) if (l3.pendingClues(item).length > 0) return true
    } catch {
      /* L3 读取失败时继续看体检项 */
    }
    try {
      return planRepairs(store.listCards()).changes.length > 0
    } catch {
      return false
    }
  }
  const maybeOrganize = async (trigger) => {
    if (organizeState.running) return false
    const state = settings.get()
    if (!state.organizeAutoEnabled || !writeAllowed(state)) return false
    if (!(await hasOrganizableContent())) return false
    organizeState.running = true
    try {
      await consolidator.run({ trigger })
      organizeState.lastRunDay = localDay()
      return true
    } catch (err) {
      debug('organize.error', { trigger, error: String(err && err.message ? err.message : err) })
      return false
    } finally {
      organizeState.running = false
    }
  }
  // ---- 自我区任务（v0.5.0 阶段 5；docs/47 §三/§四/§六） ----
  let selfTaskRunning = false
  async function runSelfTask(kind, trigger = 'manual') {
    const state = settings.get()
    if (state.enabled === false) return { ok: false, kind, error: '记忆总开关已关闭' }
    if (state.selfAreaEnabled === false) return { ok: false, kind, error: '自我区已关闭' }
    if (state.writeEnabled === false) return { ok: false, kind, error: '记忆写入已关闭' }
    if (selfTaskRunning) return { ok: false, kind, error: '自我任务正在运行，请稍后再试' }
    const key = ['diary', 'dream', 'review'].includes(kind) ? kind : 'diary'
    // v0.5.1（P161）：自我任务也要像整理记忆一样带 provider/model。
    // v0.5.0 漏传导致 llm.stream 拿到 provider=undefined，任务全部失败（E2/F1 验收失败）。
    if (!hasBackgroundRoute(lastRoute)) {
      return { ok: false, kind, error: '还没有可用的模型路由，先和助手聊一轮再试。' }
    }
    selfTaskRunning = true
    try {
      const selfState = selfStore.read()
      const params = adaptParams(key, selfState.task_state, state)
      const samples = await selfStore.recentSamples({ limit: params.sampleLimit })
      // v0.5.4（P168）：没有样本也没有旧条目时不调用模型——否则模型只能对着空白"空想"。
      // 不写 journal、不推进 last_*_at，等有原料后下一次/手动再试。
      if (!hasSelfMaterial(samples, selfState.entries) && !hasSections(selfState.sections)) {
        debug('self.task.skipped', { kind: key, trigger, reason: 'no_material', samples: samples.length })
        return {
          ok: true,
          kind: key,
          skipped: 'no_material',
          message: '还没有可回顾的材料（需要先积累一些对话样本或自我条目），这次没有生成。',
        }
      }
      const summary = selfStore.summary(Number(state.selfInjectBudgetChars) || 150)
      // v0.5.5（D169）：日记/做梦前补用户消息摘要卡；自我回顾不接用户消息。
      let digestInfo = { cards: [], added: 0, failed: 0, usage: null }
      if (key === 'diary' || key === 'dream') {
        try {
          digestInfo = await ensureUserDigests(state)
        } catch (err) {
          debug('self.digest.failed', { error: String(err && err.message ? err.message : err) })
        }
      }
      let prompt
      if (key === 'diary') prompt = buildDiaryPrompt({ samples, selfSummary: summary, userDigests: digestInfo.cards, personality: state.selfPersonality })
      else if (key === 'dream') prompt = buildDreamPrompt({ samples, selfSummary: summary, userDigests: digestInfo.cards, personality: state.selfPersonality })
      else prompt = buildReviewPrompt({ samples, entries: selfState.entries, sections: selfState.sections, personality: state.selfPersonality })
      const result = await complete({
        system: SELF_TASK_SYSTEM,
        prompt,
        provider: lastRoute.provider,
        model: lastRoute.model,
        maxTokens: params.maxTokens,
        reasoningEffort: 'off', // 自我写作不需要深推理；避免推理吃光额度（P137 教训）
        // v0.5.11（O4）：做梦需要发散联想；日记/回顾仍用低温，避免事实漂移。
        temperature: key === 'dream' ? 1.0 : 0.2,
        signal: AbortSignal.timeout(params.timeoutMs),
        usageKind: `self.${key}`,
      })
      const { text, usage: firstUsage } = normalizeCompletion(result)
      if (!writeAllowed(settings.get())) {
        return {
          ok: false,
          kind: key,
          error: settings.get().enabled === false ? '记忆总开关已关闭' : '记忆写入已关闭',
        }
      }
      let usage = firstUsage
      const body = String(text || '').trim()
      if (!body) {
        await selfStore.markTask(key, { ok: false, truncated: true, adapted: true })
        return { ok: false, kind: key, error: '模型这次没有返回内容（已记截断，下次自动降量）' }
      }
      if (key === 'review') {
        let parsed = parseReviewOutput(body)
        if (!parsed.ok && parsed.reason !== 'empty') {
          // v0.5.3（P164/D167）：格式错误不是截断——重试一次且不降额度，避免"越失败额度越低"的死循环。
          debug('self.task.parse_retry', { kind: key, reason: parsed.reason, head: parsed.head, chars: body.length })
          const retryPrompt = parsed.reason === 'incomplete-sections'
            ? `${prompt}\n\n上一次输出缺少段落（${(parsed.missing || []).join('、')}）。四段都必须有非空内容，缺哪段补哪段，不要只输出 note 或旧条目格式。`
            : `${prompt}\n\n上一次输出无法解析（不是合法 JSON）。请严格只输出一个 JSON 对象，不要 Markdown 代码块、不要解释文字。`
          try {
            const retry = await complete({
              system: SELF_TASK_SYSTEM,
              prompt: retryPrompt,
              provider: lastRoute.provider,
              model: lastRoute.model,
              maxTokens: params.maxTokens,
              reasoningEffort: 'off',
              signal: AbortSignal.timeout(params.timeoutMs),
              usageKind: 'self.review',
            })
            const retryResult = normalizeCompletion(retry)
            const retryBody = String(retryResult.text || '').trim()
            debug('self.task', { kind: key, trigger, chars: retryBody.length, usage: retryResult.usage, retry: true })
            if (retryResult.usage) usage = retryResult.usage
            if (retryBody) parsed = parseReviewOutput(retryBody)
          } catch (err) {
            debug('self.task.retry_failed', { kind: key, error: String(err && err.message ? err.message : err) })
          }
        }
        if (!parsed.ok) {
          // 不降量、不推进 last_review_at；下一次 tick 仍会按频率重试。
          await selfStore.markTask(key, { ok: false, truncated: false, adapted: false })
          debug('self.task.parse_failed', { kind: key, reason: parsed.reason || 'invalid', head: parsed.head || '' })
          return { ok: false, kind: key, error: parsed.reason === 'incomplete-sections' ? '自我回顾四段不完整（已记录，不降量，可稍后重试）' : '自我回顾输出格式不对（已记录，不降量，可稍后重试）' }
        }
        if (!writeAllowed(settings.get())) {
          return { ok: false, kind: key, error: settings.get().enabled === false ? '记忆总开关已关闭' : '记忆写入已关闭' }
        }
        let archived = 0
        if (parsed.sections) {
          const written = await selfStore.writeSections(parsed.sections, { by: 'ai', reason: 'self-review', review: true })
          archived = written.archived
        } else if (parsed.entries.length > 0) {
          // 兼容旧格式（v0.6.0 前）：没有 sections 时仍按条目落盘，不丢素材。
          await selfStore.writeEntries(parsed.entries, { by: 'ai', reason: 'self-review' })
        }
        await selfStore.appendObservation({ kind: 'review', note: parsed.note, usage, archived })
        await selfStore.markTask(key, { ok: true })
        debug('self.review', { sections: Boolean(parsed.sections), entries: parsed.entries.length, archived, chars: parsed.sections ? Object.values(parsed.sections).join('').length : 0 })
        return { ok: true, kind: key, sections: Boolean(parsed.sections), entries: parsed.entries.length, archived, note: parsed.note }
      }
      // v0.5.5（D169）：草稿第一行点名「深读：m3,m7」时，最多取 5 条原文重写一次。
      // 原文只在内存里；读不到就退回摘要版，不阻断日记/做梦。
      let finalBody = body
      let deepRead = 0
      const requested = parseDeepReadRefs(body, { max: Math.max(1, Math.min(5, Number(state.selfDeepReadMax) || 5)) })
      if (requested.refs.length) {
        finalBody = requested.body || body
        if (requested.overflow) {
          debug('self.deepread.truncated', { kind: key, requested: requested.requested, used: requested.refs.length })
        }
        const originals = await readDeepReadOriginals(requested.refs, digestInfo.cards)
        if (originals.length) {
          try {
            const deep = await complete({
              system: SELF_TASK_SYSTEM,
              prompt: buildDeepReadPrompt({ kind: key, draft: finalBody, originals }),
              provider: lastRoute.provider,
              model: lastRoute.model,
              maxTokens: params.maxTokens,
              reasoningEffort: 'off',
              signal: AbortSignal.timeout(params.timeoutMs),
              usageKind: 'self.deepread',
            })
            const deepResult = normalizeCompletion(deep)
            const deepText = String(deepResult.text || '').trim()
            if (deepResult.usage) usage = mergeUsage(usage, deepResult.usage) || usage
            if (deepText) {
              finalBody = parseDeepReadRefs(deepText, { max: 0 }).body || deepText
              deepRead = originals.length
              debug('self.deepread', { kind: key, refs: originals.map((item) => item.ref), usage: deepResult.usage })
            }
          } catch (err) {
            debug('self.deepread.failed', { kind: key, error: String(err && err.message ? err.message : err) })
          }
        } else {
          debug('self.deepread.skipped', { kind: key, reason: 'no_originals', refs: requested.refs })
        }
      }
      if (!finalBody.trim()) finalBody = requested.body || body
      if (!writeAllowed(settings.get())) {
        return { ok: false, kind: key, error: settings.get().enabled === false ? '记忆总开关已关闭' : '记忆写入已关闭' }
      }
      debug('self.task', { kind: key, trigger, chars: finalBody.length, usage, digest: digestInfo.added, deepRead })
      await selfStore.addJournal(key, finalBody)
      await selfStore.appendObservation({ kind: key, chars: finalBody.length, usage, deepRead })
      await selfStore.markTask(key, { ok: true })
      return { ok: true, kind: key, chars: finalBody.length, deepRead, digested: digestInfo.added }
    } catch (err) {
      const message = String(err && err.message ? err.message : err)
      const truncated = err && (err.name === 'AbortError' || err.name === 'TimeoutError' || /timeout|aborted/i.test(message))
      try { await selfStore.markTask(key, { ok: false, truncated, adapted: truncated }) } catch { /* 状态写入失败不覆盖主错误 */ }
      debug('self.task.failed', { kind: key, trigger, truncated, error: message })
      return { ok: false, kind: key, error: message }
    } finally {
      selfTaskRunning = false
    }
  }

  // 启动扫描：补跑上个进程没整理完的 L3 线索 / 体检项，不阻塞启动。
  ready
    .then(async () => {
      // v0.4.5（P108/D141）：启动时清理过期 L3 会话。L3 只是线索缓存（原文在 L0，可重建），
      // 长期不被巩固的会话不应无限留在暂存区；清理失败不阻塞启动。
      const initial = settings.get()
      if (!writeAllowed(initial)) {
        // 用户明确关闭总开关/写入时，启动清理也不能删文件或写游标。
        debug('startup.prune.skipped', {
          reason: initial.enabled === false ? 'enabled-disabled' : 'write-disabled',
        })
      } else {
        try {
          const maxAge = Number(initial.l3MaxAgeDays)
          const pruned = await l3.prune({ maxAgeDays: Number.isFinite(maxAge) && maxAge > 0 ? maxAge : 60 })
          if (pruned.removed > 0) debug('l3.pruned', pruned)
        } catch (err) {
          debug('l3.prune.failed', { error: String(err && err.message ? err.message : err) })
        }
        // v0.5.0 阶段 5（D164）：助手样本只保留最近 6 个会话 / 14 天，避免自我区样本无限增长。
        try {
          if (initial.selfAreaEnabled !== false) {
            const result = await selfStore.pruneSamples({ maxAgeDays: 14, keepSessions: 6 })
            if (result.removed > 0) debug('self.samples.pruned', result)
          }
        } catch (err) {
          debug('self.samples.prune.failed', { error: String(err && err.message ? err.message : err) })
        }
      }
      const state = settings.get()
      if (!state.organizeAutoEnabled || !writeAllowed(state)) {
        // v0.4.6（P112）：自动整理关闭时启动扫描不执行，记一条 skipped，避免"没有日志"被当成"没有运行"。
        debug('organize.startupScan.skipped', {
          reason: !state.organizeAutoEnabled
            ? 'auto-disabled'
            : state.enabled === false ? 'enabled-disabled' : 'write-disabled',
        })
        return
      }
      if (await hasOrganizableContent()) {
        debug('organize.startupScan')
        await maybeOrganize('startup')
      }
    })
    .catch((err) => debug('organize.startupScan.failed', { error: String(err && err.message ? err.message : err) }))
  const organizeTimer = setInterval(async () => {
    try {
      const state = settings.get()
      if (!state.organizeAutoEnabled || !writeAllowed(state)) return
      if (!inOrganizeWindow(state)) return
      if (organizeState.lastRunDay === localDay()) return
      const idleMs = Math.max(0, Number(state.organizeIdleMinutes) || 0) * 60_000
      if (Date.now() - idleSince < idleMs) return
      const runs = await consolidator.listRuns(5)
      const last = Array.isArray(runs) ? runs.find((run) => run && run.started_at) : null
      const minDays = Number(state.organizeMinDaysBetween) || 0
      if (last && minDays > 0) {
        const lastTime = Date.parse(last.started_at)
        if (Number.isFinite(lastTime) && Date.now() - lastTime < minDays * 86_400_000) return
      }
      await maybeOrganize('daily')
    } catch (err) {
      debug('organize.tick.failed', { error: String(err && err.message ? err.message : err) })
    }
  }, 5 * 60_000)
  if (organizeTimer && typeof organizeTimer.unref === 'function') organizeTimer.unref()
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => clearInterval(organizeTimer))
  }
  // v0.5.0 阶段 5（D164）：自我区任务 tick——只在活动时段内、按频率区间自行决定是否写日记/做梦/回顾。
  const selfTimer = setInterval(async () => {
    try {
      const state = settings.get()
      if (state.selfAreaEnabled === false || !writeAllowed(state)) return
      if (!isActiveNow(state).active) return
      const selfState = selfStore.read()
      for (const kind of ['diary', 'dream', 'review']) {
        if (frequency(kind, state, selfState).due) {
          await runSelfTask(kind, 'tick')
          break
        }
      }
    } catch (err) {
      debug('self.tick.failed', { error: String(err && err.message ? err.message : err) })
    }
  }, 5 * 60_000)
  if (selfTimer && typeof selfTimer.unref === 'function') selfTimer.unref()
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => clearInterval(selfTimer))
  }

  // 模型自查（v0.3.3 第 3/6 项；v0.3.4 起候选也参与）：
  // 读活跃卡 + 未转正候选 → 分批低成本模型调用 → 生成待确认的整理建议（不自动应用）。
  // v0.4.8.8（P142/P143/D151）：卡片/候选按 auditBatchSize 切块、块号配对调用；单批超时 auditTimeoutSeconds 可调；
  // 结果用 mergeAuditSuggestions 合并去重；部分批次失败不阻塞，全部失败才报错。
  async function runAudit() {
    const active = store.listCards({ status: 'active' }).filter((card) => card.domain === 'user').slice(0, 80)
    const pending = (await candidates.list()).filter((cand) => cand.status === 'hypothesized').slice(0, 40)
    if (active.length + pending.length < 2) return { ok: true, skipped: true, message: '记忆与候选不足 2 条，暂时不需要自查。' }
    if (!hasBackgroundRoute(lastRoute)) {
      throw new Error('还没有可用的模型路由，先和助手聊一轮再试。')
    }
    const cfg = settings.get()
    // v0.4.8.6（P139）：整理记忆默认关掉思考——结构化比对不需要深想；
    // 之前 24 卡 + 40 候选在 low 档仍推理 8000+ 字符，把预算吃光且没有正文。
    const auditThinking = cfg.auditThinking === true
    // v0.4.8.7（P141/D150）：输出额度可在面板「调度与预算…」里调；思考与正文共用（DSH 只有一个 maxTokens）。
    const auditMaxTokens = cfg.auditMaxTokens
    // v0.4.8.8（P143/D151）：单批超时可在面板调；45 秒时开思考常被掐断（推理还没写完）。
    const timeoutSeconds = Number(cfg.auditTimeoutSeconds) > 0 ? Number(cfg.auditTimeoutSeconds) : 45
    const batchSize = Number(cfg.auditBatchSize) > 0 ? Number(cfg.auditBatchSize) : 12
    const sliceBatches = (list) => {
      const batches = []
      for (let i = 0; i < list.length; i += batchSize) batches.push(list.slice(i, i + batchSize))
      return batches
    }
    const cardBatches = sliceBatches(active)
    const candidateBatches = sliceBatches(pending)
    // 上限 10 批：防止调小 auditBatchSize 后把一次点击变成几十次模型调用。
    const batchCount = Math.min(10, Math.max(cardBatches.length, candidateBatches.length))
    const results = []
    let failedBatches = 0
    let lastEmpty = null
    // v0.5.0（P140/D162）：记录各批实际 token 用量（含推理），写进 review 与日志。
    const usageTotals = {}
    for (let index = 0; index < batchCount; index += 1) {
      const cardsPart = cardBatches[index] || []
      const candidatesPart = candidateBatches[index] || []
      if (cardsPart.length + candidatesPart.length === 0) continue
      try {
        const result = await complete({
          system: AUDITOR_SYSTEM,
          prompt: buildAuditPrompt(cardsPart, candidatesPart),
          provider: lastRoute.provider,
          model: lastRoute.model,
          reasoningEffort: auditThinking ? DEFAULT_REASONING_EFFORT : 'off',
          maxTokens: auditMaxTokens,
          signal: AbortSignal.timeout(timeoutSeconds * 1000),
          usageKind: 'audit',
        })
        const { text, usage } = normalizeCompletion(result)
        sumUsage(usageTotals, usage)
        results.push(parseAuditOutput(text, {
          cardIds: cardsPart.map((card) => card.id),
          candidateIds: candidatesPart.map((cand) => cand.id),
        }))
      } catch (err) {
        // v0.4.8.8（P142）：单批失败不阻塞其他批次；全部失败才抛错。
        if (err && err.empty) {
          failedBatches += 1
          lastEmpty = err
          debug('audit.batch.empty', {
            batch: index + 1,
            cards: cardsPart.length,
            candidates: candidatesPart.length,
            reasoningChars: (err.stats && err.stats.reasoningChars) || 0,
            timeoutSeconds,
          })
          continue
        }
        if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
          failedBatches += 1
          debug('audit.batch.timeout', { batch: index + 1, timeoutSeconds })
          continue
        }
        throw err
      }
    }
    if (!results.length) {
      const reasoning = lastEmpty && lastEmpty.stats && lastEmpty.stats.reasoningChars ? `（本次推理 ${lastEmpty.stats.reasoningChars} 字符）` : ''
      debug('audit.empty', {
        cards: active.length,
        candidates: pending.length,
        batches: batchCount,
        failedBatches,
        reasoningChars: (lastEmpty && lastEmpty.stats && lastEmpty.stats.reasoningChars) || 0,
      })
      const wrapped = new Error(`所有批次都没有给出结论${reasoning}：当前单批超时 ${timeoutSeconds} 秒、输出额度 ${auditMaxTokens} tokens。可以关掉「整理记忆时允许模型思考」、调小分批条数，或调大单批超时后再试。`)
      wrapped.empty = true
      wrapped.stats = lastEmpty && lastEmpty.stats
      throw wrapped
    }
    const suggestions = mergeAuditSuggestions(results)
    if (isEmptyAudit(suggestions)) {
      // 诊断（v0.3.6 P60 排查）：区分"模型确实没建议"与"输出被截断/格式坏"。
      debug('audit.empty', {
        cards: active.length,
        candidates: pending.length,
        batches: batchCount,
        failedBatches,
      })
      return {
        ok: true,
        empty: true,
        message: '没有发现可整理的内容。',
        usage: Object.keys(usageTotals).length ? usageTotals : null,
      }
    }
    const review = await reviews.add({
      provider: lastRoute.provider,
      model: lastRoute.model,
      cards: active.map((card) => ({ id: card.id, body: card.body, type: card.type })),
      candidates: pending.map((cand) => ({ id: cand.id, claim: cand.claim, claim_kind: cand.claim_kind })),
      suggestions,
      usage: Object.keys(usageTotals).length ? usageTotals : null,
    })
    debug('audit.created', {
      review: review.id,
      batches: batchCount,
      failedBatches,
      merges: suggestions.merges.length,
      candidateMerges: suggestions.candidate_merges.length,
      conflicts: suggestions.conflicts.length,
      suspects: suggestions.suspects.length,
      usage: Object.keys(usageTotals).length ? usageTotals : null,
    })
    return {
      ok: true,
      review,
      batches: { total: batchCount, failed: failedBatches },
      usage: Object.keys(usageTotals).length ? usageTotals : null,
    }
  }

  // 观察器：模型调用走 llm.stream；单测里通过 createObserver 注入假 complete，不碰网络。
  const observer = createObserver({
    candidateStore: candidates,
    cardStore: store,
    log: debug,
    complete: (args) => complete({ ...args, usageKind: 'observe' }),
    canWrite: (sessionId) => writeAllowed(settings.get(), sessionId),
  })

  // 记录当前模型路由（观察器复用），并原样放行 waterfall。
  // v0.5.4（P163）：只做兜底——pre-step 已拿到官方声明的 modelSelection 时不再覆盖。
  ctx.on('agent/request', async (payload, next) => {
    const callConfig = await next()
    try {
      const route = requestFallbackRoute(lastRoute, callConfig)
      if (route !== lastRoute) lastRoute = route
    } catch {
      /* 路由记录失败不影响请求 */
    }
    return callConfig
  })

  // 会话级状态：已处理消息 id（防重复捕获）、已发通知 id（防重复）、观察状态（v0.3.4 P44）。
  const processed = new Map()
  const noticed = new Map()

  // ---- 观察调度（v0.3.4 P44）----
  // 触发口径：按真实用户消息条数（observeEveryUserMessages，默认 4），不再按 turn 数；
  // 每个会话记 lastObservedSeq 游标，只观察游标之后的未观察内容；会话结束补跑一次收尾观察（可关）。
  const observeStates = new Map()
  const cursorDir = path.join(root, 'staging')
  const cursorFile = (sessionId) =>
    path.join(cursorDir, `observe-${String(sessionId).replace(/[^a-zA-Z0-9_-]/g, '_')}.json`)

  // 游标文件除了已观察到的 seq，还记未观察的用户消息条数 pending_user：
  // DSH 重启/headless 每次运行都是新进程，内存里的计数会丢，靠它把"攒了 3 条还没到 4 条"续上。
  async function loadCursor(sessionId) {
    const text = await readText(cursorFile(sessionId), '')
    if (!text) return { lastObservedSeq: 0, pendingUser: 0 }
    try {
      const parsed = JSON.parse(text)
      return {
        lastObservedSeq: Number(parsed && parsed.last_observed_seq) || 0,
        pendingUser: Math.max(0, Number(parsed && parsed.pending_user) || 0),
      }
    } catch {
      return { lastObservedSeq: 0, pendingUser: 0 }
    }
  }

  async function saveCursor(sessionId, lastObservedSeq, pendingUser = 0) {
    if (!writeAllowed(settings.get(), sessionId)) return
    await ensureDir(cursorDir)
    await atomicWrite(
      cursorFile(sessionId),
      JSON.stringify(
        { session_id: sessionId, last_observed_seq: lastObservedSeq, pending_user: pendingUser, updated_at: nowIso() },
        null,
        2,
      ) + '\n',
    )
  }

  function observeStateOf(sessionId) {
    let record = observeStates.get(sessionId)
    if (!record) {
      record = {
        lines: [],
        userSeqs: [],
        pendingUser: 0,
        turns: 0,
        lastObservedSeq: 0,
        observing: false,
        // P54/D115：本进程内已被显式捕获的消息 seq——观察窗口排除它们，避免同一句又落候选。
        capturedEventSeqs: new Set(),
        ready: Promise.resolve(),
      }
      record.ready = loadCursor(sessionId)
        .then((cursor) => {
          record.lastObservedSeq = Math.max(record.lastObservedSeq, cursor.lastObservedSeq)
          record.pendingUser += cursor.pendingUser
        })
        .catch(() => {})
      observeStates.set(sessionId, record)
      if (observeStates.size > 50) observeStates.delete(observeStates.keys().next().value)
    }
    return record
  }

  // P88（v0.3.10）：observeMaxInputChars 此前只在设置里定义、从未被读取。
  // 从最近的消息往回累计字符，超预算就丢弃更早的行；至少保留一条，避免把输入砍空。
  function limitObservationLines(lines, maxChars) {
    const limit = Math.max(0, Number(maxChars) || 0)
    if (!limit || !Array.isArray(lines) || lines.length === 0) return lines
    const kept = []
    let used = 0
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const text = String(lines[index] || '')
      if (used + text.length > limit) break
      kept.unshift(text)
      used += text.length + 1
    }
    return kept.length > 0 ? kept : [String(lines[lines.length - 1]).slice(0, limit)]
  }

  // v0.5.0（P157）：结构化条目的字数裁剪——保留 seq/evidenceText，供 quote→event_seq 映射与校验。
  function limitObservationEntries(entries, maxChars) {
    const limit = Math.max(0, Number(maxChars) || 0)
    if (!limit || !Array.isArray(entries) || entries.length === 0) return entries
    const kept = []
    let used = 0
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]
      const text = String((entry && entry.text) || '')
      if (used + text.length > limit) break
      kept.unshift(entry)
      used += text.length + 1
    }
    return kept.length > 0 ? kept : [entries[entries.length - 1]]
  }

  async function runObservation(sessionId, { reason = 'count', final = false } = {}) {
    const state = settings.get()
    if (!writeAllowed(state, sessionId) || state.observeEnabled === false) return false
   const record = observeStates.get(sessionId)
    if (!record || record.observing || record.pendingUser < 1) return false
    if (final) {
      if (state.observeOnSessionEnd === false) return false
      const minTurns = Math.max(1, Number(state.observeMinTurns) || 1)
      if (record.turns < minTurns) return false
    } else {
      const every = Math.max(1, Number(state.observeEveryUserMessages) || 4)
      if (record.pendingUser < every) return false
    }
    if (!lastRoute || !lastRoute.provider || !lastRoute.model) return false
    const selected = selectObservationEntries(record.lines, {
      minSeq: record.lastObservedSeq,
      skipSeqs: record.capturedEventSeqs,
    })
    const entries = limitObservationEntries(selected, state.observeMaxInputChars)
    if (!entries.some((entry) => entry.text.startsWith('用户：'))) {
      // 窗口里没有用户原话（例如这条已被显式捕获，或只有助手语境）→ 不调模型。
      // 但未观察计数要落盘：否则跨进程（headless/重启）会丢掉"已经攒了几条"。
      debug('observe.skipped', { reason: 'no-user-line', session: String(sessionId).slice(-8), pending: record.pendingUser })
      await saveCursor(sessionId, record.lastObservedSeq, record.pendingUser).catch(() => {})
      return false
    }
    if (buildObservePrompt(entries) === '') return false
    record.observing = true
    const lastSeq = record.userSeqs.length > 0 ? record.userSeqs[record.userSeqs.length - 1] : record.lastObservedSeq
    debug('observe.trigger', { reason, session: String(sessionId).slice(-8), pending: record.pendingUser, lines: entries.length })
    try {
      const result = await observer.observe({
        sessionId,
        lines: entries,
        provider: lastRoute.provider,
        model: lastRoute.model,
        maxCandidates: clampMaxCandidates(state.observeMaxCandidates),
      })
      if (!writeAllowed(settings.get(), sessionId)) {
        debug('observe.aborted', { reason: 'write-disabled', session: String(sessionId).slice(-8) })
        return false
      }
      if (result === null) {
        // 观察没有完成（调用失败/被中断）：保留游标和未观察计数，等下次触发再试。
        debug('observe.not-completed', { reason, pending: record.pendingUser })
        await saveCursor(sessionId, record.lastObservedSeq, record.pendingUser).catch(() => {})
        return false
      }
      record.lastObservedSeq = lastSeq
      record.pendingUser = 0
      await saveCursor(sessionId, lastSeq, 0)
      // v0.5.10（D175）：观察写入候选后，按保守规则自动转正；默认关，失败不影响观察。
      if (settings.get().candidateAutoAcceptEnabled) {
        try {
          const auto = await http.handle('POST', 'api/candidates/auto-accept', { dryRun: false })
          if (auto && auto.status === 200 && auto.body && auto.body.accepted > 0) {
            debug('candidates.auto_accept', { accepted: auto.body.accepted, attempted: auto.body.attempted })
          }
        } catch (err) {
          debug('candidates.auto_accept.failed', { error: String(err && err.message ? err.message : err) })
        }
      }
      return true
    } catch (err) {
      debug('observe.error', { error: String(err && err.message ? err.message : err) })
      // 观察失败时把未观察计数落盘：下次进程启动能接着攒，不会因为一次失败把攒的几条丢掉。
      await saveCursor(sessionId, record.lastObservedSeq, record.pendingUser).catch(() => {})
      return false
    } finally {
      record.observing = false
    }
  }
  const mark = (map, sessionId, id) => {
    if (!id) return
    const set = map.get(sessionId) || new Set()
    set.add(id)
    if (set.size > 200) set.delete(set.values().next().value)
    map.set(sessionId, set)
  }
  const has = (map, sessionId, id) => Boolean(id && map.get(sessionId) && map.get(sessionId).has(id))

  const findRealUserMessage = (messages) => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (!message) continue
      if (message.role !== undefined && message.role !== 'user') continue
      const kind = message.source && message.source.kind
      if (kind === undefined || kind === 'user') return message
    }
    return null
  }

  // ---- 通道二：pre-step（同回合：显式记录的通知 + 记忆注入） ----
  ctx.on('agent/pre-step', async (payload, next) => {
    // v0.5.4（P163）：rc.5 契约在 pre-step 提供 modelSelection（provider/model），
    // 这是 lastRoute 的首选来源；agent/request 不在事件目录里，只作未声明接口的兜底。
    const route = routeFromSelection(payload && payload.modelSelection)
    if (route) lastRoute = route
    const decision = await next()
    if (!decision || decision.kind !== 'enter') return decision
    try {
      await ready
      const state = settings.get()
      const sessionId = sessionIdOf(payload)
      const header = headerOf(payload)
      const isSubagent = Boolean(header && (header.origin === 'subagent' || header.delegationDepth > 0))
      if (isSubagent && !state.includeSubagents) return decision
      // v0.5.9（D174）：本会话被关掉时，不注入、不记录通知。
      if (!sessionFlags.isEnabled(sessionId)) return decision
      // v0.7.2（D197）：总开关关闭时完全隐藏（D89）：不注入记忆检索，也不注入
      // 显式记录提示 / “看起来想让我记住”的解析失败提示。
      if (state.enabled === false) return decision
      const messages = Array.isArray(decision.messages) ? decision.messages : []
      const last = findRealUserMessage(messages)
      const text = messageText(last)
      const messageId = last && last.id
      const extras = []
      const contract = memoryState(state)

      // 1) 显式记录意图 → 标准回复模板（写卡在 session/event 里做，那里有准确的 event_seq）
      if (text && !has(noticed, sessionId, messageId)) {
        const parsed = parseRememberIntent(text, { occurredAt: nowIso() })
        if (parsed) {
          mark(noticed, sessionId, messageId)
          // v0.5.14.2：通知必须按“实际会写入的条数”说话。这里先用与落卡相同的
          // 显式过滤预演一遍，避免把已经 auto_ignored 的任务书碎片算进待确认数。
          const keepExplicit = (items) =>
            (Array.isArray(items) ? items : []).filter((item) => {
              const verdict = classifyExplicitCandidate(
                {
                  claim: item.body,
                  type: item.type,
                  topic_keys: item.topic_keys,
                  quote: parsed.quote || '',
                  quote_source: parsed.quote ? 'model' : 'missing',
                },
                { sourceText: text },
              )
              return !verdict.ignore
            })
          const savedItems = keepExplicit(parsed.items)
          const savedUncertain = keepExplicit(parsed.uncertain)
          const ignoredCount = parsed.items.length + parsed.uncertain.length - savedItems.length - savedUncertain.length
          const instruction = noticeInstruction(
            contract,
            savedItems.map((item) => stripTimeAnnotation(item.body)),
            { uncertainCount: savedUncertain.length, ignoredCount },
          )
          if (instruction) extras.push(buildNoticeMessage(instruction))
          debug('capture.notice', {
            state: contract,
            count: savedItems.length,
            uncertain: savedUncertain.length,
            ignored: ignoredCount,
            rejected: parsed.rejected.length,
          })
        } else if (looksLikeRememberAttempt(text)) {
          mark(noticed, sessionId, messageId)
          extras.push(buildNoticeMessage('这条消息看起来像要让我记住，但没提取到可落卡的条目；如果重要，请用「记住：…」再说一次。'))
          debug('capture.miss', { head: text.slice(0, 80) })
        }
      }

      // 2) 记忆注入：只有读开启时才做
      // v0.4.0（D139）：L2 优先——先给"我对你的理解"，剩余预算再给 L1 具体记录。
      if (text && state.enabled && state.readEnabled) {
        const effective = { ...config, ...state }
        const budget = Number.isInteger(effective.injectionBudgetChars) ? effective.injectionBudgetChars : 500
        let l2Text = ''
        let l2Count = 0
        if (state.l2InjectionEnabled) {
          try {
            const pick = await l2.selectSections({
              query: text,
              budgetChars: Math.max(120, Math.floor(budget * 0.6)),
              sensitiveRecallEnabled: state.sensitiveRecallEnabled !== false,
            })
            if (pick && pick.text) {
              l2Text = pick.text
              l2Count = pick.count
            }
          } catch (err) {
            debug('l2.inject.failed', { error: String(err && err.message ? err.message : err) })
          }
        }
        const remaining = l2Text ? Math.max(0, budget - l2Text.length - 80) : budget
        const picked = remaining > 0 ? rankCandidates(store, text, { ...effective, injectionBudgetChars: remaining, index: searchIndex.forSearch() }) : []
        // P50：事件类过期不注入；但当前消息直接提到该卡话题键时视为"再次提起"，允许注入并标"已过期"。
        const expiryDays = Number.isFinite(effective.eventExpiryDays) ? effective.eventExpiryDays : 7
        for (const item of picked) {
          if (!item || !item.card || item.card.type !== 'event') continue
          if (!isExpiredEvent(item.card, { expiryDays })) continue
          const keys = Array.isArray(item.card.topic_keys) ? item.card.topic_keys : []
          item.allowExpired = keys.some((key) => key && key.length >= 2 && String(text).includes(key))
        }
        const rendered = renderInjectionDetailed(picked, { ...effective, injectionBudgetChars: remaining })
        let injectedText = rendered.text
        if (l2Text) {
          const l1Lines = rendered.text
            ? rendered.text
                .split('\n')
                .filter((line) => line.startsWith('- '))
                .join('\n')
            : ''
          const currentDate = new Date().toLocaleDateString('sv-SE')
          injectedText = `${INJECTION_HEADER}\n（以下是我的长期记忆：先是我对用户的整体理解（L2，可能不准确，可被当前对话修正），再是按相关度挑出的具体记录。当前日期：${currentDate}。）\n${l2Text}${l1Lines ? `\n${l1Lines}` : ''}`
        }
        if (injectedText) {
          // P85（v0.3.10）：只记录真正渲染进注入的卡 id（过期/预算外的不计），修正注入次数虚高。
          store.noteInjected(rendered.ids).catch(() => {})
          debug('prestep.inject', { count: rendered.ids.length, l2: l2Count, ids: rendered.ids })
          extras.push(buildInjectionMessage(injectedText))
        }
      }

      if (extras.length === 0) return decision
      return { ...decision, messages: [...messages, ...extras] }
    } catch (err) {
      ctx.logger?.warn?.(`[dsh-memory] pre-step 失败: ${String(err)}`)
      return decision
    }
  })

  // ---- 捕获（session/event：这里能拿到准确的 seq，用于出处指针）+ 观察缓冲 ----
  // v0.5.4（P163）：rc.5 契约是 (session, event)；用形状判断兼容单参/未来多参，
  // 不按参数个数猜，避免把新增参数误当事件。
  ctx.on('session/event', async (a, b) => {
    const { session, event } = sessionEventArgs(a, b)
    if (!event) return
    try {
      await ready
      const state = settings.get()
      const sessionId = (session && session.id) || event.sessionId || 'unknown'
      // v0.5.9（D174）：本会话被关掉时，捕获、观察、自我样本、摘要指针全部跳过；
      // 已有记忆保留，其他会话不受影响。总开关/写开关也走同一个闸门，避免“关闭后仍落盘”。
      if (!writeAllowed(state, sessionId)) return
      // v0.5.14.1：子代理会话整段跳过。此前只跳过摘要/L3/显式捕获，
      // 消息仍会进入观察缓冲并触发 runObservation，导致子代理内容污染候选区。
      const isSubagent = isSubagentSession(session, state.includeSubagents)
      if (isSubagent) return
      const sourceKind = event.data && event.data.source && event.data.source.kind
      // headless/CLI 的提示词来源可能是 'prompt'，GUI 输入是 'user'；两者都是用户真实发言，都要计数与观察。
      const isRealUser = event.type === 'user/message' && (!sourceKind || sourceKind === 'user' || sourceKind === 'prompt')

      if (isRealUser) {
        const text = messageText(event.data) || messageText(event)
        if (!text) return
        // 调度器：真实用户消息刷新空闲计时（D122）。
        idleSince = Date.now()
        const record = observeStateOf(sessionId)
        await record.ready
        // P54/D115：先走显式捕获；被捕获的消息不再进观察窗口（同一条消息只记一份）。
        // v0.5.5（D169）：只记 {session, seq} 指针，不存正文；写日记/做梦前再按指针取原文。
        if (!isSubagent && state.selfAreaEnabled !== false && state.writeEnabled !== false && Number.isInteger(event.seq)) {
          try {
            const queued = await userDigests.appendPending({ session: sessionId, seq: event.seq, at: eventTimeIso(event) })
            if (queued.added) debug('self.digest.pending', { session: String(sessionId).slice(-8), seq: event.seq, dropped: queued.dropped })
          } catch (err) {
            debug('self.digest.pending_failed', { error: String(err && err.message ? err.message : err) })
          }
        }
        // v0.4.0（D134）：真实用户消息的摘录进 L3 暂存，作为 L2 巩固的原料。
        // L3 只是缓存：原文在 L0（session log），丢了可从 L0 重建；这里不阻塞主流程。
        if (!isSubagent) {
          l3.append(sessionId, {
            seq: Number.isInteger(event.seq) ? event.seq : null,
            kind: 'user',
            text: text.slice(0, 200),
            at: eventTimeIso(event),
          }).catch((err) => debug('l3.append.failed', { error: String(err && err.message ? err.message : err) }))
        }
        let handled = false
        if (!isSubagent && state.enabled && state.writeEnabled) {
          const parsed = parseRememberIntent(text, { occurredAt: eventTimeIso(event) })
          if (parsed) {
            const messageId = (event.data && event.data.id) || `seq-${event.seq}`
            if (has(processed, sessionId, messageId)) return
            mark(processed, sessionId, messageId)
            const created = []
            const revised = []
            const explicitIgnored = []
            for (const item of parsed.items) {
              const source = {
                session_id: sessionId,
                event_seq: Number.isInteger(event.seq) ? event.seq : 0,
                quote: parsed.quote,
                occurred_at: eventTimeIso(event),
              }
              // 关系域判断（M1.2 第二批 / D97）：称呼、约定类落关系域，参与每轮常驻注入。
              const isRelation = item.type === 'agreement' || /称呼|叫我|喊我|称呼为/.test(item.body)
              const domain = isRelation ? 'relation' : 'user'
              const type = isRelation ? 'relation' : item.type
              // v0.5.14.1：直接落卡也必须过显式过滤。任务书常带整段 quote，
              // 不能只看“有没有原话”，必须看来源消息本身是不是任务指令。
              const explicitVerdict = classifyExplicitCandidate(
                {
                  claim: item.body,
                  type,
                  topic_keys: item.topic_keys,
                  quote: parsed.quote || '',
                  quote_source: parsed.quote ? 'model' : 'missing',
                },
                { sourceText: text },
              )
              if (explicitVerdict.ignore) {
                explicitIgnored.push({ claim: item.body, reason: explicitVerdict.reason })
                debug('candidate.auto_ignored', {
                  source: 'explicit-capture',
                  reason: explicitVerdict.reason,
                  rule: explicitVerdict.rule,
                  signals: explicitVerdict.signals,
                  claim: item.body,
                })
                continue
              }
              // 落卡前查重（M1.2 第一批 P24/D98）：同一命题的重复/细化并入已有卡，不再新建第二张。
              const candidate = findMergeCandidate(store, {
                body: item.body,
                topic_keys: item.topic_keys,
                domain,
              })
              if (candidate) {
                const card = await store.reviseCard({
                  id: candidate.card.id,
                  body: pickMergedBody(candidate.card.body, item.body),
                  topic_keys: item.topic_keys,
                  source,
                  reason: `auto-merge score=${candidate.score.toFixed(2)}`,
                  by: 'auto',
                })
                revised.push({ id: card.id, score: Number(candidate.score.toFixed(2)) })
                continue
              }
              const card = await store.addCard({
                type,
                domain,
                status: 'active',
                confidence: 'verified',
                importance_user: null,
                situation: item.situation,
                topic_keys: item.topic_keys,
                sources: [source],
                body: item.body,
              })
              created.push(card)
            }
            // P62/D121 分级：拿不准是不是"关于用户的长期信息"的条目 → 进候选区待复核（不直接落卡、不丢）。
            const uncertainSaved = []
            const uncertainIgnored = []
            for (const item of parsed.uncertain) {
              const candidate = {
                claim: item.body,
                type: item.type,
                topic_keys: item.topic_keys,
                rationale: '显式捕获时拿不准是不是关于用户的长期信息（无人称/无持久线索），先进待确认区。',
                scope: 'durable',
                tone: 'statement',
                claim_kind: 'fact',
                confidence: 'hypothesized',
                quote: parsed.quote || '',
                quote_source: parsed.quote ? 'model' : 'missing',
              }
              const verdict = classifyExplicitCandidate(candidate, { sourceText: text })
              const saved = await candidates.add({
                sessionId,
                candidate,
                status: verdict.ignore ? 'rejected' : 'hypothesized',
                ignore: verdict.ignore ? verdict : null,
              })
              if (verdict.ignore) {
                uncertainIgnored.push(saved.id)
                debug('candidate.auto_ignored', {
                  id: saved.id,
                  source: 'explicit-capture',
                  reason: verdict.reason,
                  rule: verdict.rule,
                  signals: verdict.signals,
                })
                try {
                  await store.recordEvent(saved.id, 'candidate.auto_ignored', {
                    reason: verdict.reason,
                    rule: verdict.rule,
                    signals: verdict.signals,
                    claim: saved.claim,
                  })
                } catch {
                  /* 审计失败不影响捕获主流程 */
                }
                continue
              }
              uncertainSaved.push(saved.id)
            }
            if (parsed.rejected.length > 0) {
              debug('capture.rejected', { seq: event.seq, items: parsed.rejected.slice(0, 5) })
            }
            handled = created.length + revised.length + uncertainSaved.length + uncertainIgnored.length + explicitIgnored.length + parsed.rejected.length > 0
            if (created.length > 0 || revised.length > 0) searchIndex.sync()
            debug('capture.cards', {
              created: created.map((card) => card.id),
              revised,
              uncertain: uncertainSaved,
              ignored: uncertainIgnored,
              ignored_items: explicitIgnored,
              rejected: parsed.rejected.length,
            })
          }
        }
        if (handled) {
          // 已被显式捕获：正文不进观察窗口，但仍计入"每 N 条用户消息"的节奏，避免显式记录打断观察频率。
          if (Number.isInteger(event.seq)) record.capturedEventSeqs.add(event.seq)
          record.userSeqs.push(Number.isInteger(event.seq) ? event.seq : 0)
          record.pendingUser += 1
          debug('observe.excluded', { session: String(sessionId).slice(-8), seq: event.seq })
          runObservation(sessionId, { reason: 'user-messages' }).catch(() => {})
          return
        }
        // 观察缓冲：未被显式捕获的消息才进入（P54 源头去重）。
        // P83（v0.3.10）：entry 带 event seq，runObservation 据此裁剪"游标之后、未捕获"的消息。
        record.lines.push({
          seq: Number.isInteger(event.seq) ? event.seq : null,
          text: `用户：${splitUserQuote(text).display.slice(0, 500)}`,
          // P157：引用块（">" 开头）不算用户本人陈述，单独保存为证据文本供 quote 校验/回溯。
          evidenceText: `用户：${splitUserQuote(text).evidence.slice(0, 500)}`,
        })
        if (record.lines.length > 24) record.lines = record.lines.slice(-24)
        record.userSeqs.push(Number.isInteger(event.seq) ? event.seq : 0)
        record.pendingUser += 1
        debug('observe.user-counted', { session: String(sessionId).slice(-8), seq: event.seq, pending: record.pendingUser })
        // 按用户消息条数触发（未达阈值时直接返回，不消耗模型调用）。
        runObservation(sessionId, { reason: 'user-messages' }).catch(() => {})
        return
      }

      // 观察缓冲：助手消息只作语境（v0.3.4 起以用户消息为主，触发口径见 runObservation）
      if (event.type === 'assistant/message') {
        // v0.5.4（P167）：DSH rc.5 的 assistant/message 事件 data 是 {turn,step,message,stream,usage} 包装对象，
        // 正文在 data.message.content；此前只读 data.text/content → 永远取不到文本，自我区样本通道自 v0.5.0 起静默失效。
        const text = messageText(event.data && event.data.message) || messageText(event.data) || messageText(event)
        if (text) {
          const record = observeStateOf(sessionId)
          record.lines.push({ seq: null, text: `助手：${text.slice(0, 300)}` })
          if (record.lines.length > 24) record.lines = record.lines.slice(-24)
          // v0.5.0（CR-1/D163）：助手样本通道——自我区证据只来自 AI 自己的话（剥离引用后落盘）。
          if (settings.get().selfAreaEnabled !== false) {
            selfStore.appendSample(sessionId, {
              seq: Number.isInteger(event.seq) ? event.seq : 0,
              text: stripAssistantText(text),
            }).catch((err) => debug('self.sample.failed', { error: String(err && err.message ? err.message : err) }))
          }
        }
        return
      }

      if (event.type === 'turn/end') {
        const record = observeStates.get(sessionId)
        if (record) record.turns += 1
      }
    } catch (err) {
      ctx.logger?.warn?.(`[dsh-memory] 事件处理失败: ${String(err)}`)
    }
  })

  // ---- 会话结束：补跑一次收尾观察（v0.3.4 P44 / D107） ----
  // session/disposed 处于会话销毁阶段，观察任务放到下一 tick 执行、不占用销毁链；可用 observeOnSessionEnd 关闭。
  ctx.on('session/disposed', (session) => {
    const sessionId = (session && session.id) || 'unknown'
    const record = observeStates.get(sessionId)
    if (!record) return
    setTimeout(() => {
      runObservation(sessionId, { reason: 'session-end', final: true })
        .catch(() => {})
        .finally(() => {
          observeStates.delete(sessionId)
        })
    }, 0)
  })

  ctx.logger?.info?.(`[dsh-memory] 已加载（M1.1），记忆根目录: ${root}`)
  debug('apply.ready', { root })
}
