// L3 暂存层（v0.4.0 L2 第一批，D134/D135）。
//
// 定位（01 §5.5 / §7.2）：L3 是"还没被巩固的线索缓存"，不是事实源——
//   - 它只存会话里值得回头看的线索摘录（用户消息、候选、观察结果等），
//   - 真正的原文永远在 dsh session log（L0）；L3 丢了可以从 L0 重建，
//   - 面板可查看（只读），可单条删除，但不可编辑、默认不注入。
//
// 存储：`<root>/staging/l3/<sessionId>.json`
//   {
//     sessionId, created_at, updated_at,
//     lastConsolidatedSeq,           // 巩固水位：此 seq 及之前的线索已处理
//     clues: [{ seq, kind, text, at }]  // 按 seq 升序，最多保留 MAX_CLUES 条
//   }
//
// 设计取舍（docs/29 Q1）：选"逻辑层"而非"物理层"——不移动原文、不复制全文，
// 只存指针与短摘录，避免第二份事实源；巩固时可用 sessionId+seq 回 L0 取原文。

import path from 'node:path'
import { readdir, rm } from 'node:fs/promises'
import { atomicWrite, ensureDir, nowIso, readText, serialQueue } from './util.js'

export const MAX_CLUES = 200
export const MAX_CLUE_CHARS = 200

const SAFE_SESSION_RE = /^[A-Za-z0-9._-]{1,120}$/

function isSafeSessionId(id) {
  return typeof id === 'string' && SAFE_SESSION_RE.test(id) && !id.includes('..')
}

export class L3Store {
  constructor({ root }) {
    this.dir = path.join(root, 'staging', 'l3')
    this.queue = serialQueue()
    this.cache = new Map()
    this.inited = false
  }

  async init() {
    if (this.inited) return
    await ensureDir(this.dir)
    this.inited = true
  }

  fileOf(sessionId) {
    return path.join(this.dir, `${sessionId}.json`)
  }

  async read(sessionId) {
    if (!isSafeSessionId(sessionId)) throw new Error(`sessionId 非法: ${sessionId}`)
    if (this.cache.has(sessionId)) return this.cache.get(sessionId)
    const text = await readText(this.fileOf(sessionId), '')
    let record = null
    if (text) {
      try {
        record = JSON.parse(text)
      } catch {
        record = null
      }
    }
    if (!record || typeof record !== 'object' || !Array.isArray(record.clues)) return null
    if (typeof record.lastConsolidatedSeq !== 'number') record.lastConsolidatedSeq = 0
    this.cache.set(sessionId, record)
    return record
  }

