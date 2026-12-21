// M1 面板 API 的最小测试：状态、设置、详情、动作（停用/标错/标星/抹除）、UI 页面。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { MemoryStore } from '../lib/store.js'
import { SettingsStore } from '../lib/settings.js'
import { CandidateStore } from '../lib/observe.js'
import { ReviewStore } from '../lib/audit.js'
import { L3Store } from '../lib/l3.js'
import { L2Store } from '../lib/l2.js'
import { SelfStore } from '../lib/self.js'
import { ConflictStore } from '../lib/backlog.js'
import { createMemoryHttp } from '../lib/http.js'
import { UsageStore, buildUsageRow } from '../lib/usage.js'

async function setup() {
  const root = path.join(os.tmpdir(), `dsh-memory-http-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await rm(root, { recursive: true, force: true })
  const store = new MemoryStore({ root })
  const settings = new SettingsStore({ root })
  const candidates = new CandidateStore({ root })
  const reviews = new ReviewStore({ root })
  await store.init()
  await settings.load()
  await candidates.init()
  await reviews.init()
  const selfStore = new SelfStore({ root })
  await selfStore.init()
  const http = createMemoryHttp({ store, settings, candidateStore: candidates, reviewStore: reviews, selfStore })
  const card = await store.addCard({
    type: 'fact',
    domain: 'user',
    status: 'active',
    confidence: 'verified',
    importance_user: null,
    situation: ['早上'],
    topic_keys: ['咖啡', 'drink'],
    sources: [
      { session_id: 's1', event_seq: 3, quote: '我早上只喝冰美式', occurred_at: new Date().toISOString() },
    ],
    body: '用户早上只喝冰美式',
  })
  return { root, store, settings, candidates, reviews, selfStore, http, card, cleanup: () => rm(root, { recursive: true, force: true }) }
}

test('GET /api/state 返回设置、统计、卡片摘要与状态契约', async () => {
  const { http, card, cleanup } = await setup()
  try {
    const res = await http.handle('GET', 'api/state')
    assert.equal(res.status, 200)
    assert.equal(res.body.stats.total, 1)
    assert.equal(res.body.cards[0].id, card.id)
    assert.equal(res.body.settings.enabled, true)
    // M1.1：面板要能显示当前状态契约（全开/只读/只写/全关）
    assert.equal(res.body.contract.state, 'full')
    assert.match(res.body.contract.text, /长期记忆/)
    // 版本号允许三段或四段（如 0.4.8.1 这类验收修复版）。
    assert.match(res.body.versions.plugin, /^\d+\.\d+\.\d+(?:\.\d+)?$/)
    assert.equal(typeof res.body.versions.dsh, 'string')
  } finally {
    await cleanup()
  }
})

test('POST /api/settings 只接受已知字段并持久化', async () => {
  const { http, settings, cleanup } = await setup()
  try {
    const res = await http.handle('POST', 'api/settings', { enabled: false, readEnabled: false, bogus: 1 })
    assert.equal(res.body.ok, true)
    assert.equal(res.body.settings.enabled, false)
    assert.equal(res.body.settings.readEnabled, false)
    assert.equal('bogus' in res.body.settings, false)
    const reloaded = new SettingsStore({ root: settings.file.replace(/[\\/]settings\.json$/, '') })
    await reloaded.load()
    assert.equal(reloaded.get().enabled, false)
  } finally {
    await cleanup()
  }
})

test('GET /api/cards/:id 返回卡片、派生统计与文件路径', async () => {
  const { http, card, cleanup } = await setup()
  try {
    const res = await http.handle('GET', `api/cards/${card.id}`)
    assert.equal(res.status, 200)
    assert.equal(res.body.card.id, card.id)
    assert.equal(res.body.stats.mention_count, 0)
    assert.ok(res.body.path.endsWith(`${card.id}.md`))
  } finally {
    await cleanup()
  }
})

test('动作：标星只接受 0/1-5，停用与恢复改状态，标错记事件', async () => {
  const { http, store, card, cleanup } = await setup()
  try {
    let res = await http.handle('POST', `api/cards/${card.id}/action`, { action: 'star', value: 4 })
    assert.equal(res.body.ok, true)
    assert.equal(store.getCard(card.id).importance_user, 4)
    res = await http.handle('POST', `api/cards/${card.id}/action`, { action: 'star', value: 0 })
    assert.equal(store.getCard(card.id).importance_user, null)

    await http.handle('POST', `api/cards/${card.id}/action`, { action: 'disable' })
    assert.equal(store.getCard(card.id).status, 'disabled')
    await http.handle('POST', `api/cards/${card.id}/action`, { action: 'enable' })
    assert.equal(store.getCard(card.id).status, 'active')

    await http.handle('POST', `api/cards/${card.id}/action`, { action: 'refute', reason: '用户否认' })
    assert.equal(store.getCard(card.id).status, 'refuted')
    const refuted = store.events.filter((event) => event.type === 'card.refuted')
    assert.equal(refuted.length, 1)
    assert.equal(refuted[0].data.reason, '用户否认')

    res = await http.handle('POST', `api/cards/${card.id}/action`, { action: 'nope' })
    assert.equal(res.status, 400)
  } finally {
    await cleanup()
  }
})

test('彻底抹除后卡片消失，该 claim 事件压缩为 tombstone', async () => {
  const { http, store, card, cleanup } = await setup()
  try {
    const res = await http.handle('POST', `api/cards/${card.id}/action`, { action: 'purge' })
    assert.equal(res.body.ok, true)
    assert.equal(store.getCard(card.id), null)
    // M1.1 P22：只保留 tombstone，该 claim 的 card.created 等事件被压缩掉
    assert.equal(store.events.some((event) => event.type === 'card.created' && event.claim_id === card.id), false)
    assert.equal(store.events.some((event) => event.type === 'claim.purged' && event.claim_id === card.id), true)
  } finally {
    await cleanup()
  }
})

test('POST /api/cards 手动建卡（带手动来源）；POST /api/reload 重新读盘', async () => {
  const { http, store, cleanup } = await setup()
  try {
    const created = await http.handle('POST', 'api/cards', {
      body: '用户喜欢在周五下午复盘本周进展',
      topic_keys: ['周五', '复盘'],
    })
    assert.equal(created.body.ok, true)
    assert.equal(created.body.card.body, '用户喜欢在周五下午复盘本周进展')
    assert.equal(created.body.card.sources[0].session_id, 'manual')

    // 绕过 store 直接写盘（模拟其他工作区/手工编辑），reload 后应能看到
    const second = await store.addCard({
      type: 'fact',
      domain: 'user',
      status: 'active',
      confidence: 'verified',
      importance_user: null,
      situation: [],
      topic_keys: ['测试'],
      sources: [{ session_id: 's2', event_seq: 1, quote: '测试', occurred_at: new Date().toISOString() }],
      body: '外部写入的一条记忆',
    })
    const res = await http.handle('POST', 'api/reload')
    assert.equal(res.body.ok, true)
    assert.ok(res.body.stats.total >= 3)
    assert.ok(store.getCard(second.id))
  } finally {
    await cleanup()
  }
})

test('GET / 返回 HTML 面板；未知路径 404', async () => {
  const { http, cleanup } = await setup()
  try {
    const ui = await http.handle('GET', '')
    assert.equal(ui.status, 200)
    assert.equal(ui.type, 'html')
    assert.ok(ui.body.includes('记忆面板'))
    const missing = await http.handle('GET', 'api/nothing')
    assert.equal(missing.status, 404)
  } finally {
    await cleanup()
  }
})

test('手动建卡语义（D92）：总开关关闭时 409；只读时允许并给出提示', async () => {
  const { http, settings, store, cleanup } = await setup()
  try {
    await settings.update({ enabled: false })
    let res = await http.handle('POST', 'api/cards', { body: '用户喜欢在周五下午复盘' })
    assert.equal(res.status, 409)
    assert.equal(res.body.code, 'memory-disabled')

    await settings.update({ enabled: true, writeEnabled: false })
    res = await http.handle('POST', 'api/cards', { body: '用户喜欢在周五下午复盘' })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.match(res.body.note, /不受写入开关限制/)
    assert.ok(store.listCards().some((card) => card.body === '用户喜欢在周五下午复盘'))
  } finally {
    await cleanup()
  }
})

test('动作幂等：重复操作不写新版本', async () => {
  const { http, store, card, cleanup } = await setup()
  try {
    const firstVersion = store.getCard(card.id).version
    let res = await http.handle('POST', `api/cards/${card.id}/action`, { action: 'disable' })
    assert.equal(res.body.changed, true)
    const disabledVersion = store.getCard(card.id).version
    assert.ok(disabledVersion > firstVersion)

    res = await http.handle('POST', `api/cards/${card.id}/action`, { action: 'disable' })
    assert.equal(res.body.changed, false)
    assert.equal(store.getCard(card.id).version, disabledVersion)

    res = await http.handle('POST', `api/cards/${card.id}/action`, { action: 'enable' })
    assert.equal(res.body.changed, true)
    const enabledVersion = store.getCard(card.id).version
    res = await http.handle('POST', `api/cards/${card.id}/action`, { action: 'enable' })
    assert.equal(res.body.changed, false)
    assert.equal(store.getCard(card.id).version, enabledVersion)

    res = await http.handle('POST', `api/cards/${card.id}/action`, { action: 'star', value: 4 })
    assert.equal(res.body.changed, true)
    const starredVersion = store.getCard(card.id).version
    res = await http.handle('POST', `api/cards/${card.id}/action`, { action: 'star', value: 4 })
    assert.equal(res.body.changed, false)
    assert.equal(store.getCard(card.id).version, starredVersion)
  } finally {
    await cleanup()
  }
})

// ---- M1.2：手动合并 API（16 §八 / 误合并四道关） ----

test('POST /api/cards/merge：相似卡合并成功，被合并卡标记 merged', async () => {
  const { http, store, card, cleanup } = await setup()
  try {
    const extra = await store.addCard({
      type: 'fact',
      domain: 'user',
      status: 'active',
      confidence: 'verified',
      importance_user: null,
      topic_keys: ['咖啡'],
      sources: [
        { session_id: 's2', event_seq: 1, quote: '我早上只喝冰美式咖啡', occurred_at: new Date().toISOString() },
      ],
      body: '用户早上只喝冰美式咖啡',
    })
    const res = await http.handle('POST', 'api/cards/merge', {
      primaryId: card.id,
      mergedIds: [extra.id],
      body: '用户早上只喝冰美式咖啡',
      reason: '同一件事',
    })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    // B 方案：合并生成新的综合卡，原卡（含 primaryId 那张）全部标记 merged。
    const composite = res.body.primary
    assert.notEqual(composite.id, card.id)
    assert.equal(composite.status, 'active')
    for (const old of [card.id, extra.id]) {
      assert.equal(store.getCard(old).status, 'merged')
      assert.equal(store.getCard(old).merged_into, composite.id)
    }
    // 详情里能看到合并来源（审计）
    const detail = await http.handle('GET', `api/cards/${composite.id}`)
    assert.equal(detail.status, 200)
    assert.ok(Array.isArray(detail.body.merged_from))
    assert.ok(detail.body.merged_from.includes(card.id))
    assert.ok(detail.body.merged_from.includes(extra.id))
  } finally {
    await cleanup()
  }
})

test('手动合并误合并防护：无关记忆 409 low-similarity，override 后可执行且可撤销', async () => {
  const { http, store, card, cleanup } = await setup()
  try {
    const unrelated = await store.addCard({
      type: 'preference',
      domain: 'user',
      status: 'active',
      confidence: 'verified',
      importance_user: null,
      topic_keys: ['车展'],
      sources: [
        { session_id: 's3', event_seq: 1, quote: '我下午准备前往车展', occurred_at: new Date().toISOString() },
      ],
      body: '用户下午准备前往车展',
    })
    let res = await http.handle('POST', 'api/cards/merge', {
      primaryId: card.id,
      mergedIds: [unrelated.id],
    })
    assert.equal(res.status, 409)
    assert.equal(res.body.code, 'low-similarity')
    assert.equal(res.body.canOverride, true)

    res = await http.handle('POST', 'api/cards/merge', {
      primaryId: card.id,
      mergedIds: [unrelated.id],
      override: true,
      reason: '用户坚持合并',
    })
    assert.equal(res.status, 200)
    const compositeId = res.body.primary.id

    res = await http.handle('POST', `api/cards/${compositeId}/unmerge`, {})
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(store.getCard(unrelated.id).status, 'active')
    assert.equal(store.getCard(compositeId).status, 'archived')
  } finally {
    await cleanup()
  }
})

test('手动合并：跨域拒绝', async () => {
  const { http, store, card, cleanup } = await setup()
  try {
    const selfCard = await store.addCard({
      type: 'self',
      domain: 'self',
      status: 'active',
      confidence: 'hypothesized',
      importance_user: null,
      topic_keys: [],
      sources: [
        { session_id: 's4', event_seq: 1, quote: '我会记得这个偏好', occurred_at: new Date().toISOString() },
      ],
      body: '用户早上只喝冰美式',
    })
    const res = await http.handle('POST', 'api/cards/merge', {
      primaryId: card.id,
      mergedIds: [selfCard.id],
    })
    assert.equal(res.status, 400)
    assert.match(String(res.body.error), /同域/)
  } finally {
    await cleanup()
  }
})

// 候选转正闭环（v0.3.3）：观察器产出的 hypothesized 候选，用户接受后才写成 L1 记忆卡。
test('候选转正：列表 → 接受 → 变成记忆卡，重复接受 409', async () => {
  const { http, store, candidates, cleanup } = await setup()
  try {
    const cand = await candidates.add({
      sessionId: 's1',
      candidate: {
        claim: '用户下周三要拔牙',
        type: 'event',
        topic_keys: ['拔牙'],
        rationale: '用户说下周要拔牙',
        quote: '用户说下周要拔牙',
        quote_source: 'model',
        seq: 7,
        confidence: 'hypothesized',
      },
    })
    const listed = await http.handle('GET', 'api/candidates')
    assert.equal(listed.status, 200)
    assert.equal(listed.body.pending, 1)
    assert.equal(listed.body.candidates[0].id, cand.id)
    const st = await http.handle('GET', 'api/state')
    assert.equal(st.body.candidates.pending, 1)

    const res = await http.handle('POST', `api/candidates/${cand.id}/accept`, {})
    assert.equal(res.status, 200)
    assert.equal(res.body.card.body, '用户下周三要拔牙')
    assert.equal(res.body.card.type, 'event')
    assert.equal(res.body.card.confidence, 'verified')
    assert.equal(res.body.card.sources[0].event_seq, 7) // P157：候选 event_seq 透传为 L1 指针
    assert.equal(res.body.card.domain, 'user')
    assert.equal(store.getCard(res.body.card.id).body, '用户下周三要拔牙')
    assert.equal((await candidates.get(cand.id)).status, 'accepted')
    assert.equal((await candidates.get(cand.id)).card_id, res.body.card.id)
    assert.equal(store.events.some((e) => e.type === 'candidate.accepted'), true)

    const again = await http.handle('POST', `api/candidates/${cand.id}/accept`, {})
    assert.equal(again.status, 409)
    assert.equal(again.body.code, 'candidate-decided')
    const after = await http.handle('GET', 'api/candidates')
    assert.equal(after.body.pending, 0)
  } finally {
    await cleanup()
  }
})

test('候选转正：编辑后接受 + 忽略', async () => {
  const { http, store, candidates, cleanup } = await setup()
  try {
    const a = await candidates.add({
      sessionId: 's2',
      candidate: { claim: '用户喜欢喝咖啡', type: 'preference', topic_keys: ['咖啡'], rationale: '多次提到', confidence: 'hypothesized' },
    })
    const b = await candidates.add({
      sessionId: 's2',
      candidate: { claim: '用户下个月去北京', type: 'event', topic_keys: ['北京'], rationale: '随口提到', confidence: 'hypothesized' },
    })
    const accepted = await http.handle('POST', `api/candidates/${a.id}/accept`, { body: '用户喜欢喝美式咖啡' })
    assert.equal(accepted.status, 200)
    assert.equal(accepted.body.card.body, '用户喜欢喝美式咖啡')
    assert.equal(accepted.body.card.domain, 'user')

    const rejected = await http.handle('POST', `api/candidates/${b.id}/reject`, { reason: '不重要' })
    assert.equal(rejected.status, 200)
    assert.equal((await candidates.get(b.id)).status, 'rejected')
    assert.equal((await candidates.get(b.id)).reason, '不重要')
    const after = await http.handle('GET', 'api/candidates')
    assert.equal(after.body.pending, 0)
    assert.equal(store.listCards({ status: 'active' }).length, 2) // setup 1 张 + 转正 1 张
  } finally {
    await cleanup()
  }
})

test('候选恢复（P61/D120）：忽略可恢复，筛选与计数正确', async () => {
  const { http, store, candidates, cleanup } = await setup()
  try {
    const keep = await candidates.add({
      sessionId: 's7',
      candidate: { claim: '用户喜欢喝美式咖啡', type: 'preference', topic_keys: ['咖啡'], rationale: '多次提到', confidence: 'hypothesized' },
    })
    const gone = await candidates.add({
      sessionId: 's7',
      candidate: { claim: '用户下个月去北京', type: 'event', topic_keys: ['北京'], rationale: '随口提到', confidence: 'hypothesized' },
    })

    const pending = await http.handle('GET', 'api/candidates')
    assert.equal(pending.body.pending, 2)
    assert.equal(pending.body.counts.hypothesized, 2)

    const rejected = await http.handle('POST', `api/candidates/${gone.id}/reject`, { reason: '这次不重要' })
    assert.equal(rejected.status, 200)

    const afterReject = await http.handle('GET', 'api/candidates')
    assert.equal(afterReject.body.candidates.length, 1)
    assert.equal(afterReject.body.candidates[0].id, keep.id)
    assert.equal(afterReject.body.counts.rejected, 1)

    const rejectedList = await http.handle('GET', 'api/candidates', null, new URLSearchParams('status=rejected'))
    assert.equal(rejectedList.status, 200)
    assert.equal(rejectedList.body.filter, 'rejected')
    assert.equal(rejectedList.body.candidates.length, 1)
    assert.equal(rejectedList.body.candidates[0].id, gone.id)

    const allList = await http.handle('GET', 'api/candidates', null, new URLSearchParams('status=all'))
    assert.equal(allList.body.candidates.length, 2)

    const restored = await http.handle('POST', `api/candidates/${gone.id}/restore`, {})
    assert.equal(restored.status, 200)
    assert.equal(restored.body.candidate.status, 'hypothesized')
    assert.equal(typeof restored.body.candidate.restored_at, 'string')
    assert.equal(restored.body.candidate.decided_at, null)

    const afterRestore = await http.handle('GET', 'api/candidates')
    assert.equal(afterRestore.body.pending, 2)

    // 只能恢复"已忽略"的候选；恢复不会生成正式卡，也不会自动转正。
    const again = await http.handle('POST', `api/candidates/${gone.id}/restore`, {})
    assert.equal(again.status, 409)
    assert.equal(again.body.code, 'candidate-not-restorable')
    assert.equal(store.listCards({ status: 'active' }).length, 1) // 只有 setup 那张卡
  } finally {
    await cleanup()
  }
})

test('候选转正：语气与情绪写入卡片（P33/P34）', async () => {
  const { http, store, candidates, cleanup } = await setup()
  try {
    const cand = await candidates.add({
      sessionId: 's9',
      candidate: {
        claim: '用户常用夸张自嘲的方式抱怨生活',
        type: 'fact',
        topic_keys: ['自嘲'],
        rationale: '穷得吃土了',
        tone: 'metaphor',
        claim_kind: 'style',
        emotion: { presence: 'present', valence: 'negative', intensity: 3, label: '无奈' },
        confidence: 'hypothesized',
      },
    })
    const res = await http.handle('POST', `api/candidates/${cand.id}/accept`, {})
    assert.equal(res.status, 200)
    const card = store.getCard(res.body.card.id)
    assert.ok(card.situation.includes('语气:metaphor'))
    assert.ok(card.situation.includes('表达风格'))
    assert.equal(card.emotion.presence, 'present')
    assert.equal(card.emotion.intensity, 3)
    assert.ok(card.emotion.evidence.length > 0)
  } finally {
    await cleanup()
  }
})

test('候选转正：总开关关闭时 409', async () => {
  const { http, settings, candidates, cleanup } = await setup()
  try {
    await settings.update({ enabled: false })
    const cand = await candidates.add({
      sessionId: 's3',
      candidate: { claim: '用户喜欢猫', type: 'preference', topic_keys: ['猫'], rationale: '', confidence: 'hypothesized' },
    })
    const res = await http.handle('POST', `api/candidates/${cand.id}/accept`, {})
    assert.equal(res.status, 409)
    assert.equal(res.body.code, 'memory-disabled')
  } finally {
    await cleanup()
  }
})

test('模型自查：生成建议 → 列表 → 应用合并（B 方案）→ 状态 applied', async () => {
  const { store, settings, reviews, cleanup } = await setup()
  try {
    const a = await store.addCard({ type: 'preference', domain: 'user', status: 'active', confidence: 'verified', importance_user: null, situation: [], topic_keys: ['咖啡'], sources: [{ session_id: 's1', event_seq: 1, quote: '我喜欢咖啡', occurred_at: new Date().toISOString() }], body: '用户喜欢喝咖啡' })
    const b = await store.addCard({ type: 'preference', domain: 'user', status: 'active', confidence: 'verified', importance_user: null, situation: [], topic_keys: ['美式咖啡'], sources: [{ session_id: 's1', event_seq: 2, quote: '我喜欢美式', occurred_at: new Date().toISOString() }], body: '用户喜欢美式咖啡' })
    const audit = async () => {
      const review = await reviews.add({ cards: [{ id: a.id, body: a.body, type: a.type }, { id: b.id, body: b.body, type: b.type }], suggestions: { merges: [{ ids: [a.id, b.id], proposed_proposition: '用户喜欢喝咖啡，尤其美式咖啡', coverage: 'high', reason: '同一偏好' }], suspects: [] } })
      return { ok: true, review }
    }
    const http = createMemoryHttp({ store, settings, reviewStore: reviews, audit })
    const run = await http.handle('POST', 'api/audit')
    assert.equal(run.status, 200)
    assert.equal(run.body.review.merges.length, 1)
    const listed = await http.handle('GET', 'api/reviews')
    assert.equal(listed.body.reviews.length, 1)
    const applied = await http.handle('POST', `api/reviews/${run.body.review.id}/apply`)
    assert.equal(applied.status, 200)
    assert.equal(applied.body.applied.length, 1)
    const composite = store.getCard(applied.body.applied[0].card)
    assert.equal(composite.status, 'active')
    assert.equal(composite.body, '用户喜欢喝咖啡，尤其美式咖啡')
    assert.equal(store.getCard(a.id).status, 'merged')
    assert.equal(store.getCard(b.id).status, 'merged')
    const after = await http.handle('GET', 'api/reviews')
    assert.equal(after.body.reviews.length, 0)
  } finally {
    await cleanup()
  }
})

test('模型自查：忽略建议', async () => {
  const { store, settings, reviews, cleanup } = await setup()
  try {
    const a = await store.addCard({ type: 'fact', domain: 'user', status: 'active', confidence: 'verified', importance_user: null, situation: [], topic_keys: [], sources: [{ session_id: 's1', event_seq: 1, quote: 'x', occurred_at: new Date().toISOString() }], body: '用户喜欢咖啡' })
    const b = await store.addCard({ type: 'preference', domain: 'user', status: 'active', confidence: 'verified', importance_user: null, situation: [], topic_keys: [], sources: [{ session_id: 's1', event_seq: 2, quote: 'y', occurred_at: new Date().toISOString() }], body: '用户喜欢美式咖啡' })
    const audit = async () => ({ ok: true, review: await reviews.add({ cards: [], suggestions: { merges: [{ ids: [a.id, b.id], proposed_proposition: '用户喜欢咖啡，尤其美式', coverage: 'high', reason: 'r' }], suspects: [] } }) })
    const http = createMemoryHttp({ store, settings, reviewStore: reviews, audit })
    const run = await http.handle('POST', 'api/audit')
    const dismiss = await http.handle('POST', `api/reviews/${run.body.review.id}/dismiss`)
    assert.equal(dismiss.status, 200)
    assert.equal((await http.handle('GET', 'api/reviews')).body.reviews.length, 0)
    assert.equal(store.getCard(a.id).status, 'active')
  } finally {
    await cleanup()
  }
})

test('模型自查：候选合并应用后生成 AI 归纳卡，原候选标记 accepted', async () => {
  const { store, settings, candidates, reviews, cleanup } = await setup()
  try {
    const c1 = await candidates.add({ sessionId: 's1', candidate: { claim: '用户转岗后计划把接下来一段时间全部投入职业资格考试备考', type: 'event', claim_kind: 'fact', topic_keys: ['转岗', '备考'], rationale: '「转岗以后，我准备把接下来一段时间全部投入职业资格考试的准备」' } })
    const c2 = await candidates.add({ sessionId: 's1', candidate: { claim: '用户今年的全国考试不打算参加，主要目标是明年的省级考试', type: 'preference', claim_kind: 'preference', topic_keys: ['全国考试', '省级考试'], rationale: '「今年全国考试我并无打算，我的主要目标是明年的省级考试」' } })
    const review = await reviews.add({
      cards: [],
      candidates: [{ id: c1.id, claim: c1.claim, claim_kind: c1.claim_kind }, { id: c2.id, claim: c2.claim, claim_kind: c2.claim_kind }],
      suggestions: { merges: [], candidate_merges: [{ ids: [c1.id, c2.id], proposed_claim: '用户计划转岗后全职备考职业资格，主要目标是明年的省级考试', type: 'event', claim_kind: 'fact', coverage: 'high', reason: '同一段计划' }], conflicts: [], suspects: [] },
    })
    const http = createMemoryHttp({ store, settings, candidateStore: candidates, reviewStore: reviews })
    const applied = await http.handle('POST', `api/reviews/${review.id}/apply`)
    assert.equal(applied.status, 200)
    assert.equal(applied.body.applied.length, 1)
    const card = store.getCard(applied.body.applied[0].card)
    assert.equal(card.status, 'active')
    assert.equal(card.confidence, 'hypothesized')
    assert.equal(card.origin, 'ai_observed')
    assert.equal(card.body, '用户计划转岗后全职备考职业资格，主要目标是明年的省级考试')
    assert.equal((await candidates.get(c1.id)).status, 'accepted')
    assert.equal((await candidates.get(c2.id)).card_id, card.id)
    assert.equal((await http.handle('GET', 'api/reviews')).body.reviews.length, 0)
  } finally {
    await cleanup()
  }
})

test('模型自查：忽略的建议可以恢复（restore）', async () => {
  const { store, settings, reviews, cleanup } = await setup()
  try {
    const review = await reviews.add({ cards: [], candidates: [], suggestions: { merges: [{ ids: ['a', 'b'], proposed_proposition: '用户喜欢咖啡', coverage: 'low', reason: 'x' }], candidate_merges: [], conflicts: [], suspects: [] } })
    const http = createMemoryHttp({ store, settings, reviewStore: reviews })
    const dismissed = await http.handle('POST', `api/reviews/${review.id}/dismiss`)
    assert.equal(dismissed.status, 200)
    const pending = await http.handle('GET', 'api/reviews')
    assert.equal(pending.body.reviews.length, 0)
    assert.equal(pending.body.dismissed, 1)
    const all = await http.handle('GET', 'api/reviews', null, new URLSearchParams('status=dismissed'))
    assert.equal(all.body.reviews.length, 1)
    const restored = await http.handle('POST', `api/reviews/${review.id}/restore`)
    assert.equal(restored.status, 200)
    assert.equal((await http.handle('GET', 'api/reviews')).body.reviews.length, 1)
  } finally {
    await cleanup()
  }
})

test('候选多选合并（P61-④/D123）：校验、三档预览与正常合并', async () => {
  const { http, store, candidates, cleanup } = await setup()
  try {
    const a = await candidates.add({ sessionId: 's1', candidate: { claim: '用户喜欢美式咖啡', type: 'preference', topic_keys: ['咖啡'], rationale: '「我其实卡布奇诺也挺喜欢的」' } })
    const b = await candidates.add({ sessionId: 's1', candidate: { claim: '用户有时用美式咖啡代替白开水', type: 'preference', topic_keys: ['咖啡', '白开水'], rationale: '「美式我有时候当水喝」' } })
    const c = await candidates.add({ sessionId: 's1', candidate: { claim: '用户不喜欢摩卡咖啡', type: 'preference', topic_keys: ['摩卡'], rationale: '「摩卡太甜了」' } })
    const event = await candidates.add({ sessionId: 's1', candidate: { claim: '用户下周三要拔牙', type: 'event', topic_keys: ['拔牙'], rationale: '下周要拔牙' } })

    const few = await http.handle('POST', 'api/candidates/merge', { ids: [a.id] })
    assert.equal(few.status, 400)
    assert.equal(few.body.code, 'too-few')

    const economy = await http.handle('POST', 'api/candidates/merge-preview', { ids: [a.id, b.id, c.id], level: 'economy' })
    assert.equal(economy.body.ok, true)
    assert.equal(economy.body.claim, '用户有时用美式咖啡代替白开水')

    const balance = await http.handle('POST', 'api/candidates/merge-preview', { ids: [a.id, b.id, c.id], level: 'balance' })
    assert.ok(balance.body.claim.includes('（补充：'))
    assert.equal(balance.body.sourceCount, 3)

    // 没有注入模型时 thorough 回退本地模板，弹窗不会空着
    const thorough = await http.handle('POST', 'api/candidates/merge-preview', { ids: [a.id, b.id, c.id], level: 'thorough' })
    assert.equal(thorough.body.ok, true)
    assert.equal(thorough.body.fallback, true)
    assert.ok(thorough.body.claim.length > 0)

    const merged = await http.handle('POST', 'api/candidates/merge', {
      ids: [a.id, b.id, c.id],
      claim: '用户喜欢美式咖啡（有时当水喝），不喜欢摩卡咖啡',
      type: 'preference',
      reason: '同一件事的不同说法',
    })
    assert.equal(merged.status, 200)
    assert.equal(merged.body.sourceCount, 3)
    assert.equal(merged.body.card.confidence, 'verified')
    assert.equal(merged.body.card.origin, 'ai_observed')
    assert.equal(merged.body.card.body, '用户喜欢美式咖啡（有时当水喝），不喜欢摩卡咖啡')
    assert.equal((await candidates.get(a.id)).status, 'accepted')
    assert.equal((await candidates.get(c.id)).card_id, merged.body.card.id)
    assert.equal(store.events.filter((e) => e.type === 'candidate.merged').length, 3)

    const again = await http.handle('POST', 'api/candidates/merge', { ids: [a.id, b.id], claim: '用户喜欢咖啡' })
    assert.equal(again.status, 409)
    assert.equal(again.body.code, 'candidate-not-pending')

    // P96/D133（v0.3.12）：同域内允许跨类型合并——类型只是启发式标签，默认取"含 event→event"。
    const d = await candidates.add({ sessionId: 's1', candidate: { claim: '用户每天喝咖啡', type: 'fact', topic_keys: ['咖啡'], rationale: '每天喝' } })
    const e = await candidates.add({ sessionId: 's1', candidate: { claim: '用户下周三要拔牙', type: 'event', topic_keys: ['拔牙'], rationale: '下周拔牙' } })
    const crossPreview = await http.handle('POST', 'api/candidates/merge-preview', { ids: [d.id, e.id], level: 'economy' })
    assert.equal(crossPreview.status, 200)
    assert.equal(crossPreview.body.type, 'event')
    const cross = await http.handle('POST', 'api/candidates/merge', {
      ids: [d.id, e.id],
      claim: '用户每天喝咖啡，下周三要拔牙',
      reason: '跨类型合并',
    })
    assert.equal(cross.status, 200)
    assert.equal(cross.body.card.type, 'event')
  } finally {
    await cleanup()
  }
})

test('候选多选合并（v0.5.7 B-2）：建卡失败时释放占位，候选保持 hypothesized', async () => {
  const { http, store, candidates, cleanup } = await setup()
  try {
    const a = await candidates.add({ sessionId: 's1', candidate: { claim: '用户喜欢美式咖啡', type: 'preference', topic_keys: ['咖啡'], rationale: '「喜欢美式」' } })
    const b = await candidates.add({ sessionId: 's1', candidate: { claim: '用户有时用美式代替白开水', type: 'preference', topic_keys: ['咖啡', '白开水'], rationale: '「当水喝」' } })
    const original = store.addCard.bind(store)
    store.addCard = async () => {
      throw new Error('disk-full-for-test')
    }
    const res = await http.handle('POST', 'api/candidates/merge', {
      ids: [a.id, b.id],
      claim: '用户喜欢美式咖啡（有时当水喝）',
    })
    assert.equal(res.status, 500)
    assert.match(res.body.error, /disk-full-for-test/)
    assert.equal((await candidates.get(a.id)).status, 'hypothesized')
    assert.equal((await candidates.get(b.id)).status, 'hypothesized')
    assert.equal((await candidates.get(a.id)).merging, undefined)
    assert.equal((await candidates.get(b.id)).merging, undefined)
    store.addCard = original
  } finally {
    await cleanup()
  }
})

test('候选多选合并：thorough 档优先用注入的模型融合命题', async () => {
  const { store, settings, candidates, reviews, cleanup } = await setup()
  try {
    const a = await candidates.add({ sessionId: 's2', candidate: { claim: '用户喜欢美式咖啡', type: 'preference', topic_keys: ['咖啡'], rationale: 'x' } })
    const b = await candidates.add({ sessionId: 's2', candidate: { claim: '用户喜欢卡布奇诺，但不加糖', type: 'preference', topic_keys: ['咖啡', '卡布奇诺'], rationale: 'y' } })
    const http = createMemoryHttp({
      store,
      settings,
      candidateStore: candidates,
      reviewStore: reviews,
      complete: async () => '用户喜欢美式咖啡，也喜欢不加糖的卡布奇诺',
    })
    const preview = await http.handle('POST', 'api/candidates/merge-preview', { ids: [a.id, b.id], level: 'thorough' })
    assert.equal(preview.body.ok, true)
    assert.equal(preview.body.fallback, false)
    assert.equal(preview.body.claim, '用户喜欢美式咖啡，也喜欢不加糖的卡布奇诺')
  } finally {
    await cleanup()
  }
})

// ---- v0.3.10 Batch 1/2 回归 ----

function mockRequest({
  method = 'GET',
  path = '/dsh-memory/api/state',
  host = '127.0.0.1:7378',
  origin,
  contentType = 'application/json',
  body,
} = {}) {
  const headers = { host }
  if (origin !== undefined) headers.origin = origin
  if (contentType) headers['content-type'] = contentType
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  return {
    method,
    url: path,
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

function mockResponse() {
  return {
    statusCode: 0,
    headers: {},
    payload: '',
    writeHead(status, headers = {}) {
      this.statusCode = status
      this.headers = headers
    },
    end(data) {
      this.payload = data === undefined ? '' : String(data)
    },
  }
}

test('P79：Host/Origin/Content-Type 校验——跨站与简单请求被拒', async () => {
  const { http, cleanup } = await setup()
  try {
    const evil = mockResponse()
    await http.handler(mockRequest({ origin: 'http://evil.example' }), evil)
    assert.equal(evil.statusCode, 403, '跨站 Origin 应被拒')

    const nullOrigin = mockResponse()
    await http.handler(mockRequest({ origin: 'null' }), nullOrigin)
    assert.equal(nullOrigin.statusCode, 403, 'Origin: null 应被拒')

    const huge = mockResponse()
    await http.handler(
      mockRequest({ method: 'POST', path: '/dsh-memory/api/settings', body: 'x'.repeat(2 * 1024 * 1024 + 1) }),
      huge,
    )
    assert.equal(huge.statusCode, 413, '超过 2 MiB 的请求体应返回 413')

    const badHost = mockResponse()
    await http.handler(mockRequest({ host: 'evil.example' }), badHost)
    assert.equal(badHost.statusCode, 403, '非回环 Host 应被拒')

    const textPlain = mockResponse()
    await http.handler(
      mockRequest({ method: 'POST', path: '/dsh-memory/api/settings', contentType: 'text/plain', body: { enabled: false } }),
      textPlain,
    )
    assert.equal(textPlain.statusCode, 415, '非 JSON Content-Type 应被拒')

    const badJson = mockResponse()
    await http.handler(mockRequest({ method: 'POST', path: '/dsh-memory/api/settings', body: '{oops' }), badJson)
    assert.equal(badJson.statusCode, 400, '坏 JSON 应返回 400 而不是当成空对象')

    const ok = mockResponse()
    await http.handler(mockRequest(), ok)
    assert.equal(ok.statusCode, 200)
    assert.ok(ok.payload.includes('"versions"'), '正常请求应进入业务路由')
  } finally {
    await cleanup()
  }
})

test('P84：合并结果卡默认拒绝抹除，cascade:true 时级联删除原卡', async () => {
  const { store, settings, http, cleanup } = await setup()
  try {
    const base = {
      type: 'preference',
      domain: 'user',
      status: 'active',
      confidence: 'verified',
      importance_user: null,
      situation: [],
      topic_keys: ['咖啡'],
      sources: [{ session_id: 's1', event_seq: 9, quote: 'x', occurred_at: new Date().toISOString() }],
    }
    const a = await store.addCard({ ...base, body: '用户喜欢美式咖啡' })
    const b = await store.addCard({ ...base, body: '用户喜欢卡布奇诺' })
    const merged = await store.mergeCards({ primaryId: a.id, mergedIds: [b.id], body: '用户喜欢美式咖啡与卡布奇诺' })
    const detail = await http.handle('GET', `api/cards/${merged.primary.id}`)
    assert.equal(detail.body.merged_sources.length, 2, '详情应列出两张被合并原卡')
    assert.equal(detail.body.purge_policy, 'block', '开发版默认 block')

    const blocked = await http.handle('POST', `api/cards/${merged.primary.id}/action`, { action: 'purge' })
    assert.equal(blocked.status, 409)
    assert.equal(blocked.body.code, 'card-has-merged-sources')
    assert.deepEqual(blocked.body.merged_ids.sort(), [a.id, b.id].sort())
    assert.equal(store.getCard(b.id).status, 'merged', '被拒时原卡不动')

    const cascaded = await http.handle('POST', `api/cards/${merged.primary.id}/action`, { action: 'purge', cascade: true })
    assert.equal(cascaded.status, 200)
    assert.equal(cascaded.body.cascade, true)
    assert.equal(store.getCard(a.id), null, '级联应删除原卡 a')
    assert.equal(store.getCard(b.id), null, '级联应删除原卡 b')
  } finally {
    await cleanup()
  }
})

test('P87：已应用的 review 不能重复应用（409 review-not-pending）', async () => {
  const { http, reviews, cleanup } = await setup()
  try {
    const review = await reviews.add({ suggestions: { merges: [], candidate_merges: [], conflicts: [], suspects: [] } })
    const first = await http.handle('POST', `api/reviews/${review.id}/apply`, {})
    assert.equal(first.status, 200)
    const again = await http.handle('POST', `api/reviews/${review.id}/apply`, {})
    assert.equal(again.status, 409)
    assert.equal(again.body.code, 'review-not-pending')
  } finally {
    await cleanup()
  }
})

test('P88/P86：设置接口返回 skipped；state 暴露待恢复事务', async () => {
  const { http, cleanup } = await setup()
  try {
    // P98（v0.3.12）：布尔只认真布尔，字符串被拒绝并进入 skipped。
    const res = await http.handle('POST', 'api/settings', { enabled: 'false', retrievalEffort: 'turbo' })
    assert.equal(res.status, 200)
    assert.equal(res.body.settings.enabled, true)
    assert.ok(Array.isArray(res.body.skipped))
    assert.ok(res.body.skipped.includes('enabled'))
    assert.ok(res.body.skipped.includes('retrievalEffort'))

    const state = await http.handle('GET', 'api/state')
    assert.equal(typeof state.body.ops.pending, 'number')
    assert.equal(typeof state.body.ops.needsRecovery, 'boolean')
    const ops = await http.handle('GET', 'api/ops')
    assert.equal(ops.status, 200)
    assert.equal(Array.isArray(ops.body.items), true)
  } finally {
    await cleanup()
  }
})

test('P96/D133：卡片类型可变——version+1、写 card.retyped、event 日期与未知日期处理', async () => {
  const { http, store, card, cleanup } = await setup()
  try {
    const bad = await http.handle('POST', `api/cards/${card.id}/retype`, { type: 'nope' })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.code, 'invalid-type')

    const res = await http.handle('POST', `api/cards/${card.id}/retype`, { type: 'preference', reason: '测试改类型' })
    assert.equal(res.status, 200)
    assert.equal(res.body.changed, true)
    assert.equal(res.body.card.type, 'preference')
    assert.equal(res.body.card.domain, 'user')
    assert.equal(res.body.card.version, card.version + 1)
    assert.ok(store.events.some((e) => e.type === 'card.retyped'
      && e.claim_id === card.id && e.data.from === 'fact' && e.data.to === 'preference'))

    // 转 event：没给日期 → 标"事件日期 未知"，不参与过期。
    const toEvent = await http.handle('POST', `api/cards/${card.id}/retype`, { type: 'event' })
    assert.equal(toEvent.status, 200)
    assert.match(toEvent.body.card.body, /（事件日期 未知）/)

    // 转出 event：事件日期降级成普通日期括注或不出现。
    const back = await http.handle('POST', `api/cards/${card.id}/retype`, { type: 'fact' })
    assert.equal(back.status, 200)
    assert.ok(!back.body.card.body.includes('事件日期'))

    // 同类型且正文不变：不产生新版本。
    const same = await http.handle('POST', `api/cards/${card.id}/retype`, { type: 'fact' })
    assert.equal(same.status, 200)
    assert.equal(same.body.changed, false)
  } finally {
    await cleanup()
  }
})

test('v0.4.0：L2 画像 / 冲突案件 / 暂存 / 整理 API', async () => {
  const root = path.join(os.tmpdir(), `dsh-memory-l2api-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await rm(root, { recursive: true, force: true })
  const store = new MemoryStore({ root })
  const settings = new SettingsStore({ root })
  const candidates = new CandidateStore({ root })
  const reviews = new ReviewStore({ root })
  const l3 = new L3Store({ root })
  const l2 = new L2Store({ root })
  const conflicts = new ConflictStore({ root })
  try {
    await store.init()
    await settings.load()
    await candidates.init()
    await reviews.init()
    await l3.init()
    await l2.init()
    await conflicts.init()
    const card = await store.addCard({
      type: 'fact', domain: 'user', status: 'active', confidence: 'verified',
      importance_user: null, situation: [], topic_keys: ['咖啡'],
      sources: [{ session_id: 's1', event_seq: 1, quote: '我早上只喝冰美式', occurred_at: new Date().toISOString() }],
      body: '用户早上只喝冰美式',
    })
    await l2.write('profile-outward', [
      { text: '用户偏好美式咖啡', confidence: 'inferred', evidence: [card.id] },
    ], { overview: '用户在咖啡上有固定偏好，早上习惯冰美式。' })
    await l2.write('work', [
      { text: '已归档的旧项目', confidence: 'stale', lifecycle: 'archived', archivedAt: '2026-06-01T00:00:00.000Z', archivedFromConfidence: 'verified' },
    ], { overview: '项目概览' })
    await l3.append('session-api-test', { seq: 4, kind: 'user', text: '我最近在准备考试' })
    const caseRec = await conflicts.add({
      subject: '咖啡偏好',
      cards: [
        { id: card.id, body: '用户早上只喝冰美式', type: 'fact', status: 'active' },
        { id: '01M60S4J7ZM3SVNHTGS0K5JG8K', body: '用户喜欢喝咖啡', type: 'fact', status: 'active' },
      ],
      source: 'test', reason: '表述不一致',
    })
    const organizeCalls = []
    const http = createMemoryHttp({
      store, settings, candidateStore: candidates, reviewStore: reviews,
      l2, l3, conflictStore: conflicts,
      organize: async (options = {}) => { organizeCalls.push(options); return { ok: true, runId: 'run-test' } },
      listRuns: () => [],
      undoRun: async () => ({ ok: true }),
    })

    // GET /api/l2：六类结构 + 写入的条目。
    let res = await http.handle('GET', 'api/l2')
    assert.equal(res.status, 200)
    assert.ok(res.body.kinds['profile-outward'].entries.length === 1)
    // v0.4.4：概览随 /api/l2 一起返回（面板概览页与详情页都读这个字段）。
    assert.match(res.body.kinds['profile-outward'].overview, /冰美式/)

    // v0.5.6（D170）：归档条目可通过 API 恢复；不存在时 400。
    res = await http.handle('POST', 'api/l2/work/unarchive', { text: '已归档的旧项目' })
    assert.equal(res.status, 200)
    const workAfter = await l2.read('work')
    assert.equal(workAfter.entries[0].lifecycle, 'active')
    assert.equal(workAfter.entries[0].confidence, 'verified')
    res = await http.handle('POST', 'api/l2/work/unarchive', { text: '不存在' })
    assert.equal(res.status, 400)

    // 生成（冷启动）转给 organize。
    res = await http.handle('POST', 'api/l2/generate', { coldStart: true })
    assert.equal(res.status, 200)
    assert.deepEqual(organizeCalls[0], { trigger: 'manual', coldStart: true })

    // 重置单类。
    res = await http.handle('POST', 'api/l2/reset', { kind: 'profile-outward' })
    assert.equal(res.status, 200)
    const afterReset = await l2.read('profile-outward')
    assert.equal(afterReset.entries.length, 0)
    assert.equal(afterReset.overview, '', '重置时应把 overview 一并清空')

    // 冲突案件：列出 + 决定。
    res = await http.handle('GET', 'api/conflicts')
    assert.equal(res.status, 200)
    const cases = res.body.conflicts || res.body.items || res.body.cases
    assert.equal(cases.length, 1)
    res = await http.handle('POST', `api/conflicts/${caseRec.id}/decide`, { choice: 'keep-a' })
    assert.equal(res.status, 200)

    // 暂存线索只读列表。
    res = await http.handle('GET', 'api/staging')
    assert.equal(res.status, 200)
    const sessions = res.body.sessions || res.body.items
    assert.ok(Array.isArray(sessions) && sessions.some((item) => item.sessionId === 'session-api-test'))

    // 整理记录（空）与触发。
    res = await http.handle('GET', 'api/organize')
    assert.equal(res.status, 200)
    res = await http.handle('POST', 'api/organize', { trigger: 'manual' })
    assert.equal(res.status, 200)
    assert.equal(organizeCalls.length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.4.8.4（P136）：冲突案件详情、裁决落地与撤销', async () => {
  const root = path.join(os.tmpdir(), `dsh-memory-conflict-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await rm(root, { recursive: true, force: true })
  const store = new MemoryStore({ root })
  const settings = new SettingsStore({ root })
  const conflicts = new ConflictStore({ root })
  try {
    await store.init()
    await settings.load()
    await conflicts.init()
    const cardA = await store.addCard({
      type: 'preference', domain: 'user', status: 'active', confidence: 'verified',
      importance_user: null, situation: [], topic_keys: ['咖啡'],
      sources: [{ session_id: 'session-a', event_seq: 11, quote: '我平时喜欢喝美式咖啡', occurred_at: '2026-11-01T10:00:00.000Z' }],
      body: '用户平时喜欢喝美式咖啡',
    })
    const cardB = await store.addCard({
      type: 'preference', domain: 'user', status: 'active', confidence: 'inferred',
      importance_user: null, situation: [], topic_keys: ['咖啡'],
      sources: [{ session_id: 'session-b', event_seq: 22, quote: '最近想换成喝茶', occurred_at: '2026-11-10T10:00:00.000Z' }],
      body: '用户最近想换成喝茶',
    })
    const caseRec = await conflicts.add({
      subject: '饮品偏好变化',
      cards: [
        { id: cardA.id, body: cardA.body, type: cardA.type, status: cardA.status },
        { id: cardB.id, body: cardB.body, type: cardB.type, status: cardB.status },
      ],
      source: 'test', reason: '长期偏好与最近变化',
    })
    const http = createMemoryHttp({ store, settings, conflictStore: conflicts })

    // 详情：带回卡片当前状态、创建/更新时间与出处原文。
    let res = await http.handle('GET', `api/conflicts/${caseRec.id}`)
    assert.equal(res.status, 200)
    assert.equal(res.body.case.cards.length, 2)
    const first = res.body.case.cards[0]
    assert.equal(first.label, 'A')
    assert.equal(first.detail.status, 'active')
    assert.equal(first.detail.sources.length, 1)
    assert.match(first.detail.sources[0].quote, /美式咖啡/)
    assert.equal(first.detail.sources[0].event_seq, 11)

    // 以 A 为准：B 归档。
    res = await http.handle('POST', `api/conflicts/${caseRec.id}/decide`, { choice: 'keep-a', note: 'A 更长期' })
    assert.equal(res.status, 200)
    assert.equal(res.body.applied.length, 1)
    assert.equal(store.getCard(cardB.id).status, 'archived')
    assert.equal(store.getCard(cardA.id).status, 'active')
    const decided = await conflicts.get(caseRec.id)
    assert.equal(decided.status, 'decided')
    assert.equal(decided.decision.choice, 'keep-a')
    assert.equal(decided.decision.note, 'A 更长期')
    assert.ok(store.events.some((event) => event.type === 'conflict.applied' && event.claim_id === cardB.id))

    // 重复裁决被拒绝。
    res = await http.handle('POST', `api/conflicts/${caseRec.id}/decide`, { choice: 'keep-b' })
    assert.equal(res.status, 400)

    // 撤销裁决：B 恢复 active。
    res = await http.handle('POST', `api/conflicts/${caseRec.id}/reopen`, { by: 'user' })
    assert.equal(res.status, 200)
    assert.equal(res.body.restored.length, 1)
    assert.equal(store.getCard(cardB.id).status, 'active')
    assert.equal((await conflicts.get(caseRec.id)).status, 'open')

    // 标为错误：选 B → B 停用，A 不变。
    res = await http.handle('POST', `api/conflicts/${caseRec.id}/decide`, { choice: 'mark-error', side: 'b' })
    assert.equal(res.status, 200)
    assert.equal(store.getCard(cardB.id).status, 'disabled')
    assert.equal(store.getCard(cardA.id).status, 'active')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.4.8.9（P145/P146）：多方冲突裁决（C 方）+ "整编"新卡与撤销', async () => {
  const root = path.join(os.tmpdir(), `dsh-memory-conflict-n-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await rm(root, { recursive: true, force: true })
  const store = new MemoryStore({ root })
  const settings = new SettingsStore({ root })
  const conflicts = new ConflictStore({ root })
  try {
    await store.init()
    await settings.load()
    await conflicts.init()
    const makeCard = async (tag, body, seq, type = 'preference') => store.addCard({
      type, domain: 'user', status: 'active', confidence: 'verified',
      importance_user: null, situation: [], topic_keys: ['饮品'],
      sources: [{ session_id: `session-${tag}`, event_seq: seq, quote: body, occurred_at: '2026-11-01T10:00:00.000Z' }],
      body,
    })
    const cardA = await makeCard('a', '用户平时喜欢喝美式咖啡', 1)
    const cardB = await makeCard('b', '用户最近想换一种饮品', 2)
    const cardC = await makeCard('c', '用户偶尔喝卡布奇诺', 3)
    const caseRec = await conflicts.add({
      subject: '饮品三方冲突',
      cards: [cardA, cardB, cardC].map((card) => ({ id: card.id, body: card.body, type: card.type, status: card.status })),
      source: 'test', reason: '三方说法',
    })
    const http = createMemoryHttp({ store, settings, conflictStore: conflicts })

    // 详情应给出 A/B/C 三方。
    let res = await http.handle('GET', `api/conflicts/${caseRec.id}`)
    assert.equal(res.status, 200)
    assert.equal(res.body.case.cards.length, 3)
    assert.deepEqual(res.body.case.cards.map((card) => card.label), ['A', 'B', 'C'])

    // 以 C 为准：A/B 归档，C 保持 active。
    res = await http.handle('POST', `api/conflicts/${caseRec.id}/decide`, { choice: 'keep', side: 'c', note: 'C 最接近' })
    assert.equal(res.status, 200)
    assert.equal(store.getCard(cardA.id).status, 'archived')
    assert.equal(store.getCard(cardB.id).status, 'archived')
    assert.equal(store.getCard(cardC.id).status, 'active')
    let decided = await conflicts.get(caseRec.id)
    assert.equal(decided.decision.choice, 'keep')
    assert.equal(decided.decision.side, 'c')

    // 撤销：A/B 恢复 active。
    res = await http.handle('POST', `api/conflicts/${caseRec.id}/reopen`, { by: 'user' })
    assert.equal(res.status, 200)
    assert.equal(store.getCard(cardA.id).status, 'active')
    assert.equal(store.getCard(cardB.id).status, 'active')
    assert.equal((await conflicts.get(caseRec.id)).status, 'open')

    // 标为错误：选 C → C 停用。
    res = await http.handle('POST', `api/conflicts/${caseRec.id}/decide`, { choice: 'mark-error', side: 'c' })
    assert.equal(res.status, 200)
    assert.equal(store.getCard(cardC.id).status, 'disabled')
    res = await http.handle('POST', `api/conflicts/${caseRec.id}/reopen`, { by: 'user' })
    assert.equal(res.status, 200)
    assert.equal(store.getCard(cardC.id).status, 'active')

    // 越界的 side 被拒绝。
    res = await http.handle('POST', `api/conflicts/${caseRec.id}/decide`, { choice: 'keep', side: 'd' })
    assert.equal(res.status, 400)

    // 整编：新建 verified 卡（出处=三方并集），原三方归档，decision.text 记录。
    const statement = '用户平时喝美式咖啡，最近偶尔想换口味，也会喝卡布奇诺'
    res = await http.handle('POST', `api/conflicts/${caseRec.id}/decide`, { choice: 'reconcile', text: statement, note: '用户重述' })
    assert.equal(res.status, 200)
    decided = await conflicts.get(caseRec.id)
    assert.equal(decided.decision.choice, 'reconcile')
    assert.equal(decided.decision.text, statement)
    const createdId = decided.decision.applied.find((item) => item.field === 'created').id
    const created = store.getCard(createdId)
    assert.ok(created)
    assert.equal(created.body, statement)
    assert.equal(created.confidence, 'verified')
    assert.equal(created.origin, 'user')
    assert.equal(created.sources.length, 3)
    assert.deepEqual(created.sources.map((source) => source.event_seq).sort(), [1, 2, 3])
    for (const card of [cardA, cardB, cardC]) assert.equal(store.getCard(card.id).status, 'archived')

    // 撤销整编：原三方恢复 active，整编新卡归档。
    res = await http.handle('POST', `api/conflicts/${caseRec.id}/reopen`, { by: 'user' })
    assert.equal(res.status, 200)
    for (const card of [cardA, cardB, cardC]) assert.equal(store.getCard(card.id).status, 'active')
    assert.equal(store.getCard(createdId).status, 'archived')
    assert.equal((await conflicts.get(caseRec.id)).status, 'open')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// v0.4.8.11（P151）：写操作必须写 http.request 日志，便于复盘"点击有没有到服务端"。
test('P151：写操作记录 http.request（含状态码），GET 不记录', async () => {
  const { store, settings, candidates, reviews, cleanup } = await setup()
  try {
    const logs = []
    const http2 = createMemoryHttp({
      store,
      settings,
      candidateStore: candidates,
      reviewStore: reviews,
      log: (type, data) => logs.push({ type, data }),
    })
    const cand = await candidates.add({
      sessionId: 's1',
      candidate: { claim: '用户喜欢美式咖啡', type: 'preference', topic_keys: ['咖啡'], rationale: '「我喜欢美式」' },
    })

    // 第一次忽略：200，应记录一条 http.request。
    const okRes = mockResponse()
    await http2.handler(mockRequest({ method: 'POST', path: `/dsh-memory/api/candidates/${cand.id}/reject`, body: {} }), okRes)
    assert.equal(okRes.statusCode, 200)
    const okEntry = logs.find((l) => l.type === 'http.request' && l.data.path === `api/candidates/${cand.id}/reject`)
    assert.ok(okEntry, '写操作应记录 http.request')
    assert.equal(okEntry.data.method, 'POST')
    assert.equal(okEntry.data.status, 200)

    // 第二次忽略：409（候选已处理），同样要记录，供排查"点了没反应"。
    const conflictRes = mockResponse()
    await http2.handler(mockRequest({ method: 'POST', path: `/dsh-memory/api/candidates/${cand.id}/reject`, body: {} }), conflictRes)
    assert.equal(conflictRes.statusCode, 409)
    const conflictEntry = logs.filter((l) => l.type === 'http.request' && l.data.path === `api/candidates/${cand.id}/reject`).pop()
    assert.ok(conflictEntry)
    assert.equal(conflictEntry.data.status, 409)

    // GET 不应写请求日志（避免每次刷新刷屏）。
    const before = logs.length
    const getRes = mockResponse()
    await http2.handler(mockRequest(), getRes)
    assert.equal(getRes.statusCode, 200)
    assert.equal(logs.length, before, 'GET 不应记录 http.request')
  } finally {
    await cleanup()
  }
})

test('v0.4.8.12（P152/P153）：忽略/恢复写审计事件，条件写拒绝竞态覆盖', async () => {
  const { http, store, candidates, cleanup } = await setup()
  try {
    const cand = await candidates.add({
      sessionId: 's1',
      candidate: {
        claim: '用户最近想换一种喝的东西',
        type: 'preference',
        claim_kind: 'preference',
        topic_keys: ['饮品'],
        rationale: '「最近想换个口味」',
      },
    })
    const rejected = await http.handle('POST', `api/candidates/${cand.id}/reject`, { reason: '不是长期偏好' })
    assert.equal(rejected.status, 200)
    assert.equal((await candidates.get(cand.id)).status, 'rejected')
    const rejEvents = store.events.filter((event) => event.type === 'candidate.rejected')
    assert.equal(rejEvents.length, 1)
    assert.equal(rejEvents[0].data.candidate_id, cand.id)
    assert.equal(rejEvents[0].data.reason, '不是长期偏好')

    // 重复忽略：条件写拒绝，不能把 rejected 再写一遍或覆盖其它状态。
    const again = await http.handle('POST', `api/candidates/${cand.id}/reject`, {})
    assert.equal(again.status, 409)
    assert.equal(again.body.code, 'candidate-decided')

    const restored = await http.handle('POST', `api/candidates/${cand.id}/restore`)
    assert.equal(restored.status, 200)
    assert.equal((await candidates.get(cand.id)).status, 'hypothesized')
    assert.equal(store.events.filter((event) => event.type === 'candidate.restored').length, 1)

    // 重复恢复：已不是 rejected，条件写拒绝（防止把其它状态覆盖回 hypothesized）。
    const restoreAgain = await http.handle('POST', `api/candidates/${cand.id}/restore`)
    assert.equal(restoreAgain.status, 409)
    assert.equal(restoreAgain.body.code, 'candidate-not-restorable')
  } finally {
    await cleanup()
  }
})

test('v0.4.8.12（P152）：已忽略的候选不参与建议应用，不会建出重复卡', async () => {
  const { store, settings, candidates, reviews, cleanup } = await setup()
  try {
    const a = await candidates.add({
      sessionId: 's1',
      candidate: {
        claim: '用户转岗后计划把接下来一段时间全部投入职业资格考试备考',
        type: 'event',
        claim_kind: 'fact',
        topic_keys: ['转岗', '备考'],
        rationale: '「转岗以后，我准备把接下来一段时间全部投入职业资格考试的准备」',
      },
    })
    const b = await candidates.add({
      sessionId: 's1',
      candidate: {
        claim: '用户今年的全国考试不打算参加，主要目标是明年的省级考试',
        type: 'preference',
        claim_kind: 'preference',
        topic_keys: ['全国考试', '省级考试'],
        rationale: '「今年全国考试我并无打算，我的主要目标是明年的省级考试」',
      },
    })
    const http = createMemoryHttp({ store, settings, candidateStore: candidates, reviewStore: reviews })
    // b 先被用户忽略。
    assert.equal((await http.handle('POST', `api/candidates/${b.id}/reject`, {})).status, 200)

    const review = await reviews.add({
      cards: [],
      candidates: [
        { id: a.id, claim: a.claim, claim_kind: a.claim_kind },
        { id: b.id, claim: b.claim, claim_kind: b.claim_kind },
      ],
      suggestions: {
        merges: [],
        candidate_merges: [
          {
            ids: [a.id, b.id],
            proposed_claim: '用户计划转岗后全职备考职业资格，主要目标是明年的省级考试',
            type: 'event',
            claim_kind: 'fact',
            coverage: 'high',
            reason: '同一段计划',
          },
        ],
        conflicts: [],
        suspects: [],
      },
    })
    const createdBefore = store.events.filter((event) => event.type === 'card.created').length
    const applied = await http.handle('POST', `api/reviews/${review.id}/apply`)
    assert.equal(applied.status, 200)
    assert.equal(applied.body.applied.length, 0)
    assert.equal(applied.body.failed.length, 1)
    assert.ok(String(applied.body.failed[0].error).includes('候选已变化'))
    assert.equal(store.events.filter((event) => event.type === 'card.created').length, createdBefore)
    assert.equal((await candidates.get(a.id)).status, 'hypothesized', '未被忽略的候选应保持原状态')
    assert.equal((await candidates.get(b.id)).status, 'rejected', '已忽略的候选应保持 ignored')
  } finally {
    await cleanup()
  }
})

test('v0.5.0（P158）：「标错」落 rejected + reason refuted + candidate.refuted 事件，可恢复', async () => {
  const { http, store, candidates, cleanup } = await setup()
  try {
    const cand = await candidates.add({
      sessionId: 's1',
      candidate: {
        claim: '用户使用 Windows 系统',
        type: 'fact',
        claim_kind: 'fact',
        topic_keys: ['Windows'],
        rationale: '「Windows 上已知的坑（到时候我陪你排）」',
      },
    })
    const res = await http.handle('POST', `api/candidates/${cand.id}/refute`, { note: '这句话是助手说的，用户只是引用' })
    assert.equal(res.status, 200)
    const rec = await candidates.get(cand.id)
    assert.equal(rec.status, 'rejected')
    assert.equal(rec.reason, 'refuted')
    assert.equal(rec.refute_note, '这句话是助手说的，用户只是引用')
    assert.equal(typeof rec.refuted_at, 'string')
    const events = store.events.filter((event) => event.type === 'candidate.refuted')
    assert.equal(events.length, 1)
    assert.equal(events[0].data.candidate_id, cand.id)
    assert.equal(events[0].data.note, '这句话是助手说的，用户只是引用')

    // 已标错 = 已决定，不能重复处理。
    const again = await http.handle('POST', `api/candidates/${cand.id}/refute`, {})
    assert.equal(again.status, 409)
    assert.equal(again.body.code, 'candidate-decided')

    // 标错可恢复回待确认（与忽略共用 restore），恢复后仍能正常忽略。
    const restored = await http.handle('POST', `api/candidates/${cand.id}/restore`)
    assert.equal(restored.status, 200)
    assert.equal((await candidates.get(cand.id)).status, 'hypothesized')
    const rej = await http.handle('POST', `api/candidates/${cand.id}/reject`, {})
    assert.equal(rej.status, 200)
    assert.equal((await candidates.get(cand.id)).reason, '')
  } finally {
    await cleanup()
  }
})

test('v0.5.0（P157/CR-2）：旧候选无逐字 quote → 降 inferred 并在 situation 标注', async () => {
  const { http, candidates, cleanup } = await setup()
  try {
    const cand = await candidates.add({
      sessionId: 's1',
      candidate: {
        claim: '用户最近想换一种喝的东西',
        type: 'preference',
        topic_keys: ['饮品'],
        rationale: '「最近想换个口味」',
        confidence: 'hypothesized',
      },
    })
    const res = await http.handle('POST', `api/candidates/${cand.id}/accept`, {})
    assert.equal(res.status, 200)
    assert.equal(res.body.card.confidence, 'inferred')
    assert.ok(res.body.card.situation.includes('依据非原文（历史候选）'))
    assert.equal(res.body.card.sources[0].event_seq, 0)
  } finally {
    await cleanup()
  }
})

test('v0.5.0（D163）：GET /api/self 只读返回四段、POST clear 需 confirm 且会备份', async () => {
  const { http, selfStore, cleanup } = await setup()
  try {
    await selfStore.writeEntries([
      { stance: 'describe', statement: '我是个会把话说清楚的人', basis: 'self-defined' },
      { stance: 'aspire', statement: '我想成为能安静陪着对方的人', basis: 'self-defined' },
    ], { by: 'ai', reason: 'test' })
    await selfStore.addJournal('diary', '今天回看：还不错。', { at: '2026-11-19T10:00:00.000Z' })
    // v0.5.4（P168）：自我区返回助手样本数量，面板据此提示"无材料"。
    await selfStore.appendSample('sess-test', { seq: 3, text: '我记得你明天有体检。', at: '2026-11-19T09:00:00.000Z' })
    const res = await http.handle('GET', 'api/self')
    assert.equal(res.status, 200)
    assert.equal(res.body.state.entries.length, 2)
    assert.equal(res.body.journals.length, 1)
    assert.ok(res.body.journals[0].text.includes('还不错'))
    // v0.5.6：面板点击键来自 file；接口必须给出真实文件名。
    assert.equal(res.body.journals[0].file, '2026-11-19-diary.md')
    assert.equal(res.body.injectionBudget, 150)
    assert.equal(res.body.samples.count, 1)
    assert.ok(res.body.samples.lastAt)
    // 缺 confirm：拒绝
    const deny = await http.handle('POST', 'api/self/clear', {})
    assert.equal(deny.status, 400)
    assert.match(deny.body.error, /confirm/)
    // 带 confirm：清空并返回备份
    const ok = await http.handle('POST', 'api/self/clear', { confirm: true, reason: 'test' })
    assert.equal(ok.status, 200)
    assert.equal(ok.body.ok, true)
    assert.equal(ok.body.entries_cleared, 2)
    assert.ok(ok.body.backup && ok.body.backup.includes('backups'))
    const after = await http.handle('GET', 'api/self')
    assert.equal(after.body.state.entries.length, 0)
    // v0.5.4（P166）：清空后 samples 目录重建，样本计数归零而不是报错。
    assert.equal(after.body.samples.count, 0)
  } finally {
    await cleanup()
  }
})

test('v0.5.3（P165/D167）：清空自我区写 plugin.log 的 self.cleared（审计口径）', async () => {
  const { store, settings, candidates, reviews, selfStore, cleanup } = await setup()
  try {
    const logs = []
    const http2 = createMemoryHttp({
      store, settings, candidateStore: candidates, reviewStore: reviews, selfStore,
      log: (type, data) => logs.push({ type, data }),
    })
    await selfStore.writeEntries([
      { stance: 'describe', statement: '我是个愿意把话说清楚的人', basis: 'self-defined' },
    ], { by: 'ai', reason: 'test' })
    const ok = await http2.handle('POST', 'api/self/clear', { confirm: true, reason: 'p165' })
    assert.equal(ok.status, 200)
    const hit = logs.find((x) => x.type === 'self.cleared')
    assert.ok(hit, 'plugin.log 应有 self.cleared 事件')
    assert.equal(hit.data.entries_cleared, 1)
    assert.ok(hit.data.backup && hit.data.backup.includes('backups'))
  } finally {
    await cleanup()
  }
})

test('v0.5.0（D164）：POST /api/self/task 手动触发、kind 校验与不可用降级', async () => {
  const { store, settings, candidates, reviews, selfStore, cleanup } = await setup()
  try {
    const calls = []
    const http2 = createMemoryHttp({
      store, settings, candidateStore: candidates, reviewStore: reviews, selfStore,
      selfTask: async (kind, trigger) => { calls.push([kind, trigger]); return { ok: true, kind, chars: 3 } },
    })
    const bad = await http2.handle('POST', 'api/self/task', { kind: 'something' })
    assert.equal(bad.status, 400)
    const ok = await http2.handle('POST', 'api/self/task', { kind: 'diary' })
    assert.equal(ok.status, 200)
    assert.equal(ok.body.ok, true)
    assert.equal(ok.body.chars, 3)
    assert.deepEqual(calls[0], ['diary', 'manual'])
    const withoutTask = createMemoryHttp({ store, settings, candidateStore: candidates, reviewStore: reviews, selfStore })
    const unavailable = await withoutTask.handle('POST', 'api/self/task', { kind: 'dream' })
    assert.equal(unavailable.status, 503)
  } finally {
    await cleanup()
  }
})

test('v0.5.2（P162）：请求体被二次 JSON 编码时仍按对象解析，self/task 的 kind 不回退 diary', async () => {
  const { store, settings, candidates, reviews, selfStore, cleanup } = await setup()
  try {
    const calls = []
    const http2 = createMemoryHttp({
      store, settings, candidateStore: candidates, reviewStore: reviews, selfStore,
      selfTask: async (kind, trigger) => { calls.push([kind, trigger]); return { ok: true, kind } },
    })
    // 模拟旧前端 api() 把已 stringify 的字符串又 stringify 一次：服务端收到的是 JSON 字符串。
    const doubled = JSON.stringify(JSON.stringify({ kind: 'dream' }))
    const res = mockResponse()
    await http2.handler(mockRequest({ method: 'POST', path: '/dsh-memory/api/self/task', body: doubled }), res)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(calls[0], ['dream', 'manual'], 'kind 不应被静默回退为 diary')

    const clear = mockResponse()
    await http2.handler(
      mockRequest({ method: 'POST', path: '/dsh-memory/api/self/clear', body: JSON.stringify(JSON.stringify({ confirm: true, reason: 'test' })) }),
      clear,
    )
    assert.equal(clear.statusCode, 200, 'confirm 不应因二次编码丢失')
  } finally {
    await cleanup()
  }
})

test('v0.5.9（D174）：GET/POST api/session-memory 读写会话开关，缺 sessionId 报 400', async () => {
  const root = path.join(os.tmpdir(), `dsh-http-session-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await rm(root, { recursive: true, force: true })
  const store = new MemoryStore({ root })
  const settings = new SettingsStore({ root })
  await store.init()
  await settings.load()
  const values = new Map()
  const sessionFlags = {
    isEnabled(id) { return !values.has(id) },
    async setEnabled(id, enabled) { if (enabled) values.delete(id); else values.set(id, false); return !values.has(id) },
  }
  const http = createMemoryHttp({ store, settings, sessionFlags })
  const read = await http.handle('POST', 'api/session-memory', { sessionId: 's1' })
  assert.equal(read.status, 200)
  assert.equal(read.body.enabled, true)
  const off = await http.handle('POST', 'api/session-memory', { sessionId: 's1', enabled: false })
  assert.equal(off.body.enabled, false)
  const read2 = await http.handle('GET', 'api/session-memory', null, new URLSearchParams('sessionId=s1'))
  assert.equal(read2.body.enabled, false)
  const missing = await http.handle('POST', 'api/session-memory', {})
  assert.equal(missing.status, 400)
  // DSH Connection RPC 信封：客户端会话头按钮走的是这条路径，不是普通 REST。
  const rpcRead = mockResponse()
  await http.handler(
    mockRequest({
      method: 'POST',
      path: '/dsh-memory/api/session-memory',
      body: { type: 'client-request', rpcId: 'rpc-1', method: 'api/session-memory', payload: { sessionId: 's1' } },
    }),
    rpcRead,
  )
  assert.equal(rpcRead.statusCode, 200)
  const rpcReadBody = JSON.parse(rpcRead.payload)
  assert.equal(rpcReadBody.type, 'server-response')
  assert.equal(rpcReadBody.rpcId, 'rpc-1')
  assert.equal(rpcReadBody.result.ok, true)
  assert.equal(rpcReadBody.result.value.enabled, false)
  const rpcWrite = mockResponse()
  await http.handler(
    mockRequest({
      method: 'POST',
      path: '/dsh-memory/api/session-memory',
      body: { type: 'client-request', rpcId: 'rpc-2', method: 'api/session-memory', payload: { sessionId: 's1', enabled: true } },
    }),
    rpcWrite,
  )
  assert.equal(JSON.parse(rpcWrite.payload).result.value.enabled, true)
  await rm(root, { recursive: true, force: true })
})

test('v0.5.10（D175）：候选分诊分组，自动转正先预演后执行且记自动来源', async () => {
  const { http, settings, store, candidates, cleanup } = await setup()
  try {
    const add = (claim, extra) => candidates.add({
      sessionId: 's1',
      candidate: { claim, type: 'preference', topic_keys: ['测试'], rationale: '测试候选', ...extra },
    })
    const sessionCand = await add('用户说这次先这样', { scope: 'session', quote: '这次先这样', quote_source: 'model' })
    const weakCand = await add('用户可能喜欢猫', { scope: 'durable', quote: '', quote_source: 'missing' })
    const uncertainCand = await add('用户也许想换工作', { scope: 'durable', quote: '也许想换工作吧', quote_source: 'model', tone: 'uncertain' })
    const reviewCand = await add('用户下周三拔牙', { scope: 'durable', quote: '我下周三去拔牙', quote_source: 'model', type: 'event', claim_kind: 'fact' })
    const autoCand = await add('用户每天早上喝美式', {
      scope: 'durable', quote: '我每天早上都喝美式', quote_source: 'model', claim_kind: 'preference', tone: 'literal',
    })

    let res = await http.handle('GET', 'api/candidates/triage')
    assert.equal(res.status, 200)
    assert.equal(res.body.counts.low_priority, 3)
    assert.ok(res.body.counts.needs_review >= 2)
    assert.equal(res.body.auto.enabled, false)
    assert.ok(res.body.auto.eligible.includes(autoCand.id))
    assert.ok(res.body.auto.eligible.includes(reviewCand.id) === false)
    assert.ok(res.body.auto.eligible.includes(sessionCand.id) === false)
    assert.ok(res.body.auto.eligible.includes(weakCand.id) === false)

    res = await http.handle('POST', 'api/candidates/auto-accept', { dryRun: true })
    assert.equal(res.status, 200)
    assert.equal(res.body.enabled, false)
    assert.equal(res.body.eligibleCount, 1)
    assert.equal(res.body.preview.length, 1)
    assert.ok((await candidates.get(autoCand.id)).status === 'hypothesized', '预演不应改状态')

    await settings.update({ candidateAutoAcceptEnabled: true })
    res = await http.handle('POST', 'api/candidates/auto-accept', { dryRun: false })
    assert.equal(res.status, 200)
    assert.equal(res.body.accepted, 1)
    const accepted = await candidates.get(autoCand.id)
    assert.equal(accepted.status, 'accepted')
    assert.equal(accepted.decided_by, 'auto')
    assert.ok(accepted.card_id)
    assert.ok(store.listCards().some((card) => card.id === accepted.card_id))

    res = await http.handle('GET', 'api/candidates/triage')
    assert.equal(res.body.auto.dailyUsed, 1)
    res = await http.handle('POST', 'api/candidates/auto-accept', { dryRun: true })
    assert.equal(res.body.eligibleCount, 0, '已被接受的候选不再进入可自动集合')
    assert.equal((await candidates.get(uncertainCand.id)).status, 'hypothesized')
  } finally {
    await cleanup()
  }
})

test('v0.5.12（D177）：明显低价值候选可预演、软忽略并恢复', async () => {
  const { http, candidates, cleanup } = await setup()
  try {
    const add = (claim, extra) => candidates.add({
      sessionId: 's1',
      candidate: { claim, type: 'fact', claim_kind: 'fact', rationale: '测试候选', ...extra },
    })
    const fragment = await add('用户entries 分布', { quote: '', quote_source: 'missing', scope: 'durable', tone: 'statement' })
    const normal = await add('用户喜欢喝美式咖啡', { quote: '我平时喝美式比较多', quote_source: 'model', scope: 'durable', tone: 'statement' })

    let res = await http.handle('POST', 'api/candidates/auto-ignore', { dryRun: true })
    assert.equal(res.status, 200)
    assert.equal(res.body.dryRun, true)
    assert.ok(res.body.eligible.some((item) => item.id === fragment.id))
    assert.ok(!res.body.eligible.some((item) => item.id === normal.id))
    assert.equal((await candidates.get(fragment.id)).status, 'hypothesized', '预演不改状态')

    res = await http.handle('POST', 'api/candidates/auto-ignore', { dryRun: false })
    assert.equal(res.status, 200)
    assert.ok(res.body.ignored >= 1)
    const ignored = await candidates.get(fragment.id)
    assert.equal(ignored.status, 'rejected')
    assert.equal(ignored.decided_by, 'auto-ignore')
    assert.equal(ignored.ignore_reason, 'no_quote_fragment')
    assert.equal((await candidates.get(normal.id)).status, 'hypothesized')

    res = await http.handle('POST', `api/candidates/${fragment.id}/restore`)
    assert.equal(res.status, 200)
    const restored = await candidates.get(fragment.id)
    assert.equal(restored.status, 'hypothesized')
    assert.equal(restored.ignore_reason, null)
  } finally {
    await cleanup()
  }
})

test('v0.5.13（D178）：自查 suspects 里的候选过零模型规则后软忽略', async () => {
  const { http, candidates, reviews, cleanup } = await setup()
  try {
    const fragment = await candidates.add({
      sessionId: 's1',
      candidate: { claim: '用户即可 |', type: 'fact', claim_kind: 'fact', rationale: '表头碎片', quote: '', quote_source: 'missing', scope: 'durable', tone: 'statement' },
    })
    const normal = await candidates.add({
      sessionId: 's1',
      candidate: { claim: '用户喜欢喝美式咖啡', type: 'preference', claim_kind: 'preference', rationale: '有原话', quote: '我平时喝美式比较多', quote_source: 'model', scope: 'durable', tone: 'statement' },
    })
    const review = await reviews.add({
      cards: [],
      candidates: [],
      suggestions: {
        merges: [],
        candidate_merges: [],
        conflicts: [],
        suspects: [
          { id: fragment.id, reason: '无原话碎片' },
          { id: normal.id, reason: '普通可疑' },
        ],
      },
    })
    const res = await http.handle('POST', `api/reviews/${review.id}/apply`, {})
    assert.equal(res.status, 200)
    assert.deepEqual(res.body.ignored_suspects.map((item) => item.id), [fragment.id])
    assert.equal((await candidates.get(fragment.id)).status, 'rejected')
    assert.equal((await candidates.get(fragment.id)).ignore_reason, 'no_quote_fragment')
    assert.equal((await candidates.get(normal.id)).status, 'hypothesized', '普通可疑项不被规则误伤')
    assert.equal((await reviews.get(review.id)).status, 'applied')
  } finally {
    await cleanup()
  }
})

test('v0.5.8（D171）：GET api/usage 返回四窗口，账本不可用时报 503', async () => {
  const root = path.join(os.tmpdir(), `dsh-memory-usage-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await rm(root, { recursive: true, force: true })
  const store = new MemoryStore({ root })
  const settings = new SettingsStore({ root })
  const usageStore = new UsageStore({ root })
  try {
    await store.init()
    await settings.load()
    await usageStore.init()
    await usageStore.append(buildUsageRow({
      at: new Date().toISOString(),
      kind: 'self.diary',
      provider: 'p',
      model: 'm',
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    }))
    const http = createMemoryHttp({ store, settings, usageStore })
    const res = await http.handle('GET', 'api/usage')
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.totalRows, 1)
    assert.equal(res.body.windows.all.tokens, 30)
    assert.equal(res.body.windows.day.calls, 1)
    assert.equal(res.body.byKind[0].kind, 'self.diary')

    const without = createMemoryHttp({ store, settings })
    const unavailable = await without.handle('GET', 'api/usage')
    assert.equal(unavailable.status, 503)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.5.15：搜索索引状态/重建/后端切换路由', async () => {
  const { store, settings, candidates, reviews, selfStore, cleanup } = await setup()
  let configured = 'sqlite'
  const fake = {
    status: () => ({ configured, effective: configured, available: true, docs: 3, builtAt: '2026-12-09T00:00:00.000Z', file: 'x.sqlite' }),
    rebuild: () => ({ docs: 3 }),
    setBackend: async (backend) => { configured = backend; return { configured: backend, effective: backend } },
    sync: async () => {},
  }
  const http = createMemoryHttp({ store, settings, candidateStore: candidates, reviewStore: reviews, selfStore, searchIndex: fake })
  try {
    const state = await http.handle('GET', 'api/search-index')
    assert.equal(state.status, 200)
    assert.equal(state.body.configured, 'sqlite')
    assert.equal(state.body.docs, 3)

    const bad = await http.handle('POST', 'api/search-index/backend', { backend: 'nope' })
    assert.equal(bad.status, 400)

    const legacy = await http.handle('POST', 'api/search-index/backend', { backend: 'legacy' })
    assert.equal(legacy.status, 200)
    assert.equal(legacy.body.effective, 'legacy')

    const rebuilt = await http.handle('POST', 'api/search-index/rebuild')
    assert.equal(rebuilt.status, 200)
    assert.equal(rebuilt.body.docs, 3)
  } finally {
    await cleanup()
  }
})

test('v0.6.5（P1-1）：初始化失败拒绝写入并可重试', async () => {
  const s = await setup()
  try {
    let err = 'C:\\Users\\TestUser\\secret\\db broken\n    at stack'
    let retried = 0
    const h = createMemoryHttp({
      store: s.store, settings: s.settings,
      candidateStore: s.candidates, reviewStore: s.reviews, selfStore: s.selfStore,
      getReadyError: () => err,
      retryInit: () => { retried++; err = null; return { ok: true } },
    })
    const blocked = await h.handle('POST', 'api/settings', { enabled: false })
    assert.equal(blocked.status, 503)
    assert.match(blocked.body.error, /初始化失败/)
    const state = await h.handle('GET', 'api/state')
    assert.equal(state.body.readyError, '<path> broken')
    assert.ok(Array.isArray(state.body.warnings))
    const retry = await h.handle('POST', 'api/retry-init', {})
    assert.equal(retry.status, 200)
    assert.equal(retried, 1)
    assert.equal((await h.handle('POST', 'api/settings', { enabled: false })).status, 200)
  } finally {
    await s.cleanup()
  }
})

test('v0.6.5.1（N1）：初始化失败后统一事件入口也拒绝写入', async () => {
  const s = await setup()
  try {
    s.store.readyError = 'init failed'
    await assert.rejects(() => s.store.appendEvent({ id: 'e1', type: 'injected' }), /初始化失败/)
    await assert.rejects(() => s.store.noteInjected(['missing']), /初始化失败/)
    s.store.readyError = null
  } finally {
    await s.cleanup()
  }
})

test('v0.6.5.1（N4）：坏事件行压缩前备份原文件', async () => {
  const root = path.join(os.tmpdir(), `dsh-memory-events-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await mkdir(root, { recursive: true })
  const store = new MemoryStore({ root })
  try {
    await writeFile(
      path.join(root, 'events.jsonl'),
      [
        JSON.stringify({ id: 'e1', type: 'card.created', claim_id: 'a' }),
        JSON.stringify({ id: 'e2', type: 'claim.purged', claim_id: 'a' }),
        JSON.stringify({ id: 'e3', type: 'card.created', claim_id: 'b' }),
        'not-json',
      ].join('\n') + '\n',
    )
    await store.init()
    const files = await readdir(root)
    const backups = files.filter((name) => name.startsWith('events.jsonl.bak-'))
    assert.equal(backups.length, 1)
    assert.match(await readFile(path.join(root, backups[0]), 'utf8'), /not-json/)
    assert.match(store.warnings.join(' '), /events\.bad-lines/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
