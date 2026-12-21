// v0.5.8（D171）：插件后台调用的 token 账本与窗口聚合。
//
// 边界：
// - 只记插件自己发起、经过 index.js complete() 的后台调用；不记 DSH 主对话。
// - 只存数字、模型、任务、时间；不存提示词或正文。
// - 历史从账本建立时开始，不回填旧 plugin.log。
// - 窗口用滚动：近 24 小时 / 近 7 天 / 近 30 天；「历史以来」是账本全部。

import path from 'node:path'
import { appendFile } from 'node:fs/promises'
import { ensureDir, nowIso, readText, serialQueue } from './util.js'

const USAGE_DIR = 'usage'
const LEDGER_FILE = 'ledger.jsonl'

export const USAGE_KIND_LABELS = {
  'self.diary': '日记',
  'self.dream': '做梦',
  'self.review': '自我回顾',
  'self.digest': '用户摘要',
  'self.deepread': '深读重写',
  observe: '观察',
  'organize.overview': '整理·概览',
  'organize.entries': '整理·条目',
  'organize.rewrite': '画像重写',
  'organize.merge': '整理·合并判断',
  audit: '自查记忆',
  'merge.preview': '合并预览',
  other: '其他',
}

export const USAGE_KINDS = Object.keys(USAGE_KIND_LABELS)

export const USAGE_WINDOWS = [
  { key: 'all', label: '历史以来', ms: null },
  { key: 'day', label: '近 24 小时', ms: 24 * 60 * 60 * 1000 },
  { key: 'week', label: '近 7 天', ms: 7 * 24 * 60 * 60 * 1000 },
  { key: 'month', label: '近 30 天', ms: 30 * 24 * 60 * 60 * 1000 },
]

const NUMERIC_FIELDS = [
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'reasoningTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
]

const RECENT_LIMIT = 20

export function usageKindLabel(kind) {
  const key = String(kind || '').trim()
  return USAGE_KIND_LABELS[key] || key || USAGE_KIND_LABELS.other
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.round(n)
}

// 总数优先 totalTokens；没有时用 input+output。reasoning 已包含在输出里，不另加。
export function usageTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0
  const total = finiteNumber(usage.totalTokens)
  if (total !== null && total > 0) return total
  const input = finiteNumber(usage.inputTokens) || 0
  const output = finiteNumber(usage.outputTokens) || 0
  return input + output
}

function cleanUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const out = {}
  for (const field of NUMERIC_FIELDS) {
    const n = finiteNumber(usage[field])
    if (n !== null) out[field] = n
  }
  return Object.keys(out).length ? out : null
}

export function buildUsageRow({ at, kind, provider, model, usage, ok = true, runId = null, sessionId = null, error = null } = {}) {
  const clean = cleanUsage(usage)
  const tokens = usageTokens(clean)
  return {
    at: at || nowIso(),
    kind: USAGE_KIND_LABELS[kind] ? kind : 'other',
    provider: provider ? String(provider) : null,
    model: model ? String(model) : null,
    runId: runId ? String(runId) : null,
    sessionId: sessionId ? String(sessionId) : null,
    ok: ok !== false,
    error: error ? String(error).slice(0, 300) : null,
    usage: clean,
    tokens,
    missingUsage: !clean || tokens <= 0,
  }
}

function normalizeRow(raw) {
  if (!raw || typeof raw !== 'object') return null
  const at = typeof raw.at === 'string' ? raw.at : ''
  if (!at || Number.isNaN(Date.parse(at))) return null
  const row = buildUsageRow({
    at,
    kind: raw.kind,
    provider: raw.provider,
    model: raw.model,
    usage: raw.usage,
    ok: raw.ok !== false,
    runId: raw.runId,
    sessionId: raw.sessionId,
    error: raw.error,
  })
  // 旧账本没有 tokens 字段时，以当前 usage 重新算，保证汇总口径一致。
  return row
}