  async #write(sessionId, record) {
    record.updated_at = nowIso()
    await atomicWrite(this.fileOf(sessionId), JSON.stringify(record, null, 2) + '\n')
    this.cache.set(sessionId, record)
    return record
  }

  // 追加一条线索；同 seq 同 kind 视为重复（幂等），seq 缺失的线索不做去重。
  async append(sessionId, clue) {
    await this.init()
    if (!isSafeSessionId(sessionId)) return null
    if (!clue || typeof clue.text !== 'string' || !clue.text.trim()) return null
    return this.queue(async () => {
      let record = await this.read(sessionId)
      const at = clue.at || nowIso()
      if (!record) {
        record = { sessionId, created_at: at, updated_at: at, lastConsolidatedSeq: 0, clues: [] }
      }
      const seq = Number.isInteger(clue.seq) && clue.seq >= 0 ? clue.seq : null
      const kind = typeof clue.kind === 'string' && clue.kind ? clue.kind.slice(0, 32) : 'user'
      if (seq !== null && record.clues.some((item) => item.seq === seq && item.kind === kind)) {
        return record // 幂等：同一条消息重复进入不重复写
      }
      record.clues.push({ seq, kind, text: clue.text.slice(0, MAX_CLUE_CHARS), at })
      record.clues.sort((a, b) => (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER))
      if (record.clues.length > MAX_CLUES) record.clues = record.clues.slice(-MAX_CLUES)
      return this.#write(sessionId, record)
    })
  }

  async listSessions() {
    await this.init()
    let names = []
    try {
      names = await readdir(this.dir)
    } catch {
      return []
    }
    const sessions = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const sessionId = name.slice(0, -'.json'.length)
      // v0.4.0 检查修复：文件名可能不是合法会话 id（手工放进来的文件/旧数据），
      // 不能因为一个坏文件让整个列表抛错。
      if (!isSafeSessionId(sessionId)) continue
      let record = null
      try {
        record = await this.read(sessionId)
      } catch {
        continue
      }
      if (record) sessions.push(record)
    }
    sessions.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
    return sessions
  }

  // 巩固完成后推进水位（只进不退），并可按需清掉已处理线索。
  async markConsolidated(sessionId, seq) {
    if (!isSafeSessionId(sessionId)) return null
    if (!Number.isInteger(seq) || seq < 0) return null
    return this.queue(async () => {
      const record = await this.read(sessionId)
      if (!record) return null
      if (seq > (record.lastConsolidatedSeq || 0)) record.lastConsolidatedSeq = seq
      return this.#write(sessionId, record)
    })
  }

  // v0.4.5（P108/D141）：巩固成功后清掉已处理线索。
  // L3 不是事实源（原文在 L0），已巩固的线索留着只会无限膨胀；默认保留最近 retain 条，
  // 便于下一轮巩固时仍有上下文可参考，retain=0 表示全清。
  async trimConsolidated(sessionId, { retain = 5 } = {}) {
    if (!isSafeSessionId(sessionId)) return { removed: 0, kept: 0 }
    return this.queue(async () => {
      const record = await this.read(sessionId)
      if (!record) return { removed: 0, kept: 0 }
      const watermark = record.lastConsolidatedSeq || 0
      const keep = Math.max(0, Number.isInteger(retain) ? retain : 5)
      const consolidated = record.clues.filter((clue) => clue.seq !== null && clue.seq <= watermark)
      const rest = record.clues.filter((clue) => clue.seq === null || clue.seq > watermark)
      const keptConsolidated = keep > 0 ? consolidated.slice(-keep) : []
      const removed = consolidated.length - keptConsolidated.length
      if (removed <= 0) return { removed: 0, kept: record.clues.length }
      record.clues = [...keptConsolidated, ...rest].sort(
        (a, b) => (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER),
      )
      await this.#write(sessionId, record)
      return { removed, kept: record.clues.length }
    })
  }

  // 手动兜底：清理所有会话里已巩固的线索（面板/维护命令用）。
  async trimAllConsolidated({ retain = 5 } = {}) {
    const sessions = await this.listSessions()
    let removed = 0
    for (const session of sessions) {
      const result = await this.trimConsolidated(session.sessionId, { retain })
      removed += result.removed
    }
    return { sessions: sessions.length, removed }
  }

  async removeClue(sessionId, index) {
    if (!isSafeSessionId(sessionId)) return null
    return this.queue(async () => {
      const record = await this.read(sessionId)
      if (!record) return null
      if (!Number.isInteger(index) || index < 0 || index >= record.clues.length) return record
      record.clues.splice(index, 1)
      return this.#write(sessionId, record)
    })
  }

  // 清理：超过 maxAgeDays 未更新的会话整体清掉（线索只是缓存，可重建）。
  async prune({ maxAgeDays = 30, sessions = null } = {}) {
    await this.init()
    const cutoff = Date.now() - maxAgeDays * 24 * 3600 * 1000
    const list = sessions || (await this.listSessions())
    let removed = 0
    for (const record of list) {
      const updated = Date.parse(record.updated_at || '')
      if (Number.isFinite(updated) && updated < cutoff) {
        await rm(this.fileOf(record.sessionId), { force: true })
        this.cache.delete(record.sessionId)
        removed += 1
      }
    }
    return { removed, kept: list.length - removed }
  }

  // 供巩固流程用：取某会话水位之后的线索。
  pendingClues(record) {
    if (!record || !Array.isArray(record.clues)) return []
    const watermark = record.lastConsolidatedSeq || 0
    return record.clues.filter((clue) => clue.seq === null || clue.seq > watermark)
  }
}
