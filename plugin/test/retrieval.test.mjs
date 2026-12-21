// P69（v0.3.8）检索评测集：20 条（正例 15 / 反例 5）。
// 目的：验证"仅 balance 档把正文兜底从 3 放宽到 2"后——
//   1) 相关但用词不同的查询能命中（P69 修复目标）；
//   2) 无关消息不误注入咖啡/笔卡（P63 不回归，含"恭喜恭喜欢迎光临"反例）；
//   3) 命中结果里不出现"喜欢/用户"这类高频词点燃的无关卡。
// 评测集用固定 fixture，不依赖真实记忆库。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { rankCandidates } from '../lib/retrieve.js'
import { openSqliteIndex } from '../lib/sqliteIndex.js'
import { createSearchIndexManager } from '../lib/indexManager.js'

const NOW = '2026-11-14T00:00:00.000Z'

function card(id, body, topicKeys, importance) {
  return {
    id,
    body,
    type: 'fact',
    domain: 'user',
    status: 'active',
    confidence: 'verified',
    importance_user: importance,
    topic_keys: topicKeys,
    situation: [],
    sources: [],
    created_at: NOW,
    updated_at: NOW,
  }
}

const CARDS = [
  card('pen-1', '用户喜欢这支笔的握感，觉得比之前的圆珠笔顺手。', ['握感', '圆珠笔'], 4),
  card('coffee-1', '用户喜欢咖啡：喜欢美式咖啡与卡布奇诺，不喜欢摩卡咖啡。', ['美式咖啡', '卡布奇诺', '摩卡咖啡'], 4),
  card('water-1', '用户每天早上喝一杯温水，没有温水的话凉水也可以，但不能是烫的。', ['温水'], 3),
  card('report-1', '用户下周一要交报告。', ['交报告'], 2),
]

const store = {
  listCards: ({ status } = {}) => CARDS.filter((c) => !status || c.status === status),
  statsFor: () => ({}),
}

function rank(text, retrievalEffort = 'balanced', extra = {}) {
  return rankCandidates(store, text, {
    retrievalEffort,
    retrievalMinScore: 0.15,
    maxInjectionItems: 4,
    allowFallback: false,
    ...extra,
  })
}

// v0.5.15（D182）：SQLite 索引可重建、可增量、短查询兜底。
test('v0.5.15：SQLite 索引重建/长查询/短查询/删除同步', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-idx-'))
  const index = openSqliteIndex(path.join(dir, 'search.sqlite'))
  try {
    assert.equal(index.available, true, index.error || '')
    const cards = [
      { id: 'coffee', body: '用户喜欢喝美式咖啡，最近在减肥', topic_keys: ['咖啡'], status: 'active', updated_at: '2026-12-01T00:00:00Z' },
      { id: 'teacher', body: '用户是教师', topic_keys: ['教师'], status: 'active', updated_at: '2026-12-02T00:00:00Z' },
    ]
    index.rebuild(cards)
    assert.deepEqual(index.search('美式咖啡'), ['coffee'])
    assert.deepEqual(index.search('咖啡'), ['coffee'], '2 字查询走 LIKE 兜底')
    assert.deepEqual(index.search('明日方舟'), [])
    index.sync([{ ...cards[0], body: '用户喜欢喝拿铁咖啡', updated_at: '2026-12-03T00:00:00Z' }, cards[1]])
    assert.deepEqual(index.search('拿铁'), ['coffee'])
    index.sync([cards[1]])
    assert.deepEqual(index.search('拿铁'), [])
  } finally {
    index.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.5.15：rankCandidates 有索引时按索引召回，不退回 bigram', () => {
  const fakeIndex = { search: () => ['water-1'] }
  const picked = rank('圆珠笔握感', 'balanced', { index: fakeIndex })
  assert.deepEqual(picked.map((item) => item.card.id), ['water-1'])
})

