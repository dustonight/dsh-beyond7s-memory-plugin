// M1 最小 HTTP API + 面板页面：只做"读写 md 真相的窗口"。
// 设计依据：01 §8（审计面板）、§10（M1 最小 UI 闭环）；07 §六（UI 验收）。
// 所有写操作都走 store 的统一写队列与 operation_id 事务，不直接碰磁盘。

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { nowIso, normalizeCompletion } from './util.js'
import { memoryState, renderSystemStatus } from './status.js'
import { L2_KINDS } from './l2.js'
import { versions } from './version.js'
import { LOW_SIMILARITY_WARN, similarityOf } from './merge.js'
import { isEmptyAudit } from './audit.js'
import { autoAcceptCheck, beijingDay, triageCandidates } from './triage.js'
import { classifyCandidate, filterIgnoreCandidates } from './candidateFilter.js'
import { markEventDate, stripTimeAnnotation } from './topics.js'
import { cardEventDate } from './inject.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const UI_FILE = path.join(here, '..', 'assets', 'ui.html')
const BASE = '/dsh-memory'

const CONTENT_TYPES = {
  html: 'text/html; charset=utf-8',
  json: 'application/json; charset=utf-8',
}

function summarize(card) {
  return {
    id: card.id,
    type: card.type,
    domain: card.domain,
    status: card.status,
    body: card.body,
    importance_user: card.importance_user,
    topic_keys: card.topic_keys,
    updated_at: card.updated_at,
  }
}

// P79（D130）：面板/HTTP 只接受本机回环来源的写请求——Host 必须是回环，Origin（若存在）必须是同端口回环。
// 目的：挡住浏览器跨站 POST 与 DNS rebinding；不引入 token（用户拍板只做 A 方案）。
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

function hostnameOfHostHeader(hostHeader) {
  const value = String(hostHeader || '').trim().toLowerCase()
  if (!value) return ''
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    return close === -1 ? value : value.slice(0, close + 1)
  }
  const colon = value.indexOf(':')
  return colon === -1 ? value : value.slice(0, colon)
}

function portOfHostHeader(hostHeader) {
  const value = String(hostHeader || '').trim()
  if (!value) return ''
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    return close === -1 ? '' : value.slice(close + 1).replace(/^:/, '')
  }
  const colon = value.indexOf(':')
  return colon === -1 ? '' : value.slice(colon + 1)
}

function validateRequest(req) {
  const host = hostnameOfHostHeader(req.headers.host)
  if (!LOOPBACK_HOSTNAMES.has(host)) return { ok: false, status: 403, error: 'invalid host' }
  const origin = req.headers.origin
  if (origin) {
    // v0.6.5（P2-7）：不再放行 Origin: null（file:// / 沙箱页面）；面板与 RPC 均为同源回环。
    if (origin === 'null') return { ok: false, status: 403, error: 'invalid origin' }
    let parsed = null
    try {
      parsed = new URL(origin)
    } catch {
      parsed = null
    }
    if (!parsed || !LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
      return { ok: false, status: 403, error: 'invalid origin' }
    }
    const originPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
    const hostPort = portOfHostHeader(req.headers.host)
    if (hostPort && originPort !== hostPort) return { ok: false, status: 403, error: 'origin port mismatch' }
  }
  const method = String(req.method || '').toUpperCase()
  if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    const contentType = String(req.headers['content-type'] || '')
    if (!/^application\/json\b/i.test(contentType)) {
      return { ok: false, status: 415, error: 'content-type must be application/json' }
    }
  }
  return { ok: true }
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) {
      const err = new Error('请求体过大（上限 2 MiB）')
      err.statusCode = 413
      throw err
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try {
    const parsed = JSON.parse(text)
    // v0.5.2（P162）：兼容"响应体被二次 JSON 编码"的客户端（拿到的是字符串）。
    // 这种请求直接当对象用会让字段静默回默认值（例如 self/task 的 kind 永远变成 diary）。
    if (typeof parsed === 'string') {
      try {
        const inner = JSON.parse(parsed)
        if (inner && typeof inner === 'object' && !Array.isArray(inner)) return inner
      } catch { /* 不是二次编码，保持原值 */ }
    }
    return parsed
  } catch {
    const err = new Error('请求体不是合法 JSON')
    err.statusCode = 400
    throw err
  }
}

