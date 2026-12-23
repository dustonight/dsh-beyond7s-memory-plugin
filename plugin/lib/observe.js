// 隐式观察（M1.1 P2）：后台用轻量模型从最近对话里抽取"候选记忆"，写入 candidates/。
// 设计依据：01 §7.1（混合捕获：隐式观察 → L3 候选 hypothesized → 巩固转正）、§7.1.2（候选结构）。
// 约束：不打断对话、可关、失败静默；候选不进检索，必须经巩固/用户确认才转正。

import path from 'node:path'
import { readText, ensureDir, atomicWrite, nowIso, ulid, normalizeCompletion, safeFileId } from './util.js'
import { similarityOf } from './merge.js'
import { classifyCandidate, filterIgnoreCandidates } from './candidateFilter.js'

// P54/D115（v0.3.5）：候选落盘前去重阈值。
// ≥0.85 且语义一致 → 丢弃候选（只记 candidate.duplicate 审计事件）；
// 0.50–0.85 → 仍存候选，但标 related_to（面板提示"可能是已有记忆的补充/更新"）。
export const CANDIDATE_DUPLICATE_THRESHOLD = 0.85
export const CANDIDATE_RELATED_THRESHOLD = 0.5

/**
 * 候选与已有记忆/候选的查重（纯函数，零模型成本）。
 * @param {object} input
 * @param {{claim:string, topic_keys?:string[]}} input.candidate
 * @param {object[]} [input.cards] 正式卡（MemoryStore.listCards({status:'active'}) 的结果）
 * @param {object[]} [input.candidates] 已有候选（CandidateStore.list() 的结果）
 * @returns {{id:string, kind:'card'|'candidate', score:number} | null} 相似度 ≥ CANDIDATE_RELATED_THRESHOLD 的最相似者
 */
export function findCandidateDuplicate({ candidate, cards = [], candidates = [] } = {}) {
  const item = { body: candidate && candidate.claim, topic_keys: (candidate && candidate.topic_keys) || [] }
  if (!item.body) return null
  let best = null
  const consider = (target, kind) => {
    const body = kind === 'card' ? target.body : target.claim
    if (!body) return
    if (target.status === 'rejected' || target.status === 'duplicate') return
    const sim = similarityOf({ body, topic_keys: target.topic_keys || [] }, item)
    if (sim.score < CANDIDATE_RELATED_THRESHOLD) return
    if (!best || sim.score > best.score) best = { id: target.id, kind, score: sim.score }
  }
  for (const card of Array.isArray(cards) ? cards : []) consider(card, 'card')
  for (const cand of Array.isArray(candidates) ? candidates : []) consider(cand, 'candidate')
  return best
}

