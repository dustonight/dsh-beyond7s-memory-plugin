// v0.5.15（D182）：可重建的 SQLite 全文索引。
// 真相仍在 Markdown 卡片；SQLite 只是可删除、可重建的派生索引。
// 约束：只存卡片标题/正文/话题键（不含提示词、密钥、L0 原文）；不新增依赖（Node 内置 node:sqlite）。
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const require = createRequire(import.meta.url)
const SCHEMA_VERSION = 2
const DEFAULT_LIMIT = 200

function loadDatabaseSync() {
  let mod
  try {
    mod = require('node:sqlite')
  } catch (err) {
    throw new Error(`node:sqlite 不可用：${String(err && err.message ? err.message : err)}`)
  }
  if (!mod || typeof mod.DatabaseSync !== 'function') throw new Error('node:sqlite 没有 DatabaseSync')
  return mod.DatabaseSync
}

function tagsOf(card) {
  const values = []
  for (const key of card.topic_keys || []) if (typeof key === 'string' && key.trim()) values.push(key.trim())
  for (const key of card.situation || []) if (typeof key === 'string' && key.trim()) values.push(key.trim())
  return [...new Set(values)].join(' ')
}

function normalCard(card) {
  const body = String(card.body || '')
  const tags = tagsOf(card)
  return {
    id: String(card.id || ''),
    title: '',
    body,
    tags,
    status: String(card.status || 'active'),
    created_at: card.created_at || null,
    updated_at: card.updated_at || null,
    content_hash: createHash('sha256').update(JSON.stringify({
      body, tags, status: String(card.status || 'active'),
      created_at: card.created_at || null, updated_at: card.updated_at || null,
    })).digest('hex'),
  }
}

// 中文没有空格：用 3 字滑窗的 OR 查询，让 FTS5 trigram 能命中句子中的片段。
// 英文/数字同样按 3 字滑窗处理；查询本身太短（<3 字）时不走 FTS，改 LIKE。
export function buildFtsQuery(text) {
  const clean = String(text || '')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase()
  if (clean.length < 3) return ''
  const grams = new Set()
  for (let i = 0; i + 3 <= clean.length && grams.size < 24; i += 1) grams.add(clean.slice(i, i + 3))
  if (grams.size === 0) return ''
  return [...grams].map((gram) => `"${gram.replace(/"/g, '""')}"`).join(' OR ')
}

function likePattern(text) {
  return `%${String(text || '').replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`
}

export class SqliteIndex {
  constructor({ file }) {
    this.file = file
    this.db = null
    this.error = null
    this.builtAt = null
  }

  get available() {
    return Boolean(this.db)
  }

