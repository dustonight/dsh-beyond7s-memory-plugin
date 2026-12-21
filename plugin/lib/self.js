// AI 自我区（v0.5.0 阶段 4；docs/47 四段、docs/48 §4.1）
// 独立于 L2 的"AI 对自己的认识"：第一人称、AI 自己掌控、用户只能一键清空。
// 文件：memory/self/{self.json,self.md,journal/,observations.jsonl,events.jsonl,.history/self/vN.json}

import path from 'node:path'
import { ensureDir, atomicWrite, readText, ulid, nowIso } from './util.js'
import { beijingParts } from './selfTasks.js'

export const SELF_STANCES = ['describe', 'aspire', 'refuse', 'progress']
export const SELF_STANCE_TITLES = {
  describe: '我是谁',
  aspire: '我想成为谁',
  refuse: '我不想成为谁',
  progress: '我做到了多少',
}

const MAX_HISTORY = 10
const MAX_ENTRIES = 60

function emptyState() {
  return {
    version: 0,
    created_at: nowIso(),
    updated_at: null,
    cleared_at: null,
    last_journal_at: null,
    last_dream_at: null,
    last_review_at: null,
    // 中断降量状态：{diary:{truncated,success,adapted}, dream:{...}, review:{...}}
    task_state: {},
    // v0.6.0（D185）：整页四段。旧 self.json 没有 sections 时先留空，第一次回顾生成。
    sections: { describe: '', aspire: '', refuse: '', progress: '' },
    sections_updated_at: null,
    sections_reviews: 0,
    entries: [],
    // v0.6.0：长文稳定后旧条目从这里退场（仍保留可恢复副本，不直接删文件）。
    archived_entries: [],
    archived_entries_at: null,
  }
}

function normalizeSections(input) {
  const raw = input && typeof input === 'object' ? input : {}
  const out = {}
  for (const stance of SELF_STANCES) out[stance] = String(raw[stance] || '').trim().slice(0, 8000)
  return out
}

export function hasSections(sections) {
  return SELF_STANCES.some((stance) => String((sections && sections[stance]) || '').trim())
}

async function appendJsonl(file, record) {
  await ensureDir(path.dirname(file))
  const existing = await readText(file, '')
  const line = JSON.stringify(record) + '\n'
  await atomicWrite(file, (existing || '') + line)
}

export class SelfStore {
  constructor({ root }) {
    this.root = root
    this.dir = path.join(root, 'self')
    this.jsonFile = path.join(this.dir, 'self.json')
    this.mdFile = path.join(this.dir, 'self.md')
    this.journalDir = path.join(this.dir, 'journal')
    this.historyDir = path.join(this.dir, '.history', 'self')
    this.observationsFile = path.join(this.dir, 'observations.jsonl')
    this.eventsFile = path.join(this.dir, 'events.jsonl')
    this.samplesDir = path.join(this.dir, 'samples')
    this.state = emptyState()
  }

  async init() {
    await ensureDir(this.dir)
    await ensureDir(this.journalDir)
    await ensureDir(this.historyDir)
    await ensureDir(this.samplesDir)
    const raw = await readText(this.jsonFile, null)
    if (raw) {
      try {
        const parsed = JSON.parse(raw)
        this.state = {
          ...emptyState(),
          ...parsed,
          sections: normalizeSections(parsed && parsed.sections),
          entries: Array.isArray(parsed.entries) ? parsed.entries : [],
          archived_entries: Array.isArray(parsed.archived_entries) ? parsed.archived_entries : [],
          sections_reviews: Number(parsed && parsed.sections_reviews) || 0,
        }
      } catch {
        // 坏文件不阻塞插件：保留原文件，以空状态启动并记事件。
        this.state = emptyState()
        await appendJsonl(this.eventsFile, { at: nowIso(), type: 'self.read_failed' })
      }
    } else {
      this.state = emptyState()
      await this.#persist({ event: null })
    }
    return this.read()
  }

  read() {
    return JSON.parse(JSON.stringify(this.state))
  }

