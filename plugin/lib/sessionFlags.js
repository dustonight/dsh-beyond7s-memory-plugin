// v0.5.9（D174）：会话级记忆开关。
// 只记录「被关闭」的会话；没记录 = 开。一个开关同时控制捕获与注入。
// 关闭不删除该会话已有记忆，也不影响其他会话；全局总开关仍然优先。
import { promises as fs } from 'node:fs'
import path from 'node:path'

const FILE_NAME = 'session-flags.json'
const MAX_DISABLED = 500

function validId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 200
}

export class SessionFlags {
  constructor({ root }) {
    this.root = root
    this.file = path.join(root, FILE_NAME)
    this.disabled = new Map()
    this.queue = Promise.resolve()
    this.initPromise = null
    this.ready = this.init()
  }

  // 幂等初始化：构造函数已经触发一次；重复调用返回同一个 Promise，
  // 避免“读盘尚未完成时写盘，旧快照把刚删掉的开关又写回来”的竞态。
  init() {
    if (!this.initPromise) this.initPromise = this.load()
    return this.initPromise
  }

  async load() {
    try {
      const text = await fs.readFile(this.file, 'utf8')
      const parsed = JSON.parse(text)
      const entries = parsed && typeof parsed === 'object' && parsed.disabled && typeof parsed.disabled === 'object'
        ? parsed.disabled
        : {}
      const now = Date.now()
      for (const [id, meta] of Object.entries(entries)) {
        if (!validId(id)) continue
        const at = meta && typeof meta.at === 'string' ? meta.at : ''
        const ms = Date.parse(at)
        if (Number.isFinite(ms) && now - ms > 1000 * 60 * 60 * 24 * 365) continue
        this.disabled.set(id, { at: new Date(Number.isFinite(ms) ? ms : now).toISOString() })
      }
      this.trim()
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        // 坏文件不阻塞启动：当作全开；下次写入时覆盖。
        this.disabled.clear()
      }
    }
  }

  isEnabled(sessionId) {
    return !this.disabled.has(String(sessionId || ''))
  }

  count() {
    return this.disabled.size
  }

  trim() {
    if (this.disabled.size <= MAX_DISABLED) return
    const sorted = [...this.disabled.entries()].sort((a, b) => String(a[1].at).localeCompare(String(b[1].at)))
    for (const [id] of sorted.slice(0, this.disabled.size - MAX_DISABLED)) this.disabled.delete(id)
  }

  async setEnabled(sessionId, enabled) {
    const id = String(sessionId || '')
    if (!validId(id)) throw new Error('sessionId 无效')
    if (enabled) this.disabled.delete(id)
    else this.disabled.set(id, { at: new Date().toISOString() })
    this.trim()
    await this.persist()
    return this.isEnabled(id)
  }

  async persist() {
    const task = this.queue.then(async () => {
      const dir = path.dirname(this.file)
      await fs.mkdir(dir, { recursive: true })
      const data = JSON.stringify({
        version: 1,
        updated_at: new Date().toISOString(),
        disabled: Object.fromEntries(this.disabled),
      }, null, 2)
      const tmp = `${this.file}.tmp`
      await fs.writeFile(tmp, data, 'utf8')
      await fs.rename(tmp, this.file)
    })
    this.queue = task.catch(() => {})
    return task
  }
}