function sanitizeError(value) {
  let text = String(value && value.message ? value.message : value)
  text = text.replace(/[A-Za-z]:\\[^\s"'<>]+/g, '<path>')
  text = text.replace(/\/(?:Users|home)\/[^\s"'<>]+/g, '<path>')
  return text.slice(0, 500)
}

function publicReadyError(value) {
  if (!value) return null
  // v0.6.5.1（N2）：对外只给首行摘要，不返回堆栈；完整堆栈只留在内部日志。
  return sanitizeError(String(value).split(/\r?\n/)[0])
}

export function createMemoryHttp({ store, settings, candidateStore = null, reviewStore = null, audit = null, complete = null, l2 = null, l3 = null, conflictStore = null, organize = null, listRuns = null, undoRun = null, log = null, selfStore = null, selfTask = null, usageStore = null, sessionFlags = null, searchIndex = null, getReadyError = null, retryInit = null }) {
  // UI 每次请求都从磁盘读：改面板样式/交互后刷新即可生效，不必重启 dsh。
  //（DSH 应用内浏览器禁用原生对话框，面板交互改用页面内表单。）
  async function loadUi() {
    return readFile(UI_FILE, 'utf8')
  }

  async function listDetail(id) {
    const card = store.getCard(id)
    if (!card) return { status: 404, body: { ok: false, error: '记忆不存在' } }
    const file = path.join(store.cardsDir, card.domain, `${card.id}.md`)
    const relativePath = path.relative(store.root, file).replace(/\\/g, '/')
    // 合并关系：本卡合并过谁 / 本卡被谁合并。
    let mergedFrom = []
    for (let index = store.events.length - 1; index >= 0; index -= 1) {
      const event = store.events[index]
      if (event.type === 'card.merged' && event.claim_id === id) {
        mergedFrom = event.data.merged_from || []
        break
      }
    }
    const mergedSources = store
      .listCards()
      .filter((item) => item && item.merged_into === id && item.status !== 'archived')
      .map((item) => ({ id: item.id, body: item.body }))
    return {
      status: 200,
      body: {
        ok: true,
        card,
        stats: store.statsFor(id),
        path: relativePath,
        merged_from: mergedFrom,
        merged_sources: mergedSources,
        purge_policy: settings.get().purgeMergedPolicy,
      },
    }
  }

  function sanitizeIndexStatus(status) {
    return {
      ...status,
      file: 'index/search.sqlite',
      error: status && status.error ? sanitizeError(status.error) : null,
      warnings: searchIndex && typeof searchIndex.warnings === 'function' ? searchIndex.warnings().map(sanitizeError) : [],
    }
  }

  // ---- v0.4.8.4（P136）：冲突案件详情与裁决 ----
  // 案件里只存了卡片快照；详情页需要显示时间、出处、原文，所以按 id 回查当前卡片。
  function conflictCardDetail(id) {
    const card = store.getCard(id)
    if (!card) return { id, missing: true }
    return {
      id: card.id,
      type: card.type,
      domain: card.domain,
      status: card.status,
      confidence: card.confidence,
      importance_user: card.importance_user,
      starred: Boolean(card.starred),
      body: card.body,
      topic_keys: card.topic_keys || [],
      created_at: card.created_at,
      updated_at: card.updated_at,
      merged_into: card.merged_into || null,
      sources: (card.sources || []).map((source) => ({
        session_id: source.session_id || null,
        event_seq: Number.isInteger(source.event_seq) ? source.event_seq : null,
        quote: String(source.quote || '').slice(0, 600),
        occurred_at: source.occurred_at || null,
      })),
    }
  }

  async function conflictDetail(id) {
    const record = await conflictStore.get(id)
    if (!record) return { status: 404, body: { ok: false, error: '冲突案件不存在' } }
    const cases = Array.isArray(record.cards) ? record.cards : []
    return {
      status: 200,
      body: {
        ok: true,
        case: {
          ...record,
          cards: cases.map((card, index) => ({
            label: String.fromCharCode(65 + index),
            id: card.id,
            body: card.body,
            type: card.type,
            status: card.status,
            detail: conflictCardDetail(card.id),
          })),
        },
      },
    }
  }

  // 把裁决落地到卡片（v0.4.8.9 起支持任意多方与"整编"）：
  // keep/mark-error 按 side 字母（a/b/c…）定位；keep-a/keep-b 保留兼容旧数据；
  // reconcile 用用户重述的命题新建一张 verified 卡（出处=原各方 sources 并集），再把原各方归档；
  // 都保留/不同时期 → 只记录决定（不改卡片，避免静默改动）。
  async function applyConflictDecision(record, { choice, side = null, note = '', text = '', by = 'user' }) {
    const cards = Array.isArray(record.cards) ? record.cards : []
    if (cards.length < 2) throw new Error('案件里不足两张卡片，无法裁决')
    const applied = []
    const skipped = []
    const sideIndex = (value) => {
      if (typeof value !== 'string' || value.length !== 1) return -1
      const index = value.charCodeAt(0) - 97
      return index >= 0 && index < cards.length ? index : -1
    }
    const pickIndex = () => {
      if (choice === 'keep' || choice === 'mark-error') {
        const index = sideIndex(side)
        if (index < 0) throw new Error(`需要指明是哪一方（A/B/C…），收到: ${side}`)
        return index
      }
      if (choice === 'keep-a') return 0
      if (choice === 'keep-b') return 1
      return -1
    }
    let targets = []
    if (choice === 'keep' || choice === 'keep-a' || choice === 'keep-b') {
      const keptIndex = pickIndex()
      targets = cards.filter((_, index) => index !== keptIndex).map((card) => ({ card, to: 'archived' }))
    }
    if (choice === 'mark-error') {
      targets = [{ card: cards[pickIndex()], to: 'disabled' }]
    }
    for (const target of targets) {
      const current = store.getCard(target.card.id)
      if (!current) {
        skipped.push({ id: target.card.id, reason: '卡片已不存在' })
        continue
      }
      if (current.status === 'merged' || current.status === 'archived' || current.status === 'disabled') {
        skipped.push({ id: target.card.id, reason: `当前状态 ${current.status}，无需改动` })
        continue
      }
      const from = current.status
      await store.updateCard(target.card.id, { status: target.to })
      await store.recordEvent(target.card.id, 'conflict.applied', {
        case_id: record.id,
        choice,
        field: 'status',
        from,
        to: target.to,
        by,
        note: String(note || '').slice(0, 300),
      })
      applied.push({ id: target.card.id, field: 'status', from, to: target.to })
    }
    if (choice === 'reconcile') {
      const body = String(text || '').trim()
      if (!body) throw new Error('整编需要先写一条新的说法')
      if (body.length > 2000) throw new Error('整编内容过长（最多 2000 字）')
      const sources = []
      const seen = new Set()
      for (const card of cards) {
        const current = store.getCard(card.id)
        for (const source of (current && current.sources) || []) {
          const key = String(source.session_id || '') + '|' + String(source.event_seq ?? '')
          if (seen.has(key)) continue
          seen.add(key)
          sources.push({ ...source })
          if (sources.length >= 10) break
        }
        if (sources.length >= 10) break
      }
      if (!sources.length) throw new Error('整编失败：原卡片没有可复用的出处，请先在「记忆」里手动新建一条')
      const typeCount = new Map()
      const domainCount = new Map()
      const topicKeys = []
      for (const card of cards) {
        const current = store.getCard(card.id)
        if (!current) continue
        typeCount.set(current.type, (typeCount.get(current.type) || 0) + 1)
        domainCount.set(current.domain, (domainCount.get(current.domain) || 0) + 1)
        for (const key of current.topic_keys || []) {
          if (!topicKeys.includes(key)) topicKeys.push(key)
        }
      }
      const majority = (counts, fallback) => {
        const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1])
        return sorted.length ? sorted[0][0] : fallback
      }
      const created = await store.addCard({
        type: majority(typeCount, 'fact'),
        domain: majority(domainCount, 'user'),
        status: 'active',
        confidence: 'verified',
        origin: 'user',
        topic_keys: topicKeys.slice(0, 8),
        sources,
        body,
      })
      applied.push({ id: created.id, field: 'created', from: null, to: 'active' })
      for (const card of cards) {
        const current = store.getCard(card.id)
        if (!current) {
          skipped.push({ id: card.id, reason: '卡片已不存在' })
          continue
        }
        if (current.status !== 'active') {
          skipped.push({ id: card.id, reason: `当前状态 ${current.status}，无需改动` })
          continue
        }
        await store.updateCard(card.id, { status: 'archived' })
        await store.recordEvent(card.id, 'conflict.applied', {
          case_id: record.id,
          choice,
          field: 'status',
          from: 'active',
          to: 'archived',
          by,
          note: String(note || '').slice(0, 300),
        })
        applied.push({ id: card.id, field: 'status', from: 'active', to: 'archived' })
      }
      await store.recordEvent(created.id, 'conflict.reconciled', {
        case_id: record.id,
        note: String(note || '').slice(0, 300),
        sides: cards.map((card) => card.id),
        sources: sources.length,
      })
    }
    return { applied, skipped }
  }

  async function reopenConflict(record, { by = 'user' } = {}) {
    const applied = record && record.decision && Array.isArray(record.decision.applied) ? record.decision.applied : []
    const restored = []
    const skipped = []
    for (const item of applied) {
      const current = store.getCard(item.id)
      if (!current) {
        skipped.push({ id: item.id, reason: '卡片已不存在' })
        continue
      }
      // v0.4.8.9：撤销"整编"时，整编新建的那张卡归档（软撤销，保留审计），原各方由后面的 status 项恢复。
      if (item.field === 'created') {
        if (current.status !== 'active') {
          skipped.push({ id: item.id, reason: `状态已被改为 ${current.status}，不覆盖` })
          continue
        }
        await store.updateCard(item.id, { status: 'archived' })
        await store.recordEvent(item.id, 'conflict.reopened', {
          case_id: record.id,
          field: 'status',
          from: 'active',
          to: 'archived',
          by,
        })
        restored.push({ id: item.id, field: 'status', from: 'active', to: 'archived' })
        continue
      }
      if (item.field !== 'status') continue
      if (current.status !== item.to) {
        skipped.push({ id: item.id, reason: `状态已被改为 ${current.status}，不覆盖` })
        continue
      }
      await store.updateCard(item.id, { status: item.from })
      await store.recordEvent(item.id, 'conflict.reopened', {
        case_id: record.id,
        field: 'status',
        from: item.to,
        to: item.from,
        by,
      })
      restored.push({ id: item.id, field: 'status', from: item.to, to: item.from })
    }
    return { restored, skipped }
  }

  async function performAction(id, body) {
    const card = store.getCard(id)
    if (!card) return { status: 404, body: { ok: false, error: '记忆不存在' } }
    const action = String(body && body.action ? body.action : '')
    // P87（v0.3.10）：merged 状态是"被合并后的只读态"——不能再改状态/标星，
    // 否则会留下 merged + active 的混合态；要恢复请走 undoMerge。
    if (card.status === 'merged' && ['disable', 'delete', 'enable', 'refute', 'star'].includes(action)) {
      return {
        status: 409,
        body: { ok: false, error: '该记忆已合并到其他记忆，请先撤销合并', code: 'card-merged' },
      }
    }
    try {
      // 幂等（M1.1 P1，M1 复盘 B10）：状态没变化时不再写一次新版本。
      if (action === 'disable' || action === 'delete') {
        if (card.status === 'disabled') return { status: 200, body: { ok: true, changed: false, at: nowIso() } }
        await store.updateCard(id, { status: 'disabled' })
      } else if (action === 'enable') {
        if (card.status === 'active') return { status: 200, body: { ok: true, changed: false, at: nowIso() } }
        const wasRefuted = card.status === 'refuted'
        await store.updateCard(id, { status: 'active' })
        // P21：撤销标错要有独立审计事件，不能只留一条 card.updated。
        if (wasRefuted) {
          await store.recordEvent(id, 'card.unrefuted', { reason: String((body && body.reason) || '').slice(0, 500) })
        }
      } else if (action === 'refute') {
        if (card.status === 'refuted') return { status: 200, body: { ok: true, changed: false, at: nowIso() } }
        const reason = String((body && body.reason) || '').slice(0, 500)
        await store.updateCard(id, { status: 'refuted' })
        await store.recordEvent(id, 'card.refuted', { reason })
      } else if (action === 'star') {
        const raw = body && body.value
        const value = raw === null || raw === undefined || raw === 0 ? null : Math.max(1, Math.min(5, Number(raw) || 0))
        if (value === (card.importance_user === undefined ? null : card.importance_user)) {
          return { status: 200, body: { ok: true, changed: false, at: nowIso() } }
        }
        await store.updateCard(id, { importance_user: value })
      } else if (action === 'purge') {
        // P84/D132：抹除"合并结果卡"时按设置决定——block 拒绝并提示；cascade 连同原卡一起抹除。
        const policy = settings.get().purgeMergedPolicy === 'cascade' ? 'cascade' : 'block'
        const mergedSources = store
          .listCards()
          .filter((item) => item && item.merged_into === id && item.status !== 'archived')
          .map((item) => item.id)
        const wantCascade = Boolean(body && body.cascade === true) || policy === 'cascade'
        if (mergedSources.length > 0 && !wantCascade) {
          return {
            status: 409,
            body: {
              ok: false,
              error: '该记忆是合并结果，直接抹除会让被合并的原卡失去指向（可撤销合并，或改用 cascade）',
              code: 'card-has-merged-sources',
              policy,
              merged_ids: mergedSources,
            },
          }
        }
        const result = await store.purgeCard(id, { cascade: wantCascade })
        return { status: 200, body: { ok: true, changed: true, purged: result.purged, cascade: result.cascade, at: nowIso() } }
      } else {
        return { status: 400, body: { ok: false, error: `未知操作: ${action}` } }
      }
      return { status: 200, body: { ok: true, changed: true, at: nowIso() } }
    } catch (err) {
      return { status: 500, body: { ok: false, error: sanitizeError(err) } }
    }
  }

  // D133（v0.3.12）：改类型是元数据修订——AI/用户都可以做，带审计、可再改回。
  // 只改类型不改正文；跨类型时同步处理日期标注：转入 event 需要事件日期（未知则标"未知"，不自动过期），
  // 转出 event 时把事件日期降级成普通日期括注，信息不丢。
  async function retypeCard(id, body = {}) {
    const card = store.getCard(id)
    if (!card) return { status: 404, body: { ok: false, error: '记忆不存在' } }
    if (card.status === 'merged') {
      return { status: 409, body: { ok: false, code: 'card-merged', error: '该记忆已合并到其他记忆，请先撤销合并' } }
    }
    const state = memoryState(settings.get())
    if (state === 'disabled' || state === 'off') {
      return { status: 409, body: { ok: false, code: 'memory-disabled', error: '记忆总开关已关闭（或读写均关），无法修改类型。' } }
    }
    const to = String(body.type || '')
    const typeSet = new Set(['fact', 'preference', 'agreement', 'event', 'self', 'relation'])
    if (!typeSet.has(to)) return { status: 400, body: { ok: false, code: 'invalid-type', error: '未知记忆类型' } }
    const from = card.type
    if (from === to) return { status: 200, body: { ok: true, changed: false, card } }
    const reason = String(body.reason || '').slice(0, 500) || '面板手动修改'
    const cleaned = stripTimeAnnotation(card.body)
    let nextBody = card.body
    if (to === 'event') {
      const rawDate = String(body.event_date || '').trim().slice(0, 10)
      nextBody = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
        ? markEventDate(`${cleaned}（${rawDate}）`)
        : `${cleaned}（事件日期 未知）`
    } else if (from === 'event') {
      const date = cardEventDate(card)
      nextBody = date ? `${cleaned}（${date}）` : cleaned
    }
    try {
      const updated = await store.retypeCard(id, to, { reason, by: 'user', body: nextBody })
      return { status: 200, body: { ok: true, changed: true, card: updated, from, to } }
    } catch (err) {
      return { status: 500, body: { ok: false, error: sanitizeError(err) } }
    }
  }

  async function createCard(body = {}) {
    // 手动建卡 = 用户主权（D92）：不受 writeEnabled 限制，但总开关关闭/读写均关时不生效（显示提示）。
    const state = memoryState(settings.get())
    if (state === 'disabled' || state === 'off') {
      return {
        status: 409,
        body: { ok: false, code: 'memory-disabled', error: '记忆总开关已关闭（或读写均关），面板建卡不会生效。可先 /memory on 打开。' },
      }
    }
    const typeSet = new Set(['fact', 'preference', 'agreement', 'event', 'self', 'relation'])
    const domainSet = new Set(['user', 'self', 'relation'])
    const type = typeSet.has(body.type) ? body.type : 'fact'
    const domain = domainSet.has(body.domain) ? body.domain : 'user'
    const text = String(body.body || '').trim()
    if (!text) return { status: 400, body: { ok: false, error: '命题不能为空' } }
    const topicKeys = Array.isArray(body.topic_keys)
      ? body.topic_keys.map((key) => String(key || '').trim()).filter(Boolean).slice(0, 8)
      : []
    const importance =
      body.importance_user === null || body.importance_user === undefined
        ? null
        : Math.max(1, Math.min(5, Number(body.importance_user) || 0))
    try {
      const card = await store.addCard({
        type,
        domain,
        status: 'active',
        confidence: 'verified',
        importance_user: importance,
        situation: Array.isArray(body.situation) ? body.situation.map(String).slice(0, 8) : [],
        topic_keys: topicKeys.length ? topicKeys : [],
        // 手动创建没有对话原文可引用：用一条显式的"手动来源"，避免空 sources 校验失败。
        sources: [
          { session_id: 'manual', event_seq: 0, quote: '（用户手动创建）', occurred_at: nowIso() },
        ],
        body: text,
      })
      return {
        status: 200,
        body: {
          ok: true,
          card,
          note: state === 'read-only' ? '写入开关已关闭；手动建卡已保存（手动操作不受写入开关限制）。' : undefined,
        },
      }
    } catch (err) {
      return { status: 500, body: { ok: false, error: sanitizeError(err) } }
    }
  }

  // 候选转正闭环（v0.3.3）：候选是 L3 暂存区的 hypothesized 记录，用户接受后才写成 L1 记忆卡。
  // v0.3.6（P61/D120）：支持按状态查询（hypothesized | rejected | all）；"忽略"只是状态，可恢复。
  async function listCandidates(status = 'hypothesized') {
    if (!candidateStore) return { status: 200, body: { ok: true, candidates: [], pending: 0, counts: {} } }
    const records = await candidateStore.list()
    const counts = { hypothesized: 0, accepted: 0, rejected: 0, duplicate: 0 }
    for (const record of records) {
      if (record && counts[record.status] !== undefined) counts[record.status] += 1
    }
    const wanted = status === 'all' ? records : records.filter((record) => record && record.status === status)
    const sorted = wanted
      .slice()
      .sort((a, b) =>
        String((b.source && b.source.observed_at) || '').localeCompare(String((a.source && a.source.observed_at) || '')),
      )
    return { status: 200, body: { ok: true, candidates: sorted, pending: counts.hypothesized, counts, filter: status } }
  }

  async function acceptCandidate(id, body = {}, { by = 'user' } = {}) {
    if (!candidateStore) return { status: 404, body: { ok: false, error: '候选区未启用' } }
    const candidate = await candidateStore.get(id)
    if (!candidate) return { status: 404, body: { ok: false, error: '候选不存在' } }
    // P152（v0.4.8.12）：状态校验不再"读后就用"，统一改由 update 的 expectStatus 条件写完成，
    // 避免两标签页同时接受/忽略时互相覆盖。
    if (candidate.status !== 'hypothesized') {
      return { status: 409, body: { ok: false, code: 'candidate-decided', error: '这条候选已经处理过了' } }
    }
    const state = memoryState(settings.get())
    if (state === 'disabled' || state === 'off') {
      return {
        status: 409,
        body: { ok: false, code: 'memory-disabled', error: '记忆总开关已关闭（或读写均关），候选无法转正。可先 /memory on 打开。' },
      }
    }
    const typeSet = new Set(['fact', 'preference', 'agreement', 'event', 'self', 'relation'])
    const type = typeSet.has(body.type) ? body.type : typeSet.has(candidate.type) ? candidate.type : 'fact'
    const domain = type === 'relation' ? 'relation' : 'user'
    const text = String(body.body || candidate.claim || '').trim()
    if (!text) return { status: 400, body: { ok: false, error: '命题不能为空' } }
    const topicKeys = Array.isArray(body.topic_keys)
      ? body.topic_keys.map((key) => String(key || '').trim()).filter(Boolean).slice(0, 8)
      : Array.isArray(candidate.topic_keys)
        ? candidate.topic_keys.slice(0, 8)
        : []
    // v0.5.0（P157/CR-2）：优先用候选自带的逐字 quote；模型只给了转述时降级为 inferred，
    // 不再把 rationale 当"原文"并标 verified（D69：quote 必须是原文连续子串）。
    const quote = String(candidate.quote || candidate.rationale || candidate.claim || '（观察器候选）').slice(0, 300)
    const quoteIsVerbatim = Boolean(candidate.quote) && candidate.quote_source !== 'missing'
    const confidence = quoteIsVerbatim || body.body ? 'verified' : 'inferred'
    // 语气与情绪（v0.3.3 P33/P34）：语气进 situation 供模型理解；明确情绪写成事件级 emotion（带 evidence）。
    const situation = []
    if (candidate.tone && candidate.tone !== 'statement') situation.push(`语气:${String(candidate.tone).slice(0, 20)}`)
    if (candidate.claim_kind === 'style') situation.push('表达风格')
    if (!quoteIsVerbatim) situation.push('依据非原文（历史候选）')
    let emotion = null
    if (candidate.emotion && candidate.emotion.presence && candidate.emotion.presence !== 'unknown') {
      emotion = {
        presence: candidate.emotion.presence,
        valence: candidate.emotion.valence || 'neutral',
        intensity: Number.isInteger(candidate.emotion.intensity) ? candidate.emotion.intensity : 0,
        label: String(candidate.emotion.label || '').slice(0, 20),
        evidence: quote,
      }
    }
    // 先占位：占不到说明刚被别人处理了（忽略/接受/合并），直接 409；占位成功后建卡，避免"卡建了、候选却被忽略"。
    try {
      await candidateStore.update(id, { status: 'merging', claimed_at: nowIso(), claimed_by: by }, { expectStatus: 'hypothesized' })
    } catch (err) {
      if (err && err.code === 'candidate-status-changed') {
        return { status: 409, body: { ok: false, code: 'candidate-decided', error: '这条候选已经处理过了' } }
      }
      return { status: 500, body: { ok: false, error: sanitizeError(err) } }
    }
    let card
    try {
      card = await store.addCard({
        type,
        domain,
        status: 'active',
        confidence,
        importance_user: null,
        situation,
        emotion,
        topic_keys: topicKeys,
        sources: [
          {
            session_id: (candidate.source && candidate.source.session_id) || 'observer',
            event_seq: Number.isInteger(candidate.source && candidate.source.event_seq) ? candidate.source.event_seq : 0,
            quote,
            occurred_at: (candidate.source && candidate.source.observed_at) || nowIso(),
          },
        ],
        body: text,
      })
    } catch (err) {
      // 建卡失败 → 释放占位，不能把候选卡死在 merging。
      try {
        await candidateStore.update(id, { status: 'hypothesized', claimed_at: null, claimed_by: null }, { expectStatus: 'merging' })
      } catch {
        /* 回滚失败留待人工处理 */
      }
      return { status: 500, body: { ok: false, error: sanitizeError(err) } }
    }
    let updated
    try {
      updated = await candidateStore.update(
        id,
        {
          status: 'accepted',
          decided_at: nowIso(),
          decided_by: by,
          auto_accept: by === 'auto',
          card_id: card.id,
          claimed_at: null,
          claimed_by: null,
        },
        { expectStatus: 'merging' },
      )
    } catch (err) {
      return {
        status: 500,
        body: { ok: false, error: '记忆卡已生成，但候选状态落定失败：' + sanitizeError(err), card },
      }
    }
    await store.recordEvent(card.id, 'candidate.accepted', { candidate_id: id, by, confidence })
    return { status: 200, body: { ok: true, card, candidate: updated } }
  }

  // v0.5.10（D175）：候选分诊。只读，不写任何候选状态。
  async function triageCandidatesApi() {
    if (!candidateStore) {
      return {
        status: 200,
        body: {
          ok: true,
          total: 0,
          counts: { needs_review: 0, low_priority: 0 },
          groups: { needs_review: [], low_priority: [] },
          records: [],
          auto: { enabled: false, eligible: [], count: 0, dailyUsed: 0, dailyMax: 0 },
        },
      }
    }
    const state = settings.get()
    const records = await candidateStore.list()
    const triage = triageCandidates(records, { autoAcceptEnabled: Boolean(state.candidateAutoAcceptEnabled) })
    const dailyUsed = dailyAutoAcceptCount(records)
    const dailyMax = Number.isInteger(state.candidateAutoAcceptDailyMax) ? state.candidateAutoAcceptDailyMax : 10
    return {
      status: 200,
      body: {
        ok: true,
        ...triage,
        auto: { ...triage.auto, dailyUsed, dailyMax, remaining: Math.max(0, dailyMax - dailyUsed) },
      },
    }
  }

  function dailyAutoAcceptCount(records) {
    const today = beijingDay(nowIso())
    if (!today) return 0
    return (Array.isArray(records) ? records : []).filter(
      (record) =>
        record &&
        record.status === 'accepted' &&
        record.decided_by === 'auto' &&
        beijingDay(record.decided_at) === today,
    ).length
  }

  // 高置信自动转正：默认只预演（dryRun !== false），真正执行必须 enabled + dryRun:false。
  // 这里不自己建卡，复用 acceptCandidate，保证和手动接受走同一条事务路径。
  async function autoAcceptCandidates(def = {}) {
    if (!candidateStore) return { status: 404, body: { ok: false, error: '候选区未启用' } }
    const state = settings.get()
    const enabled = Boolean(state.candidateAutoAcceptEnabled)
    const dryRun = def.dryRun !== false
    if (!dryRun && !enabled) {
      return { status: 409, body: { ok: false, code: 'auto-disabled', error: '自动转正未开启' } }
    }
    const records = await candidateStore.list()
    const triage = triageCandidates(records, { autoAcceptEnabled: enabled })
    const dailyMax = Number.isInteger(state.candidateAutoAcceptDailyMax) ? state.candidateAutoAcceptDailyMax : 10
    const dailyUsed = dailyAutoAcceptCount(records)
    const remaining = Math.max(0, dailyMax - dailyUsed)
    const candidateById = new Map(records.map((record) => [record.id, record]))
    const eligible = triage.auto.eligible
      .map((id) => candidateById.get(id))
      .filter(Boolean)
      .map((record) => ({
        id: record.id,
        claim: record.claim,
        type: record.type,
        reason: autoAcceptCheck(record).reason,
      }))
    if (dryRun) {
      return {
        status: 200,
        body: {
          ok: true,
          dryRun: true,
          enabled,
          eligible,
          eligibleCount: eligible.length,
          dailyUsed,
          dailyMax,
          remaining,
          preview: eligible.slice(0, remaining),
        },
      }
    }
    const selected = triage.auto.eligible.slice(0, remaining)
    const results = []
    for (const id of selected) {
      const current = await candidateStore.get(id)
      if (!current || !autoAcceptCheck(current).eligible) {
        results.push({ id, ok: false, error: '重新检查后不再符合条件' })
        continue
      }
      const result = await acceptCandidate(id, {}, { by: 'auto' })
      results.push({
        id,
        ok: result.status === 200,
        card_id: result.body && result.body.card ? result.body.card.id : null,
        error: result.status === 200 ? null : String((result.body && result.body.error) || '转正失败'),
      })
    }
    const accepted = results.filter((item) => item.ok).length
    try {
      if (typeof log === 'function') log('candidates.auto_accept', { accepted, attempted: selected.length, dailyUsed, dailyMax })
    } catch {
      /* 日志不影响主流程 */
    }
    return {
      status: 200,
      body: { ok: true, dryRun: false, enabled, accepted, attempted: selected.length, results, dailyUsed, dailyMax },
    }
  }

  async function rejectCandidate(id, body = {}) {
    if (!candidateStore) return { status: 404, body: { ok: false, error: '候选区未启用' } }
    const candidate = await candidateStore.get(id)
    if (!candidate) return { status: 404, body: { ok: false, error: '候选不存在' } }
    let updated
    try {
      updated = await candidateStore.update(
        id,
        {
          status: 'rejected',
          decided_at: nowIso(),
          decided_by: 'user',
          reason: String(body.reason || '').slice(0, 200),
        },
        { expectStatus: 'hypothesized' },
      )
    } catch (err) {
      if (err && err.code === 'candidate-status-changed') {
        return { status: 409, body: { ok: false, code: 'candidate-decided', error: '这条候选已经处理过了' } }
      }
      return { status: 500, body: { ok: false, error: sanitizeError(err) } }
    }
    // P153（v0.4.8.12）：忽略也是"决定"，写审计事件，便于追溯"为什么这条没进记忆"。
    try {
      await store.recordEvent(id, 'candidate.rejected', {
        candidate_id: id,
        reason: String(body.reason || '').slice(0, 200),
        by: 'user',
      })
    } catch {
      /* 审计失败不影响主流程 */
    }
    return { status: 200, body: { ok: true, candidate: updated } }
  }

  // 候选标错（v0.5.0 P158/D156）：候选不只有"接受/忽略"——"标错"表示这条说法本身是错的，
  // 不该进记忆，且应留下负面证据（后续再出现同类说法可参考）。先落 rejected + reason:'refuted'，
  // 写 candidate.refuted 事件；负证据卡等 CR-2 补上原文 quote 后再做（D69 约束，见 docs/48 §十一）。
  async function refuteCandidate(id, body = {}) {
    if (!candidateStore) return { status: 404, body: { ok: false, error: '候选区未启用' } }
    const candidate = await candidateStore.get(id)
    if (!candidate) return { status: 404, body: { ok: false, error: '候选不存在' } }
    const note = String(body.note || body.reason || '').slice(0, 200)
    let updated
    try {
      updated = await candidateStore.update(
        id,
        {
          status: 'rejected',
          decided_at: nowIso(),
          decided_by: 'user',
          reason: 'refuted',
          refuted_at: nowIso(),
          refute_note: note,
        },
        { expectStatus: 'hypothesized' },
      )
    } catch (err) {
      if (err && err.code === 'candidate-status-changed') {
        return { status: 409, body: { ok: false, code: 'candidate-decided', error: '这条候选已经处理过了' } }
      }
      return { status: 500, body: { ok: false, error: sanitizeError(err) } }
    }
    try {
      await store.recordEvent(id, 'candidate.refuted', { candidate_id: id, note, by: 'user' })
    } catch {
      /* 审计失败不影响主流程 */
    }
    return { status: 200, body: { ok: true, candidate: updated } }
  }

  // 候选恢复（v0.3.6 P61/D120）：忽略是状态不是删除，允许把 rejected 改回 hypothesized。
  // 只恢复状态，不重跑观察、不自动转正；文件与依据原样保留，可审计。
  async function restoreCandidate(id) {
    if (!candidateStore) return { status: 404, body: { ok: false, error: '候选区未启用' } }
    const candidate = await candidateStore.get(id)
    if (!candidate) return { status: 404, body: { ok: false, error: '候选不存在' } }
    let updated
    try {
      // P152：条件写——只有仍是 rejected 才能恢复；若期间刚被接受（已建卡），不能把 accepted 覆盖回去。
      updated = await candidateStore.update(
        id,
        {
          status: 'hypothesized',
          restored_at: nowIso(),
          decided_at: null,
          decided_by: 'user',
          ignored_at: null,
          ignore_reason: null,
          ignore_rule: null,
          ignore_signals: null,
        },
        { expectStatus: 'rejected' },
      )
    } catch (err) {
      if (err && err.code === 'candidate-status-changed') {
        return { status: 409, body: { ok: false, code: 'candidate-not-restorable', error: '只有已忽略的候选可以恢复（当前状态已变化）' } }
      }
      return { status: 500, body: { ok: false, error: sanitizeError(err) } }
    }
    try {
      await store.recordEvent(id, 'candidate.restored', { candidate_id: id, by: 'user' })
    } catch {
      /* 审计失败不影响主流程 */
    }
    return { status: 200, body: { ok: true, candidate: updated } }
  }
  // v0.5.12（D177）：把“无原话 + 短碎片 + 任务/界面词”的候选软忽略。
  // 不删除文件；rejected 可在面板恢复。dryRun 默认 true，只有显式 false 才落盘。
  async function autoIgnoreCandidates(def = {}) {
    if (!candidateStore) return { status: 404, body: { ok: false, error: '候选区未启用' } }
    let records = []
    try {
      records = await candidateStore.list()
    } catch (err) {
      return { status: 500, body: { ok: false, error: sanitizeError(err) } }
    }
    const eligible = filterIgnoreCandidates(records)
    const preview = eligible.map((item) => ({ id: item.id, claim: item.claim, reason: item.reason, rule: item.rule, signals: item.signals }))
    if (def.dryRun !== false) {
      return { status: 200, body: { ok: true, dryRun: true, count: eligible.length, eligible: preview } }
    }
    const results = []
    let ignored = 0
    for (const item of eligible) {
      try {
        const updated = await candidateStore.update(
          item.id,
          {
            status: 'rejected',
            decided_at: nowIso(),
            decided_by: 'auto-ignore',
            ignored_at: nowIso(),
            reason: 'auto_ignored',
            ignore_reason: item.reason,
            ignore_rule: item.rule,
            ignore_signals: item.signals,
          },
          { expectStatus: 'hypothesized' },
        )
        if (updated) {
          ignored += 1
          try {
            await store.recordEvent(item.id, 'candidate.auto_ignored', {
              reason: item.reason,
              rule: item.rule,
              signals: item.signals,
              claim: item.claim,
              by: 'user',
            })
          } catch {
            /* 审计失败不影响主流程 */
          }
        }
        results.push({ id: item.id, ok: Boolean(updated) })
      } catch (err) {
        results.push({ id: item.id, ok: false, error: sanitizeError(err) })
      }
    }
    return { status: 200, body: { ok: true, dryRun: false, count: eligible.length, ignored, results } }
  }

  // v0.5.7（审查 B-2）：候选合并只走一条事务路径——先逐条占位 merging（条件写），
  // 建卡成功后再逐条落 accepted；任一步失败都释放占位，避免“卡建了、候选还在 hypothesized”。
  async function claimCandidates(records, by) {
    const claimed = []
    try {
      for (const record of records) {
        const locked = await candidateStore.update(
          record.id,
          { status: 'merging', claimed_at: nowIso(), claimed_by: by },
          { expectStatus: 'hypothesized' },
        )
        if (!locked) throw new Error('候选已变化')
        claimed.push(locked)
      }
      return claimed
    } catch (err) {
      await releaseCandidates(claimed)
      const error = new Error('候选已变化（正在被处理），跳过')
      error.code = 'candidate-claim-failed'
      error.cause = err
      throw error
    }
  }

  async function releaseCandidates(claimed) {
    for (const candidate of claimed) {
      try {
        await candidateStore.update(
          candidate.id,
          { status: 'hypothesized', claimed_at: null, claimed_by: null },
          { expectStatus: 'merging' },
        )
      } catch {
        /* 回滚失败留待人工处理 */
      }
    }
  }

  async function settleCandidates(claimed, card, by) {
    for (const candidate of claimed) {
      await candidateStore.update(
        candidate.id,
        { status: 'accepted', card_id: card.id, decided_at: nowIso(), claimed_at: null, claimed_by: null },
        { expectStatus: 'merging' },
      )
      await store.recordEvent(card.id, 'candidate.merged', { candidate_id: candidate.id, by })
    }
  }

  // 候选合并（v0.3.4 扩展）：自查把"同一件事的多个候选"合并成一条综合候选，用户应用后
  // 生成一张 AI 归纳卡（confidence=hypothesized、origin=ai_observed），原候选标 accepted。
  // 迁移性质：不删除候选文件，可追溯；卡片可删/可否认。
  async function applyCandidateMerge(suggestion) {
    if (!candidateStore) throw new Error('候选区未启用')
    const ids = Array.isArray(suggestion.ids) ? suggestion.ids.map(String) : []
    const fresh = []
    for (const id of ids) {
      const candidate = await candidateStore.get(id)
      if (candidate && candidate.status === 'hypothesized') fresh.push(candidate)
    }
    if (fresh.length < 2) throw new Error('候选已变化（不足 2 条仍待转正），跳过')
    const sources = fresh.map((candidate) => {
      const meta = candidate.source || {}
      return {
        session_id: String(meta.session_id || `candidate:${candidate.id}`).slice(0, 120),
        event_seq: Number.isFinite(Number(meta.event_seq)) ? Number(meta.event_seq) : 0,
        quote: String(candidate.rationale || candidate.claim || '').slice(0, 300) || String(candidate.claim || '').slice(0, 300),
        occurred_at: meta.observed_at || nowIso(),
      }
    })
    const topicKeys = []
    for (const candidate of fresh) {
      for (const key of candidate.topic_keys || []) {
        if (key && !topicKeys.includes(key)) topicKeys.push(key)
      }
    }
    const type = suggestion.type || (fresh[0].claim_kind === 'preference' ? 'preference' : fresh[0].claim_kind || 'fact')
    const domain = type === 'relation' || type === 'agreement' ? 'relation' : 'user'
    // v0.4.8.12（P152/D155）：与手动接受一致，先逐条占位（merging）再建卡；占不到就整体放弃，
    // 避免"卡建了、候选却在另一标签页被忽略"的竞态。
    const claimed = await claimCandidates(fresh, 'audit')
    let card
    try {
      card = await store.addCard({
        type,
        domain,
        status: 'active',
        confidence: 'hypothesized',
        importance_user: null,
        situation: ['AI 归纳（自查合并）'],
        topic_keys: topicKeys.slice(0, 8),
        sources,
        body: String(suggestion.proposed_claim || '').slice(0, 500),
        origin: 'ai_observed',
      })
    } catch (err) {
      await releaseCandidates(claimed)
      throw err
    }
    for (const candidate of claimed) {
      try {
        await candidateStore.update(
          candidate.id,
          { status: 'accepted', card_id: card.id, decided_at: nowIso(), claimed_at: null, claimed_by: null },
          { expectStatus: 'merging' },
        )
        await store.recordEvent(card.id, 'candidate.accepted', { candidate_id: candidate.id, by: 'audit' })
      } catch {
        // 卡已建，单条落定失败时继续处理其它候选（不中断整组）。
      }
    }
    return { ids: fresh.map((candidate) => candidate.id), card: card.id }
  }

  // 应用自查建议（v0.3.3 第 3/6 项；v0.3.4 起含候选合并）：逐条合并建议都走 store.mergeCards（B 方案：
  // 新建综合卡、原卡 merged、证据不删、可撤销）；卡片已变化（不存在/非 active）的建议跳过并回报，不强行合并。
  async function applyReview(review) {
    // P87（v0.3.10）：幂等——已处理过的建议不能再次应用（否则会覆盖 applied 审计、重复建卡）。
    if (!review || review.status !== 'pending') {
      return {
        status: 409,
        body: { ok: false, error: '该建议已处理过（或已忽略），不能重复应用', code: 'review-not-pending', status: review && review.status },
      }
    }
    const applied = []
    const failed = []
    for (const merge of review.merges || []) {
      const ids = (merge.ids || []).filter((id) => {
        const card = store.getCard(id)
        return Boolean(card) && card.status === 'active'
      })
      if (ids.length < 2) {
        failed.push({ ids: merge.ids || [], error: '卡片已变化（不存在或不是 active），跳过' })
        continue
      }
      try {
        const result = await store.mergeCards({
          primaryId: ids[0],
          mergedIds: ids.slice(1),
          body: merge.proposed_proposition,
          reason: `模型自查建议（coverage=${merge.coverage || 'high'}）`,
          by: 'audit',
          similarity: null,
        })
        applied.push({ ids, card: result.primary.id })
      } catch (err) {
        failed.push({ ids, error: sanitizeError(err) })
      }
    }
    for (const candidateMerge of review.candidate_merges || []) {
      try {
        const result = await applyCandidateMerge(candidateMerge)
        applied.push({ ...result, candidateMerge: true })
      } catch (err) {
        failed.push({ ids: candidateMerge.ids || [], error: sanitizeError(err) })
      }
    }
    // v0.5.13（D178）：自查兜底——模型标成可疑的候选，再过一次零模型规则；
    // 命中才软忽略，保留文件与来源，可在「已忽略」恢复。
    const ignoredSuspects = []
    for (const suspect of review.suspects || []) {
      if (!candidateStore) break
      const id = String((suspect && suspect.id) || '')
      if (!id) continue
      const candidate = await candidateStore.get(id)
      if (!candidate || candidate.status !== 'hypothesized') continue
      const verdict = classifyCandidate(candidate)
      if (!verdict.ignore) continue
      const at = nowIso()
      try {
        await candidateStore.update(
          id,
          {
            status: 'rejected',
            decided_at: at,
            decided_by: 'auto-ignore',
            ignored_at: at,
            reason: 'auto_ignored',
            ignore_reason: verdict.reason,
            ignore_rule: verdict.rule,
            ignore_signals: verdict.signals,
          },
          { expectStatus: 'hypothesized' },
        )
        ignoredSuspects.push({ id, claim: candidate.claim, reason: verdict.reason, rule: verdict.rule })
      } catch (err) {
        failed.push({ ids: [id], error: sanitizeError(err) })
      }
    }
    const review2 = await reviewStore.update(review.id, {
      status: 'applied',
      applied,
      failed,
      ignored_suspects: ignoredSuspects,
      applied_at: nowIso(),
    })
    return { status: 200, body: { ok: true, applied, failed, ignored_suspects: ignoredSuspects, review: review2 } }
  }

  // 手动合并（16 §八 / 18 第 7 项）：低相似度先提示，用户确认后 override 才执行。
  // 误合并防护：命题不自动拼接（body 由调用方给定或用主卡原文）；不删证据；可撤销。
  async function mergeManual(body = {}) {
    const primaryId = String(body.primaryId || '')
    const mergedIds = Array.isArray(body.mergedIds) ? body.mergedIds.map(String).filter(Boolean) : []
    if (!primaryId || mergedIds.length === 0) {
      return { status: 400, body: { ok: false, error: '需要 primaryId 与 mergedIds' } }
    }
    const primary = store.getCard(primaryId)
    if (!primary) return { status: 404, body: { ok: false, error: '主记忆不存在' } }
    let similarity = 0
    for (const id of mergedIds) {
      const card = store.getCard(id)
      if (!card) return { status: 404, body: { ok: false, error: `被合并记忆不存在: ${id}` } }
      if (card.domain !== primary.domain) {
        return { status: 400, body: { ok: false, error: '只能合并同域记忆' } }
      }
      const sim = similarityOf(primary, { body: card.body, topic_keys: card.topic_keys })
      similarity = Math.max(similarity, sim.score)
    }
    const override = body.override === true
    if (similarity < LOW_SIMILARITY_WARN && !override) {
      return {
        status: 409,
        body: {
          ok: false,
          code: 'low-similarity',
          similarity: Number(similarity.toFixed(2)),
          canOverride: true,
          error: `两张卡关联不明显（相似度 ${similarity.toFixed(2)}），确认要合并吗？也可以只建立关联。`,
        },
      }
    }
    try {
      const result = await store.mergeCards({
        primaryId,
        mergedIds,
        body: body.body,
        reason: String(body.reason || '').slice(0, 500),
        by: 'manual',
        similarity: Number(similarity.toFixed(2)),
        override,
      })
      return { status: 200, body: { ok: true, ...result } }
    } catch (err) {
      return { status: 500, body: { ok: false, error: sanitizeError(err) } }
    }
  }

  async function unmergeCard(id) {
    try {
      const result = await store.undoMerge(id)
      return { status: 200, body: { ok: true, ...result } }
    } catch (err) {
      return { status: 400, body: { ok: false, error: sanitizeError(err) } }
    }
  }

  // ---- 候选多选合并后接受（v0.3.7 P61-④ / D123） ----
  // 三档融合：economy=最长一条（0 token）；balance=最长 + 其余候选独有短句括号补充（0 token）；
  // thorough=一次轻量模型调用（失败回退 balance，不阻断流程）。弹窗里的命题始终可编辑。
  const FUSION_SYSTEM =
    '你是记忆整理助手。把多条候选记忆融合成一句自然、第三人称的命题，以"用户"作主语，保留全部独有信息（尤其是喜好/厌恶的方向），不要改变原意。只输出一句命题，不要解释。'

  function normalizeCandidateType(value) {
    const typeSet = new Set(['fact', 'preference', 'agreement', 'event', 'self', 'relation'])
    return typeSet.has(value) ? value : 'fact'
  }

  function candidateDomain(type) {
    return type === 'relation' || type === 'agreement' ? 'relation' : 'user'
  }

  function uniqueFragments(claim, longest) {
    return String(claim || '')
      .split(/[，,；;。！？!?]/)
      .map((part) => part.trim())
      .filter((part) => part.length >= 2 && !longest.includes(part))
  }

  function localFusionClaim(candidates, level = 'economy') {
    const sorted = [...candidates].sort((a, b) => String(b.claim || '').length - String(a.claim || '').length)
    const longest = String((sorted[0] && sorted[0].claim) || '').trim()
    if (level !== 'balance' || sorted.length < 2) return longest
    const extras = []
    for (const candidate of sorted.slice(1)) {
      const parts = uniqueFragments(candidate.claim, longest)
      if (parts.length) extras.push(parts.join('；'))
    }
    return extras.length ? `${longest}（补充：${extras.join('；')}）` : longest
  }

  // D133（v0.3.12）：同域内允许跨类型合并。类型只是启发式标签，且会随情境漂移；
  // 合并是用户显式确认的动作，不该被"同类型"卡住。跨域仍然禁止（user/self/relation 的语义不同）。
  function defaultMergedType(types) {
    const order = ['event', 'preference', 'agreement', 'relation', 'self', 'fact']
    for (const type of order) if (types.includes(type)) return type
    return 'fact'
  }

  // 合并前校验：≥2 条、全部仍待转正、同域；返回候选记录或错误码。
  async function fetchMergeableCandidates(ids) {
    const unique = []
    for (const raw of Array.isArray(ids) ? ids : []) {
      const id = String(raw || '')
      if (id && !unique.includes(id)) unique.push(id)
    }
    const records = []
    for (const id of unique) {
      const candidate = candidateStore ? await candidateStore.get(id) : null
      if (!candidate) return { error: { status: 404, code: 'candidate-not-pending', message: '有候选不存在，请刷新后重试' } }
      records.push(candidate)
    }
    if (records.length < 2) return { error: { status: 400, code: 'too-few', message: '至少选择 2 条候选才能合并' } }
    const notPending = records.filter((record) => record.status !== 'hypothesized').map((record) => record.id)
    if (notPending.length) {
      return { error: { status: 409, code: 'candidate-not-pending', message: '有候选已经处理过，请刷新后重试', ids: notPending } }
    }
    const types = records.map((record) => normalizeCandidateType(record.type))
    const domains = types.map((type) => candidateDomain(type))
    if (new Set(domains).size > 1) {
      return { error: { status: 400, code: 'mixed-domain', message: '只能合并同一领域（用户/关系）的候选' } }
    }
    return { records, type: defaultMergedType(types), types, domain: domains[0] }
  }

  async function mergePreview(body = {}) {
    if (!candidateStore) return { status: 404, body: { ok: false, error: '候选区未启用' } }
    const level = ['economy', 'balance', 'thorough'].includes(body.level) ? body.level : 'balance'
    const fetched = await fetchMergeableCandidates(body.ids || [])
    if (fetched.error) {
      return { status: fetched.error.status, body: { ok: false, code: fetched.error.code, ids: fetched.error.ids, error: fetched.error.message } }
    }
    let claim = localFusionClaim(fetched.records, level)
    let fallback = false
    if (level === 'thorough') {
      // balance 版先算好，模型不可用/失败时直接回退，弹窗不会空着。
      claim = localFusionClaim(fetched.records, 'balance')
      if (typeof complete === 'function') {
        try {
          const prompt = fetched.records
            .map((record, index) => `${index + 1}. ${record.claim}${record.rationale ? `（依据：${record.rationale}）` : ''}`)
            .join('\n')
          const result = await complete({ system: FUSION_SYSTEM, prompt: `候选记忆：\n${prompt}\n\n请融合成一句命题。`, usageKind: 'merge.preview' })
          const { text, usage } = normalizeCompletion(result)
          if (usage && typeof log === 'function') log('merge.preview.usage', { usage })
          const firstLine = String(text || '')
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find(Boolean) || ''
          const fused = firstLine.replace(/^["「『]+|["」』]+$/g, '').trim()
          if (fused.length >= 4) claim = fused
          else fallback = true
        } catch {
          fallback = true
        }
      } else {
        fallback = true
      }
    }
    return {
      status: 200,
      body: {
        ok: true,
        claim,
        level,
        fallback,
        sourceCount: fetched.records.length,
        type: fetched.type,
        domain: fetched.domain,
      },
    }
  }

  async function mergeCandidates(body = {}) {
    if (!candidateStore) return { status: 404, body: { ok: false, error: '候选区未启用' } }
    const state = memoryState(settings.get())
    if (state === 'disabled' || state === 'off') {
      return { status: 409, body: { ok: false, code: 'memory-disabled', error: '记忆总开关已关闭（或读写均关），候选无法转正。' } }
    }
    const fetched = await fetchMergeableCandidates(body.ids || [])
    if (fetched.error) {
      return { status: fetched.error.status, body: { ok: false, code: fetched.error.code, ids: fetched.error.ids, error: fetched.error.message } }
    }
    const type = body.type ? normalizeCandidateType(body.type) : fetched.type
    const domain = candidateDomain(type)
    if (domain !== fetched.domain) {
      return { status: 400, body: { ok: false, code: 'mixed-domain', error: '合并后类型与所选候选的领域不一致' } }
    }
    const claim = String(body.claim || '').trim().slice(0, 500) || localFusionClaim(fetched.records, 'balance')
    if (!claim) return { status: 400, body: { ok: false, error: '命题不能为空' } }
    const topicKeys = []
    for (const record of fetched.records) {
      for (const key of record.topic_keys || []) {
        if (key && !topicKeys.includes(key)) topicKeys.push(key)
      }
    }
    const sources = fetched.records.map((record) => {
      const meta = record.source || {}
      return {
        session_id: String(meta.session_id || `candidate:${record.id}`).slice(0, 120),
        event_seq: Number.isFinite(Number(meta.event_seq)) ? Number(meta.event_seq) : 0,
        quote: String(record.rationale || record.claim || '').slice(0, 300),
        occurred_at: meta.observed_at || nowIso(),
      }
    })
    let claimed = []
    try {
      claimed = await claimCandidates(fetched.records, 'user')
    } catch (err) {
      return { status: 409, body: { ok: false, code: 'candidate-claim-failed', error: sanitizeError(err) } }
    }
    let card
    try {
      card = await store.addCard({
        type,
        domain,
        status: 'active',
        confidence: 'verified',
        importance_user: null,
        situation: ['AI 归纳（候选合并）'],
        topic_keys: topicKeys.slice(0, 8),
        sources,
        body: claim,
        origin: 'ai_observed',
      })
      await settleCandidates(claimed, card, 'user')
    } catch (err) {
      // 建卡后落定失败：把刚建的卡收回，候选释放，保持“要么全成、要么全不成”。
      if (card && card.id) {
        await store.purgeCard(card.id).catch(() => {})
      }
      await releaseCandidates(claimed)
      return { status: 500, body: { ok: false, error: sanitizeError(err) } }
    }
    return {
      status: 200,
      body: {
        ok: true,
        card,
        candidates: fetched.records.map((record) => record.id),
        sourceCount: fetched.records.length,
        type,
        domain,
        reason: String(body.reason || '').slice(0, 200),
      },
    }
  }

  async function handle(method, subPath, def = null, query = null) {
    const segs = String(subPath || '').split('/').filter(Boolean)
    // v0.6.5（P1-1）：初始化失败时拒绝所有写入口；只读状态/面板仍可打开。
    if (method === 'POST' && segs[0] === 'api' && segs[1] === 'retry-init') {
      if (typeof retryInit !== 'function') return { status: 503, body: { ok: false, error: '初始化重试不可用' } }
      try {
        await retryInit()
        const error = typeof getReadyError === 'function' ? getReadyError() : null
        return { status: 200, body: { ok: !error, readyError: publicReadyError(error) } }
      } catch (err) {
        return { status: 500, body: { ok: false, error: sanitizeError(err), readyError: publicReadyError(err) } }
      }
    }
    if (typeof getReadyError === 'function' && getReadyError() && method !== 'GET' && method !== 'HEAD') {
      return { status: 503, body: { ok: false, error: '记忆库初始化失败，已拒绝写入', readyError: publicReadyError(getReadyError()) } }
    }
    if (method === 'GET' && (segs.length === 0 || (segs.length === 1 && segs[0] === 'ui'))) {
      return { status: 200, body: await loadUi(), type: 'html' }
    }
    if (method === 'GET' && segs[0] === 'api' && segs[1] === 'state') {
      const state = memoryState(settings.get())
      const pendingCandidates = candidateStore
        ? (await candidateStore.list()).filter((record) => record && record.status === 'hypothesized').length
        : 0
      return {
        status: 200,
        body: {
          settings: settings.get(),
          contract: { state, text: renderSystemStatus(store.snapshot(), settings.get()) },
          versions: versions(),
          stats: store.snapshot(),
          candidates: { pending: pendingCandidates },
          ops: {
            pending: store.pendingOps.length,
            needsRecovery: store.pendingOps.length > 0,
          },
          readyError: typeof getReadyError === 'function' ? publicReadyError(getReadyError()) : null,
          warnings: [
            ...(Array.isArray(store.warnings) ? store.warnings : []),
            ...(searchIndex && typeof searchIndex.warnings === 'function' ? searchIndex.warnings() : []),
          ].map(sanitizeError),
          cards: store.listCards().map(summarize),
        },
      }
    }
    if (method === 'POST' && segs[0] === 'api' && segs[1] === 'reload') {
      const stats = await store.reload()
      return { status: 200, body: { ok: true, stats } }
    }
    // v0.5.8（D171）：插件后台调用的 token 用量（只读汇总，不含提示词/正文）。
    if (method === 'GET' && segs[0] === 'api' && segs[1] === 'usage') {
      if (!usageStore || typeof usageStore.summary !== 'function') {
        return { status: 503, body: { ok: false, error: '用量账本不可用' } }
      }
      try {
        return { status: 200, body: { ok: true, ...(await usageStore.summary()) } }
      } catch (err) {
        return { status: 500, body: { ok: false, error: sanitizeError(err) } }
      }
    }
    if (segs[0] === 'api' && segs[1] === 'session-memory') {
      // v0.5.9（D174）：当前会话是否启用记忆（捕获+注入一起）。
      if (!sessionFlags) return { status: 503, body: { ok: false, error: '会话开关不可用' } }
      const sessionId = String((def && def.sessionId) || (query && query.get && query.get('sessionId')) || '')
      if (!sessionId) return { status: 400, body: { ok: false, error: '缺少 sessionId' } }
      if (method === 'GET') {
        return { status: 200, body: { ok: true, sessionId, enabled: sessionFlags.isEnabled(sessionId) } }
      }
      if (method === 'POST') {
        // POST 不带 enabled 时按“读取”处理：客户端桥接读状态也走 POST，避免多一条 GET 分支。
        if (!def || def.enabled === undefined) {
          return { status: 200, body: { ok: true, sessionId, enabled: sessionFlags.isEnabled(sessionId) } }
        }
        if (typeof def.enabled !== 'boolean') {
          return { status: 400, body: { ok: false, error: 'enabled 必须是布尔值' } }
        }
        const enabled = await sessionFlags.setEnabled(sessionId, def.enabled)
        return { status: 200, body: { ok: true, sessionId, enabled } }
      }
    }
    if (segs[0] === 'api' && segs[1] === 'settings') {
      if (method === 'GET') return { status: 200, body: { settings: settings.get() } }
      if (method === 'POST') {
        const next = await settings.update(def || {})
        return { status: 200, body: { ok: true, settings: next.settings, skipped: next.skipped } }
      }
    }
    // v0.5.15（D182）：搜索索引状态 / 手动重建 / 后端切换。
    if (segs[0] === 'api' && segs[1] === 'search-index') {
      if (!searchIndex) return { status: 503, body: { ok: false, error: '搜索索引不可用' } }
      if (method === 'GET' && segs.length === 2) {
        return { status: 200, body: { ok: true, ...sanitizeIndexStatus(searchIndex.status()) } }
      }
      if (method === 'POST' && segs[2] === 'rebuild') {
        return { status: 200, body: { ok: true, ...sanitizeIndexStatus(searchIndex.rebuild()) } }
      }
      if (method === 'POST' && segs[2] === 'backend') {
        const backend = String((def && def.backend) || '')
        if (backend !== 'sqlite' && backend !== 'legacy') {
          return { status: 400, body: { ok: false, error: 'backend 只能是 sqlite 或 legacy' } }
        }
        return { status: 200, body: { ok: true, ...sanitizeIndexStatus(await searchIndex.setBackend(backend)) } }
      }
    }
    if (segs[0] === 'api' && segs[1] === 'ops') {
      // P86/D133：启动时检测到的未完成写事务；修复需用户确认（面板弹窗/横幅）。
      if (method === 'GET' && segs.length === 2) {
        store.pendingOps = await store.scanOps()
        return {
          status: 200,
          body: {
            ok: true,
            pending: store.pendingOps.length,
            items: store.inspectPendingOps().map((item) => ({
              opId: item.opId,
              kind: item.kind,
              claimId: item.claimId,
              at: item.at,
              action: item.action,
              reason: item.reason,
            })),
          },
        }
      }
      if (method === 'POST' && segs[2] === 'recover') {
        const result = await store.applyRecovery({ archiveUnfixable: Boolean(def && def.archiveUnfixable) })
        return { status: 200, body: { ok: true, ...result } }
      }
      if (method === 'POST' && segs[2] === 'dismiss') {
        const result = await store.dismissPendingOps()
        return { status: 200, body: { ok: true, ...result } }
      }
    }
    // ---- v0.4.0 L2（D135/D137）：六份画像、冲突案件、整理运行、暂存线索 ----
    if (segs[0] === 'api' && segs[1] === 'l2') {
      if (!l2) return { status: 503, body: { ok: false, error: 'L2 存储不可用' } }
      if (method === 'GET' && segs.length === 2) {
        const all = await l2.readAll()
        const kinds = {}
        for (const kind of Object.keys(all)) {
          kinds[kind] = {
            version: all[kind].version,
            updated_at: all[kind].updated_at,
            overview: all[kind].overview || '',
            entries: all[kind].entries,
          }
        }
        return { status: 200, body: { ok: true, kinds } }
      }
      if (method === 'POST' && segs[2] === 'generate') {
        if (typeof organize !== 'function') return { status: 503, body: { ok: false, error: '整理引擎不可用' } }
        return { status: 200, body: await organize({ trigger: 'manual', coldStart: Boolean(def && def.coldStart) }) }
      }
      if (method === 'POST' && segs[2] === 'reset') {
        const targets = def && def.kind ? [def.kind] : L2_KINDS
        const reset = {}
        for (const kind of targets) {
          try {
            // 重置时连 overview 一起清空（否则概览页会残留旧的整体理解）。
            const record = await l2.write(kind, [], { reason: 'reset by user', by: 'user', overview: '' })
            reset[kind] = record.version
          } catch {
            /* 未知 kind 跳过 */
          }
        }
        return { status: 200, body: { ok: true, reset } }
      }
      if (method === 'POST' && segs.length === 4 && segs[3] === 'revert') {
        try {
          const record = await l2.revert(segs[2], Number(def && def.version))
          return { status: 200, body: { ok: true, kind: segs[2], version: record.version } }
        } catch (err) {
          return { status: 400, body: { ok: false, error: sanitizeError(err) } }
        }
      }
      // v0.5.6（D170）：归档条目恢复。
      if (method === 'POST' && segs.length === 4 && segs[3] === 'unarchive') {
        if (typeof l2.unarchive !== 'function') return { status: 503, body: { ok: false, error: 'L2 存储不支持恢复' } }
        try {
          const record = await l2.unarchive(segs[2], def && def.text)
          return { status: 200, body: { ok: true, kind: segs[2], version: record.version } }
        } catch (err) {
          return { status: 400, body: { ok: false, error: sanitizeError(err) } }
        }
      }
      if (method === 'GET' && segs[2] === 'versions') {
        return { status: 200, body: { ok: true, versions: await l2.versions(segs[3]) } }
      }
    }
    if (segs[0] === 'api' && segs[1] === 'organize') {
      if (method === 'POST') {
        if (typeof organize !== 'function') return { status: 503, body: { ok: false, error: '整理引擎不可用' } }
        return { status: 200, body: await organize({ trigger: 'manual', coldStart: Boolean(def && def.coldStart) }) }
      }
      if (method === 'GET') return { status: 200, body: { ok: true, runs: typeof listRuns === 'function' ? await listRuns() : [] } }
    }
    if (segs[0] === 'api' && segs[1] === 'runs') {
      if (method === 'GET' && segs.length === 2) {
        return { status: 200, body: { ok: true, runs: typeof listRuns === 'function' ? await listRuns() : [] } }
      }
      if (method === 'POST' && segs[3] === 'undo') {
        if (typeof undoRun !== 'function') return { status: 503, body: { ok: false, error: '撤销不可用' } }
        try {
          return { status: 200, body: await undoRun(segs[2]) }
        } catch (err) {
          return { status: 400, body: { ok: false, error: sanitizeError(err) } }
        }
      }
    }
    if (segs[0] === 'api' && segs[1] === 'conflicts') {
      if (!conflictStore) return { status: 503, body: { ok: false, error: '冲突案件不可用' } }
      if (method === 'GET' && segs.length === 2) {
        const status = (query && typeof query.get === 'function' && query.get('status')) || 'open'
        return { status: 200, body: { ok: true, cases: await conflictStore.list({ status: status === 'all' ? null : status }) } }
      }
      if (method === 'GET' && segs.length === 3) {
        try {
          return await conflictDetail(segs[2])
        } catch (err) {
          return { status: 400, body: { ok: false, error: sanitizeError(err) } }
        }
      }
      if (method === 'POST' && segs.length === 4) {
        try {
          if (segs[3] === 'decide') {
            const body = def || {}
            const record = await conflictStore.get(segs[2])
            if (!record) return { status: 404, body: { ok: false, error: '冲突案件不存在' } }
            if (record.status !== 'open') return { status: 400, body: { ok: false, error: '这个案件已经处理过了' } }
            const rawSide = typeof body.side === 'string' && /^[a-z]$/.test(body.side) ? body.side : null
            const result = await applyConflictDecision(record, {
              choice: String(body.choice || ''),
              side: rawSide,
              note: body.note || '',
              text: body.text || '',
              by: body.by || 'user',
            })
            const updated = await conflictStore.decide(segs[2], {
              choice: String(body.choice || ''),
              side: rawSide,
              note: body.note || '',
              text: body.text || '',
              by: body.by || 'user',
              applied: result.applied,
            })
            return { status: 200, body: { ok: true, case: updated, applied: result.applied, skipped: result.skipped } }
          }
          if (segs[3] === 'reopen') {
            const record = await conflictStore.get(segs[2])
            if (!record) return { status: 404, body: { ok: false, error: '冲突案件不存在' } }
            const result = await reopenConflict(record, { by: (def && def.by) || 'user' })
            const updated = await conflictStore.reopen(segs[2], { by: (def && def.by) || 'user' })
            return { status: 200, body: { ok: true, case: updated, restored: result.restored, skipped: result.skipped } }
          }
          if (segs[3] === 'dismiss') return { status: 200, body: { ok: true, case: await conflictStore.dismiss(segs[2], def || {}) } }
        } catch (err) {
          return { status: 400, body: { ok: false, error: sanitizeError(err) } }
        }
      }
    }
    if (segs[0] === 'api' && segs[1] === 'staging') {
      if (!l3) return { status: 503, body: { ok: false, error: '暂存层不可用' } }
      if (method === 'GET') {
        const sessions = await l3.listSessions()
        return {
          status: 200,
          body: {
            ok: true,
            sessions: sessions.map((session) => ({
              sessionId: session.sessionId,
              updated_at: session.updated_at,
              lastConsolidatedSeq: session.lastConsolidatedSeq || 0,
              pending: l3.pendingClues(session).length,
              clues: (session.clues || []).slice(-30),
            })),
          },
        }
      }
      if (method === 'POST' && segs[2] === 'trim') {
        // v0.4.5（P108/D141）：手动清理已巩固线索（自动清理之外的兜底入口）。
        try {
          const retain = Number(def && def.retain)
          const result = await l3.trimAllConsolidated({ retain: Number.isInteger(retain) ? retain : 5 })
          return { status: 200, body: { ok: true, ...result } }
        } catch (err) {
          return { status: 500, body: { ok: false, error: sanitizeError(err) } }
        }
      }
    }
    if (segs[0] === 'api' && segs[1] === 'self') {
      // v0.5.0（D163）：自我区（AI 对自己的认识）——只读展示 + 一键清空。
      if (!selfStore) return { status: 503, body: { ok: false, error: '自我区不可用' } }
      if (method === 'GET' && segs.length === 2) {
        const state = await selfStore.read()
        const journals = await selfStore.listJournals({ limit: 20 })
        // v0.5.4（P168）：把助手样本数量一并返回，面板据此提示"没有材料"而不是让用户猜。
        const samples = await selfStore.recentSamples({ limit: 200 }).catch(() => [])
        return {
          status: 200,
          body: {
            ok: true,
            state,
            samples: {
              count: samples.length,
              lastAt: samples.length ? samples[samples.length - 1].at || null : null,
            },
            journals: (journals || []).map((item) => ({
              kind: item.kind,
              date: item.date,
              // v0.5.6：兼容旧 store 只返回 name 的情况，避免面板拿到 undefined。
              file: item.file || item.name,
              chars: String(item.text || '').length,
              text: String(item.text || '').slice(0, 4000),
            })),
            injectionBudget: Number(settings.get().selfInjectBudgetChars) || 150,
          },
        }
      }
      if (method === 'POST' && segs.length === 3 && segs[2] === 'task') {
        // v0.5.0 阶段 5（D164）：手动触发日记/做梦/自我回顾（不受活动时段限制）。
        if (typeof selfTask !== 'function') return { status: 503, body: { ok: false, error: '自我任务不可用' } }
        const kind = String((def && def.kind) || 'diary')
        if (!['diary', 'dream', 'review'].includes(kind)) {
          return { status: 400, body: { ok: false, error: 'kind 必须是 diary | dream | review' } }
        }
        try {
          const result = await selfTask(kind, 'manual')
          return { status: 200, body: { ok: true, ...result } }
        } catch (err) {
          return { status: 500, body: { ok: false, error: sanitizeError(err) } }
        }
      }
      if (method === 'POST' && segs.length === 3 && segs[2] === 'clear') {
        if (!(def && def.confirm === true)) {
          return { status: 400, body: { ok: false, error: '清空自我区需要 confirm:true' } }
        }
        try {
          const result = await selfStore.clear({ by: 'user', reason: String((def && def.reason) || '').slice(0, 200) })
          // v0.5.3（P165/D167）：清空同时写 plugin.log，统一审计口径（self/events.jsonl 仍保留）。
          if (typeof log === 'function') {
            try {
              log('self.cleared', { backup: result.backup, entries_cleared: result.entries_cleared, by: 'user' })
            } catch {
              /* 日志失败不影响响应 */
            }
          }
          return { status: 200, body: { ok: true, ...result } }
        } catch (err) {
          return { status: 500, body: { ok: false, error: sanitizeError(err) } }
        }
      }
    }
    if (segs[0] === 'api' && segs[1] === 'audit') {
      if (method === 'POST' && typeof audit === 'function') {
        try {
          return { status: 200, body: await audit() }
        } catch (err) {
          return { status: 500, body: { ok: false, error: sanitizeError(err) } }
        }
      }
      return { status: 503, body: { ok: false, error: '自查不可用（缺少模型服务）' } }
    }
    if (segs[0] === 'api' && segs[1] === 'reviews') {
      if (method === 'GET' && segs.length === 2) {
        const all = reviewStore ? await reviewStore.list() : []
        const status = (query && typeof query.get === 'function' && query.get('status')) || 'pending'
        const filtered = all.filter((review) => (status === 'all' ? true : review.status === status))
        return {
          status: 200,
          body: {
            ok: true,
            reviews: filtered.filter((review) => !isEmptyAudit(review)),
            dismissed: all.filter((review) => review.status === 'dismissed').length,
          },
        }
      }
      if (method === 'POST' && reviewStore && segs.length === 4) {
        const review = await reviewStore.get(segs[2])
        if (!review) return { status: 404, body: { ok: false, error: '建议不存在' } }
        if (segs[3] === 'dismiss') {
          const updated = await reviewStore.update(review.id, { status: 'dismissed' })
          return { status: 200, body: { ok: true, review: updated } }
        }
        if (segs[3] === 'restore') {
          const updated = await reviewStore.update(review.id, { status: 'pending' })
          return { status: 200, body: { ok: true, review: updated } }
        }
        if (segs[3] === 'apply') return applyReview(review)
      }
    }
    if (segs[0] === 'api' && segs[1] === 'candidates') {
      if (method === 'GET' && segs.length === 2) {
        const status = (query && typeof query.get === 'function' && query.get('status')) || 'hypothesized'
        return listCandidates(status)
      }
      // v0.3.7（P61-④）：多选合并后接受；merge-preview 只算命题、不写盘。
      if (method === 'GET' && segs.length === 3 && segs[2] === 'triage') return triageCandidatesApi()
      if (method === 'POST' && segs.length === 3 && segs[2] === 'auto-accept') return autoAcceptCandidates(def || {})
      if (method === 'POST' && segs.length === 3 && segs[2] === 'auto-ignore') return autoIgnoreCandidates(def || {})
      if (method === 'POST' && segs.length === 3 && segs[2] === 'merge') return mergeCandidates(def || {})
      if (method === 'POST' && segs.length === 3 && segs[2] === 'merge-preview') return mergePreview(def || {})
      if (method === 'POST' && segs.length === 4 && segs[3] === 'accept') return acceptCandidate(segs[2], def || {})
      if (method === 'POST' && segs.length === 4 && segs[3] === 'reject') return rejectCandidate(segs[2], def || {})
      if (method === 'POST' && segs.length === 4 && segs[3] === 'refute') return refuteCandidate(segs[2], def || {})
      if (method === 'POST' && segs.length === 4 && segs[3] === 'restore') return restoreCandidate(segs[2])
    }
    if (segs[0] === 'api' && segs[1] === 'cards') {
      if (method === 'POST' && segs.length === 2) return createCard(def || {})
      if (method === 'POST' && segs[2] === 'merge') return mergeManual(def || {})
      if (segs[2]) {
        const id = segs[2]
        if (method === 'GET' && segs.length === 3) return listDetail(id)
        if (method === 'POST' && segs[3] === 'action') return performAction(id, def || {})
        if (method === 'POST' && segs[3] === 'retype') return retypeCard(id, def || {})
        if (method === 'POST' && segs[3] === 'unmerge') return unmergeCard(id)
      }
    }
    return { status: 404, body: { ok: false, error: 'not found' } }
  }

  async function handler(req, res) {
    try {
      // P79/D130：先做来源校验，再进入业务路由。
      const check = validateRequest(req)
      if (!check.ok) {
        res.writeHead(check.status, { 'content-type': CONTENT_TYPES.json })
        res.end(JSON.stringify({ ok: false, error: check.error }))
        return
      }
      const url = new URL(req.url || '/', 'http://localhost')
      if (!url.pathname.startsWith(BASE)) {
        res.writeHead(404, { 'content-type': CONTENT_TYPES.json })
        res.end(JSON.stringify({ ok: false, error: 'not found' }))
        return
      }
      const subPath = url.pathname.slice(BASE.length).replace(/^\/+/, '')
      const body = req.method === 'POST' || req.method === 'PUT' ? await readJsonBody(req) : null
      // v0.5.9（D174）：GUI 会话头的小开关走 DSH Connection RPC。
      // 信封形如 {type:'client-request', rpcId, method, payload}；这里转成普通路由调用，
      // 再按 {type:'server-response', rpcId, result:{ok,value|error}} 原样返回。
      const isRpc = body && typeof body === 'object' && body.type === 'client-request' && typeof body.method === 'string'
      const rpcId = isRpc && typeof body.rpcId === 'string' ? body.rpcId : ''
      const rpcPayload = isRpc && body.payload && typeof body.payload === 'object' ? body.payload : {}
      const result = await handle(
        isRpc ? 'POST' : req.method,
        isRpc ? body.method : subPath,
        isRpc ? rpcPayload : body,
        url.searchParams,
      )
      if (isRpc) {
        const ok = result.status < 400 && !(result.body && result.body.ok === false)
        const envelope = {
          type: 'server-response',
          rpcId,
          result: ok
            ? { ok: true, value: result.body }
            : { ok: false, error: { message: sanitizeError(result.body && result.body.error ? result.body.error : '调用失败') } },
        }
        res.writeHead(200, { 'content-type': CONTENT_TYPES.json, 'cache-control': 'no-store' })
        res.end(JSON.stringify(envelope))
        return
      }
      // v0.4.8.11（P151）：把写操作记进 plugin.log，便于复盘"点击后到底有没有到服务端"。
      if (log && req.method !== 'GET' && req.method !== 'HEAD') {
        try { log('http.request', { method: req.method, path: subPath, status: result.status }) } catch { /* 日志失败不影响响应 */ }
      }
      // v0.5.15（D182）：写操作后增量同步索引；失败由索引管理器记录并临时回退 legacy。
      if (searchIndex && req.method !== 'GET' && req.method !== 'HEAD' && result.status < 400) {
        try { searchIndex.sync() } catch { /* 同步失败不影响响应 */ }
      }
      const type = result.type === 'html' ? CONTENT_TYPES.html : CONTENT_TYPES.json
      res.writeHead(result.status, { 'content-type': type, 'cache-control': 'no-store' })
      res.end(typeof result.body === 'string' ? result.body : JSON.stringify(result.body))
    } catch (err) {
      const status = Number(err && err.statusCode) || 500
      try {
        res.writeHead(status, { 'content-type': CONTENT_TYPES.json })
        res.end(JSON.stringify({ ok: false, error: sanitizeError(err) }))
      } catch {
        /* 连接已断，忽略 */
      }
    }
  }

  return { handler, handle, BASE }
}