  open() {
    try {
      const DatabaseSync = loadDatabaseSync()
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      this.db = new DatabaseSync(this.file)
      this.db.exec('PRAGMA journal_mode = WAL')
      this.db.exec('PRAGMA synchronous = NORMAL')
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS docs (
          rowid INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL DEFAULT 'card',
          title TEXT NOT NULL DEFAULT '',
          body TEXT NOT NULL DEFAULT '',
          tags TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active',
          created_at TEXT,
          updated_at TEXT,
          content_hash TEXT NOT NULL DEFAULT ''
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
          title, body, tags,
          content='docs', content_rowid='rowid',
          tokenize='trigram'
        );
        CREATE TRIGGER IF NOT EXISTS docs_ai AFTER INSERT ON docs BEGIN
          INSERT INTO docs_fts(rowid, title, body, tags) VALUES (new.rowid, new.title, new.body, new.tags);
        END;
        CREATE TRIGGER IF NOT EXISTS docs_ad AFTER DELETE ON docs BEGIN
          INSERT INTO docs_fts(docs_fts, rowid, title, body, tags) VALUES ('delete', old.rowid, old.title, old.body, old.tags);
        END;
        CREATE TRIGGER IF NOT EXISTS docs_au AFTER UPDATE ON docs BEGIN
          INSERT INTO docs_fts(docs_fts, rowid, title, body, tags) VALUES ('delete', old.rowid, old.title, old.body, old.tags);
          INSERT INTO docs_fts(rowid, title, body, tags) VALUES (new.rowid, new.title, new.body, new.tags);
        END;
      `)
      const columns = this.db.prepare('PRAGMA table_info(docs)').all().map((col) => col.name)
      if (!columns.includes('content_hash')) {
        this.db.exec("ALTER TABLE docs ADD COLUMN content_hash TEXT NOT NULL DEFAULT ''")
      }
      const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version')
      if (!row) this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION))
      else if (Number(row.value) !== SCHEMA_VERSION) {
        this.db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(String(SCHEMA_VERSION), 'schema_version')
      }
      this.error = null
      return this
    } catch (err) {
      // v0.6.5.1（N3）：open 中途失败时先关闭原生句柄；Windows 上不关会在后续隔离改名时得到 EBUSY，
      // 并把文件句柄泄漏到进程结束。
      const db = this.db
      this.db = null
      try { if (db) db.close() } catch { /* 已关闭或未打开 */ }
      this.error = String(err && err.message ? err.message : err)
      return this
    }
  }

  close() {
    try {
      if (this.db) this.db.close()
    } catch { /* 已关闭 */ }
    this.db = null
  }

  #docCount() {
    if (!this.db) return 0
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM docs').get().n) || 0
  }

  status() {
    const built = this.db
      ? this.db.prepare('SELECT value FROM meta WHERE key = ?').get('built_at')
      : null
    return {
      available: this.available,
      file: this.file,
      docs: this.#docCount(),
      builtAt: this.builtAt || (built && built.value) || null,
      schemaVersion: SCHEMA_VERSION,
      error: this.error,
    }
  }

  rebuild(cards) {
    if (!this.db) throw new Error(this.error || 'SQLite 索引不可用')
    const rows = cards.map(normalCard).filter((card) => card.id)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec('DELETE FROM docs')
      const insert = this.db.prepare(
        'INSERT INTO docs (id, kind, title, body, tags, status, created_at, updated_at, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      for (const card of rows) {
        insert.run(card.id, 'card', card.title, card.body, card.tags, card.status, card.created_at, card.updated_at, card.content_hash)
      }
      this.builtAt = new Date().toISOString()
      this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('built_at', this.builtAt)
      this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('doc_count', String(rows.length))
      this.db.exec('COMMIT')
      return this.status()
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch { /* 事务可能已结束 */ }
      this.error = String(err && err.message ? err.message : err)
      throw err
    }
  }

  // 增量同步：只写新增/变更/删除的卡片，不重建整张 FTS 表。
  sync(cards) {
    if (!this.db) throw new Error(this.error || 'SQLite 索引不可用')
    const next = new Map()
    for (const raw of cards) {
      const card = normalCard(raw)
      if (card.id) next.set(card.id, card)
    }
    const existing = new Map()
    for (const row of this.db.prepare('SELECT id, status, updated_at, content_hash FROM docs').all()) existing.set(row.id, row)
    const removeIds = [...existing.keys()].filter((id) => !next.has(id))
    const upserts = [...next.values()].filter((card) => {
      const old = existing.get(card.id)
      return !old || old.status !== card.status || old.updated_at !== card.updated_at || old.content_hash !== card.content_hash
    })
    if (removeIds.length === 0 && upserts.length === 0) return { added: 0, updated: 0, removed: 0 }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const del = this.db.prepare('DELETE FROM docs WHERE id = ?')
      for (const id of removeIds) del.run(id)
      const upsert = this.db.prepare(`
        INSERT INTO docs (id, kind, title, body, tags, status, created_at, updated_at, content_hash)
        VALUES (?, 'card', ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title, body = excluded.body, tags = excluded.tags,
          status = excluded.status, created_at = excluded.created_at, updated_at = excluded.updated_at,
          content_hash = excluded.content_hash
      `)
      for (const card of upserts) {
        upsert.run(card.id, card.title, card.body, card.tags, card.status, card.created_at, card.updated_at, card.content_hash)
      }
      this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('doc_count', String(next.size))
      this.builtAt = new Date().toISOString()
      this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('built_at', this.builtAt)
      this.db.exec('COMMIT')
      return {
        added: upserts.filter((card) => !existing.has(card.id)).length,
        updated: upserts.filter((card) => existing.has(card.id)).length,
        removed: removeIds.length,
      }
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch { /* 事务可能已结束 */ }
      this.error = String(err && err.message ? err.message : err)
      throw err
    }
  }

  search(text, { limit = DEFAULT_LIMIT } = {}) {
    if (!this.db) return []
    const query = String(text || '').trim()
    if (!query) return []
    const capped = Math.max(1, Math.min(Number(limit) || DEFAULT_LIMIT, 500))
    if (query.length < 3) {
      const pattern = likePattern(query)
      return this.db.prepare(`
        SELECT id FROM docs
        WHERE status = 'active' AND (title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')
        ORDER BY updated_at DESC LIMIT ?
      `).all(pattern, pattern, pattern, capped).map((row) => row.id)
    }
    const fts = buildFtsQuery(query)
    if (!fts) return []
    try {
      return this.db.prepare(`
        SELECT d.id AS id
        FROM docs_fts f
        JOIN docs d ON d.rowid = f.rowid
        WHERE docs_fts MATCH ? AND d.status = 'active'
        ORDER BY bm25(docs_fts) LIMIT ?
      `).all(fts, capped).map((row) => row.id)
    } catch (err) {
      this.error = String(err && err.message ? err.message : err)
      return []
    }
  }
}

export function openSqliteIndex(file) {
  const index = new SqliteIndex({ file })
  return index.open()
}