export const OBSERVER_SYSTEM = [
  '你是对话记忆观察器。你的唯一任务是从最近几轮对话里找出"值得长期记住"的候选信息。',
  '只记录与用户有关的内容：用户自述的事实/偏好/习惯、用户的处境与计划、双方明确的约定、关系事件。',
  '不要记录：寒暄、天气、助手自己的话、你的建议或假设、用户未确认的临时猜测、敏感个人信息（隐私、健康、财务细节）。',
  '不要记录关于本插件/记忆系统/测试过程本身的元对话（例如讨论"记忆卡""候选""注入""这个功能怎么工作"的内容）——那不是用户的生活，是开发调试。',
  '不要记录"记忆归类/整理"类的元指令（例如"这件事应该归到工作/现状/表画像"）——那是在调整记忆库，不是用户的生活事实。',
  '用户消息里带"（引用，不是用户本人陈述）"标记的内容是用户引用/转述别人的话，不能当成用户自己的事实或偏好；只有不带该标记的文字才是用户的陈述。',
  '每条候选必须能从对话原文中找到依据；找不到依据就不要写。quote 必须是用户原话的逐字片段（复制原文，不要改写、不要用助手的话）。',
  // v0.3.4 P43：把"当下情境/长期倾向"的判断交给观察器，但只作为标注，不擅自升格。
  '判断持久性（scope）：durable=长期习惯/一贯偏好/稳定处境（原话有"一般/总是/一贯/每次/以前也/向来"等线索）；session=当下这一刻的讨论或情境（原话有"这次/这局/现在/今天这场/刚才"等，或明显在聊一次具体经历）。',
  '拿不准时记为 session，并在 durability_evidence 写你看到的线索；不要为了"多记"而把单次评价写成 durable。',
  '同时判断语气（tone）：statement=陈述事实；joke=玩笑；metaphor=比喻/夸张；rhetorical=反问；uncertain=拿不准。',
  '玩笑、比喻、反问不要当成事实断言（"穷得吃土"不等于经济困难）：这类请把 claim 写成对用户表达风格的观察（例如"用户常用夸张自嘲的方式抱怨生活"），claim_kind 用 style。',
  '如果用户明确表达了情绪（开心/低落/焦虑/兴奋/烦躁等），在 emotion 里记录；没有明显情绪就 presence 用 unknown，不要脑补。',
  '只输出 JSONL：每行一个完整的 JSON 对象，不要数组、不要 Markdown 代码块、不要解释。',
  '每条格式：{"claim":"一句完整的中文命题（以用户为主语）","type":"fact|preference|agreement|event|relation","topic_keys":["2-6字关键词"],"quote":"用户原话的逐字片段","rationale":"依据原文的简短摘录","scope":"durable|session","durability_evidence":"原话里的持久性线索（没有就空串）","tone":"statement|joke|metaphor|rhetorical|uncertain","claim_kind":"fact|preference|agreement|style","emotion":{"presence":"unknown|calm|present","valence":"positive|negative|mixed|neutral","intensity":0-5,"label":"情绪词"}}',
  '如果没有值得记的内容，不要输出任何行（空输出）。',
].join('\n')

// v0.3.4 P44：观察输入改为"以用户消息为主"——按用户消息取窗口（默认最近 8 条），
// 每条用户消息后附其紧邻的一条助手回复（帮助理解语境，最多 1 条），避免长回复把用户原话稀释掉。
// v0.3.10 P83：支持按 event seq 裁剪——index.js 传入游标后的 minSeq 与已捕获的 skipSeqs，
// 只观察"还没观察过、也没被显式捕获"的消息，避免每 4 条重送最近 8 条造成重复观察。
// v0.5.0（P157/CR-2）：返回结构化条目而不是纯字符串，带 seq/evidenceText 供
//  ①按 quote 回溯到具体 event seq（L1 指针）②校验 quote 是否来自用户非引用文本。
export function selectObservationEntries(lines, { maxUserMessages = 8, minSeq = null, skipSeqs = null } = {}) {
  const entries = (Array.isArray(lines) ? lines : [])
    .map((line) => {
      if (line && typeof line === 'object') {
        const text = String(line.text || '').trim()
        return {
          seq: Number.isInteger(line.seq) ? line.seq : null,
          text,
          evidenceText: String(line.evidenceText || line.text || '').trim(),
        }
      }
      const text = String(line || '').trim()
      return { seq: null, text, evidenceText: text }
    })
    .filter((item) => item.text)
  const skippedSeqs = skipSeqs && typeof skipSeqs.has === 'function' ? skipSeqs : null
  const isUserSide = (entry) => entry.text.startsWith('用户：') || !entry.text.startsWith('助手：')
  const eligible = (entry) => {
    if (!isUserSide(entry)) return false
    if (entry.seq !== null && Number.isInteger(minSeq) && entry.seq <= minSeq) return false
    if (skippedSeqs && entry.seq !== null && skippedSeqs.has(entry.seq)) return false
    return true
  }
  const picked = []
  for (let index = 0; index < entries.length; index += 1) {
    if (eligible(entries[index])) picked.push(index)
  }
  const keep = picked.slice(-Math.max(1, maxUserMessages))
  const out = []
  const seen = new Set()
  const add = (index) => {
    if (index < 0 || index >= entries.length || seen.has(index)) return
    seen.add(index)
    out.push(entries[index])
  }
  for (const index of keep) {
    add(index)
    const next = index + 1
    if (next < entries.length && entries[next].text.startsWith('助手：')) add(next)
  }
  return out.sort((a, b) => a.index - b.index).map((item) => item)
}

export function selectObservationLines(lines, options = {}) {
  return selectObservationEntries(lines, options).map((entry) => entry.text)
}