  #normalizeEntry(entry) {
    const stance = SELF_STANCES.includes(entry && entry.stance) ? entry.stance : 'describe'
    const statement = String((entry && entry.statement) || '').trim()
    if (!statement) return null
    const at = nowIso()
    return {
      id: (entry && entry.id) || ulid(),
      stance,
      statement: statement.slice(0, 300),
      check: String((entry && entry.check) || '').trim().slice(0, 300),
      since: (entry && entry.since) || at,
      last_checked: (entry && entry.last_checked) || null,
      progress: stance === 'progress' ? Math.max(0, Math.min(3, Number(entry.progress) || 0)) : null,
      basis: ['self-defined', 'verified', 'mixed'].includes(entry && entry.basis) ? entry.basis : 'self-defined',
      status: ['active', 'paused', 'dropped'].includes(entry && entry.status) ? entry.status : 'active',
      observations: Array.isArray(entry && entry.observations) ? entry.observations.slice(-5) : [],
      created_at: (entry && entry.created_at) || at,
      updated_at: at,
    }
  }

  async #persist({ event = 'self.updated', by = 'ai', reason = '' } = {}) {
    this.state.updated_at = nowIso()
    await atomicWrite(this.jsonFile, JSON.stringify(this.state, null, 2))
    await atomicWrite(this.mdFile, this.renderMarkdown(this.state))
    const version = this.state.version
    await atomicWrite(path.join(this.historyDir, `v${version}.json`), JSON.stringify(this.state, null, 2))
    // 清理过旧历史，只保留最近 MAX_HISTORY 版（按版本号排序）。
    const { readdir, unlink } = await import('node:fs/promises')
    try {
      const files = (await readdir(this.historyDir)).filter((f) => /^v\d+\.json$/.test(f))
      const sorted = files.map((f) => ({ f, n: Number(f.slice(1, -5)) })).sort((a, b) => b.n - a.n)
      for (const { f } of sorted.slice(MAX_HISTORY)) await unlink(path.join(this.historyDir, f))
    } catch { /* 历史清理失败不影响主流程 */ }
    if (event) await appendJsonl(this.eventsFile, { at: nowIso(), type: event, by, reason, version })
  }

  renderMarkdown(state) {
    const lines = ['# 自我', '', '> 这是 AI 对自己的认识：第一人称，由 AI 自己维护；用户只能一键清空，不直接编辑。', '']
    const sections = normalizeSections(state.sections)
    if (hasSections(sections)) {
      for (const stance of SELF_STANCES) {
        lines.push(`## ${SELF_STANCE_TITLES[stance]}`, '')
        lines.push(sections[stance] || '_（还没有）_', '')
      }
      lines.push(`<!-- self:version=${state.version} updated_at=${state.updated_at || ''} mode=longform -->`)
      return lines.join('\n')
    }
    for (const stance of SELF_STANCES) {
      lines.push(`## ${SELF_STANCE_TITLES[stance]}`, '')
      const entries = (state.entries || []).filter((e) => e.stance === stance && e.status !== 'dropped')
      if (!entries.length) {
        lines.push('_（还没有）_', '')
        continue
      }
      for (const e of entries) {
        const progress = stance === 'progress' ? `　（${['还没开始', '时好时坏', '大体做到', '稳定做到'][e.progress] || '还没开始'}）` : ''
        lines.push(`- ${e.statement}${progress}`)
        if (e.check) lines.push(`  - 判据：${e.check}`)
      }
      lines.push('')
    }
    lines.push(`<!-- self:version=${state.version} updated_at=${state.updated_at || ''} -->`)
    return lines.join('\n')
  }

  // v0.6.0（D185）：写四段整页。回顾是唯一正式入口；连续两次回顾后旧条目
  // 自动转入 archived_entries（不删文件、可恢复），界面只看长文。
  async writeSections(sections, { by = 'ai', reason = '', review = false } = {}) {
    const normalized = normalizeSections(sections)
    if (!hasSections(normalized)) throw new Error('sections 为空，拒绝覆盖旧长文')
    this.state.sections = normalized
    this.state.sections_updated_at = nowIso()
    if (review) this.state.sections_reviews = Number(this.state.sections_reviews || 0) + 1
    let archived = 0
    if (this.state.sections_reviews >= 2 && (this.state.entries || []).length > 0) {
      archived = this.state.entries.length
      this.state.archived_entries = [
        ...(this.state.archived_entries || []),
        ...this.state.entries,
      ].slice(-400)
      this.state.archived_entries_at = nowIso()
      this.state.entries = []
    }
    this.state.version = Number(this.state.version || 0) + 1
    await this.#persist({ event: 'self.sections.updated', by, reason })
    if (archived > 0) {
      await appendJsonl(this.eventsFile, { at: nowIso(), type: 'self.entries.archived', by, reason: 'stable-after-2-reviews', version: this.state.version, archived })
    }
    return { state: this.read(), archived }
  }

  // 写入一批条目（新增或整段替换，由调用方决定 entries 全量）。版本 +1，保留历史与事件。
  async writeEntries(entries, { by = 'ai', reason = '' } = {}) {
    const normalized = (Array.isArray(entries) ? entries : []).map((e) => this.#normalizeEntry(e)).filter(Boolean).slice(0, MAX_ENTRIES)
    this.state.entries = normalized
    this.state.version = Number(this.state.version || 0) + 1
    await this.#persist({ event: 'self.updated', by, reason })
    return this.read()
  }

  async addJournal(kind, text, { at = nowIso() } = {}) {
    const safeKind = kind === 'dream' ? 'dream' : 'diary'
    // v0.5.7（T1）：日记/做梦的日期按北京时间取，而不是 ISO 串的 UTC 日期。
    // 凌晨 00:00–08:00 生成时，UTC 仍是前一天；文件名、frontmatter 与面板日期必须一致。
    const parsedAt = at instanceof Date ? at : new Date(at)
    const day = Number.isNaN(parsedAt.getTime())
      ? String(at).slice(0, 10)
      : beijingParts(parsedAt).date
    await ensureDir(this.journalDir)
    const { readdir } = await import('node:fs/promises')
    const existing = await readdir(this.journalDir).catch(() => [])
    let name = `${day}-${safeKind}.md`
    let n = 2
    while (existing.includes(name)) name = `${day}-${safeKind}-${n++}.md`
    const header = `# ${safeKind === 'dream' ? '做梦' : '日记'} · ${day}\n\n> ${safeKind === 'dream' ? '自由联想与推演，明确标注为想象，不作为自我描述的依据。' : '当天回看：发生了什么、我当时的反应、我怎么看自己。'}\n\n`
    await atomicWrite(path.join(this.journalDir, name), header + String(text || '').trim() + '\n')
    this.state.version = Number(this.state.version || 0) + 1
    if (safeKind === 'dream') this.state.last_dream_at = at
    else this.state.last_journal_at = at
    await this.#persist({ event: 'journal.written', by: 'ai', reason: safeKind })
    return { name, kind: safeKind, at }
  }

  async listJournals({ limit = 20 } = {}) {
    const { readdir } = await import('node:fs/promises')
    const files = await readdir(this.journalDir).catch(() => [])
    const picked = files
      .filter((f) => /\.md$/.test(f))
      .sort()
      .reverse()
      .slice(0, limit)
    return Promise.all(picked.map(async (f) => {
      const kind = f.includes('-dream') ? 'dream' : 'diary'
      const text = await readText(path.join(this.journalDir, f), '')
      // v0.5.6：面板用 file 作为日记条目的选择键；旧实现只返回 name，接口映射成 undefined，点击无反应。
      return { name: f, file: f, kind, date: f.slice(0, 10), chars: String(text || '').length, text: String(text || '').slice(0, 2000) }
    }))
  }

  async appendObservation(record) {
    await appendJsonl(this.observationsFile, { at: nowIso(), ...record })
  }

  // 自我证据样本（CR-1）：助手消息剥离引用后写入 samples/<sessionId>.jsonl，供自我回顾读取。
  async appendSample(sessionId, record) {
    const safe = String(sessionId || 'unknown').replace(/[^\w.-]/g, '_').slice(0, 80)
    await ensureDir(this.samplesDir)
    const file = path.join(this.samplesDir, safe + '.jsonl')
    const text = String((record && record.text) || '').trim()
    if (!text) return
    const existing = (await readText(file, '')) || ''
    const lines = existing.split('\n').filter(Boolean)
    lines.push(JSON.stringify({ seq: record.seq || 0, at: record.at || nowIso(), text: text.slice(0, 800) }))
    // 单会话最多保留 200 条（约 50KB），超出丢最旧。
    await atomicWrite(file, lines.slice(-200).join('\n') + '\n')
  }

  // 最近助手样本：按文件修改时间从新到旧，取最近 N 条（自我回顾与粗读的输入）。
  async recentSamples({ limit = 40 } = {}) {
    const { readdir, stat } = await import('node:fs/promises')
    const files = (await readdir(this.samplesDir).catch(() => [])).filter((f) => /\.jsonl$/.test(f))
    if (!files.length) return []
    const withTime = await Promise.all(files.map(async (f) => {
      const info = await stat(path.join(this.samplesDir, f)).catch(() => null)
      return { f, mtime: info ? info.mtimeMs : 0 }
    }))
    withTime.sort((a, b) => a.mtime - b.mtime) // 旧→新，末尾 slice(-limit) 取最近 N 条
    const out = []
    for (const { f } of withTime) {
      const raw = await readText(path.join(this.samplesDir, f), '')
      const lines = String(raw || '').split('\n').filter(Boolean)
      for (const line of lines) {
        try { out.push({ sessionId: f.replace(/\.jsonl$/, ''), ...JSON.parse(line) }) } catch { /* 坏行跳过 */ }
      }
    }
    return out.slice(-limit)
  }

  async pruneSamples({ maxAgeDays = 14, keepSessions = 6 } = {}) {
    const { readdir, stat, unlink } = await import('node:fs/promises')
    const files = (await readdir(this.samplesDir).catch(() => [])).filter((f) => /\.jsonl$/.test(f))
    if (!files.length) return { removed: 0 }
    const withTime = await Promise.all(files.map(async (f) => {
      const info = await stat(path.join(this.samplesDir, f)).catch(() => null)
      return { f, mtime: info ? info.mtimeMs : 0 }
    }))
    withTime.sort((a, b) => b.mtime - a.mtime)
    let removed = 0
    const cutoff = Date.now() - Math.max(1, Number(maxAgeDays) || 14) * 86_400_000
    for (let i = 0; i < withTime.length; i++) {
      const item = withTime[i]
      if (i >= Math.max(1, Number(keepSessions) || 6) || item.mtime < cutoff) {
        await unlink(path.join(this.samplesDir, item.f)).catch(() => {})
        removed++
      }
    }
    return { removed }
  }

  // 任务完成/截断记录（中断降量状态也在这里，随 self.json 持久化）。
  async markTask(kind, { ok = true, truncated = false, adapted = false } = {}) {
    const key = ['diary', 'dream', 'review'].includes(kind) ? kind : 'diary'
    this.state.task_state = this.state.task_state || {}
    const st = this.state.task_state[key] || { truncated: 0, success: 0, adapted: 0 }
    st.success = Number(st.success || 0) + (ok ? 1 : 0)
    if (truncated) {
      st.truncated = Number(st.truncated || 0) + 1
      st.adapted = Math.min(3, Number(st.adapted || 0) + 1)
    } else if (ok) {
      st.adapted = Math.max(0, Number(st.adapted || 0) - 1)
    }
    this.state.task_state[key] = st
    // v0.5.1（P161）：只有成功才推进 last_*_at。v0.5.0 失败也更新时间戳，
    // 导致频率判断以为"这次做过了"，失败任务要等到下一个周期才重试。
    if (ok) {
      const at = nowIso()
      if (key === 'review') this.state.last_review_at = at
      else if (key === 'dream') this.state.last_dream_at = at
      else this.state.last_journal_at = at
    }
    this.state.version = Number(this.state.version || 0) + 1
    await this.#persist({ event: ok ? 'self.task.completed' : 'self.task.failed', by: 'ai', reason: kind + (truncated ? ':truncated' : '') })
    return st
  }


  summary(budgetChars = 150) {
    const budget = Math.max(0, Number(budgetChars) || 0)
    if (!budget) return ''
    const sections = normalizeSections(this.state.sections)
    if (hasSections(sections)) {
      const text = ['describe', 'aspire']
        .map((stance) => String(sections[stance] || '').trim())
        .filter(Boolean)
        .join('；')
        .replace(/\s+/g, ' ')
      if (!text) return ''
      return text.length <= budget ? text : text.slice(0, Math.max(0, budget - 1)).replace(/[；，,\s]+$/, '') + '…'
    }
    const parts = []
    for (const stance of ['describe', 'aspire']) {
      for (const e of (this.state.entries || []).filter((x) => x.stance === stance && x.status === 'active')) {
        const text = String(e.statement || '').trim()
        if (!text) continue
        if (parts.join('；').length + text.length + 1 > budget) continue
        parts.push(text)
      }
    }
    return parts.join('；')
  }

  // 一键清空：整个目录改名到 backups/self-<时间戳>/，再以空状态重建；历史事件留在备份里。
  async clear({ by = 'user', reason = '' } = {}) {
    const { rename } = await import('node:fs/promises')
    const stamp = nowIso().replace(/[:.]/g, '-')
    const backupDir = path.join(this.root, 'backups', `self-${stamp}`)
    await ensureDir(path.dirname(backupDir))
    const entriesCleared = (this.state.entries || []).length + (this.state.archived_entries || []).length
    let backup = null
    try {
      await rename(this.dir, backupDir)
      backup = backupDir
    } catch {
      // 目录不存在时无需备份（首次清空）。
      backup = null
    }
    await ensureDir(this.dir)
    await ensureDir(this.journalDir)
    await ensureDir(this.historyDir)
    // v0.5.4（P166）：清空后 samples 目录也要重建——否则下一次助手消息前该目录缺失，
    // 自我区被误判为"从未有样本"；appendSample 虽有 ensureDir，但目录不存在会让人误读为数据丢失。
    await ensureDir(this.samplesDir)
    this.state = emptyState()
    this.state.cleared_at = nowIso()
    this.state.version = 1
    await this.#persist({ event: 'self.cleared', by, reason })
    return { ok: true, backup, entries_cleared: entriesCleared }
  }
}