function blankBucket() {
  return {
    calls: 0,
    tokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    missingUsage: 0,
    failed: 0,
  }
}

function addRow(bucket, row) {
  bucket.calls += 1
  bucket.tokens += row.tokens || 0
  const usage = row.usage || {}
  bucket.inputTokens += usage.inputTokens || 0
  bucket.outputTokens += usage.outputTokens || 0
  bucket.cacheReadTokens += usage.cacheReadTokens || 0
  bucket.cacheWriteTokens += usage.cacheWriteTokens || 0
  if (row.missingUsage) bucket.missingUsage += 1
  if (!row.ok) bucket.failed += 1
}

export function summarizeUsage(rows = [], { now = Date.now(), recentLimit = RECENT_LIMIT } = {}) {
  const normalized = []
  for (const raw of Array.isArray(rows) ? rows : []) {
    const row = normalizeRow(raw)
    if (row) normalized.push(row)
  }
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const windows = {}
  for (const spec of USAGE_WINDOWS) {
    const bucket = blankBucket()
    for (const row of normalized) {
      const t = Date.parse(row.at)
      if (spec.ms !== null && t < nowMs - spec.ms) continue
      addRow(bucket, row)
    }
    windows[spec.key] = { ...bucket, label: spec.label }
  }

  const byKindMap = new Map()
  const byModelMap = new Map()
  for (const row of normalized) {
    const kindKey = row.kind || 'other'
    const kind = byKindMap.get(kindKey) || { kind: kindKey, label: usageKindLabel(kindKey), calls: 0, tokens: 0, missingUsage: 0 }
    kind.calls += 1
    kind.tokens += row.tokens || 0
    if (row.missingUsage) kind.missingUsage += 1
    byKindMap.set(kindKey, kind)

    const modelKey = row.model || '（未知模型）'
    const model = byModelMap.get(modelKey) || { model: modelKey, provider: row.provider || null, calls: 0, tokens: 0, missingUsage: 0 }
    model.calls += 1
    model.tokens += row.tokens || 0
    if (row.missingUsage) model.missingUsage += 1
    if (row.provider) model.provider = row.provider
    byModelMap.set(modelKey, model)
  }

  const recent = [...normalized]
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, Math.max(1, Math.min(100, Number(recentLimit) || RECENT_LIMIT)))
    .map((row) => ({
      at: row.at,
      kind: row.kind,
      label: usageKindLabel(row.kind),
      provider: row.provider,
      model: row.model,
      tokens: row.tokens,
      ok: row.ok,
      missingUsage: row.missingUsage,
    }))

  return {
    generatedAt: new Date(nowMs).toISOString(),
    windows,
    byKind: [...byKindMap.values()].sort((a, b) => b.tokens - a.tokens || b.calls - a.calls),
    byModel: [...byModelMap.values()].sort((a, b) => b.tokens - a.tokens || b.calls - a.calls),
    recent,
    totalRows: normalized.length,
  }
}

export class UsageStore {
  constructor({ root }) {
    this.root = root
    this.dir = path.join(root, USAGE_DIR)
    this.file = path.join(this.dir, LEDGER_FILE)
    this.enqueue = serialQueue()
  }

  async init() {
    await ensureDir(this.dir)
  }

  append(row) {
    const record = row && row.at && row.tokens !== undefined ? buildUsageRow(row) : buildUsageRow(row || {})
    return this.enqueue(async () => {
      await ensureDir(this.dir)
      await appendFile(this.file, JSON.stringify(record) + '\n', 'utf8')
      return record
    })
  }

  async readAll() {
    const text = await readText(this.file, '')
    if (!text) return []
    const rows = []
    for (const line of String(text).split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const row = normalizeRow(JSON.parse(trimmed))
        if (row) rows.push(row)
      } catch {
        // 坏行跳过：账本损坏不该拖垮面板。
      }
    }
    return rows
  }

  async summary(options = {}) {
    return summarizeUsage(await this.readAll(), options)
  }
}