// v0.5.0（P157）：用户消息里以 ">" 开头的行是引用/转述（常见于用户引用助手上一段话），
// 不能当成用户自己的陈述。display 保留（并打上标记让观察器知道这是引用），evidence 剔除。
const QUOTE_LINE_RE = /^\s*>\s?/
export function splitUserQuote(text) {
  const raw = String(text || '')
  const lines = raw.split(/\r?\n/)
  const display = []
  const evidence = []
  for (const line of lines) {
    if (QUOTE_LINE_RE.test(line)) {
      const body = line.replace(QUOTE_LINE_RE, '').trim()
      if (body) display.push('（引用，不是用户本人陈述）' + body.slice(0, 150))
      continue
    }
    display.push(line)
    evidence.push(line)
  }
  return { display: display.join('\n').trim(), evidence: evidence.join('\n').trim() }
}

// 去掉成对引号/括注，便于把 quote 和原文做包含比较。
export function stripQuoteWrappers(text) {
  return String(text || '')
    .replace(/^[\s"'“”‘’「」『』《》()（）\[\]]+/u, '')
    .replace(/[\s"'“”‘’「」『』《》()（）\[\]]+$/u, '')
    .replace(/\s+/g, '')
    .trim()
}

export const DEFAULT_MAX_CANDIDATES = 3

export function clampMaxCandidates(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return DEFAULT_MAX_CANDIDATES
  return Math.max(1, Math.min(5, Math.floor(number)))
}

export function buildObservePrompt(lines, { maxUserMessages = 8, maxCandidates = DEFAULT_MAX_CANDIDATES } = {}) {
  const recent = selectObservationEntries(lines, { maxUserMessages })
  if (recent.length === 0) return ''
  return [
    '下面是最近对话中与用户最相关的片段（按时间顺序；以用户说的话为主，助手回复仅作语境）：',
    recent.map((entry, index) => `${index + 1}. ${entry.text}`).join('\n'),
    '',
    `请按系统说明输出候选记忆（JSONL：每行一个 JSON 对象），最多 ${clampMaxCandidates(maxCandidates)} 条；没有就输出空。`,
  ].join('\n')
}

// 元对话污染过滤（P27）：讨论插件/记忆系统本身的内容不进候选（开发态保持排除，用户拍板）。
// v0.5.0（P160）：补"记忆归类"类元指令词——"人生规划应归到表画像/现状"不是生活事实。
const META_CLAIM_RE =
  /(?:记忆卡|记忆插件|插件|记忆系统|候选记忆|候选区|注入|落卡|这个功能|测试过程|开发过程|压缩|折叠|表画像|里画像|归类|类目)/

// 单条候选归一化与校验（原 parseObserveOutput 的字段逻辑，供 JSONL/数组两条路径复用）。
function normalizeCandidate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const claim = String(raw.claim || raw.body || raw.text || '').trim()
  if (claim.length < 4 || claim.length > 300) return null
  if (META_CLAIM_RE.test(claim)) return null
  const types = new Set(['fact', 'preference', 'agreement', 'event', 'relation'])
  const type = types.has(raw.type) ? raw.type : 'fact'
  const tones = new Set(['statement', 'joke', 'metaphor', 'rhetorical', 'uncertain'])
  const tone = tones.has(raw.tone) ? raw.tone : 'statement'
  const kinds = new Set(['fact', 'preference', 'agreement', 'style'])
  const claimKind = kinds.has(raw.claim_kind) ? raw.claim_kind : 'fact'
  let emotion = null
  if (raw.emotion && typeof raw.emotion === 'object') {
    const presence = ['unknown', 'calm', 'present'].includes(raw.emotion.presence) ? raw.emotion.presence : 'unknown'
    const valences = new Set(['positive', 'negative', 'mixed', 'neutral'])
    emotion = {
      presence,
      valence: valences.has(raw.emotion.valence) ? raw.emotion.valence : 'neutral',
      intensity: Math.max(0, Math.min(5, Number(raw.emotion.intensity) || 0)),
      label: String(raw.emotion.label || '').slice(0, 20),
    }
  }
  const topicKeys = Array.isArray(raw.topic_keys)
    ? raw.topic_keys.map((key) => String(key || '').trim()).filter((key) => key.length >= 2).slice(0, 6)
    : []
  const scopes = new Set(['durable', 'session'])
  const scope = scopes.has(raw.scope) ? raw.scope : 'durable'
  // v0.5.0（P157/CR-2）：候选必须带"用户原话逐字片段"。模型没给 quote 时用 rationale 兜底，
  // 但来源标记为 rationale（转述），转正时不能据此标 verified。
  const rawQuote = String(raw.quote || raw.evidence_quote || '').trim().slice(0, 300)
  const fallback = String(raw.rationale || '').trim().slice(0, 300)
  const quote = rawQuote || fallback
  return {
    claim,
    type,
    topic_keys: topicKeys,
    rationale: String(raw.rationale || '').slice(0, 200),
    quote,
    quote_source: rawQuote ? 'model' : (fallback ? 'rationale' : 'missing'),
    scope,
    durability_evidence: String(raw.durability_evidence || '').slice(0, 60),
    tone,
    claim_kind: claimKind,
    emotion,
    confidence: 'hypothesized',
  }
}

// P51（v0.3.5）：输出格式从"一个 JSON 数组"改为 JSONL（每行一个对象）——
// 截断最多丢最后一行，前面的行照常解析；同时兼容旧的数组格式（以 [ 开头时走数组路径）。
export function parseObserveOutputDetailed(text, { maxCandidates = DEFAULT_MAX_CANDIDATES, evidenceText = '' } = {}) {
  const cap = clampMaxCandidates(maxCandidates)
  const source = String(text || '').trim()
  const evidence = stripQuoteWrappers(evidenceText)
  if (!source) return { candidates: [], parsedCount: 0, filteredCount: 0, quoteMismatched: 0, skippedCount: 0, format: 'empty', arrayFailed: false }
  // 去掉 Markdown 代码块围栏，保留内部内容。
  const cleaned = source.replace(/```[a-zA-Z]*\n?/g, '').trim()
  const rawItems = []
  let skippedCount = 0
  let arrayFailed = false
  let format = 'jsonl'
  if (cleaned.startsWith('[')) {
    format = 'array'
    const start = cleaned.indexOf('[')
    const end = cleaned.lastIndexOf(']')
    let parsedArray = null
    if (start !== -1 && end > start) {
      try {
        parsedArray = JSON.parse(cleaned.slice(start, end + 1))
      } catch {
        parsedArray = null
      }
    }
    if (!Array.isArray(parsedArray)) arrayFailed = true
    else rawItems.push(...parsedArray)
  } else if (!/[\{\[]/.test(cleaned)) {
    // v0.4.6（P117）：非 JSON 的纯文字（如"（无输出）""（本批没有新候选记忆）"）是模型在表示"没有"，
    // 不能算格式损坏，否则会被误记为 observe.invalid。
    format = 'text'
  } else {
    format = 'jsonl'
    for (const line of cleaned.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed === '[' || trimmed === ']') continue
      let parsed = null
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        parsed = null
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        // 容忍行尾多余逗号（模型偶尔会写 {"a":1},）
        try {
          parsed = JSON.parse(trimmed.replace(/,\s*$/, ''))
        } catch {
          parsed = null
        }
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rawItems.push(parsed)
      else skippedCount += 1
    }
  }
  const candidates = []
  let filteredCount = 0
  let quoteMismatched = 0
  for (const raw of rawItems) {
    const candidate = normalizeCandidate(raw)
    if (!candidate) {
      filteredCount += 1
      continue
    }
    // v0.5.0（P157）：模型给出的 quote 必须逐字出现在"用户非引用文本"里；
    // 对不上说明它把助手的话/引用块当成了用户陈述 → 丢弃并记数（由调用方写 observe.quote_mismatch）。
    if (evidence) {
      const normalizedQuote = stripQuoteWrappers(candidate.quote)
      if (candidate.quote_source !== 'missing' && normalizedQuote.length >= 4 && !evidence.includes(normalizedQuote)) {
        quoteMismatched += 1
        continue
      }
    }
    candidates.push(candidate)
    if (candidates.length >= cap) break
  }
  return { candidates, parsedCount: rawItems.length, filteredCount, quoteMismatched, skippedCount, format, arrayFailed }
}

export function parseObserveOutput(text, options = {}) {
  return parseObserveOutputDetailed(text, options).candidates
}

export class CandidateStore {
  constructor({ root }) {
    this.dir = path.join(root, 'candidates')
  }

  async init() {
    await ensureDir(this.dir)
  }

  async add({ sessionId, candidate, relatedTo = null, status = 'hypothesized', ignore = null }) {
    const id = `cand-${ulid()}`
    const record = {
      id,
      status: status === 'rejected' ? 'rejected' : 'hypothesized',
      claim: candidate.claim,
      type: candidate.type,
      topic_keys: candidate.topic_keys,
      rationale: candidate.rationale,
      scope: candidate.scope === 'session' ? 'session' : 'durable',
      durability_evidence: candidate.durability_evidence || '',
      tone: candidate.tone || 'statement',
      claim_kind: candidate.claim_kind || 'fact',
      emotion: candidate.emotion || null,
      confidence: candidate.confidence || 'hypothesized',
      // v0.5.0（P157）：source 带 event_seq，作为可回溯的 L1 指针；quote 是用户原话逐字片段。
      quote: candidate.quote || '',
      quote_source: candidate.quote_source || 'missing',
      source: {
        session_id: sessionId || 'unknown',
        event_seq: Number.isInteger(candidate.seq) ? candidate.seq : null,
        observed_at: nowIso(),
      },
    }
    if (relatedTo) record.related_to = relatedTo
    if (ignore && record.status === 'rejected') {
      const at = nowIso()
      record.decided_at = at
      record.ignored_at = at
      record.decided_by = 'auto-ignore'
      record.reason = 'auto_ignored'
      record.ignore_reason = ignore.reason || 'obvious_low_value'
      record.ignore_rule = ignore.rule || ''
      record.ignore_signals = Array.isArray(ignore.signals) ? ignore.signals : []
    }
    await atomicWrite(path.join(this.dir, `${id}.json`), JSON.stringify(record, null, 2) + '\n')
    return record
  }

  async list() {
    const { readdir } = await import('node:fs/promises')
    let names = []
    try {
      names = await readdir(this.dir)
    } catch {
      return []
    }
    const records = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const text = await readText(path.join(this.dir, name), null)
      if (!text) continue
      try {
        records.push(JSON.parse(text))
      } catch {
        /* 坏文件跳过 */
      }
    }
    return records
  }

  async get(id) {
    const fileId = safeFileId(id)
    if (!fileId) return null
    const text = await readText(path.join(this.dir, `${fileId}.json`), null)
    if (!text) return null
    try {
      return JSON.parse(text)
    } catch {
      return null
    }
  }

  // 候选转正闭环（v0.3.3）：状态流转 accepted / rejected，写回同一文件（候选是暂存区，不走 md 真相）。
  // v0.4.8.12（P152/D155）：支持"条件写"——传入 expectStatus 时，当前状态不符就抛 candidate-status-changed，
  // 不再静默覆盖（避免"手动忽略"与"应用建议/恢复"并发时的毫秒级竞态）。
  async update(id, patch, { expectStatus = null } = {}) {
    const fileId = safeFileId(id)
    if (!fileId) return null
    const record = await this.get(fileId)
    if (!record) return null
    if (expectStatus && record.status !== expectStatus) {
      const err = new Error(`候选状态已变化（当前 ${record.status}），请刷新后重试`)
      err.code = 'candidate-status-changed'
      err.currentStatus = record.status
      throw err
    }
    const next = { ...record, ...patch, updated_at: nowIso() }
    await atomicWrite(path.join(this.dir, `${fileId}.json`), JSON.stringify(next, null, 2) + '\n')
    return next
  }
}

/**
 * @param {object} deps
 * @param {CandidateStore} deps.candidateStore
 * @param {import('./store.js').MemoryStore} [deps.cardStore] 提供正式卡用于候选查重（P54/D115）；省略则跳过去重
 * @param {(input:{system:string,prompt:string,provider:string,model:string,signal?:AbortSignal}) => Promise<string>} deps.complete
 * @param {(event:string, extra?:object) => void} [deps.log]
 */
export function createObserver({ candidateStore, cardStore = null, complete, log = () => {}, canWrite = null }) {
  return {
    async observe({
      sessionId,
      lines,
      provider,
      model,
      signal,
      maxCandidates = DEFAULT_MAX_CANDIDATES,
      retryDelayMs = 800,
    }) {
      const allowed = () => typeof canWrite !== 'function' || canWrite(sessionId) !== false
      const cap = clampMaxCandidates(maxCandidates)
      // v0.5.0（P157）：统一成结构化条目——保留 seq 与 evidenceText；纯字符串输入也兼容。
      const entries = (Array.isArray(lines) ? lines : [])
        .map((line) => {
          if (line && typeof line === 'object') {
            const text = String(line.text || '').trim()
            return {
              seq: Number.isInteger(line.seq) ? line.seq : null,
              text,
              evidenceText: String(line.evidenceText || line.text || '').trim(),
            }
          }
          const text = String(line || '').trim()
          return { seq: null, text, evidenceText: text }
        })
        .filter((entry) => entry.text)
      const userEntries = entries.filter((entry) => !entry.text.startsWith('助手：'))
      const evidenceText = userEntries.map((entry) => entry.evidenceText).filter(Boolean).join('\n')
      const prompt = buildObservePrompt(entries, { maxCandidates: cap })
      if (!prompt) return []
      const runOnce = async () => {
        try {
          const result = await complete({ system: OBSERVER_SYSTEM, prompt, provider, model, signal })
          const { text, usage } = normalizeCompletion(result)
          // v0.5.0（P140/D162）：观察器的实际 token 用量（含推理）记入 plugin.log。
          if (usage) log('observe.usage', { usage })
          return String(text || '')
        } catch (err) {
          log('observe.failed', { error: String(err && err.message ? err.message : err) })
          // 返回 null 表示"这次观察没有完成"（调用失败），调用方不能推进游标、不能丢弃未观察计数。
          return null
        }
      }
      let text = await runOnce()
      if (text === null) return null
      if (!text.trim() && !(signal && signal.aborted)) {
        // P51（D110）：空响应重试 1 次——偶发空返回通常能恢复；仍空则放弃且不推进游标。
        log('observe.retry', { reason: 'empty-response' })
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(retryDelayMs) || 0)))
        text = await runOnce()
        if (text === null) return null
      }
      const detail = parseObserveOutputDetailed(text, { maxCandidates: cap, evidenceText })
      if (detail.skippedCount > 0) log('observe.skipped', { count: detail.skippedCount })
      if (detail.quoteMismatched > 0) log('observe.quote_mismatch', { count: detail.quoteMismatched })
      if (detail.candidates.length === 0) {
        const trimmed = String(text || '').trim()
        const modelEmpty =
          detail.format === 'empty' ||
          detail.format === 'text' ||
          (detail.format === 'array' && !detail.arrayFailed && detail.parsedCount === 0) ||
          (detail.format === 'jsonl' && detail.parsedCount === 0 && detail.skippedCount === 0)
        if (modelEmpty && trimmed === '') {
          // 空响应通常是调用被中断（例如进程退出、信号取消），不是模型说"没有"，单独记失败便于诊断。
          log('observe.failed', { reason: 'empty-response' })
          return null
        }
        if (modelEmpty) {
          log('observe.empty', { reason: 'model' })
          return []
        }
        if (detail.arrayFailed || detail.parsedCount === 0) {
          log('observe.invalid', { chars: trimmed.length, head: trimmed.slice(0, 120) })
          return []
        }
        log('observe.filtered', { count: detail.filteredCount })
        return []
      }
      if (!allowed()) {
        log('observe.aborted', { reason: 'write-disabled' })
        return null
      }
      const saved = []
      const ignored = []
      let deduped = 0
      let existing = []
      try {
        existing = await candidateStore.list()
      } catch {
        existing = []
      }
      const activeCards = cardStore && typeof cardStore.listCards === 'function' ? cardStore.listCards({ status: 'active' }) : []
      const recordAudit = async (claimId, type, data) => {
        if (!allowed()) return
        try {
          if (cardStore && typeof cardStore.recordEvent === 'function') {
            await cardStore.recordEvent(claimId, type, data)
          }
        } catch {
          /* 审计失败不影响候选主流程 */
        }
      }
      for (const candidate of detail.candidates) {
        if (!allowed()) {
          log('observe.aborted', { reason: 'write-disabled' })
          return null
        }
        // v0.5.0（P157/CR-2）：把 quote 映射回具体 event seq，作为 L1 指针（旧实现写死 event_seq:0）。
        const quoteNorm = stripQuoteWrappers(candidate.quote)
        if (quoteNorm) {
          const hit = userEntries.find((entry) => stripQuoteWrappers(entry.evidenceText).includes(quoteNorm))
          if (hit && hit.seq !== null) candidate.seq = hit.seq
        }
        // P54/D115：落盘前查重——一致则丢弃候选（写审计事件），补充/更新则标 related_to。
        const duplicate = findCandidateDuplicate({ candidate, cards: activeCards, candidates: existing })
        if (duplicate && duplicate.score >= CANDIDATE_DUPLICATE_THRESHOLD) {
          deduped += 1
          await recordAudit(duplicate.id, 'candidate.duplicate', {
            of_card_id: duplicate.id,
            of_kind: duplicate.kind,
            score: Number(duplicate.score.toFixed(2)),
            session_id: sessionId || 'unknown',
            claim: candidate.claim,
          })
          continue
        }
        const relatedTo = duplicate ? duplicate.id : null
        try {
          const verdict = classifyCandidate({ ...candidate, related_to: relatedTo })
          const record = await candidateStore.add({
            sessionId,
            candidate,
            relatedTo,
            status: verdict.ignore ? 'rejected' : 'hypothesized',
            ignore: verdict.ignore ? verdict : null,
          })
          if (relatedTo) {
            await recordAudit(relatedTo, 'candidate.related_to', {
              candidate_id: record.id,
              of_card_id: relatedTo,
              of_kind: duplicate.kind,
              score: Number(duplicate.score.toFixed(2)),
            })
          }
          if (verdict.ignore) {
            ignored.push(record)
            await recordAudit(record.id, 'candidate.auto_ignored', {
              reason: verdict.reason,
              rule: verdict.rule,
              signals: verdict.signals,
              claim: record.claim,
            })
          } else {
            saved.push(record)
          }
          existing.push(record)
        } catch (err) {
          log('observe.save-failed', { error: String(err && err.message ? err.message : err) })
        }
      }
      // v0.5.13（D178）：写后回扫——把本轮之前漏网的候选按同一规则收掉。
      // 只改状态，不删除；命中项仍可在面板「已忽略」恢复。
      let rechecked = 0
      for (const item of filterIgnoreCandidates(existing)) {
        if (!allowed()) {
          log('observe.aborted', { reason: 'write-disabled' })
          return null
        }
        if (ignored.some((entry) => entry.id === item.id)) continue
        const at = nowIso()
        try {
          const record = await candidateStore.update(
            item.id,
            {
              status: 'rejected',
              decided_at: at,
              decided_by: 'auto-ignore',
              ignored_at: at,
              reason: 'auto_ignored',
              ignore_reason: item.reason,
              ignore_rule: item.rule,
              ignore_signals: item.signals,
            },
            { expectStatus: 'hypothesized' },
          )
          ignored.push(record)
          rechecked += 1
          await recordAudit(item.id, 'candidate.auto_ignored', {
            reason: item.reason,
            rule: item.rule,
            signals: item.signals,
            claim: item.claim,
            source: 'observe-recheck',
          })
        } catch (err) {
          log('observe.recheck-failed', {
            id: item.id,
            error: String(err && err.message ? err.message : err),
          })
        }
      }
      if (rechecked > 0) log('observe.recheck_ignored', { count: rechecked })
      if (deduped > 0) log('observe.deduped', { count: deduped })
      if (ignored.length > 0) log('observe.auto_ignored', { count: ignored.length, ids: ignored.map((item) => item.id) })
      log('observe.saved', { count: saved.length, ids: saved.map((item) => item.id) })
      return saved
    },
  }
}
