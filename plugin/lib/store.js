// 记忆仓库：MD 真相 + JSONL 事件日志 + 内存派生统计（M1）。
// 设计依据：01 §5.3（单写队列 + operation_id + 原子写 + 幂等恢复）、§5.6（事件与派生数据）、§7.7（删除三力度）。
// 说明：M1.0 的"派生索引"用事件重放的内存版实现；M1.5 换 node:sqlite 可重建索引（不影响真相格式）。

import path from 'node:path'
import { appendFile, copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { atomicWrite, ensureDir, nowIso, readText, serialQueue, ulid } from './util.js'
import { newCard, parseCard, serializeCard, validateCard } from './card.js'

export const DOMAINS = ['user', 'self', 'relation']

export class MemoryStore {
  constructor({ root }) {
    this.root = root
    this.cardsDir = path.join(root, 'cards')
    this.historyDir = path.join(root, '.history')
    this.opsDir = path.join(root, 'ops')
    this.opsResolvedDir = path.join(root, 'ops-resolved')
    this.lockDir = path.join(root, '.lock')
    this.eventsFile = path.join(root, 'events.jsonl')
    this.logFile = path.join(root, 'logs', 'plugin.log')
    this.queue = serialQueue()
    this.cards = new Map()
    this.events = []
    this.pendingOps = []
    this.inited = false
    this.readyError = null
    this.warnings = []
  }

  async init() {
    if (this.inited) return
    await ensureDir(this.cardsDir)
    await ensureDir(this.historyDir)
    await ensureDir(this.opsDir)
    await ensureDir(path.dirname(this.logFile))
    await this.loadEvents()
    await this.loadCards()
    // 启动自愈（M1.1 P22）：历史版本可能留下"tombstone 之后还有其他事件"的残留，
    // 这里按 claim 做一次压缩，保证"彻底抹除"语义在磁盘上也是真的。
    await this.compactPurgedEvents()
    // P86（v0.3.10）：启动时扫描未完成写事务标记（正常应为空；崩溃会留下）。
    // 只做检测与报告，不自动修复——修复动作由面板确认后触发（D133）。
    this.pendingOps = await this.scanOps()
    this.inited = true
    await this.log({
      type: 'store.init',
      total: this.cards.size,
      events: this.events.length,
      pending_ops: this.pendingOps.length,
    })
  }

  async compactPurgedEvents() {
    const purged = new Set(
      this.events.filter((event) => event.type === 'claim.purged').map((event) => event.claim_id),
    )
    if (purged.size === 0) return
    const before = this.events.length
    const kept = this.events.filter((event) => event.type === 'claim.purged' || !purged.has(event.claim_id))
    if (kept.length === before) return
    // v0.6.5.1（N4）：压缩会重写 events.jsonl，先保留原文件（含无法解析的坏行），
    // 否则“已保留原文件”的告警会和实际行为相反。
    const backupFile = `${this.eventsFile}.bak-${Date.now()}`
    await copyFile(this.eventsFile, backupFile)
    this.events = kept
    await atomicWrite(
      this.eventsFile,
      kept.map((event) => JSON.stringify(event)).join('\n') + '\n',
    )
    await this.log({ type: 'events.compacted', removed: before - kept.length, backup: path.basename(backupFile) })
  }

  async log(entry) {
    try {
      await appendFile(this.logFile, JSON.stringify({ at: nowIso(), ...entry }) + '\n', 'utf8')
    } catch {
      /* 日志失败不影响主流程 */
    }
  }

  async loadEvents() {
    const text = (await readText(this.eventsFile, '')) || ''
    this.events = []
    this.warnings = this.warnings.filter((w) => !w.startsWith('events.'))
    let bad = 0
    for (const line of text.split('\n').filter(Boolean)) {
      try {
        this.events.push(JSON.parse(line))
      } catch {
        bad++
      }
    }
    if (bad) {
      const warning = `events.bad-lines: events.jsonl 有 ${bad} 行无法解析；压缩前会备份原文件（events.jsonl.bak-*），请查看 logs/plugin.log`
      this.warnings.push(warning)
      await this.log({ type: 'events.badLines', count: bad })
    }
  }

  async loadCards() {
    this.cards.clear()
    this.warnings = this.warnings.filter((w) => !w.startsWith('cards.'))
    let invalid = 0
    for (const domain of DOMAINS) {
      const dir = path.join(this.cardsDir, domain)
      let names = []
      try {
        names = await readdir(dir)
      } catch {
        continue
      }
      for (const name of names) {
        if (!name.endsWith('.md')) continue
        const text = await readText(path.join(dir, name), null)
        if (!text) continue
        const card = parseCard(text)
        if (!card) continue
        const { errors } = validateCard(card)
        if (errors.length) {
          invalid++
          await this.log({ type: 'card.invalid', file: path.join(domain, name), errors })
          continue
        }
        this.cards.set(card.id, card)
      }
    }
    if (invalid) this.warnings.push(`cards.invalid: 有 ${invalid} 张记忆卡未通过校验，已跳过；请查看 logs/plugin.log`)
  }

  snapshot() {
    const byDomain = {}
    const byStatus = {}
    for (const card of this.cards.values()) {
      byDomain[card.domain] = (byDomain[card.domain] || 0) + 1
      byStatus[card.status] = (byStatus[card.status] || 0) + 1
    }
    return { total: this.cards.size, byDomain, byStatus }
  }

  // P86（D133）：跨进程写锁。desktop 与 headless/probe 可能同时打开同一个记忆根，
  // 用 mkdir 的原子性做锁；持锁进程崩溃留下的陈旧锁（>10 分钟）可被抢占。
  async acquireLock({ timeoutMs = 5000, staleMs = 10 * 60 * 1000 } = {}) {
    const started = Date.now()
    for (;;) {
      try {
        await mkdir(this.lockDir)
        await atomicWrite(
          path.join(this.lockDir, 'owner.json'),
          JSON.stringify({ pid: process.pid, at: nowIso() }),
        )
        return async () => {
          await rm(this.lockDir, { recursive: true, force: true }).catch(() => {})
        }
      } catch (err) {
        if (!err || err.code !== 'EEXIST') throw err
        let stale = false
        try {
          const info = await stat(this.lockDir)
          stale = Date.now() - info.mtimeMs > staleMs
          // v0.6.5（P2-4）：持锁进程已退出时立即视为陈旧，不再等 10 分钟。
          try {
            const owner = JSON.parse((await readText(path.join(this.lockDir, 'owner.json'), '')) || '{}')
            if (Number.isInteger(owner.pid)) {
              let alive = true
              try { process.kill(owner.pid, 0) } catch { alive = false }
              if (!alive) stale = true
              else stale = false
            }
          } catch { /* owner 文件还没写完时仍按 mtime 判断，避免抢锁 */ }
        } catch {
          stale = true
        }
        if (stale) {
          await rm(this.lockDir, { recursive: true, force: true }).catch(() => {})
          continue
        }
        if (Date.now() - started > timeoutMs) throw new Error('记忆库正被另一个进程写入（锁超时）')
        await new Promise((done) => setTimeout(done, 30))
      }
    }
  }

  // 统一写队列：每个操作先落事务标记，完成后再删；崩溃后标记残留可被启动检查（P86）。
  // 标记里带 id（能定位到具体记忆），供恢复时做确定性核对。
  // v0.5.7（审查 B-1）：fn 部分成功后再抛错时，不再把标记删掉——保留并标 failed，
  // 让 P86 能看到"这次写入可能只完成了一半"，而不是当没发生过。
  async commit(kind, payload, fn) {
    if (this.readyError) throw new Error('记忆库初始化失败，已拒绝写入：' + this.readyError)
    return this.queue(async () => {
      const release = await this.acquireLock()
      const opId = ulid()
      const marker = path.join(this.opsDir, `${opId}.json`)
      const markerBody = { opId, kind, payload, at: nowIso(), pid: process.pid }
      let markerWritten = false
      try {
        await atomicWrite(marker, JSON.stringify(markerBody))
        markerWritten = true
        const result = await fn(opId)
        await rm(marker, { force: true })
        return result
      } catch (err) {
        const message = String(err && err.message ? err.message : err)
        await this.log({ type: 'op.failed', opId, kind, error: message })
        if (markerWritten) {
          try {
            await atomicWrite(
              marker,
              JSON.stringify({ ...markerBody, status: 'failed', failed_at: nowIso(), error: message }),
            )
          } catch {
            /* 标记更新失败时保留原标记，启动扫描仍会按 pending 处理 */
          }
        }
        throw err
      } finally {
        await release()
      }
    })
  }

  historyPath(id, version) {
    return path.join(this.historyDir, id, `v${version}.md`)
  }

  cardPath(card) {
    return path.join(this.cardsDir, card.domain, `${card.id}.md`)
  }

  async writeCard(card) {
    await atomicWrite(this.cardPath(card), serializeCard(card))
    await atomicWrite(this.historyPath(card.id, card.version), serializeCard(card))
  }

  async appendEvent(event) {
    // v0.6.5.1（N1）：初始化失败时统一事件入口也必须拒绝写入，不能绕过 commit 的只读保护。
    if (this.readyError) throw new Error('记忆库初始化失败，已拒绝写入：' + this.readyError)
    this.events.push(event)
    await appendFile(this.eventsFile, JSON.stringify(event) + '\n', 'utf8')
  }

  async addCard(input) {
    // 先构造并校验卡片，让事务标记能带上 id（P86 恢复时需要定位具体记忆）。
    const card = newCard(input)
    const { errors } = validateCard(card)
    if (errors.length) throw new Error(`卡片校验失败: ${errors.join('; ')}`)
    return this.commit('card.created', { id: card.id, type: card.type, domain: card.domain }, async (opId) => {
      await this.writeCard(card)
      this.cards.set(card.id, card)
      await this.appendEvent({
        id: ulid(),
        type: 'card.created',
        claim_id: card.id,
        at: nowIso(),
        operation_id: opId,
        data: { domain: card.domain, type: card.type },
      })
      return card
    })
  }

  async updateCard(id, patch) {
    return this.commit('card.updated', { id, changed: Object.keys(patch) }, async (opId) => {
      const current = this.cards.get(id)
      if (!current) throw new Error(`记忆不存在: ${id}`)
      const next = { ...current, ...patch, id: current.id, version: (current.version || 1) + 1, updated_at: nowIso() }
      const { errors, warnings } = validateCard(next)
      if (errors.length) throw new Error(`卡片校验失败: ${errors.join('; ')}`)
      await this.writeCard(next)
      // v0.4.0 检查修复：domain 改变时（tidy 的 domain-fix）必须把旧目录下的文件清掉，
      // 否则下次启动 loadCards 会把旧副本也读进来（同 id 两份文件，可能读到过期版本）。
      if (next.domain !== current.domain) await rm(this.cardPath(current), { force: true })
      this.cards.set(id, next)
      await this.appendEvent({
        id: ulid(),
        type: 'card.updated',
        claim_id: id,
        at: nowIso(),
        operation_id: opId,
        data: { changed: Object.keys(patch), version: next.version },
      })
      if (warnings.length) await this.log({ type: 'card.warn', id, warnings })
      return next
    })
  }

  // D133（v0.3.12）：改"记忆类型"是元数据修订，不重建卡片、不改出处。
  // 类型决定三件事：event 参与过期、relation/agreement 进关系域常驻注入、preference 参与偏好归纳，
  // 所以改类型必须带完整审计（from/to + 原因 + 谁改的），并且随时能再改回来（等价撤销）。
  // domain 跟随类型自动推导；跨域时要把卡片文件从旧目录搬到新目录。
  static domainOfType(type) {
    if (type === 'relation' || type === 'agreement') return 'relation'
    if (type === 'self') return 'self'
    return 'user'
  }

  async retypeCard(id, toType, options = {}) {
    const typeSet = new Set(['fact', 'preference', 'agreement', 'event', 'self', 'relation'])
    if (!typeSet.has(toType)) throw new Error(`未知记忆类型: ${toType}`)
    const reason = String(options.reason || '').slice(0, 500)
    const by = String(options.by || 'user').slice(0, 40)
    return this.commit('card.retyped', { id, to: toType }, async (opId) => {
      const current = this.cards.get(id)
      if (!current) throw new Error(`记忆不存在: ${id}`)
      const fromType = current.type
      const body = typeof options.body === 'string' && options.body.trim() ? options.body : current.body
      if (fromType === toType && body === current.body) return current
      const domain = MemoryStore.domainOfType(toType)
      const next = {
        ...current,
        type: toType,
        domain,
        body,
        version: (current.version || 1) + 1,
        updated_at: nowIso(),
      }
      const { errors } = validateCard(next)
      if (errors.length) throw new Error(`卡片校验失败: ${errors.join('; ')}`)
      const oldPath = path.join(this.cardsDir, current.domain, `${id}.md`)
      await this.writeCard(next)
      if (domain !== current.domain) await rm(oldPath, { force: true })
      this.cards.set(id, next)
      await this.appendEvent({
        id: ulid(),
        type: 'card.retyped',
        claim_id: id,
        at: nowIso(),
        operation_id: opId,
        data: {
          from: fromType,
          to: toType,
          from_domain: current.domain,
          to_domain: domain,
          reason,
          by,
        },
      })
      return next
    })
  }


  // 彻底抹除（D67）：物理删卡片与历史；事件日志"压缩该 claim 的历史事件"，只留 tombstone。
  // M1.1 修正（P22）：v0.1.1 曾只追加 tombstone 不清理（担心重写删掉其他卡审计链），
  // 但那样该 claim 的操作史（含标错理由等文本）仍留在磁盘，不符合"彻底"承诺。
  // 正确做法：只过滤掉该 claim 的事件，其他记忆的审计链完整保留，然后原子重写日志。
  // P84/D132 修正（v0.3.10）：cascade=true 时连同所有 merged_into=id 的原卡一起抹除
  // （否则原卡保留 merged 状态、检索永远跳过、undoMerge 也找不到综合卡，等效丢数据）。
  async purgeCard(id, { cascade = false } = {}) {
    return this.commit('card.purged', { id, cascade: Boolean(cascade) }, async (opId) => {
      const card = this.cards.get(id)
      if (!card) return { purged: [], cascade: false }
      const ids = [id]
      if (cascade) {
        for (const [otherId, other] of this.cards.entries()) {
          if (other && other.merged_into === id) ids.push(otherId)
        }
      }
      const purgedIds = [...new Set(ids)]
      for (const claimId of purgedIds) {
        const target = this.cards.get(claimId)
        if (!target) continue
        await rm(this.cardPath(target), { force: true })
        await rm(path.join(this.historyDir, claimId), { recursive: true, force: true })
        this.cards.delete(claimId)
      }
      const tombstones = purgedIds.map((claimId) => ({
        id: ulid(),
        type: 'claim.purged',
        claim_id: claimId,
        at: nowIso(),
        operation_id: opId,
        data: purgedIds.length > 1 ? { cascade: true } : {},
      }))
      const gone = new Set(purgedIds)
      this.events = this.events.filter((event) => !gone.has(event.claim_id))
      this.events.push(...tombstones)
      await atomicWrite(
        this.eventsFile,
        this.events.map((event) => JSON.stringify(event)).join('\n') + '\n',
      )
      return { purged: purgedIds, cascade: purgedIds.length > 1 }
    })
  }

  // 修订（M1.2 第一批）：同一条记忆的新证据/更具体说法并入已有卡，不新建第二张卡。
  // 与 mergeCards 的区别：这里没有"被合并卡"，只是当前 claim 版本演进（P24）。
  async reviseCard({ id, body, topic_keys = null, source = null, reason = '', by = 'auto' }) {
    return this.commit('card.revised', { id }, async (opId) => {
      const current = this.cards.get(id)
      if (!current) throw new Error(`记忆不存在: ${id}`)
      const previousBody = current.body
      const sources = [...(current.sources || [])]
      if (source && sources.length < 20) {
        const duplicated = sources.some(
          (s) => s && source && s.session_id === source.session_id && s.event_seq === source.event_seq,
        )
        if (!duplicated) sources.push(source)
      }
      // 话题键随修订累积（新旧合并去重），避免"整句当标签"后永远不更新。
      const mergedKeys = Array.isArray(topic_keys) && topic_keys.length
        ? [...new Set([...(current.topic_keys || []), ...topic_keys])].slice(0, 8)
        : current.topic_keys
      const next = {
        ...current,
        body: String(body || current.body).trim() || current.body,
        topic_keys: mergedKeys,
        sources,
        version: (current.version || 1) + 1,
        updated_at: nowIso(),
      }
      const { errors } = validateCard(next)
      if (errors.length) throw new Error(`卡片校验失败: ${errors.join('; ')}`)
      await this.writeCard(next)
      this.cards.set(id, next)
      await this.appendEvent({
        id: ulid(),
        type: 'card.revised',
        claim_id: id,
        at: nowIso(),
        operation_id: opId,
        data: { previous_body: previousBody, body: next.body, reason: String(reason || '').slice(0, 200), by, version: next.version },
      })
      return next
    })
  }

  // 合并（M1.2 第一批 B 方案，P30）：合并时**新建一条综合卡**，原卡全部标记 merged → 指向新卡。
  // 理由（用户拍板）：用户预期"删去原先几条、写一条新的"，而不是把某条旧卡改名保留。
  // 证据不丢：sources/topic_keys/situation 全部聚合到新卡；原卡与历史仍保留，可 undoMerge 回滚。
  // by: 'auto'（落卡查重自动）| 'manual'（面板手动）| 'auto-supersede'（取代）
  // newSource：本次新证据（自动合并时把触发消息的 source 追加到新卡，保留出处链）。
  async mergeCards({ primaryId, mergedIds, body, reason = '', by = 'auto', similarity = null, newSource = null, override = false }) {
    return this.commit('card.merged', { primaryId, mergedIds: mergedIds || [] }, async (opId) => {
      const primary = this.cards.get(primaryId)
      if (!primary) throw new Error(`记忆不存在: ${primaryId}`)
      const involved = [primary]
      for (const id of mergedIds || []) {
        if (id === primaryId) continue
        const card = this.cards.get(id)
        if (!card) throw new Error(`被合并记忆不存在: ${id}`)
        if (card.domain !== primary.domain) throw new Error('只能合并同域记忆')
        if (card.status === 'merged') throw new Error('该记忆已经合并到其他记忆')
        involved.push(card)
      }
      if (involved.length < 2) throw new Error('没有可合并的记忆')

      // 1) 聚合：sources / topic_keys / situation / importance / confidence（P31）
      const sources = []
      const seenSources = new Set()
      const pushSource = (s) => {
        if (!s) return
        const key = `${s.session_id}|${s.event_seq}|${s.occurred_at}`
        if (seenSources.has(key)) return
        seenSources.add(key)
        sources.push(s)
      }
      const topicKeys = []
      const situations = []
      let importance = null
      let confidence = 'inferred'
      for (const card of involved) {
        for (const s of card.sources || []) pushSource(s)
        for (const key of card.topic_keys || []) if (!topicKeys.includes(key)) topicKeys.push(key)
        for (const key of card.situation || []) if (!situations.includes(key)) situations.push(key)
        if (typeof card.importance_user === 'number') importance = Math.max(importance || 0, card.importance_user)
        if (card.confidence === 'verified') confidence = 'verified'
      }
      pushSource(newSource)

      // 2) 新综合卡（新 id）：类型沿用主卡，命题由调用方给定（不自动拼接）
      const mergedBody = String(body || '').trim() || primary.body
      const composite = newCard({
        type: primary.type,
        domain: primary.domain,
        status: 'active',
        confidence,
        importance_user: importance,
        situation: situations.slice(0, 8),
        topic_keys: topicKeys.slice(0, 8),
        sources: sources.slice(0, 30),
        body: mergedBody,
      })
      const compositeCheck = validateCard(composite)
      if (compositeCheck.errors.length) throw new Error(`卡片校验失败: ${compositeCheck.errors.join('; ')}`)
      await this.writeCard(composite)
      this.cards.set(composite.id, composite)
      await this.appendEvent({
        id: ulid(),
        type: 'card.created',
        claim_id: composite.id,
        at: nowIso(),
        operation_id: opId,
        data: { domain: composite.domain, type: composite.type, by },
      })

      // 3) 原卡：全部 merged_into 新卡（各自升版、写历史、记事件；文件保留）
      for (const card of involved) {
        const next = {
          ...card,
          status: 'merged',
          merged_into: composite.id,
          version: (card.version || 1) + 1,
          updated_at: nowIso(),
        }
        const { errors } = validateCard(next)
        if (errors.length) throw new Error(`卡片校验失败: ${errors.join('; ')}`)
        await this.writeCard(next)
        this.cards.set(card.id, next)
        await this.appendEvent({
          id: ulid(),
          type: 'card.updated',
          claim_id: card.id,
          at: nowIso(),
          operation_id: opId,
          data: { changed: ['status', 'merged_into'], version: next.version, by },
        })
      }

      // 4) 合并审计事件挂在新卡上：记录来源、原命题、原因、相似度
      await this.appendEvent({
        id: ulid(),
        type: 'card.merged',
        claim_id: composite.id,
        at: nowIso(),
        operation_id: opId,
        data: {
          merged_from: involved.map((card) => card.id),
          previous_bodies: involved.map((card) => ({ id: card.id, body: card.body })),
          body: composite.body,
          reason: String(reason || '').slice(0, 500),
          by,
          similarity,
          override: Boolean(override),
          version: composite.version,
        },
      })
      return { primary: composite, merged: involved.map((card) => card.id) }
    })
  }

  // 撤销合并（B 方案）：恢复所有原卡为 active，综合卡归档（archived）。
  // 不物理删除任何东西：综合卡的命题与证据仍在，只是不再参与检索。
  async undoMerge(primaryId) {
    return this.commit('card.unmerged', { primaryId }, async (opId) => {
      const composite = this.cards.get(primaryId)
      if (!composite) throw new Error(`记忆不存在: ${primaryId}`)
      let mergeEvent = null
      for (let index = this.events.length - 1; index >= 0; index -= 1) {
        const event = this.events[index]
        if (event.type === 'card.merged' && event.claim_id === primaryId) {
          mergeEvent = event
          break
        }
      }
      if (!mergeEvent) throw new Error('没有可撤销的合并')
      const restored = []
      for (const id of mergeEvent.data.merged_from || []) {
        const card = this.cards.get(id)
        if (!card) continue
        const next = {
          ...card,
          status: 'active',
          merged_into: null,
          version: (card.version || 1) + 1,
          updated_at: nowIso(),
        }
        const { errors } = validateCard(next)
        if (errors.length) throw new Error(`卡片校验失败: ${errors.join('; ')}`)
        await this.writeCard(next)
        this.cards.set(id, next)
        await this.appendEvent({
          id: ulid(),
          type: 'card.updated',
          claim_id: id,
          at: nowIso(),
          operation_id: opId,
          data: { changed: ['status', 'merged_into'], version: next.version, by: 'undo-merge' },
        })
        restored.push(id)
      }
      const nextComposite = {
        ...composite,
        status: 'archived',
        version: (composite.version || 1) + 1,
        updated_at: nowIso(),
      }
      await this.writeCard(nextComposite)
      this.cards.set(primaryId, nextComposite)
      await this.appendEvent({
        id: ulid(),
        type: 'card.updated',
        claim_id: primaryId,
        at: nowIso(),
        operation_id: opId,
        data: { changed: ['status'], version: nextComposite.version, by: 'undo-merge' },
      })
      await this.appendEvent({
        id: ulid(),
        type: 'card.unmerged',
        claim_id: primaryId,
        at: nowIso(),
        operation_id: opId,
        data: { restored, version: nextComposite.version },
      })
      return { primary: nextComposite, restored }
    })
  }

  async noteInjected(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return
    await this.queue(async () => {
      for (const id of ids) {
        await this.appendEvent({ id: ulid(), type: 'injected', claim_id: id, at: nowIso() })
      }
    })
  }

  async noteMentioned(id, weight = 1) {
    await this.queue(async () => {
      await this.appendEvent({ id: ulid(), type: 'mentioned', claim_id: id, at: nowIso(), data: { weight } })
    })
  }

  // ---- P86/D133：未完成写事务的检测与确定性恢复 ----
  // 正常提交会删掉 ops/<opId>.json；进程崩溃才会残留。这里只做"能确定唯一正确结果"的修复，
  // 其余一律报告；所有修复写 recovery.applied 事件，标记文件移入 ops-resolved/ 留证。
  async scanOps() {
    await ensureDir(this.opsDir)
    const names = await readdir(this.opsDir).catch(() => [])
    const markers = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const file = path.join(this.opsDir, name)
      const text = await readText(file, '')
      let parsed = null
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
      markers.push({
        file,
        opId: (parsed && parsed.opId) || name.replace(/\.json$/, ''),
        kind: (parsed && parsed.kind) || 'invalid',
        payload: (parsed && parsed.payload) || {},
        at: (parsed && parsed.at) || null,
        pid: (parsed && parsed.pid) || null,
        status: (parsed && parsed.status) || 'pending',
        error: (parsed && parsed.error) || null,
        corrupt: !parsed,
      })
    }
    return markers.sort((left, right) => String(left.at).localeCompare(String(right.at)))
  }

  operationDone(opId) {
    return this.events.some((event) => event.operation_id === opId)
  }

  inspectOp(marker) {
    const id = (marker.payload && marker.payload.id) || null
    const base = { opId: marker.opId, kind: marker.kind, claimId: id, file: marker.file, at: marker.at }
    if (marker.corrupt) return { ...base, action: 'report', reason: '标记文件损坏，无法判断' }
    if (marker.status === 'failed') {
      return { ...base, action: 'report', reason: `上次写入失败，可能只完成了一半：${marker.error || '未记录原因'}` }
    }
    if (this.operationDone(marker.opId)) return { ...base, action: 'archive', reason: '事件日志已有该操作，标记是残留' }
    switch (marker.kind) {
      case 'card.created':
        if (!id) return { ...base, action: 'report', reason: '旧格式标记缺少卡片 id' }
        if (this.cards.has(id)) return { ...base, action: 'append-created', reason: '卡片已写入但缺 created 事件' }
        return { ...base, action: 'archive', reason: '卡片未写入（操作未完成）' }
      case 'card.updated':
      case 'card.revised':
        if (!id) return { ...base, action: 'report', reason: '缺少卡片 id' }
        if (!this.cards.has(id)) return { ...base, action: 'report', reason: '卡片不存在，无法核对版本' }
        return { ...base, action: 'append-updated', reason: '卡片已更新但缺版本事件' }
      case 'card.purged':
        if (!id) return { ...base, action: 'report', reason: '缺少卡片 id' }
        if (this.cards.has(id)) return { ...base, action: 'archive', reason: '卡片仍在（抹除未执行）' }
        return { ...base, action: 'append-tombstone', reason: '卡片已删但缺 tombstone' }
      default:
        return { ...base, action: 'report', reason: '该操作类型无法确定性恢复' }
    }
  }

  inspectPendingOps() {
    return this.pendingOps.map((marker) => this.inspectOp(marker))
  }

  async applyRecovery({ archiveUnfixable = false } = {}) {
    return this.queue(async () => {
      const release = await this.acquireLock()
      try {
        const batchDir = path.join(
          this.opsResolvedDir,
          new Date().toISOString().replace(/[:.]/g, '-'),
        )
        await ensureDir(batchDir)
        const applied = []
        const archived = []
        const reported = []
        for (const marker of this.pendingOps) {
          const info = this.inspectOp(marker)
          const claimId = info.claimId || 'system'
          if (info.action === 'append-created') {
            await this.appendEvent({
              id: ulid(),
              type: 'card.created',
              claim_id: info.claimId,
              at: nowIso(),
              operation_id: marker.opId,
              data: { recovered: true, file: path.basename(marker.file) },
            })
            applied.push(info)
          } else if (info.action === 'append-updated') {
            const card = this.cards.get(info.claimId)
            await this.appendEvent({
              id: ulid(),
              type: marker.kind === 'card.revised' ? 'card.revised' : 'card.updated',
              claim_id: info.claimId,
              at: nowIso(),
              operation_id: marker.opId,
              data: { recovered: true, version: card ? card.version : null, changed: [] },
            })
            applied.push(info)
          } else if (info.action === 'append-tombstone') {
            await this.appendEvent({
              id: ulid(),
              type: 'claim.purged',
              claim_id: info.claimId,
              at: nowIso(),
              operation_id: marker.opId,
              data: { recovered: true },
            })
            applied.push(info)
          } else if (info.action === 'archive') {
            archived.push(info)
          } else if (archiveUnfixable) {
            archived.push({ ...info, action: 'archive', reason: `用户选择忽略：${info.reason}` })
          } else {
            reported.push(info)
            continue
          }
          await atomicWrite(
            path.join(batchDir, path.basename(marker.file)),
            JSON.stringify({ ...marker, resolution: info.action, reason: info.reason }, null, 2) + '\n',
          )
          await rm(marker.file, { force: true })
        }
        this.pendingOps = await this.scanOps()
        // 注意：这里不能调 this.recordEvent/queue（已在队列内，会自锁），直接 append。
        await this.appendEvent({
          id: ulid(),
          type: 'recovery.applied',
          claim_id: 'system',
          at: nowIso(),
          data: {
            applied: applied.map((item) => ({ opId: item.opId, kind: item.kind, action: item.action, claimId: item.claimId })),
            archived: archived.map((item) => ({ opId: item.opId, kind: item.kind })),
            reported: reported.length,
            pending: this.pendingOps.length,
          },
        })
        await this.log({ type: 'ops.recovered', applied: applied.length, archived: archived.length, reported: reported.length })
        return { applied, archived, reported, pending: this.pendingOps.length, batchDir }
      } finally {
        await release()
      }
    })
  }

  // 用户选择"忽略本次"：不修复，只把残留标记归档到 ops-resolved/（下次启动不再提示）。
  async dismissPendingOps(reason = '用户选择忽略本次') {
    return this.queue(async () => {
      const release = await this.acquireLock()
      try {
        const batchDir = path.join(
          this.opsResolvedDir,
          new Date().toISOString().replace(/[:.]/g, '-'),
        )
        await ensureDir(batchDir)
        const dismissed = []
        for (const marker of this.pendingOps) {
          const info = this.inspectOp(marker)
          await atomicWrite(
            path.join(batchDir, path.basename(marker.file)),
            JSON.stringify({ ...marker, resolution: 'dismissed', reason, detail: info }, null, 2) + '\n',
          )
          await rm(marker.file, { force: true })
          dismissed.push({ opId: info.opId, kind: info.kind })
        }
        this.pendingOps = await this.scanOps()
        await this.appendEvent({
          id: ulid(),
          type: 'recovery.dismissed',
          claim_id: 'system',
          at: nowIso(),
          data: { dismissed, reason },
        })
        return { dismissed, pending: this.pendingOps.length, batchDir }
      } finally {
        await release()
      }
    })
  }

  // 审计事件（M1 面板动作等）：append-only，不写卡片真相。
  async recordEvent(claimId, type, data = {}) {
    await this.queue(async () => {
      await this.appendEvent({ id: ulid(), type, claim_id: claimId, at: nowIso(), data })
    })
  }

  listCards({ domain, status } = {}) {
    let list = [...this.cards.values()]
    if (domain) list = list.filter((card) => card.domain === domain)
    if (status) list = list.filter((card) => card.status === status)
    return list.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))
  }

  getCard(id) {
    return this.cards.get(id) || null
  }

  // 外部写卡（另一工作区/手工编辑）后，运行中的实例需要重新读盘。
  // 面板「刷新」按钮与 POST /api/reload 走这里；返回最新快照。
  async reload() {
    return this.queue(async () => {
      await this.loadEvents()
      await this.loadCards()
      await this.log({ type: 'store.reload', total: this.cards.size })
      return this.snapshot()
    })
  }

  // 派生统计：从事件重放（M1 规模下开销可接受；M1.5 换可重建索引）。
  // 已彻底抹除的 claim：tombstone 之后的派生状态一律视为清零。
  statsFor(id) {
    let mention_count = 0
    let last_mentioned_at = null
    let inject_count = 0
    let purged = false
    for (const event of this.events) {
      if (event.claim_id !== id) continue
      if (event.type === 'claim.purged') {
        purged = true
        continue
      }
      if (event.type === 'mentioned') {
        mention_count += 1
        if (!last_mentioned_at || event.at > last_mentioned_at) last_mentioned_at = event.at
      } else if (event.type === 'injected') {
        inject_count += 1
      }
    }
    if (purged) return { mention_count: 0, last_mentioned_at: null, inject_count: 0 }
    return { mention_count, last_mentioned_at, inject_count }
  }
}