test('P69 评测集：正例 15 条（笔 5 / 咖啡 5 / 日常 5）', () => {
  const positives = [
    ['我喜欢这支笔的握感', 'pen-1'],
    ['这支笔握着挺舒服', 'pen-1'],
    ['笔的握感不错', 'pen-1'],
    ['我觉得圆珠笔更顺手', 'pen-1'],
    ['这支笔握感很好', 'pen-1'],
    ['我喜欢美式咖啡', 'coffee-1'],
    ['早上想喝卡布奇诺', 'coffee-1'],
    ['摩卡咖啡太苦了', 'coffee-1'],
    ['来杯卡布奇诺', 'coffee-1'],
    ['美式咖啡和卡布奇诺有什么区别', 'coffee-1'],
    ['我每天早上喝温水', 'water-1'],
    ['没有温水的时候凉水也可以', 'water-1'],
    ['温水不能太烫', 'water-1'],
    ['下周一要交报告', 'report-1'],
    ['报告写完了吗', 'report-1'],
  ]
  for (const [query, expected] of positives) {
    const picked = rank(query)
    assert.ok(picked.length > 0, `应命中：${query}`)
    assert.equal(picked[0].card.id, expected, `top-1 应是 ${expected}：${query}`)
  }
})

test('P69 评测集：反例 5 条（不得误注入，含"恭喜恭喜欢迎光临"）', () => {
  const negatives = [
    '恭喜恭喜欢迎光临',
    '今天天气不错',
    '明天要开会',
    '下午三点开会',
    '你还记得那个牌子吗',
  ]
  for (const query of negatives) {
    const picked = rank(query)
    assert.equal(picked.length, 0, `不应命中：${query}（实际 ${picked.map((p) => p.card.id).join(',')}）`)
  }
})

test('P69/P63：笔话题只命中笔卡，不注入咖啡卡', () => {
  const picked = rank('我喜欢这支笔的握感')
  const ids = picked.map((p) => p.card.id)
  assert.ok(ids.includes('pen-1'))
  assert.ok(!ids.includes('coffee-1'), '笔话题不应命中咖啡卡（P63 不回归）')
  assert.ok(!ids.includes('water-1'))
  assert.ok(!ids.includes('report-1'))
})

test('P69：thorough 档加权检索仍能命中，且不破坏反例', () => {
  const picked = rank('这支笔的握感', 'thorough')
  assert.ok(picked.length > 0)
  assert.equal(picked[0].card.id, 'pen-1')
  // thorough 有兜底填充（kind=fallback），反例仍不应把咖啡卡排到前面
  const neg = rank('今天天气不错', 'thorough')
  assert.ok(!neg.some((p) => p.kind === 'hit'), 'thorough 反例不应有 hit')
  // v0.5.11（B-7）：兜底也要过最低分，不能为了填满把无关卡塞进来。
  assert.ok(neg.filter((p) => p.kind === 'fallback').every((p) => Number(p.score) >= 0.15))
})

test('v0.6.5（P2-2）：内容哈希让同 updated_at 的改文也能同步', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-idx-hash-'))
  const index = openSqliteIndex(path.join(dir, 'search.sqlite'))
  try {
    assert.equal(index.available, true, index.error || '')
    const updated_at = '2026-12-01T00:00:00Z'
    const first = { id: 'coffee', body: '用户喜欢喝美式咖啡', topic_keys: ['咖啡'], status: 'active', updated_at }
    index.rebuild([first])
    assert.deepEqual(index.search('美式咖啡'), ['coffee'])
    const second = { ...first, body: '用户最近戒了咖啡，只喝水' }
    const result = index.sync([second])
    assert.equal(result.updated, 1)
    assert.deepEqual(index.search('戒了咖啡'), ['coffee'])
    assert.deepEqual(index.search('美式咖啡'), [])
  } finally {
    index.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.6.5.1（N3）：损坏 SQLite 索引自动隔离并重建', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-idx-corrupt-'))
  const indexDir = path.join(dir, 'index')
  fs.mkdirSync(indexDir, { recursive: true })
  fs.writeFileSync(path.join(indexDir, 'search.sqlite'), 'not a database')
  const logs = []
  const manager = createSearchIndexManager({
    root: dir,
    store: { listCards: () => [{ id: 'c1', body: '用户喜欢美式咖啡', topic_keys: ['咖啡'], status: 'active', updated_at: '2026-12-01T00:00:00Z' }] },
    settings: { get: () => ({ searchIndexBackend: 'sqlite' }) },
    log: (type, data) => logs.push([type, data]),
  })
  try {
    const status = manager.init()
    assert.equal(status.available, true, status.error || '')
    const files = fs.readdirSync(indexDir)
    assert.ok(files.some((name) => name.startsWith('search.sqlite.corrupt-')))
    assert.ok(logs.some(([type]) => type === 'index.quarantined'))
    assert.equal(manager.warnings().length, 0)
  } finally {
    manager.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
