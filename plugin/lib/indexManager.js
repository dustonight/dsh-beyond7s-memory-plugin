// v0.5.15（D182）：SQLite 索引生命周期管理。
// 真相是 Markdown 卡片；索引可删、可全量重建，构建失败时运行时回退 legacy。
import fs from 'node:fs'
import path from 'node:path'
import { openSqliteIndex } from './sqliteIndex.js'

export function createSearchIndexManager({ root, store, settings, log = () => {} }) {
  const file = path.join(root, 'index', 'search.sqlite')
  let index = null
  let lastError = null
  const warnings = []

  function configured() {
    return settings.get().searchIndexBackend === 'legacy' ? 'legacy' : 'sqlite'
  }

  function open() {
    index = openSqliteIndex(file)
    // v0.6.5.1（N3）：索引是派生物，打不开时自动隔离并重建；只有改名成功且新库可用才记隔离成功。
    if (!index.available && fs.existsSync(file)) {
      const suffix = `.corrupt-${Date.now()}`
      const moved = []
      const failed = []
      try { index.close() } catch { /* 已关闭 */ }
      for (const ext of ['', '-wal', '-shm']) {
        const from = file + ext
        if (fs.existsSync(from)) {
          try {
            fs.renameSync(from, from + suffix)
            moved.push(path.basename(from))
          } catch (err) {
            failed.push(`${path.basename(from)}: ${String(err && err.message ? err.message : err)}`)
          }
        }
      }
      if (failed.length) {
        const message = `坏索引隔离失败：${failed.join('；')}`
        warnings.push(message)
        lastError = message
        log('index.quarantine.failed', { error: message, errorRaw: index.error || null })
        return index
      }
      index = openSqliteIndex(file)
      if (index.available) {
        lastError = null
        log('index.quarantined', { files: moved, error: null })
      } else {
        const message = `坏索引已隔离但重建失败：${index.error || 'SQLite 索引不可用'}`
        warnings.push(message)
        lastError = message
        log('index.quarantine.failed', { error: message, moved })
      }
    }
    if (!index.available) lastError = index.error || 'SQLite 索引不可用'
    return index
  }

  function ensureOpen() {
    if (!index || !index.available) open()
    return index
  }

  function status() {
    if (!index) open()
    const base = index.status()
    const mode = configured()
    return {
      configured: mode,
      effective: mode === 'sqlite' && base.available ? 'sqlite' : 'legacy',
      available: base.available,
      file,
      docs: base.docs,
      builtAt: base.builtAt,
      schemaVersion: base.schemaVersion,
      error: lastError || base.error || null,
    }
  }

  function init() {
    if (configured() !== 'sqlite') return status()
    ensureOpen()
    if (!index.available) return status()
    try {
      index.rebuild(store.listCards())
      lastError = null
      log('index.rebuilt', { docs: index.status().docs })
    } catch (err) {
      lastError = String(err && err.message ? err.message : err)
      log('index.rebuild.failed', { error: lastError })
    }
    return status()
  }

  function rebuild() {
    ensureOpen()
    if (!index.available) return status()
    try {
      index.rebuild(store.listCards())
      lastError = null
      log('index.rebuilt', { docs: index.status().docs })
    } catch (err) {
      lastError = String(err && err.message ? err.message : err)
      log('index.rebuild.failed', { error: lastError })
    }
    return status()
  }

  function sync() {
    if (configured() !== 'sqlite') return { skipped: true, reason: 'legacy' }
    ensureOpen()
    if (!index.available) return { skipped: true, reason: 'unavailable', error: lastError }
    try {
      const result = index.sync(store.listCards())
      if (result.added || result.updated || result.removed) {
        log('index.synced', { added: result.added, updated: result.updated, removed: result.removed })
      }
      lastError = null
      return result
    } catch (err) {
      lastError = String(err && err.message ? err.message : err)
      log('index.sync.failed', { error: lastError })
      return { skipped: true, reason: 'error', error: lastError }
    }
  }

  async function setBackend(backend) {
    const next = backend === 'legacy' ? 'legacy' : 'sqlite'
    await settings.update({ searchIndexBackend: next })
    if (next === 'sqlite') {
      ensureOpen()
      if (index.available) rebuild()
    }
    return status()
  }

  function forSearch() {
    if (configured() !== 'sqlite') return null
    if (!index || !index.available) return null
    return index
  }

  return {
    file, status, init, rebuild, sync, setBackend, forSearch,
    warnings: () => warnings.slice(),
    close: () => index && index.close(),
  }
}
