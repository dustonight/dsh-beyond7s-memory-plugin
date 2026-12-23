// M1.1 核心单元测试：卡片往返、校验、store 写入/版本/重启恢复、salience、检索、注入、
// 抹除、状态契约、标准回复模板、捕获解析、话题键、隐式观察。
// 运行：在 plugin/ 目录下 `node --test test/core.test.mjs test/http.test.mjs test/commands.test.mjs`

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { MemoryStore } from '../lib/store.js'
import { SettingsStore } from '../lib/settings.js'
import { L3Store } from '../lib/l3.js'
import { L2Store, reconcileEntries, l2EntryCap, dupSimilarity, sharedInformative, ageEntries, shouldAutoRewrite } from '../lib/l2.js'
import { SelfStore } from '../lib/self.js'
import { isActiveNow, frequency, stripAssistantText, adaptParams, parseReviewOutput, hasSelfMaterial, buildDiaryPrompt, buildDreamPrompt, buildReviewPrompt } from '../lib/selfTasks.js'
import { UserDigestStore, DIGEST_SYSTEM, digestKey, buildDigestPrompt, parseDigestOutput, formatDigestCards, parseDeepReadRefs, buildDeepReadPrompt } from '../lib/userDigests.js'
import { ConflictStore } from '../lib/backlog.js'
import { Consolidator, L2_SYSTEM, MERGE_SYSTEM, repairJson, parseModelJson } from '../lib/consolidate.js'
import { planRepairs } from '../lib/tidy.js'
import { mergeUsage, sumUsage, normalizeCompletion, hasBackgroundRoute, eventMessageText, routeFromSelection, requestFallbackRoute, sessionEventArgs, safeFileId, isSubagentSession } from '../lib/util.js'
import { UsageStore, buildUsageRow, summarizeUsage } from '../lib/usage.js'
import { SessionFlags } from '../lib/sessionFlags.js'
import { autoAcceptCheck, triageCandidate, triageCandidates, beijingDay } from '../lib/triage.js'
import { classifyCandidate, filterIgnoreCandidates, classifyExplicitCandidate } from '../lib/candidateFilter.js'
import { apply } from '../index.js'
import { isWriteAllowed } from '../lib/writeGate.js'

// ---------- v0.5.0（P140/D162）：后台调用 usage 采集 ----------

test('v0.5.0（P140）：mergeUsage/sumUsage/normalizeCompletion 兼容 string 与 usage 对象', () => {
  assert.equal(normalizeCompletion('abc').text, 'abc')
  assert.equal(normalizeCompletion('abc').usage, null)
  const normalized = normalizeCompletion({
    text: 'x',
    usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 2, totalTokens: 15, junk: 'x' },
  })
  assert.equal(normalized.text, 'x')
  assert.deepEqual(normalized.usage, { inputTokens: 10, outputTokens: 5, reasoningTokens: 2, totalTokens: 15 })

  const merged = mergeUsage({ inputTokens: 1 }, { inputTokens: 2, outputTokens: 3, totalTokens: Number.NaN })
  assert.deepEqual(merged, { inputTokens: 2, outputTokens: 3 })
  assert.equal(mergeUsage(null, { junk: 1 }), null)

  const totals = sumUsage({}, { inputTokens: 10, outputTokens: 4 })
  sumUsage(totals, { inputTokens: 1, totalTokens: 20 })
  assert.deepEqual(totals, { inputTokens: 11, outputTokens: 4, totalTokens: 20 })
})
import { newCard, parseCard, serializeCard, validateCard } from '../lib/card.js'
import { deriveFreshness, scoreCard } from '../lib/salience.js'
import { rankCandidates } from '../lib/retrieve.js'
import { buildInjectionMessage, buildNoticeMessage, cardEventDate, cardSaidAt, isExpiredEvent, renderInjection, renderInjectionDetailed } from '../lib/inject.js'
import {
  isHiddenState,
  memoryState,
  noticeInstruction,
  recordNoticeText,
  renderSystemStatus,
} from '../lib/status.js'
import { classifyRememberItem, parseRememberIntent } from '../lib/capture.js'
import { extractTopicKeys, normalizeRelativeTime } from '../lib/topics.js'
import { buildObservePrompt, CandidateStore, clampMaxCandidates, createObserver, findCandidateDuplicate, parseObserveOutput, parseObserveOutputDetailed, selectObservationEntries, selectObservationLines, splitUserQuote } from '../lib/observe.js'
import { buildAuditPrompt, isEmptyAudit, parseAuditOutput, mergeAuditSuggestions, ReviewStore } from '../lib/audit.js'
import { findMergeCandidate, LOW_SIMILARITY_WARN, pickMergedBody, similarityOf } from '../lib/merge.js'

const ISO = '2026-11-05T04:00:00.000Z'
const NOW = Date.parse(ISO)

async function tempStore() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-mem-'))
  const store = new MemoryStore({ root: dir })
  await store.init()
  return { store, dir }
}

function sample(over = {}) {
  return {
    type: 'preference',
    domain: 'user',
    confidence: 'verified',
    topic_keys: ['咖啡'],
    situation: ['工作日早上'],
    sources: [{ session_id: 's1', event_seq: 1, quote: '我早上只喝冰美式', occurred_at: ISO }],
    body: '用户工作日早上只喝冰美式',
    ...over,
  }
}

test('卡片往返：序列化后能原样解析', () => {
  const card = newCard(sample())
  const parsed = parseCard(serializeCard(card))
  assert.equal(parsed.id, card.id)
  assert.deepEqual(parsed.topic_keys, card.topic_keys)
  assert.equal(parsed.body, card.body)
  assert.deepEqual(validateCard(parsed).errors, [])
})

test('校验：缺 sources 拒绝；quote 含省略号只警告', () => {
  const bad = newCard(sample({ sources: [] }))
  assert.ok(validateCard(bad).errors.length > 0)
  const warn = newCard(sample({ sources: [{ session_id: 's1', event_seq: 1, quote: '我早上…', occurred_at: ISO }] }))
  assert.deepEqual(validateCard(warn).errors, [])
  assert.ok(validateCard(warn).warnings.length > 0)
})

test('store：写入卡片、落 MD、版本历史、事件', async () => {
  const { store, dir } = await tempStore()
  const card = await store.addCard(sample())
  const md = await readFile(path.join(dir, 'cards', 'user', `${card.id}.md`), 'utf8')
  assert.ok(md.includes('用户工作日早上只喝冰美式'))

  const next = await store.updateCard(card.id, { importance_user: 4 })
  assert.equal(next.version, 2)
  const hist = await readFile(path.join(dir, '.history', card.id, 'v2.md'), 'utf8')
  assert.ok(hist.includes('importance_user: 4'))
  assert.ok(store.events.some((event) => event.type === 'card.created'))
  assert.ok(store.events.some((event) => event.type === 'card.updated' && event.operation_id))
  await rm(dir, { recursive: true, force: true })
})

test('store：启动自愈清理 tombstone 之后的残留事件', async () => {
  const { store, dir } = await tempStore()
  const card = await store.addCard(sample())
  await store.purgeCard(card.id)
  // 模拟旧版本残留：tombstone 之后又出现该 claim 的旧事件
  const eventsFile = path.join(dir, 'events.jsonl')
  const stale = { id: 'E1', type: 'card.updated', claim_id: card.id, at: new Date().toISOString() }
  await writeFile(eventsFile, JSON.stringify(stale) + '\n' + (await readFile(eventsFile, 'utf8')), 'utf8')
  const again = new MemoryStore({ root: dir })
  await again.init()
  const left = again.events.filter((event) => event.claim_id === card.id)
  assert.equal(left.length, 1)
  assert.equal(left[0].type, 'claim.purged')
  await rm(dir, { recursive: true, force: true })
})

test('store：重启后从 MD 恢复', async () => {
  const { store, dir } = await tempStore()
  const card = await store.addCard(sample())
  const again = new MemoryStore({ root: dir })
  await again.init()
  assert.equal(again.listCards({ status: 'active' }).length, 1)
  assert.equal(again.getCard(card.id).body, card.body)
  await rm(dir, { recursive: true, force: true })
})

test('store：彻底抹除压缩该 claim 事件，仅留 tombstone（其他卡审计不断）', async () => {
  const { store, dir } = await tempStore()
  const keep = await store.addCard({ ...sample(), body: '另一条要保留的记忆', topic_keys: ['keep'] })
  const card = await store.addCard(sample())
  const result = await store.purgeCard(card.id)
  assert.equal(result.purged.length, 1)
  assert.equal(result.cascade, false)
  assert.equal(store.listCards().length, 1)
  const eventsText = await readFile(path.join(dir, 'events.jsonl'), 'utf8')
  const events = eventsText
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const purged = events.filter((event) => event.claim_id === card.id)
  assert.equal(purged.length, 1)
  assert.equal(purged[0].type, 'claim.purged')
  assert.ok(events.some((event) => event.claim_id === keep.id && event.type === 'card.created'))
  const again = new MemoryStore({ root: dir })
  await again.init()
  assert.equal(again.listCards().length, 1)
  assert.deepEqual(again.statsFor(card.id), { mention_count: 0, last_mentioned_at: null, inject_count: 0 })
  await rm(dir, { recursive: true, force: true })
})

test('salience：空输入不崩，重要性越高分越高', () => {
  const low = newCard(sample({ importance_user: 1, created_at: ISO, updated_at: ISO }))
  const high = newCard(sample({ importance_user: 5, created_at: ISO, updated_at: ISO }))
  assert.ok(scoreCard(high, {}, NOW).score > scoreCard(low, {}, NOW).score)
  const empty = scoreCard(newCard({ body: 'x', sources: [] }), {}, NOW)
  assert.ok(Number.isFinite(empty.score))
  assert.ok(['current', 'dormant', 'stale'].includes(deriveFreshness(low, NOW)))
})

test('检索：关键词命中；economy 不返回；balanced 兜底默认关闭；最低分过滤', async () => {
  const { store, dir } = await tempStore()
  const a = await store.addCard(sample({ topic_keys: ['咖啡'] }))
  await store.addCard(sample({ topic_keys: ['跑步', '晨练'], body: '用户每周三次晨跑', situation: [] }))

  const hit = rankCandidates(store, '今天早上喝了咖啡', { retrievalEffort: 'balanced' })
  assert.equal(hit[0].card.id, a.id)
  assert.equal(hit[0].kind, 'hit')
  assert.deepEqual(rankCandidates(store, '咖啡', { retrievalEffort: 'economy' }), [])
  assert.equal(rankCandidates(store, '今天天气不错', { retrievalEffort: 'balanced' }).length, 0)
  const withFallback = rankCandidates(store, '今天天气不错', { retrievalEffort: 'balanced', allowFallback: true })
  assert.equal(withFallback.length, 1)
  assert.equal(withFallback[0].kind, 'fallback')
  // 最低分：把阈值抬到 1 以上，任何命中都不返回
  assert.equal(
    rankCandidates(store, '早上喝咖啡', { retrievalEffort: 'balanced', retrievalMinScore: 1.01 }).length,
    0,
  )
  await rm(dir, { recursive: true, force: true })
})

test('检索：垃圾卡（占位/半截/纯编号）不参与注入', async () => {
  const { store, dir } = await tempStore()
  await store.addCard(sample({ body: '以下信息：', topic_keys: ['咖啡'] }))
  await store.addCard(sample({ body: '的东西记录下来就可以了', topic_keys: ['咖啡'] }))
  await store.addCard(sample({ body: '1/2/3', topic_keys: ['咖啡'] }))
  const good = await store.addCard(sample({ body: '用户早上只喝冰美式', topic_keys: ['咖啡'] }))
  const picked = rankCandidates(store, '早上喝咖啡', { retrievalEffort: 'balanced' })
  assert.deepEqual(picked.map((item) => item.card.id), [good.id])
  await rm(dir, { recursive: true, force: true })
})

test('注入/通知消息：不伪装成用户消息', () => {
  const card = newCard(sample())
  const text = renderInjection([{ card, kind: 'hit' }], { injectionBudgetChars: 300 })
  assert.ok(text.includes('[[MEMORY_CONTEXT]]'))
  assert.ok(text.includes('不要复述本段'), '注入正文必须带防复述约束')
  assert.ok(text.includes('冰美式'))
  assert.equal(renderInjection([], {}), '')
  const message = buildInjectionMessage(text)
  assert.equal(message.role, 'user')
  assert.equal(message.content[0].type, 'text')
  assert.notEqual(message.source.kind, 'user')
  assert.equal(message.source.form, 'recall')

  const notice = buildNoticeMessage('请回复：记下了：用户喜欢美式咖啡')
  assert.notEqual(notice.source.kind, 'user')
  assert.equal(notice.source.form, 'notice')
  assert.ok(notice.content[0].text.includes('[[MEMORY_NOTICE]]'))
})

test('状态契约：五态映射、全关隐藏、只读/只写/silent 文案正确', () => {
  assert.equal(memoryState({}), 'full')
  assert.equal(memoryState({ enabled: false }), 'disabled')
  assert.equal(memoryState({ readEnabled: false }), 'write-only')
  assert.equal(memoryState({ writeEnabled: false }), 'read-only')
  // P19：enabled=true 但读写皆关是 silent，不是 off/总开关关闭
  assert.equal(memoryState({ readEnabled: false, writeEnabled: false }), 'silent')
  assert.equal(isHiddenState('disabled'), true)
  assert.equal(isHiddenState('silent'), true)
  assert.equal(isHiddenState('full'), false)

  // 全关完全隐藏：system 段返回空串（D89）
  assert.equal(renderSystemStatus({ total: 5 }, { enabled: false }), '')
  assert.equal(renderSystemStatus({ total: 5 }, { readEnabled: false, writeEnabled: false }), '')
  const full = renderSystemStatus({ total: 3, byDomain: { user: 2, self: 1 } }, {})
  assert.ok(full.includes('3 条'))
  assert.ok(full.includes('不要编造'))
  const readOnly = renderSystemStatus({ total: 0 }, { writeEnabled: false })
  assert.ok(readOnly.includes('写入已关闭'))
  assert.ok(!readOnly.includes('不要编造'))
  const writeOnly = renderSystemStatus({ total: 0 }, { readEnabled: false })
  assert.ok(writeOnly.includes('读取已关闭'))
})

test('标准回复模板：写成功/写关闭/总关闭/silent 四种措辞', () => {
  assert.equal(recordNoticeText('full', ['用户喜欢美式咖啡']), '记下了：你喜欢美式咖啡')
  assert.match(recordNoticeText('full', ['a', 'b']), /记下了 2 条/)
  assert.match(recordNoticeText('read-only', ['a']), /写入已关闭/)
  assert.match(recordNoticeText('disabled', ['a']), /记忆总开关已关闭/)
  // P19：silent 不能误称"总开关已关闭"
  assert.match(recordNoticeText('silent', ['a']), /读取与写入都已关闭/)
  assert.doesNotMatch(recordNoticeText('silent', ['a']), /总开关已关闭/)

  const instruction = noticeInstruction('full', ['用户喜欢美式咖啡'])
  assert.ok(instruction.includes('[[MEMORY_NOTICE]]'))
  assert.ok(instruction.includes('记下了：你喜欢美式咖啡'))
  // P95（v0.3.11）：通知不能要求"只回一句"而丢掉同一条消息里的其它任务
  assert.ok(instruction.includes('别的任务'))
  assert.ok(instruction.includes('不要只回确认'))
  assert.ok(!instruction.includes('请只回一句话'))

  const closed = noticeInstruction('read-only', ['用户喜欢美式咖啡'])
  assert.ok(closed.includes('[[MEMORY_NOTICE]]'))
  assert.ok(closed.includes('不要劝说'))
})

test('捕获解析：多行列表逐条解析；句中偏后触发可命中；边界不吞闲聊', () => {
  const multi = parseRememberIntent('记住以下信息：\n1. 用户早上只喝冰美式\n2. 用户每周三晚上打羽毛球')
  assert.ok(multi)
  assert.deepEqual(
    multi.items.map((item) => item.body),
    ['用户早上只喝冰美式', '用户每周三晚上打羽毛球'],
  )
  assert.ok(multi.quote.includes('记住以下信息'))

  // B01：前一句 + 逗号 + 祈使，应在分句开头命中
  const inline = parseRememberIntent('我昨天去看了车展，记下：用户喜欢美式咖啡')
  assert.ok(inline)
  assert.deepEqual(inline.items.map((item) => item.body), ['用户喜欢美式咖啡'])

  // B02：触发行之后遇到普通分句立即停止，不吞整段
  const bounded = parseRememberIntent('记住：用户喜欢美式咖啡。今天天气不错，下午可能下雨。')
  assert.ok(bounded)
  assert.equal(bounded.items.length, 1)
  assert.equal(bounded.items[0].body, '用户喜欢美式咖啡')

  // 内联编号列表（单行）
  const inlineList = parseRememberIntent('记住以下信息：1. 用户喜欢美式 2. 用户每天走一万步')
  assert.ok(inlineList)
  assert.deepEqual(inlineList.items.map((item) => item.body), ['用户喜欢美式', '用户每天走一万步'])

  // 非祈使/引用/占位词：不产生卡片
  assert.equal(parseRememberIntent('把我刚刚让你记住的东西记录下来就可以了'), null)
  assert.equal(parseRememberIntent('你还记得我上次说的吗'), null)
  assert.equal(parseRememberIntent('记住以下信息：'), null)
  assert.equal(parseRememberIntent('我不想让你记住这件事'), null)

  // 英文 remember
  const en = parseRememberIntent('Remember: I play badminton on Wednesday evenings.')
  assert.ok(en)
  assert.equal(en.items[0].body, 'I play badminton on Wednesday evenings.')
})

test('捕获语境守卫（P62/D121）：任务文本、技术内容、验收提示词不落卡；句中祈使仍可用', () => {
  // 1) 验收提示词/技术说明整段：0 条可落卡
  const promptText = [
    '以下是验收记录：',
    '1. 版本 v0.3.6，检查 `plugin/package.json` 与 docs/13 §二十四',
    '2. 面板地址 http://127.0.0.1:7378/dsh-memory/',
    '3. 记录到文档：A-F 全过，候选区 41 条',
  ].join('\n')
  const promptParsed = parseRememberIntent(promptText)
  assert.equal(promptParsed === null || promptParsed.items.length === 0, true)

  // 2) "记录到文档" 这类任务文本：判定 rejected，不落卡
  const task = parseRememberIntent('记录到文档：今天完成了三件事')
  assert.equal(task === null || task.items.length === 0, true)
  assert.ok(!task || task.rejected.some((item) => item.reason === 'task-write'))

  // 3) 分类器单测：技术内容 rejected，正常命题 normal
  assert.equal(classifyRememberItem('`plugin/lib/http.js` 的 listCandidates 参数').kind, 'rejected')
  assert.equal(classifyRememberItem('用户喜欢美式咖啡').kind, 'normal')

  // 4) "顺便记一下" 仍需能命中（回归 B01 的句中捕获）
  const casual = parseRememberIntent('顺便记一下我下周要去体检')
  assert.ok(casual)
  assert.equal(casual.items.length, 1)
  assert.ok(casual.items[0].body.includes('体检'))

  // 5) 引导语 + 三点列表：逐条落卡（不吞编号）
  const three = parseRememberIntent('记住以下三点：\n1. 用户喜欢美式咖啡\n2. 用户每天走一万步\n3. 用户不喜欢摩卡咖啡')
  assert.ok(three)
  assert.deepEqual(three.items.map((item) => item.body), ['用户喜欢美式咖啡', '用户每天走一万步', '用户不喜欢摩卡咖啡'])
})

test('P68（v0.3.8）：句中触发词可识别（含无标点前缀），自我陈述进候选，噪声不收', () => {
  // 1) P1 主用例：触发词前是"时我"（无标点）→ 仍要收下
  const b5 = parseRememberIntent('今天开会时我顺便记下：下周一交报告')
  assert.ok(b5, 'B5 应命中')
  assert.equal(b5.items.length, 1)
  assert.ok(b5.items[0].body.includes('交报告'))

  // 2) B01 句中回归（有标点/有前缀）
  const inline = parseRememberIntent('我今天记一下：下午三点开会')
  assert.ok(inline)
  assert.equal(inline.items.length, 1)

  // 3) 句首基线
  const head = parseRememberIntent('记下：明天买牛奶')
  assert.ok(head)
  assert.equal(head.items.length, 1)

  // 4) 非祈使：不是触发词
  assert.equal(parseRememberIntent('提醒我明天记得带伞'), null)

  // 5) P62 任务文本回归：不落卡
  const task = parseRememberIntent('记录到文档：今天完成了三件事')
  assert.equal(task === null || task.items.length === 0, true)

  // 6) 验收提示词全文：不落卡
  const promptText = [
    '校验说明：',
    '1. 版本 v0.3.8，检查 `plugin/package.json` 与 docs/25 §2',
    '2. 面板地址 http://127.0.0.1:7378/dsh-memory/',
    '3. 记录到文档：A-G 全过，候选区 43 条',
  ].join('\n')
  const promptParsed = parseRememberIntent(promptText)
  assert.equal(promptParsed === null || promptParsed.items.length === 0, true)

  // 7) B3 回归
  const casual = parseRememberIntent('顺便记一下我下周要去体检')
  assert.ok(casual)
  assert.equal(casual.items.length, 1)

  // 8) B4 引导语列表
  const three = parseRememberIntent('记住以下三点：\n1. 用户喜欢美式咖啡\n2. 用户每天走一万步\n3. 用户不喜欢摩卡咖啡')
  assert.ok(three)
  assert.equal(three.items.length, 3)

  // 9) 自我陈述型（m08602）：0 卡 + 1 条候选
  const selfTalk = parseRememberIntent('我记下了，下周一交报告')
  assert.ok(selfTalk)
  assert.equal(selfTalk.items.length, 0)
  assert.equal(selfTalk.uncertain.length, 1)
  assert.equal(selfTalk.uncertain[0].reason, 'no-imperative')

  // 10) 非祈使排除
  assert.equal(parseRememberIntent('你还记得吗？我上周说过'), null)

  // 11) 名词组合不误判（"会议记录"不是触发词）
  assert.equal(parseRememberIntent('把会议记录发给我'), null)

  // 12) P77（v0.3.9）：触发词在路径/文件名里（"验证记录.md"）不算记忆请求
  assert.equal(parseRememberIntent('初步测试完成，报告在 docs/13-M1实现与验证记录.md §二十八。'), null)

  // 13) P75（v0.3.9）：doc-pointer 型内容直接 rejected，不进候选
  const docPointer = classifyRememberItem('docs/21-无bili环境验收提示词.md §二十三（v0.3.6 改动与预期）')
  assert.equal(docPointer.kind, 'rejected')
  assert.equal(docPointer.reason, 'doc-pointer')
})

test('P94（v0.3.11）：引号/代码块里的触发词不算记忆请求（粘贴测试提示词不被误捕）', () => {
  // 1) 事故现场：任务书里的用例句子（触发词在「」内，后面还带→1 卡）
  assert.equal(parseRememberIntent('C1 「今天开会时我顺便记下：下周一交报告」→1 卡。'), null)
  // 2) 一段长提示词里的多条引号示例
  const pasted = [
    'B2 发「记一下：我下周一要交年度报告」→ 卡片应含事件日期。',
    'C3 「顺便记一下我下周要去体检」→ 1 卡。',
    'C4 「记住以下三点：A、B、C」→ 3 卡。',
  ].join('\n')
  const pastedParsed = parseRememberIntent(pasted)
  assert.equal(pastedParsed === null || pastedParsed.items.length === 0, true)
  // 3) 代码块整体视为引用
  const fence = parseRememberIntent('示例代码：\n```\n记住：明天买牛奶\n```\n不用执行。')
  assert.equal(fence === null || fence.items.length === 0, true)
  // 4) 引号外仍是正常请求：引号只是内容
  const real = parseRememberIntent('记住「我对花生过敏」')
  assert.ok(real)
  assert.equal(real.items.length, 1)
  assert.equal(real.items[0].body, '用户对花生过敏')
})

test('捕获解析：类型推断与名称', () => {
  const agreement = parseRememberIntent('记住：以后每周三晚上都去打羽毛球')
  assert.equal(agreement.items[0].type, 'agreement')
  const preference = parseRememberIntent('记下：我喜欢美式咖啡，不喜欢摩卡')
  assert.equal(preference.items[0].type, 'preference')
  const event = parseRememberIntent('记一下：我明天下午准备去车展')
  assert.equal(event.items[0].type, 'event')
  assert.ok(preference.items[0].topic_keys.length > 0)
})

test('话题键：相对时间归一化为绝对日期，过泛词被过滤', () => {
  const text = normalizeRelativeTime('今天下午准备前往车展', ISO)
  assert.ok(text.includes('2026-11-05'))
  const keys = extractTopicKeys('今天下午准备前往车展', ISO)
  assert.ok(keys.includes('车展'))
  assert.ok(!keys.includes('下午'))
  assert.ok(!keys.some((key) => /^\d{4}-\d{2}-\d{2}$/.test(key)))
})

test('隐式观察：输出解析容忍代码块；候选落盘为 hypothesized；观察器可用假模型驱动', async () => {
  const fenced = '```json\n[{"claim":"用户喜欢美式咖啡","type":"preference","topic_keys":["咖啡"],"rationale":"我早上只喝美式"}]\n```'
  const parsed = parseObserveOutput(fenced)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].claim, '用户喜欢美式咖啡')
  assert.equal(parsed[0].confidence, 'hypothesized')
  // 垃圾条数被过滤
  assert.deepEqual(parseObserveOutput('[{"claim":"x"}]'), [])
  assert.deepEqual(parseObserveOutput('没有 JSON'), [])

  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-mem-cand-'))
  const candidateStore = new CandidateStore({ root: dir })
  await candidateStore.init()
  const observer = createObserver({
    candidateStore,
    complete: async () => fenced,
  })
  const saved = await observer.observe({
    sessionId: 's1',
    lines: ['用户：我早上只喝美式咖啡。', '助手：好的。'],
    provider: 'deepseek-official',
    model: 'deepseek-flash',
  })
  assert.equal(saved.length, 1)
  assert.equal(saved[0].status, 'hypothesized')
  assert.equal(saved[0].source.session_id, 's1')
  const listed = await candidateStore.list()
  assert.equal(listed.length, 1)
  assert.ok(buildObservePrompt(['a']).includes('a'))
  assert.equal(buildObservePrompt([]), '')
  await rm(dir, { recursive: true, force: true })
})

test('隐式观察：语气与情绪字段（P33/P34），玩笑/比喻不当事实', () => {  const raw =
    '[{"claim":"用户常用夸张自嘲的方式抱怨生活","type":"fact","topic_keys":["自嘲"],"rationale":"穷得吃土了","tone":"metaphor","claim_kind":"style","emotion":{"presence":"present","valence":"negative","intensity":3,"label":"无奈"}}]'
  const parsed = parseObserveOutput(raw)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].tone, 'metaphor')
  assert.equal(parsed[0].claim_kind, 'style')
  assert.equal(parsed[0].emotion.presence, 'present')
  assert.equal(parsed[0].emotion.intensity, 3)
  // 非法值回退：tone→statement，emotion.presence→unknown（不脑补）
  const fallback = parseObserveOutput('[{"claim":"用户喜欢喝茶","tone":"weird","emotion":{"presence":"bogus"}}]')
  assert.equal(fallback[0].tone, 'statement')
  assert.equal(fallback[0].emotion.presence, 'unknown')
})

// ---- v0.3.4（P43/P44）：观察输入以用户消息为主、scope 持久性标注、空原因日志 ----

test('隐式观察（v0.3.4 P44）：观察输入以用户消息为主，长助手回复不挤掉用户原话', () => {
  const lines = []
  for (let i = 1; i <= 10; i += 1) {
    lines.push(`用户：第${i}条用户消息`)
    lines.push(`助手：${'很长的助手回复'.repeat(20)}`)
  }
  const picked = selectObservationLines(lines)
  assert.ok(picked.length <= 16, `窗口行数 ${picked.length}`)
  assert.ok(picked.some((line) => line.includes('第10条用户消息')))
  // 只保留最近 8 条用户消息：第 1、2 条被移出窗口，第 3 条起保留
  assert.ok(!picked.some((line) => line.includes('第1条用户消息')))
  assert.ok(!picked.some((line) => line.includes('第2条用户消息')))
  assert.ok(picked.some((line) => line.includes('第3条用户消息')))
  // 每条用户消息后附一条助手回复作语境
  assert.ok(picked.some((line) => line.startsWith('助手：')))
  const prompt = buildObservePrompt(lines)
  assert.ok(prompt.includes('第10条用户消息'))
  assert.ok(prompt.includes('很长的助手回复'))
})

test('隐式观察（v0.3.4 P43）：scope 与 durability_evidence 解析，非法值回退 durable', () => {
  const parsed = parseObserveOutput(
    '[{"claim":"用户一贯早起","type":"preference","scope":"durable","durability_evidence":"我一直都这样"},{"claim":"用户这局想抓烈夏","type":"event","scope":"session","durability_evidence":"这局"}]',
  )
  assert.equal(parsed[0].scope, 'durable')
  assert.equal(parsed[0].durability_evidence, '我一直都这样')
  assert.equal(parsed[1].scope, 'session')
  const fallback = parseObserveOutput('[{"claim":"用户喜欢喝茶","scope":"weird"}]')
  assert.equal(fallback[0].scope, 'durable')
  assert.equal(fallback[0].durability_evidence, '')
})

test('隐式观察（v0.3.4 P44）：日志区分 empty / invalid / filtered', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-mem-cand2-'))
  const candidateStore = new CandidateStore({ root: dir })
  await candidateStore.init()
  const logs = []
  const log = (type) => logs.push(type)
  const fake = (text) => createObserver({ candidateStore, complete: async () => text, log })
  await fake('[]').observe({ sessionId: 's1', lines: ['用户：你好'], provider: 'p', model: 'm' })
  await fake('').observe({ sessionId: 's1', lines: ['用户：你好'], provider: 'p', model: 'm' })
  await fake('抱歉，我无法判断。').observe({ sessionId: 's1', lines: ['用户：你好'], provider: 'p', model: 'm' })
  // v0.4.6（P117）：纯文字 = 模型表示没有 → empty；JSON 形状损坏才是 invalid。
  await fake('{"claim": 这不是合法 JSON').observe({ sessionId: 's1', lines: ['用户：你好'], provider: 'p', model: 'm' })
  await fake('[{"claim":"记忆卡这个功能很好","type":"fact"}]').observe({ sessionId: 's1', lines: ['用户：你好'], provider: 'p', model: 'm' })
  assert.ok(logs.includes('observe.empty'), logs.join(','))
  assert.ok(logs.includes('observe.failed'), logs.join(','))
  assert.ok(logs.includes('observe.invalid'), logs.join(','))
  assert.ok(logs.includes('observe.filtered'), logs.join(','))
  await rm(dir, { recursive: true, force: true })
})

// ---- M1.2 第一批：命题归一化 / 触发词变体 / 编号保护 / 查重合并 / 手动合并与撤销 ----

test('命题归一化（P23/P24）：body 第三人称，quote 保留原文第一人称', () => {
  const parsed = parseRememberIntent('记一下我明早去康泰体检')
  assert.ok(parsed)
  assert.equal(parsed.items[0].body, '用户明早去康泰体检')
  assert.ok(parsed.quote.includes('我明早去康泰体检'))
  const mine = parseRememberIntent('帮我记一下，我的生日是 3 月 5 日')
  assert.ok(mine)
  assert.equal(mine.items[0].body, '用户的生日是 3 月 5 日')
})

test('触发词变体（P16）：记录/记一笔/帮我记/帮我记住 都能命中', () => {
  for (const text of ['记录：用户明早体检', '记一笔：用户明早体检', '帮我记一下：用户明早体检', '帮我记住：用户明早体检']) {
    const parsed = parseRememberIntent(text)
    assert.ok(parsed, `未命中: ${text}`)
    assert.equal(parsed.items[0].body, '用户明早体检')
  }
})

test('P17：编号标记不误伤日期与版本号', () => {
  const parsed = parseRememberIntent('记一下：我11.6下午体检')
  assert.ok(parsed)
  assert.equal(parsed.items[0].body, '用户11.6下午体检')
  // 真正的内联编号列表仍然拆分
  const list = parseRememberIntent('记住：1. 用户明早体检 2. 用户下午去车展')
  assert.equal(list.items.length, 2)
})

test('话题键（P24）：时间词被切掉，抽出可检索短语而非整句', () => {
  const keys = extractTopicKeys('用户明早去康泰体检')
  assert.ok(keys.includes('康泰体检'), `actual: ${JSON.stringify(keys)}`)
  assert.ok(!keys.some((key) => key.includes('明早')), `actual: ${JSON.stringify(keys)}`)
  const shortKeys = extractTopicKeys('用户明早体检')
  assert.ok(shortKeys.includes('体检'), `actual: ${JSON.stringify(shortKeys)}`)
})

test('查重合并（P24）：同一命题的新说法并入已有卡，不新增第二张', async () => {
  const { store, dir } = await tempStore()
  const first = parseRememberIntent('帮我记一下，我明早体检')
  const card = await store.addCard({
    ...first.items[0],
    domain: 'user',
    status: 'active',
    confidence: 'verified',
    importance_user: null,
    sources: [{ session_id: 's1', event_seq: 1, quote: first.quote, occurred_at: ISO }],
  })
  const second = parseRememberIntent('记一下我明早去康泰体检')
  const candidate = findMergeCandidate(store, {
    body: second.items[0].body,
    topic_keys: second.items[0].topic_keys,
    domain: 'user',
  })
  assert.ok(candidate, '应命中查重候选')
  assert.equal(candidate.card.id, card.id)
  const revised = await store.reviseCard({
    id: candidate.card.id,
    body: pickMergedBody(candidate.card.body, second.items[0].body),
    source: { session_id: 's2', event_seq: 1, quote: second.quote, occurred_at: ISO },
    reason: 'test',
  })
  assert.equal(store.listCards().length, 1, '合并后仍只有一张卡')
  assert.equal(revised.body, '用户明早去康泰体检')
  assert.equal(revised.version, 2)
  assert.equal(revised.sources.length, 2)
  await rm(dir, { recursive: true, force: true })
})

test('手动合并（B 方案）：新建综合卡，原卡全部 merged_into 新卡；撤销后原卡恢复、综合卡归档', async () => {
  const { store, dir } = await tempStore()
  const a = await store.addCard(sample({ body: '用户喜欢喝咖啡' }))
  const b = await store.addCard(sample({ body: '用户喜欢喝咖啡（每天一杯）' }))
  const merged = await store.mergeCards({
    primaryId: a.id,
    mergedIds: [b.id],
    body: '用户喜欢喝咖啡（每天一杯）',
    by: 'manual',
    similarity: 0.9,
  })
  // B 方案：主卡是新建的综合卡（新 id），原卡不保留 active。
  assert.notEqual(merged.primary.id, a.id)
  assert.notEqual(merged.primary.id, b.id)
  assert.equal(merged.primary.body, '用户喜欢喝咖啡（每天一杯）')
  assert.equal(merged.primary.status, 'active')
  assert.equal(merged.primary.version, 1)
  for (const old of [a, b]) {
    const card = store.getCard(old.id)
    assert.equal(card.status, 'merged')
    assert.equal(card.merged_into, merged.primary.id)
  }
  assert.deepEqual(merged.merged.sort(), [a.id, b.id].sort())

  const undone = await store.undoMerge(merged.primary.id)
  assert.equal(store.getCard(merged.primary.id).status, 'archived')
  for (const old of [a, b]) {
    const card = store.getCard(old.id)
    assert.equal(card.status, 'active')
    assert.equal(card.merged_into, null)
  }
  assert.deepEqual(undone.restored.sort(), [a.id, b.id].sort())
  await rm(dir, { recursive: true, force: true })
})

test('误合并防护：无关记忆相似度低于警告阈值', () => {
  const sim = similarityOf(
    { body: '用户明早体检', topic_keys: ['体检'] },
    { body: '用户喜欢喝美式咖啡', topic_keys: ['咖啡'] },
  )
  assert.ok(sim.score < LOW_SIMILARITY_WARN, `相似度 ${sim.score} 应低于警告阈值`)
})

test('P25 相对时间句尾括注（用户拍板 2026-11-09）', () => {
  const occurredAt = '2026-11-08T12:00:00+08:00' // 周日
  const bodyOf = (text) => parseRememberIntent(text, { occurredAt }).items[0].body
  assert.equal(bodyOf('记一下：我明早体检'), '用户明早体检（事件日期 2026-11-09）')
  assert.equal(bodyOf('记一下：我今晚加班'), '用户今晚加班（事件日期 2026-11-08）')
  assert.equal(bodyOf('记一下：我后天去看展'), '用户后天去看展（事件日期 2026-11-10）')
  assert.equal(bodyOf('记一下：我下周三去体检'), '用户下周三去体检（事件日期 2026-11-11）')
  assert.equal(bodyOf('记一下：我过几天去体检'), '用户过几天去体检（说于 2026-11-08）')
  // 没有可信发言时间时不猜日期
  assert.equal(parseRememberIntent('记一下：我明早体检').items[0].body, '用户明早体检')
  // 已有完整日期不重复括注
  assert.equal(bodyOf('记一下：我 2026-11-09 去体检'), '用户 2026-11-09 去体检')
  // quote 永远保留原话
  const parsed = parseRememberIntent('记一下：我明早体检', { occurredAt })
  assert.equal(parsed.quote, '记一下：我明早体检')
})

test('P76（v0.3.9）：裸写星期按"下一个该星期几"锚定，不被上午/下午兜底成今天', () => {
  const occurredAt = '2026-11-14T12:00:00+08:00' // 周六
  const bodyOf = (text) => {
    const parsed = parseRememberIntent(`记一下：${text}`, { occurredAt })
    return (parsed.items[0] || parsed.uncertain[0]).body
  }
  assert.equal(bodyOf('周五下午开组会'), '用户周五下午开组会（事件日期 2026-11-20）')
  assert.equal(bodyOf('周日上午去图书馆'), '用户周日上午去图书馆（事件日期 2026-11-15）')
  assert.equal(bodyOf('星期天去爬山'), '用户星期天去爬山（2026-11-15）')
  // 今天正好是那一天 → 算今天
  assert.equal(bodyOf('周六交作业'), '用户周六交作业（2026-11-14）')
  // 带前缀的仍走上/下/本周规则
  assert.equal(bodyOf('下周三交报告'), '用户下周三交报告（事件日期 2026-11-18）')
  // 没有星期时行为不变（下午仍算当天）
  assert.equal(bodyOf('下午三点开会'), '用户下午三点开会（事件日期 2026-11-14）')
  // 周期性说法不做单日锚定
  assert.equal(bodyOf('每周五开组会'), '用户每周五开组会')
})

test('P39 同一事件的进展应判为相关（现算话题键 + 子串匹配）', () => {
  const a = {
    body: '用户周六已经体检过了，初步报告昨晚出来了，详细报告要再等几天（2026-11-08）',
    topic_keys: ['用户周六', '体检过', '初步报告昨晚出'],
  }
  const b = { body: '用户明早去康泰体检', topic_keys: ['康泰体检'] }
  const sim = similarityOf(a, b)
  assert.ok(sim.score >= 0.5, `相似度 ${sim.score} 应 >= 0.5`)
  assert.ok(sim.topic >= 0.6, `话题重叠 ${sim.topic} 应 >= 0.6`)
})

test('P39 extractTopicKeys 提炼核心词，不产出整句碎片', () => {
  assert.deepEqual(extractTopicKeys('用户周六已经体检过了，初步报告昨晚出来了，详细报告要再等几天'), ['体检', '初步报告'])
  const sim = similarityOf(
    { body: '用户明早去康泰体检', topic_keys: ['用户周六'] },
    { body: '用户体检过了', topic_keys: [] },
  )
  assert.ok(sim.score >= 0.5, `相似度 ${sim.score} 应 >= 0.5`)
})

test('模型自查：解析建议（含 id 校验），reviews 落盘与状态流转', async () => {
  const text = '```json\n{"merges":[{"ids":["a","b","zzz"],"proposed_proposition":"用户喜欢咖啡，也喜欢美式","coverage":"high","reason":"同一偏好"}],"suspects":[{"id":"c","reason":"过时"}]}\n```'
  const parsed = parseAuditOutput(text, ['a', 'b', 'c'])
  assert.equal(parsed.merges.length, 1)
  assert.deepEqual(parsed.merges[0].ids, ['a', 'b'])
  assert.equal(parsed.merges[0].coverage, 'high')
  assert.deepEqual(parsed.suspects.map((s) => s.id), ['c'])
  assert.deepEqual(parseAuditOutput('没有 JSON', ['a']), { merges: [], candidate_merges: [], conflicts: [], suspects: [] })
  // 候选合并与冲突解析（v0.3.4）
  const extended = parseAuditOutput('{"candidate_merges":[{"ids":["cand-1","cand-2"],"proposed_claim":"用户计划转岗后全职备考","type":"event","claim_kind":"fact","coverage":"high","reason":"同一段计划"}],"conflicts":[{"ids":["a","cand-1"],"reason":"说法不一"}]}', { cardIds: ['a'], candidateIds: ['cand-1', 'cand-2'] })
  assert.equal(extended.candidate_merges.length, 1)
  assert.equal(extended.candidate_merges[0].type, 'event')
  assert.deepEqual(extended.conflicts[0].ids, ['a', 'cand-1'])
  assert.equal(isEmptyAudit(extended), false)
  assert.equal(isEmptyAudit({ merges: [], candidate_merges: [], conflicts: [], suspects: [] }), true)
  const bad = parseAuditOutput('{"merges":[{"ids":["a"],"proposed_proposition":"x"},{"ids":["zzz","b"],"proposed_proposition":"用户喜欢茶"}]}', ['a', 'b'])
  assert.equal(bad.merges.length, 0)
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-mem-rev-'))
  const reviews = new ReviewStore({ root: dir })
  await reviews.init()
  const record = await reviews.add({ cards: [{ id: 'a', body: '用户喜欢咖啡', type: 'preference' }], suggestions: { merges: [], suspects: [] } })
  assert.equal((await reviews.get(record.id)).status, 'pending')
  await reviews.update(record.id, { status: 'applied' })
  assert.equal((await reviews.list())[0].status, 'applied')
  assert.ok(buildAuditPrompt([{ id: 'a', body: '用户喜欢咖啡', type: 'preference' }]).includes('用户喜欢咖啡'))
  await rm(dir, { recursive: true, force: true })
})

// ---- v0.4.8.8：P142 分批自查结果合并去重 ----

test('v0.4.8.8（P142）：分批自查结果按 id 集合合并去重', () => {
  const batch1 = {
    merges: [{ ids: ['a', 'b'], proposed_proposition: '用户喜欢咖啡', coverage: 'high', reason: '同一件事' }],
    candidate_merges: [{ ids: ['cand-1', 'cand-2'], proposed_claim: '用户计划转岗后全职备考', type: 'event', claim_kind: 'fact', coverage: 'high', reason: '' }],
    conflicts: [{ ids: ['a', 'cand-1'], reason: '说法不一' }],
    suspects: [{ id: 'a', reason: '过时' }],
  }
  const batch2 = {
    merges: [
      { ids: ['b', 'a'], proposed_proposition: '重复（顺序不同）', coverage: 'high', reason: '' },
      { ids: ['d', 'e'], proposed_proposition: '用户喜欢茶', coverage: 'high', reason: '' },
    ],
    candidate_merges: [{ ids: ['cand-2', 'cand-1'], proposed_claim: '重复', type: 'event', claim_kind: 'fact', coverage: 'high', reason: '' }],
    conflicts: [],
    suspects: [{ id: 'a', reason: '另一个原因' }, { id: 'd', reason: '可疑' }],
  }
  const merged = mergeAuditSuggestions([batch1, batch2])
  assert.equal(merged.merges.length, 2, '同一对卡合并只保留一次（id 顺序无关）')
  assert.equal(merged.merges[0].proposed_proposition, '用户喜欢咖啡', '先到先得，保留第一批命题')
  assert.equal(merged.candidate_merges.length, 1)
  assert.equal(merged.conflicts.length, 1)
  assert.equal(merged.suspects.length, 2, '可疑按单条 id 去重')
  assert.equal(isEmptyAudit(merged), false)
  assert.deepEqual(mergeAuditSuggestions([]), { merges: [], candidate_merges: [], conflicts: [], suspects: [] })
  assert.deepEqual(mergeAuditSuggestions([null, undefined]), { merges: [], candidate_merges: [], conflicts: [], suspects: [] })
})

test('P51：观察输出按 JSONL 逐行解析，截断只丢最后一行', () => {
  const good1 = '{"claim":"用户喜欢美式咖啡","type":"preference","topic_keys":["咖啡"]}'
  const good2 = '{"claim":"用户晚上效率高","type":"preference","topic_keys":["效率"]}'
  const truncated = '{"claim":"用户明早要体检","type":"ev'
  const text = `\`\`\`json\n${good1}\n${good2}\n${truncated}`
  const detail = parseObserveOutputDetailed(text)
  assert.equal(detail.candidates.length, 2)
  assert.equal(detail.skippedCount, 1)
  assert.ok(detail.candidates[1].claim.includes('效率'))
  // 旧数组格式兼容
  assert.equal(parseObserveOutput(`[${good1},${good2}]`).length, 2)
  // 候选上限可配：4 行 → 默认 3；显式 5 → 4
  const four = [good1, good2, '{"claim":"用户喜欢温水","type":"preference"}', '{"claim":"用户周四去车展","type":"event"}'].join('\n')
  assert.equal(parseObserveOutputDetailed(four).candidates.length, 3)
  assert.equal(parseObserveOutputDetailed(four, { maxCandidates: 5 }).candidates.length, 4)
  assert.equal(clampMaxCandidates(99), 5)
  assert.equal(clampMaxCandidates('x'), 3)
})

test('P51：空响应重试一次后成功，不记失败', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-mem-retry-'))
  const candidateStore = new CandidateStore({ root: dir })
  await candidateStore.init()
  const logs = []
  let calls = 0
  const observer = createObserver({
    candidateStore,
    log: (type) => logs.push(type),
    complete: async () => {
      calls += 1
      if (calls === 1) return ''
      return '{"claim":"用户喜欢美式咖啡","type":"preference","quote":"我只喝美式","quote_source":"model"}'
    },
  })
  const saved = await observer.observe({ sessionId: 's1', lines: ['用户：我只喝美式'], provider: 'p', model: 'm', retryDelayMs: 1 })
  assert.equal(calls, 2)
  assert.equal(saved.length, 1)
  assert.ok(logs.includes('observe.retry'), logs.join(','))
  assert.ok(!logs.includes('observe.failed'), logs.join(','))
  await rm(dir, { recursive: true, force: true })
})

test('P50：注入行带"说于"，事件过期不注入，被再次提起可带"已过期"注入', () => {
  const event = {
    id: 'c1',
    domain: 'user',
    type: 'event',
    body: '用户明早去康泰体检',
    topic_keys: ['体检'],
    sources: [{ occurred_at: '2026-11-06T04:00:00.000Z' }],
    created_at: '2026-11-06T04:00:00.000Z',
  }
  assert.equal(cardSaidAt(event), '2026-11-06')
  assert.equal(cardEventDate(event), '2026-11-06')
  assert.equal(isExpiredEvent(event, { now: Date.parse('2026-11-10T04:00:00.000Z'), expiryDays: 7 }), false)
  assert.equal(isExpiredEvent(event, { now: Date.parse('2026-11-15T04:00:00.000Z'), expiryDays: 7 }), true)
  const fresh = renderInjection([{ card: event, kind: 'related' }], {
    injectionBudgetChars: 500,
    eventExpiryDays: 7,
    now: Date.parse('2026-11-10T04:00:00.000Z'),
  })
  assert.ok(fresh.includes('用户明早去康泰体检'))
  assert.ok(fresh.includes('说于 2026-11-06'))
  assert.ok(fresh.includes('事件日期 2026-11-06'))
  // 过期：默认不注入
  const expiredRender = renderInjection([{ card: event, kind: 'related' }], {
    injectionBudgetChars: 500,
    eventExpiryDays: 7,
    now: Date.parse('2026-11-20T04:00:00.000Z'),
  })
  assert.equal(expiredRender, '')
  // 被再次提起（allowExpired）→ 注入并标注"已过期"
  const rementioned = renderInjection([{ card: event, kind: 'related', allowExpired: true }], {
    injectionBudgetChars: 500,
    eventExpiryDays: 7,
    now: Date.parse('2026-11-20T04:00:00.000Z'),
  })
  assert.ok(rementioned.includes('已过期'))
  // body 已有 P25 括注时，不重复追加"说于"
  const annotated = { ...event, body: '用户明早去康泰体检（说于 2026-11-06）' }
  const rendered = renderInjection([{ card: annotated, kind: 'related' }], { injectionBudgetChars: 500, now: Date.parse('2026-11-10T04:00:00.000Z') })
  assert.equal((rendered.match(/说于 2026-11-06/g) || []).length, 1)
})

test('P52：runAudit 先 await 候选列表（candidates.list() 是异步的）', async () => {
  const src = await readFile(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(src.includes('await candidates.list()'), 'runAudit 必须 await candidates.list()')
})

test('P53：候选区可点开详情并显示 scope 标签', async () => {
  const ui = await readFile(new URL('../assets/ui.html', import.meta.url), 'utf8')
  assert.ok(ui.includes('function renderCandidateDetail'), '缺少候选详情渲染函数')
  assert.ok(ui.includes('短期（session）') && ui.includes('长期（durable）'), '详情应显示 scope')
  assert.ok(ui.includes("querySelectorAll('.item.cand')"), '候选条目应绑定点击')
})

test('P54：显式捕获的消息正文不进观察窗口，但保留观察节奏（源头去重）', async () => {
  const src = await readFile(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(src.includes('capturedEventSeqs'), '应记录已捕获消息 seq')
  assert.ok(src.includes('record.capturedEventSeqs.add(event.seq)'), '捕获成功应标记 seq')
  assert.ok(src.includes('observe.excluded'), '排除消息应留日志')
  const capIdx = src.indexOf('// P54/D115：先走显式捕获')
  const bufIdx = src.indexOf('// 观察缓冲：未被显式捕获的消息才进入')
  assert.ok(capIdx > 0 && bufIdx > capIdx, '捕获块必须在观察缓冲之前执行')
  // 窗口里没有用户原话时不调模型（省 token）
  assert.ok(src.includes('observe.skipped'), '无用户原话应跳过观察')
  assert.ok(src.includes("entry.text.startsWith('用户：')"), '应检查窗口内是否有用户原话')
})

test('P54：findCandidateDuplicate 区分一致 / 相关 / 无关', () => {
  const cards = [{ id: '01CARD', status: 'active', body: '用户喜欢喝咖啡，偏好美式', topic_keys: ['咖啡', '美式'] }]
  const exact = findCandidateDuplicate({ candidate: { claim: '用户喜欢喝咖啡，偏好美式' }, cards })
  assert.equal(exact && exact.id, '01CARD', '一致候选应命中已有卡')
  assert.ok(exact.score >= 0.85, '一致候选分数应 ≥ 0.85')
  assert.equal(exact.kind, 'card')

  const near = findCandidateDuplicate({ candidate: { claim: '用户喜欢摩卡咖啡' }, cards })
  assert.ok(near && near.score >= 0.5 && near.score < 0.85, '相关候选应落在 0.5–0.85 提示区')

  const none = findCandidateDuplicate({ candidate: { claim: '用户明天去上海' }, cards })
  assert.equal(none, null, '无关候选不应命中')

  const byCandidate = findCandidateDuplicate({
    candidate: { claim: '用户喜欢喝咖啡，偏好美式' },
    candidates: [{ id: 'cand-1', status: 'hypothesized', claim: '用户喜欢喝咖啡，偏好美式' }],
  })
  assert.equal(byCandidate && byCandidate.id, 'cand-1', '也应与已有候选比对')

  const rejected = findCandidateDuplicate({
    candidate: { claim: '用户喜欢喝咖啡，偏好美式' },
    candidates: [{ id: 'cand-2', status: 'rejected', claim: '用户喜欢喝咖啡，偏好美式' }],
  })
  assert.equal(rejected, null, '已忽略的候选不参与查重')
})

test('P54：观察器落盘前一致候选丢弃（candidate.duplicate），部分相关标 related_to', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mem-p54-'))
  try {
    const candidateStore = new CandidateStore({ root: dir })
    await candidateStore.init()
    const card = { id: '01CARD', status: 'active', body: '用户喜欢喝咖啡，偏好美式', topic_keys: ['咖啡', '美式'] }
    const events = []
    const cardStore = {
      listCards: () => [card],
      recordEvent: async (claimId, type, data) => events.push({ claimId, type, data }),
    }
    const logs = []
    const duplicate = createObserver({
      candidateStore,
      cardStore,
      complete: async () => '{"claim":"用户喜欢喝咖啡，偏好美式","type":"preference"}',
      log: (event) => logs.push(event),
    })
    const saved1 = await duplicate.observe({ sessionId: 's1', lines: ['用户：我喜欢喝咖啡，偏好美式'], provider: 'p', model: 'm' })
    assert.equal(saved1.length, 0, '一致候选不应落盘')
    assert.ok(logs.includes('observe.deduped'), logs.join(','))
    assert.ok(events.some((item) => item.type === 'candidate.duplicate'), JSON.stringify(events))

    const related = createObserver({
      candidateStore,
      cardStore,
      complete: async () => '{"claim":"用户喜欢摩卡咖啡","type":"preference"}',
      log: () => {},
    })
    const saved2 = await related.observe({ sessionId: 's1', lines: ['用户：我喜欢摩卡咖啡'], provider: 'p', model: 'm' })
    assert.equal(saved2.length, 1, '相关候选应落盘')
    assert.equal(saved2[0].related_to, '01CARD', '相关候选应标 related_to')
    assert.ok(events.some((item) => item.type === 'candidate.related_to'), JSON.stringify(events))

    const listed = await candidateStore.list()
    assert.equal(listed.length, 1, '只应保存相关的候选')
    assert.equal(listed[0].related_to, '01CARD')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---- v0.3.10 Batch 1/2 回归 ----

test('P80：事件类落卡写入"事件日期"，注入按事件日期判过期（不再按记录日）', () => {
  const occurredAt = '2026-11-08T20:00:00+08:00'
  const parsed = parseRememberIntent('记一下：我明早体检', { occurredAt })
  assert.equal(parsed.items[0].body, '用户明早体检（事件日期 2026-11-09）')
  const card = {
    id: 'E1',
    type: 'event',
    domain: 'user',
    body: parsed.items[0].body,
    sources: [{ occurred_at: occurredAt }],
    created_at: occurredAt,
  }
  assert.equal(cardEventDate(card), '2026-11-09')
  // 记录日 11-08、事件日 11-09：到 11-16 23:59 才满 7 天，11-17 起过期
  assert.equal(isExpiredEvent(card, { now: Date.parse('2026-11-16T12:00:00+08:00'), expiryDays: 7 }), false)
  assert.equal(isExpiredEvent(card, { now: Date.parse('2026-11-17T12:00:00+08:00'), expiryDays: 7 }), true)
  // 旧卡兼容：只有普通日期括注的事件卡按事件日期读
  assert.equal(cardEventDate({ type: 'event', body: '用户明早体检（2026-11-09）' }), '2026-11-09')
})

test('P83：观察输入按游标与已捕获 seq 裁剪，不重复观察旧消息', () => {
  const lines = [
    { seq: 1, text: '用户：我喜欢美式咖啡' },
    { seq: 2, text: '用户：今天好累' },
    { seq: 3, text: '用户：记下：我周三体检' },
    { seq: 4, text: '用户：晚上想早点睡' },
  ]
  assert.deepEqual(
    selectObservationLines(lines, { minSeq: 2, skipSeqs: new Set([3]) }),
    ['用户：晚上想早点睡'],
    '游标 2 之后的 3 已被捕获跳过，只剩 4',
  )
  // 无游标（旧调用）行为不变
  assert.equal(selectObservationLines(lines).length, 4)
  // 助手语境仍保留在对应用户消息后面
  const withAssistant = [
    { seq: 10, text: '用户：这支笔怎么样' },
    { seq: null, text: '助手：握感如何？' },
    { seq: 11, text: '用户：握感不错' },
  ]
  assert.deepEqual(selectObservationLines(withAssistant, { maxUserMessages: 1 }), ['用户：握感不错'])
})

test('P88：设置校验——"false"不再转 true，非法数字/枚举被跳过', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-set-'))
  try {
    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({
        enabled: 'false',
        injectionBudgetChars: 'abc',
        retrievalEffort: 'turbo',
        observeMaxInputChars: -3,
        maxInjectionItems: 2.5,
        purgeMergedPolicy: 'block',
      }),
      'utf8',
    )
    const store = new SettingsStore({ root: dir })
    await store.load()
    const state = store.get()
    // P98（v0.3.12）：布尔只认真 JSON 布尔；字符串 'false' 被拒绝、保留默认值 true。
    assert.equal(state.enabled, true, '字符串 "false" 不再被当作布尔')
    assert.ok(store.skipped.includes('enabled'), '字符串布尔应记入 skipped')
    assert.equal(state.injectionBudgetChars, 500, '非法数字回退默认值')
    assert.equal(state.retrievalEffort, 'balanced', '非法枚举回退默认值')
    assert.equal(state.observeMaxInputChars, 2000, '负数回退默认值')
    assert.equal(state.maxInjectionItems, 4, '非整数回退默认值')
    assert.equal(state.purgeMergedPolicy, 'block')
    assert.ok(store.skipped.includes('injectionBudgetChars'))
    const result = await store.update({ retrievalEffort: 'economy', maxInjectionItems: '5' })
    assert.equal(result.settings.retrievalEffort, 'economy')
    // P100（v0.3.13）：数字键只认真 JSON number，数字字符串 '5' 被拒绝、保留 4。
    assert.equal(result.settings.maxInjectionItems, 4)
    assert.ok(result.skipped.includes('maxInjectionItems'))
    // v0.4.8.6（P139）：后台思考开关默认关，只认真布尔。
    assert.equal(store.get().auditThinking, false, '整理记忆默认不思考')
    const thinkingOn = await store.update({ auditThinking: true })
    assert.equal(thinkingOn.settings.auditThinking, true, '布尔 true 被接受')
    const thinkingBad = await store.update({ auditThinking: 'false' })
    assert.equal(thinkingBad.settings.auditThinking, true, '字符串 false 不应改变开关')
    assert.ok(thinkingBad.skipped.includes('auditThinking'))
    // v0.4.8.7（P141）：整理记忆输出额度可调；默认 5000，范围 1000-30000，越界/非整数/字符串一律拒绝。
    assert.equal(store.get().auditMaxTokens, 5000, '整理记忆额度默认 5000')
    const tokensOk = await store.update({ auditMaxTokens: 9000 })
    assert.equal(tokensOk.settings.auditMaxTokens, 9000, '整数额度被接受')
    const tokensLow = await store.update({ auditMaxTokens: 500 })
    assert.equal(tokensLow.settings.auditMaxTokens, 9000, '越界额度不应改变设置')
    assert.ok(tokensLow.skipped.includes('auditMaxTokens'))
    const tokensStr = await store.update({ auditMaxTokens: '9000' })
    assert.equal(tokensStr.settings.auditMaxTokens, 9000, '字符串额度不应被接受')
    assert.ok(tokensStr.skipped.includes('auditMaxTokens'))
    const tokensFrac = await store.update({ auditMaxTokens: 6000.5 })
    assert.ok(tokensFrac.skipped.includes('auditMaxTokens'))
    // v0.4.8.8（P143）：单批超时可调；默认 45，范围 10-300，越界/字符串/小数一律拒绝。
    assert.equal(store.get().auditTimeoutSeconds, 45, '整理记忆单批超时默认 45 秒')
    const timeoutOk = await store.update({ auditTimeoutSeconds: 120 })
    assert.equal(timeoutOk.settings.auditTimeoutSeconds, 120, '合法超时被接受')
    const timeoutLow = await store.update({ auditTimeoutSeconds: 5 })
    assert.equal(timeoutLow.settings.auditTimeoutSeconds, 120, '超时低于 10 秒应被拒绝')
    assert.ok(timeoutLow.skipped.includes('auditTimeoutSeconds'))
    const timeoutHigh = await store.update({ auditTimeoutSeconds: 301 })
    assert.ok(timeoutHigh.skipped.includes('auditTimeoutSeconds'))
    const timeoutStr = await store.update({ auditTimeoutSeconds: '120' })
    assert.ok(timeoutStr.skipped.includes('auditTimeoutSeconds'))
    const timeoutFrac = await store.update({ auditTimeoutSeconds: 120.5 })
    assert.ok(timeoutFrac.skipped.includes('auditTimeoutSeconds'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('P86：残留写标记可被识别并确定性恢复（补事件 + 归档标记）', async () => {
  const { store, dir } = await tempStore()
  const card = await store.addCard(sample())
  // 模拟崩溃现场：标记还在，但事件日志没有该 opId 的 created 事件
  await writeFile(
    path.join(dir, 'ops', 'op-crash-1.json'),
    JSON.stringify({
      opId: 'op-crash-1',
      kind: 'card.created',
      payload: { id: card.id, type: card.type, domain: card.domain },
      at: new Date().toISOString(),
      pid: 999999,
    }),
    'utf8',
  )
  const store2 = new MemoryStore({ root: dir })
  await store2.init()
  assert.equal(store2.pendingOps.length, 1)
  const [info] = store2.inspectPendingOps()
  assert.equal(info.action, 'append-created')
  const result = await store2.applyRecovery()
  assert.equal(result.applied.length, 1)
  assert.equal(result.pending, 0)
  assert.ok(
    store2.events.some(
      (event) => event.type === 'card.created' && event.operation_id === 'op-crash-1' && event.data && event.data.recovered,
    ),
  )
  assert.equal((await readdir(path.join(dir, 'ops'))).length, 0, '标记应移入 ops-resolved')
})

test('P84：抹除综合卡按 cascade 级联删除原卡，非 cascade 只删综合卡', async () => {
  const { store, dir } = await tempStore()
  try {
    const a = await store.addCard({ ...sample(), body: '用户喜欢美式咖啡', topic_keys: ['咖啡'] })
    const b = await store.addCard({ ...sample(), body: '用户喜欢卡布奇诺', topic_keys: ['咖啡'] })
    const merged = await store.mergeCards({ primaryId: a.id, mergedIds: [b.id], body: '用户喜欢美式咖啡与卡布奇诺' })
    const plain = await store.purgeCard(merged.primary.id)
    assert.equal(plain.purged.length, 1)
    assert.equal(store.listCards().length, 2, '非级联只删综合卡，原卡保留')
    assert.ok(store.listCards().every((card) => card.status === 'merged'))

    const c = await store.addCard({ ...sample(), body: '用户喜欢拿铁', topic_keys: ['咖啡'] })
    const d = await store.addCard({ ...sample(), body: '用户喜欢摩卡', topic_keys: ['咖啡'] })
    const merged2 = await store.mergeCards({ primaryId: c.id, mergedIds: [d.id], body: '用户喜欢拿铁与摩卡' })
    const cascade = await store.purgeCard(merged2.primary.id, { cascade: true })
    assert.equal(cascade.cascade, true)
    assert.equal(cascade.purged.length, 3, '级联应删除综合卡 + 两张原卡')
    assert.equal(store.listCards().length, 2, '只剩上一组合并的原卡')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('P99（v0.3.12）：引导语列表支持顿号/分号分隔，普通顿号不误拆', () => {
  const occurredAt = '2026-11-14T12:00:00+08:00'

  // 引导语明确"以下三点" → 顿号按条拆开。
  const lead = parseRememberIntent('记住以下三点：我喜欢美式咖啡、我周末常去图书馆、我养了一只猫', { occurredAt })
  assert.ok(lead)
  const leadBodies = [...lead.items, ...lead.uncertain].map((item) => item.body)
  assert.equal(leadBodies.length, 3, '引导语列表应拆成 3 条')
  assert.ok(leadBodies.some((body) => body.includes('美式咖啡')))
  assert.ok(leadBodies.some((body) => body.includes('图书馆')))
  assert.ok(leadBodies.some((body) => body.includes('猫')))

  // 没有"以下三点"这类引导语、后半段也没有人称 → 不误拆（并列成分留在同一句）。
  const plain = parseRememberIntent('记住：我喜欢美式、拿铁和卡布奇诺', { occurredAt })
  assert.ok(plain)
  const plainBodies = [...plain.items, ...plain.uncertain].map((item) => item.body)
  assert.equal(plainBodies.length, 1, '普通顿号并列不应被拆成多条')
  assert.ok(plainBodies[0].includes('拿铁'))

  // 已知边界（记入 14 P99）：分号列表在 splitClauses 阶段已按句切开，目前只保留触发行那一条；
  // 需要"分号列表"时用编号列表或换行，或等 L2 整理时合并。
})

test('P101：事件日期未知不重复标注（v0.3.13 验收 T2）', () => {
  const card = newCard({
    type: 'event',
    domain: 'user',
    status: 'active',
    confidence: 'verified',
    body: '用户最近开始用钢笔写字（事件日期 未知）',
    sources: [{ session_id: 'session-test', event_seq: 1, quote: '开始用钢笔', occurred_at: ISO }],
    created_at: ISO,
    updated_at: ISO,
  })
  const rendered = renderInjectionDetailed([{ card, kind: 'matched' }], { injectionBudgetChars: 500, eventExpiryDays: 7 })
  assert.ok(rendered.text.includes('事件日期 未知'), '正文里的未知标注应保留')
  assert.equal((rendered.text.match(/事件日期未知/g) || []).length, 0, '不应重复追加"事件日期未知"')
  assert.ok(!/（事件日期 未知）（事件日期未知）/.test(rendered.text))
})

test('P103：v0.4.0 卡片 schema 增量兼容——老卡补默认字段、dormant 校验、关键词上限', async () => {
  const ISO = '2026-11-15T00:00:00.000Z'
  // 1) 老格式卡（没有 v0.4.0 新字段）能正常解析并补默认值。
  const base = newCard({
    id: '01M70D3HRGHGX9QS74M2434XQP',
    type: 'fact',
    domain: 'user',
    status: 'active',
    confidence: 'verified',
    body: '用户喜欢喝美式咖啡',
    sources: [{ session_id: 'session-test', event_seq: 1, quote: '我喜欢美式咖啡', occurred_at: ISO }],
    created_at: ISO,
    updated_at: ISO,
  })
  const old = { ...base }
  delete old.importance_status
  delete old.starred
  delete old.dormant_at
  delete old.keywords
  delete old.keywords_source
  const text = serializeCard(old)
  assert.ok(!text.includes('importance_status'), '老格式序列化不应包含新字段')
  const parsed = parseCard(text)
  assert.equal(parsed.importance_status, 'candidate')
  assert.equal(parsed.starred, false)
  assert.equal(parsed.dormant_at, null)
  assert.deepEqual(parsed.keywords, [])
  assert.equal(parsed.keywords_source, 'rules')
  assert.deepEqual(validateCard(parsed).errors, [], '老卡补默认值后应通过校验')

  // 2) dormant 状态必须有 dormant_at；有 dormant_at 则通过。
  const sleeping = { ...parsed, status: 'dormant' }
  const missingAt = validateCard(sleeping)
  assert.ok(missingAt.errors.some((e) => e.includes('dormant 状态必须有 dormant_at')))
  assert.deepEqual(validateCard({ ...sleeping, dormant_at: ISO }).errors, [])

  // 3) importance_status 非法、关键词上限、low 置信度。
  assert.ok(validateCard({ ...parsed, importance_status: 'whatever' }).errors.some((e) => e.includes('importance_status 非法')))
  const manyKeys = validateCard({ ...parsed, keywords: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] })
  assert.deepEqual(manyKeys.errors, [])
  assert.ok(manyKeys.warnings.some((w) => w.includes('keywords 超过 8 条')))
  assert.deepEqual(validateCard({ ...parsed, confidence: 'low' }).errors, [])

  // 4) 新设置键：默认值、枚举、时间与严格类型。
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-settings-v040-'))
  try {
    const settings = new SettingsStore({ root })
    await settings.load()
    const defaults = settings.get()
    assert.equal(defaults.memoryAutonomy, 'balanced')
    assert.equal(defaults.organizeWindowStart, '03:00')
    assert.equal(defaults.mergePairsPerCall, 10)
    const rejected = await settings.update({
      memoryAutonomy: 'yolo',
      organizeWindowStart: '25:99',
      mergeBatchSize: '5',
      stateWindowDays: 3.5,
    })
    assert.deepEqual(rejected.skipped.sort(), ['memoryAutonomy', 'mergeBatchSize', 'organizeWindowStart', 'stateWindowDays'].sort())
    assert.equal(rejected.settings.memoryAutonomy, 'balanced')
    const accepted = await settings.update({ organizeWindowStart: '04:30', mergeBatchSize: 12 })
    assert.deepEqual(accepted.skipped, [])
    assert.equal(accepted.settings.organizeWindowStart, '04:30')
    assert.equal(accepted.settings.mergeBatchSize, 12)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('P104：L3 暂存——追加幂等、按游标取未巩固线索、水位只进不退、条数上限', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-l3-'))
  try {
    const l3 = new L3Store({ root })
    await l3.init()
    const sessionId = 'session-l3-test'
    assert.ok(await l3.append(sessionId, { seq: 3, kind: 'user', text: '我平时喝美式咖啡' }))
    assert.ok(await l3.append(sessionId, { seq: 5, kind: 'user', text: '今天有点累' }))
    // 同一 seq + 同 kind 幂等，不重复写。
    await l3.append(sessionId, { seq: 5, kind: 'user', text: '今天有点累' })
    const record = await l3.read(sessionId)
    assert.equal(record.clues.length, 2)
    assert.deepEqual(l3.pendingClues(record).map((c) => c.seq), [3, 5])

    // 水位只进不退：回写更小的水位不影响。
    await l3.markConsolidated(sessionId, 5)
    await l3.markConsolidated(sessionId, 2)
    const after = await l3.read(sessionId)
    assert.equal(after.lastConsolidatedSeq, 5)
    assert.deepEqual(l3.pendingClues(after), [])

    // 条数上限 200（超出丢最早的）。
    for (let seq = 100; seq < 310; seq += 1) {
      await l3.append(sessionId, { seq, kind: 'user', text: `线索 ${seq}` })
    }
    const capped = await l3.read(sessionId)
    assert.equal(capped.clues.length, 200)
    assert.equal(capped.clues[0].seq, 110)

    // 单条删除与过期清理。
    await l3.removeClue(sessionId, 0)
    const removed = await l3.read(sessionId)
    assert.equal(removed.clues.length, 199)
    await l3.markConsolidated(sessionId, 9999)
    const pruned = await l3.prune({ maxAgeDays: 0, sessions: [removed] })
    assert.equal(pruned.removed, 1)
    assert.equal(await l3.read(sessionId), null)

    // 非法 sessionId 不写盘。
    assert.equal(await l3.append('../escape', { seq: 1, kind: 'user', text: 'x' }), null)
    await assert.rejects(() => l3.read('../escape'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('P105：L2 六份画像——读写往返、版本归档与回退、注入选段、条目去重', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-l2-'))
  try {
    const l2 = new L2Store({ root })
    await l2.init()
    // 空文件默认版本 1。
    const empty = await l2.read('profile-outward')
    assert.equal(empty.version, 1)
    assert.deepEqual(empty.entries, [])

    // 写入 → 版本 +1，条目带置信/证据/时间。
    const first = await l2.write('profile-outward', [
      { text: '用户平时喜欢喝美式咖啡', confidence: 'hypothesized', evidence: ['01M6PE6NXEJVK9TAFA4P992PAX'], updated_at: '2026-11-15T00:00:00.000Z' },
      { text: '用户对工作地点不挑剔', confidence: 'inferred', evidence: ['01M60S4J7ZM3SVNHTGS0K5JG8K'] },
    ], { overview: '用户是一个在饮食与工作选择上有稳定偏好、但不愿被细节消耗精力的人。' })
    assert.equal(first.version, 2)
    const readBack = await l2.read('profile-outward')
    assert.equal(readBack.entries.length, 2)
    assert.equal(readBack.entries[0].text, '用户平时喜欢喝美式咖啡')
    assert.deepEqual(readBack.entries[0].evidence, ['01M6PE6NXEJVK9TAFA4P992PAX'])
    // v0.4.4：overview 随文件落盘、可读回；不传 overview 写入时保留旧概览。
    assert.match(readBack.overview, /稳定偏好/)
    await l2.write('profile-outward', [{ text: '用户喜欢咖啡', confidence: 'inferred', evidence: ['x'] }])
    assert.match((await l2.read('profile-outward')).overview, /稳定偏好/)

    // 上面那次覆盖写已归档 v2、当前 v3；可回退。
    assert.equal((await l2.read('profile-outward')).version, 3)
    const versions = await l2.versions('profile-outward')
    assert.ok(versions.includes(2), `历史版本应包含 v2，实际 ${versions}`)
    const reverted = await l2.revert('profile-outward', 2)
    assert.equal(reverted.version, 4)
    assert.equal(reverted.entries.length, 2)
    assert.equal(reverted.reason, 'revert to v2')
    assert.match(reverted.overview, /稳定偏好/, '回退到带概览的版本时应恢复该概览')

    // 注入选段：按相关度排序、受预算限制；sensitive 关闭时不选里画像。
    await l2.write('profile-inward', [
      { text: '用户最近压力较大，提到过睡眠不好', confidence: 'hypothesized', evidence: ['L0:session-x#12'] },
    ])
    const picked = await l2.selectSections({ query: '我最近总睡不着，压力大', budgetChars: 120, sensitiveRecallEnabled: true })
    assert.ok(picked.text.includes('里画像') || picked.text.includes('表画像'))
    assert.ok(picked.text.length <= 120)
    const noSensitive = await l2.selectSections({ query: '我最近总睡不着，压力大', budgetChars: 300, sensitiveRecallEnabled: false })
    assert.ok(!noSensitive.text.includes('里画像'))

    // 条目去重：近似文本更新旧条目而不是新增。
    await l2.upsertEntries('work', [{ text: '用户在准备职业资格考试', confidence: 'hypothesized', evidence: ['a'] }])
    await l2.upsertEntries('work', [{ text: '用户在准备职业资格考试（省级考试）', confidence: 'inferred', evidence: ['b'] }])
    const work = await l2.read('work')
    assert.equal(work.entries.length, 1)
    assert.deepEqual(work.entries[0].evidence.sort(), ['a', 'b'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.4.0：Consolidator 端到端——L2 归纳、冲突建案、合并建议、水位推进、run 记录', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-consolidate-'))
  try {
    const store = new MemoryStore({ root })
    const settings = new SettingsStore({ root })
    const l3 = new L3Store({ root })
    const l2 = new L2Store({ root })
    const conflicts = new ConflictStore({ root })
    await store.init()
    await settings.load()
    await l3.init()
    await l2.init()
    await conflicts.init()
    await settings.update({ organizeAutoEnabled: true, memoryAutonomy: 'balanced' })
    const cardA = await store.addCard({
      type: 'fact', domain: 'user', status: 'active', confidence: 'verified',
      importance_user: null, situation: [], topic_keys: ['咖啡'],
      sources: [{ session_id: 's1', event_seq: 1, quote: '我平时喜欢美式咖啡', occurred_at: ISO }],
      body: '用户喜欢美式咖啡',
    })
    const cardB = await store.addCard({
      type: 'preference', domain: 'user', status: 'active', confidence: 'verified',
      importance_user: null, situation: [], topic_keys: ['咖啡'],
      sources: [{ session_id: 's2', event_seq: 2, quote: '我也喜欢卡布奇诺', occurred_at: ISO }],
      body: '用户喜欢喝美式咖啡',
    })
    await l3.append('session-consolidate', { seq: 7, kind: 'user', text: '我平时喜欢喝美式咖啡，也爱卡布奇诺' })
    let calls = 0
    // v0.5.0（P140/D162）：假 complete 返回 { text, usage }，验证用量采集与预算记账。
    const usage = { inputTokens: 100, outputTokens: 40, reasoningTokens: 10, totalTokens: 140 }
    const respond = (value) => ({ text: JSON.stringify(value), usage })
    const complete = async ({ system, prompt }) => {
      calls += 1
      if (system === L2_SYSTEM) {
        // v0.4.7（P118a）：L2 分两次调用——先概览/l1/冲突，再六份画像条目。
        if (/只输出 overviews \/ l1/.test(prompt)) {
          return respond({
            overviews: { outward: '用户在咖啡上有稳定的口味偏好，也愿意尝试不同做法。' },
            l1: [],
            conflicts: [{ subject: '咖啡偏好表述', cards: [cardA.id, cardB.id], reason: '两条记忆表述不一致' }],
          })
        }
        return respond({
          outward: [{ text: '用户偏好美式咖啡与卡布奇诺', confidence: 'hypothesized', evidence: [cardA.id, cardB.id] }],
          inward: [{ text: '用户最近有点累，可能压力较大', confidence: 'hypothesized', evidence: ['L0:session-consolidate#7'] }],
          self: [], relation: [], work: [], state: [],
        })
      }
      if (system === MERGE_SYSTEM) {
        return respond([{ a: cardA.id, b: cardB.id, decision: 'merge', reason: '同一件事的不同说法' }])
      }
      return respond([])
    }
    const consolidator = new Consolidator({
      store, settings, l3, l2, conflictStore: conflicts,
      complete, debug: () => {}, reviewStore: null,
      getRoute: () => ({ provider: 'test', model: 'test-model' }),
    })
    const result = await consolidator.run({ trigger: 'manual' })
    assert.equal(result.ok, true, `整理应成功：${result.record && result.record.abortReason}`)
    assert.equal(result.record.actions[0].action, 'l2.updated')
    // v0.4.8.1（T3）：生命周期统计即使全 0 也要进 run.actions，便于验证"没有可退场条目"是正常状态而不是漏跑。
    const lifecycleAction = result.record.actions.find((action) => action.action === 'l2.lifecycle' && action.part === 'entries')
    assert.ok(lifecycleAction, 'entries 分片应记录 l2.lifecycle（即使全 0）')
    assert.equal(lifecycleAction.expired, 0)
    assert.equal(lifecycleAction.deduped, 0)
    assert.equal(lifecycleAction.trimmed, 0)
    assert.equal(lifecycleAction.stagnant, 0)
    assert.equal(typeof lifecycleAction.cap, 'number')
    assert.equal(typeof lifecycleAction.before, 'number')
    assert.equal(typeof lifecycleAction.after, 'number')

    const outward = await l2.read('profile-outward')
    assert.equal(outward.entries.length, 1)
    assert.match(outward.entries[0].text, /美式咖啡/)
    // v0.4.4：overview 与条目一起落盘，并记进 run.actions。
    assert.match(outward.overview, /咖啡上有稳定的口味偏好/)
    assert.equal(result.record.actions[0].overviews, 1)
    const inward = await l2.read('profile-inward')
    assert.equal(inward.entries.length, 1)

    const openCases = await conflicts.list({ status: 'open' })
    assert.equal(openCases.length, 1)
    assert.equal(openCases[0].cards.length, 2)

    // 水位推进到 7，线索不再待整理。
    const session = await l3.read('session-consolidate')
    assert.equal(session.lastConsolidatedSeq, 7)
    assert.deepEqual(l3.pendingClues(session), [])

    // run 记录可读可列。
    const runs = await consolidator.listRuns()
    assert.equal(runs.length, 1)
    assert.equal(runs[0].runId, result.runId)

    // balanced 档下语义合并只出建议、不自动应用：两张原卡都还在。
    const activeCards = store.listCards().filter((card) => card.status === 'active')
    assert.equal(activeCards.length, 2)
    assert.ok(calls >= 2, `应至少调用模型 2 次，实际 ${calls}`)
    // v0.5.0（P140/D162）：usage 按调用次数累加，预算记账优先用真实 token。
    assert.ok(result.record.model.usage && result.record.model.usage.totalTokens > 0, '应记录 model.usage')
    assert.equal(result.record.model.usage.totalTokens, calls * 140)
    assert.equal(result.record.model.usage.reasoningTokens, calls * 10)
    assert.equal(result.record.model.tokens, calls * 140)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.4.0 检查修复：tidy 同一张卡的 body 只产生一次修正（trim/person/event-date 不互相覆盖）', () => {
  const card = {
    id: '01M70D3HRGHGX9QS74M2434XQP',
    status: 'active',
    type: 'fact',
    domain: 'user',
    body: '  我平时喜欢喝咖啡  ',
    topic_keys: ['咖啡', '咖啡'],
  }
  const { changes } = planRepairs([card])
  const bodyChanges = changes.filter((change) => change.field === 'body')
  assert.equal(bodyChanges.length, 1)
  assert.equal(bodyChanges[0].rule, 'person-normalize')
  assert.equal(bodyChanges[0].to, '用户平时喜欢喝咖啡')

  const eventCard = {
    id: '01M70D3HRGHGX9QS74M2434XQZ',
    status: 'active',
    type: 'event',
    domain: 'user',
    body: '用户下周一交报告（2026-11-20）',
    topic_keys: [],
  }
  const eventChanges = planRepairs([eventCard]).changes.filter((change) => change.field === 'body')
  assert.equal(eventChanges.length, 1)
  assert.match(eventChanges[0].to, /（事件日期 2026-11-20）/)
})

test('v0.4.0 检查修复：updateCard 改 domain 时清掉旧目录文件（不留下同 id 的影子副本）', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-domain-move-'))
  try {
    const store = new MemoryStore({ root })
    await store.init()
    const card = await store.addCard({
      type: 'fact', domain: 'user', status: 'active', confidence: 'verified',
      importance_user: null, situation: [], topic_keys: ['称呼'],
      sources: [{ session_id: 's1', event_seq: 1, quote: '叫我老大', occurred_at: ISO }],
      body: '用户希望被称呼为「老大」',
    })
    const userDir = path.join(root, 'cards', 'user')
    const relationDir = path.join(root, 'cards', 'relation')
    assert.ok((await readdir(userDir)).includes(`${card.id}.md`))
    await store.updateCard(card.id, { type: 'relation', domain: 'relation' })
    assert.equal((await readdir(userDir)).includes(`${card.id}.md`), false, '旧目录不应残留')
    assert.ok((await readdir(relationDir)).includes(`${card.id}.md`), '新目录应有卡')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.4.0 检查修复：Consolidator 进程内并发守卫 + L2 里画像零相关不注入 + L3 坏文件名跳过', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-guard-'))
  try {
    const store = new MemoryStore({ root })
    const settings = new SettingsStore({ root })
    const l3 = new L3Store({ root })
    const l2 = new L2Store({ root })
    const conflicts = new ConflictStore({ root })
    await store.init()
    await settings.load()
    await l3.init()
    await l2.init()
    await conflicts.init()

    // 1) 并发守卫：running=true 时直接返回 busy。
    const consolidator = new Consolidator({ store, settings, l3, l2, conflictStore: conflicts, complete: async () => '{}', debug: () => {} })
    consolidator.running = true
    const busy = await consolidator.run({ trigger: 'manual' })
    assert.equal(busy.ok, false)
    assert.equal(busy.busy, true)
    consolidator.running = false

    // 2) 里画像零相关不注入；有相关词时注入。
    await l2.write('profile-inward', [{ text: '用户最近压力较大，可能睡眠不足', confidence: 'hypothesized', evidence: [] }])
    const unrelated = await l2.selectSections({ query: '今天天气不错', budgetChars: 300, sensitiveRecallEnabled: true })
    assert.equal(unrelated.text, '')
    const related = await l2.selectSections({ query: '你最近压力大吗，睡眠怎么样', budgetChars: 300, sensitiveRecallEnabled: true })
    assert.match(related.text, /压力较大/)

    // 3) L3 目录里的坏文件名不应让 listSessions 抛错。
    await writeFile(path.join(root, 'staging', 'l3', 'bad name!.json'), '{}', 'utf8')
    const sessions = await l3.listSessions()
    assert.ok(Array.isArray(sessions))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.4.0 修复：模型路由缺失/空响应会明确失败，而不是静默“无事发生”', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-route-'))
  try {
    const store = new MemoryStore({ root })
    const settings = new SettingsStore({ root })
    const l3 = new L3Store({ root })
    const l2 = new L2Store({ root })
    const conflicts = new ConflictStore({ root })
    await store.init()
    await settings.load()
    await l3.init()
    await l2.init()
    await conflicts.init()
    await store.addCard({
      type: 'fact', domain: 'user', status: 'active', confidence: 'verified',
      importance_user: null, situation: [], topic_keys: ['咖啡'],
      sources: [{ session_id: 's1', event_seq: 1, quote: '喜欢美式', occurred_at: ISO }],
      body: '用户喜欢美式咖啡',
    })
    await l3.append('session-route', { seq: 5, kind: 'user', text: '我最近在准备考试', at: ISO })

    // 没有 getRoute 且没有显式 route：应中止并给出可读原因。
    const noRoute = new Consolidator({
      store, settings, l3, l2, conflictStore: conflicts,
      complete: async () => '{}', debug: () => {},
    })
    const r1 = await noRoute.run({ trigger: 'manual' })
    assert.equal(r1.ok, false)
    assert.match(String(r1.record.abortReason), /路由未就绪/)
    // 失败时不得推进 L3 水位，否则线索会被吞掉、永远不再重试。
    const sessionAfter = await l3.read('session-route')
    assert.equal(sessionAfter.lastConsolidatedSeq, 0)
    assert.ok(!r1.record.steps.some((step) => step.name === 'watermark'))

    // 有路由但模型返回空文本：同样中止并给出原因，不能落成 parse_failed 静默成功。
    const empty = new Consolidator({
      store, settings, l3, l2, conflictStore: conflicts,
      complete: async () => '', debug: () => {},
      getRoute: () => ({ provider: 'test', model: 'test-model' }),
    })
    const r2 = await empty.run({ trigger: 'manual' })
    assert.equal(r2.ok, false)
    assert.match(String(r2.record.abortReason), /没有返回内容/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.4.5（P108）：L3 退出机制——巩固后裁剪已处理线索、过期会话清理', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-l3-exit-'))
  try {
    const l3 = new L3Store({ root })
    await l3.init()
    for (let i = 1; i <= 10; i += 1) {
      await l3.append('session-trim', { seq: i, kind: 'user', text: `线索 ${i}`, at: ISO })
    }
    await l3.markConsolidated('session-trim', 8)
    let result = await l3.trimConsolidated('session-trim', { retain: 3 })
    assert.equal(result.removed, 5)
    let record = await l3.read('session-trim')
    assert.deepEqual(record.clues.map((clue) => clue.seq), [6, 7, 8, 9, 10])
    result = await l3.trimConsolidated('session-trim', { retain: 0 })
    assert.equal(result.removed, 3)
    record = await l3.read('session-trim')
    // 未整理线索（seq > 水位）永远不能被裁掉。
    assert.deepEqual(record.clues.map((clue) => clue.seq), [9, 10])
    assert.equal(l3.pendingClues(record).length, 2)

    // 过期会话整体清理：直接写一份 90 天前的旧记录。
    const oldAt = new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString()
    await writeFile(
      l3.fileOf('session-old'),
      JSON.stringify({ sessionId: 'session-old', created_at: oldAt, updated_at: oldAt, lastConsolidatedSeq: 0, clues: [{ seq: 1, kind: 'user', text: '旧线索', at: oldAt }] }, null, 2),
    )
    const pruned = await l3.prune({ maxAgeDays: 60 })
    assert.equal(pruned.removed, 1)
    assert.equal(await l3.read('session-old'), null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.4.5（P109）：巩固时把 L3 线索沉淀进 L1——只收有 L0 指针的、与已有卡去重、随后裁剪 L3', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-l3-l1-'))
  try {
    const store = new MemoryStore({ root })
    const settings = new SettingsStore({ root })
    const l3 = new L3Store({ root })
    const l2 = new L2Store({ root })
    const conflicts = new ConflictStore({ root })
    await store.init()
    await settings.load()
    await l3.init()
    await l2.init()
    await conflicts.init()
    await settings.update({ organizeAutoEnabled: true, memoryAutonomy: 'balanced' })

    // 已有卡：l1 里若提出同一件事，应走"已存在"而不是再造一张。
    await store.addCard({
      type: 'fact', domain: 'user', status: 'active', confidence: 'verified',
      importance_user: null, situation: [], topic_keys: ['饮水'],
      sources: [{ session_id: 's0', event_seq: 1, quote: '我每天喝冰水', occurred_at: ISO }],
      body: '用户每天喝冰水',
    })
    for (let i = 1; i <= 7; i += 1) {
      await l3.append('session-l1', { seq: i, kind: 'user', text: `今天的第 ${i} 条线索`, at: ISO })
    }
    const complete = async ({ system }) => {
      if (system === L2_SYSTEM) {
        return JSON.stringify({
          overviews: {}, outward: [], inward: [], self: [], relation: [], work: [], state: [], conflicts: [],
          l1: [
            { text: '用户下周三去参加运动会当志愿者', type: 'event', topic_keys: ['运动会'], evidence: ['L0:session-l1#7'] },
            { text: '用户每天喝冰水', type: 'fact', topic_keys: ['饮水'], evidence: ['L0:session-l1#3'] },
            { text: '用户喜欢跳伞', type: 'fact', topic_keys: ['跳伞'], evidence: ['L0:missing#1'] },
          ],
        })
      }
      return '[]'
    }
    const consolidator = new Consolidator({
      store, settings, l3, l2, conflictStore: conflicts,
      complete, debug: () => {}, getRoute: () => ({ provider: 'test', model: 'test-model' }),
    })
    const result = await consolidator.run({ trigger: 'manual' })
    assert.equal(result.ok, true)
    const l1Action = result.record.actions.find((action) => action.action === 'l1.updated')
    assert.ok(l1Action, '应记录 l1.updated')
    assert.equal(l1Action.created, 1)
    assert.equal(l1Action.linked, 1)
    assert.equal(l1Action.skipped, 1)

    const created = store.listCards().find((card) => card.body.includes('运动会当志愿者'))
    assert.ok(created, '应新建一张 L1 卡')
    assert.equal(created.confidence, 'hypothesized')
    assert.equal(created.origin, 'ai_observed')
    assert.equal(created.importance_user, null)
    assert.equal(created.sources.length, 1)
    assert.equal(created.sources[0].session_id, 'session-l1')
    assert.equal(created.sources[0].event_seq, 7)
    assert.match(created.sources[0].quote, /第 7 条线索/)
    // 同义条目只链接、不重复造卡。
    const waterCards = store.listCards().filter((card) => card.body === '用户每天喝冰水')
    assert.equal(waterCards.length, 1)

    // 水位推进 + 裁剪：7 条已处理，保留 5 条，删掉 2 条。
    const session = await l3.read('session-l1')
    assert.equal(session.lastConsolidatedSeq, 7)
    assert.equal(session.clues.length, 5)
    assert.ok(result.record.steps.some((step) => step.name === 'l3-trim' && step.removed === 2))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------- v0.4.6（P110/P113/P117） ----------

test('v0.4.7（P118b）：repairJson 能修复常见畸形，修不好的不硬吞', () => {
  const quoted = repairJson('{"text":"用户说"你好"然后走了","n":1}')
  assert.ok(quoted, '字符串内部未转义的双引号应能修复')
  assert.match(quoted.value.text, /你好/)
  assert.ok(quoted.fixes.includes('escaped-inner-quote'))

  const newline = repairJson('{"text":"第一行\n第二行"}')
  assert.ok(newline, '字符串内的字面换行应能修复')
  assert.match(newline.value.text, /第一行/)
  assert.ok(newline.fixes.includes('escaped-newline'))

  const trailing = repairJson('{"a":1,"b":[1,2,],}')
  assert.ok(trailing, '尾逗号应能修复')
  assert.deepEqual(trailing.value, { a: 1, b: [1, 2] })

  const truncated = repairJson('[{"a":1},{"b":2},')
  assert.ok(truncated, '被截断的数组应能补齐括号')
  assert.equal(Array.isArray(truncated.value), true)

  assert.equal(repairJson('这不是 JSON'), null)
  assert.equal(repairJson('{"a": ,}'), null)

  const fenced = parseModelJson('```json\n{"ok":true}\n```')
  assert.equal(fenced.value.ok, true)
  assert.equal(fenced.direct, true)
})

test('v0.4.7（P118a）：L2 分片生成——概览与条目两次调用，条目失败时降量重试', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-p118-retry-'))
  try {
    const store = new MemoryStore({ root })
    const settings = new SettingsStore({ root })
    const l3 = new L3Store({ root })
    const l2 = new L2Store({ root })
    await store.init()
    await settings.load()
    await l3.init()
    await l2.init()
    await store.addCard({
      type: 'fact', domain: 'user', status: 'active', confidence: 'verified',
      importance_user: null, situation: [], topic_keys: ['咖啡'],
      sources: [{ session_id: 'session-p118', event_seq: 1, quote: '我还是爱喝美式', occurred_at: new Date().toISOString() }],
      body: '用户喜欢美式咖啡',
    })
    await l3.append('session-p118', { seq: 1, kind: 'user', text: '我还是爱喝美式', at: new Date().toISOString() })

    const calls = []
    let count = 0
    const complete = async (args) => {
      calls.push({ system: args.system, prompt: args.prompt, maxTokens: args.maxTokens })
      count += 1
      if (args.system !== L2_SYSTEM) return '[]'
      if (/只输出 overviews \/ l1/.test(args.prompt)) {
        return JSON.stringify({ overviews: { outward: '用户稳定偏好美式咖啡' }, l1: [], conflicts: [] })
      }
      if (count === 2) return '{"outward":[{"text":' // 无法修复的截断
      return JSON.stringify({
        outward: [{ text: '用户稳定偏好美式咖啡', evidence: [], confidence: 'hypothesized' }],
        inward: [], self: [], relation: [], work: [], state: [],
      })
    }
    const consolidator = new Consolidator({
      store, settings, l3, l2,
      complete, debug: () => {}, getRoute: () => ({ provider: 'test', model: 'test-model' }),
    })
    const result = await consolidator.run({ trigger: 'manual' })
    assert.equal(result.ok, true)
    assert.equal(calls.length, 3, '两次分片 + 一次条目重试')
    // v0.4.8.5（D148）：后台调用默认预算提高——概览 5000、条目 6000，空响应重试也给 6000。
    assert.deepEqual(calls.map((call) => call.maxTokens), [5000, 6000, 6000])
    assert.match(calls[2].prompt, /每份最多 3 条/)
    const updated = result.record.actions.filter((action) => action.action === 'l2.updated')
    assert.equal(updated.length, 2)
    const outward = await l2.read('profile-outward')
    assert.equal(outward.entries.length, 1)
    assert.match(outward.entries[0].text, /稳定偏好美式咖啡/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.4.7（P118c）：空响应带诊断；一片失败另一片成功记 l2.partial，但 v0.5.11 起不推进水位', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-p118-empty-'))
  try {
    const store = new MemoryStore({ root })
    const settings = new SettingsStore({ root })
    const l3 = new L3Store({ root })
    const l2 = new L2Store({ root })
    await store.init()
    await settings.load()
    await l3.init()
    await l2.init()
    await store.addCard({
      type: 'fact', domain: 'user', status: 'active', confidence: 'verified',
      importance_user: null, situation: [], topic_keys: ['备考'],
      sources: [{ session_id: 'session-p118e', event_seq: 1, quote: '我在备考', occurred_at: new Date().toISOString() }],
      body: '用户在备考',
    })
    await l3.append('session-p118e', { seq: 2, kind: 'user', text: '我在备考', at: new Date().toISOString() })

    const complete = async (args) => {
      if (args.system !== L2_SYSTEM) return '[]'
      if (/只输出 overviews \/ l1/.test(args.prompt)) {
        const err = Object.assign(new Error('模型没有返回内容（chunks reasoning-delta:1，推理内容 120 字符）'), {
          empty: true,
          stats: { chunks: 1, types: { 'reasoning-delta': 1 }, reasoningChars: 120 },
        })
        throw err
      }
      return JSON.stringify({
        outward: [{ text: '用户近期在备考', evidence: [], confidence: 'hypothesized' }],
        inward: [], self: [], relation: [], work: [], state: [],
      })
    }
    const consolidator = new Consolidator({
      store, settings, l3, l2,
      complete, debug: () => {}, getRoute: () => ({ provider: 'test', model: 'test-model' }),
    })
    const result = await consolidator.run({ trigger: 'manual' })
    assert.equal(result.ok, true, '条目分片成功就不算整体失败')
    const emptyAction = result.record.actions.find((action) => action.action === 'l2.empty')
    assert.ok(emptyAction, '空响应应记录 l2.empty')
    assert.equal(emptyAction.stats.reasoningChars, 120)
    const partial = result.record.actions.find((action) => action.action === 'l2.partial')
    assert.ok(partial, '应记录 l2.partial')
    assert.equal(partial.overviews, false)
    assert.equal(partial.entries, true)
    assert.equal(partial.watermarkHeld, true)
    const outward = await l2.read('profile-outward')
    assert.equal(outward.entries.length, 1)
    const session = await l3.read('session-p118e')
    assert.equal(session.lastConsolidatedSeq, 0, '分片不齐时必须保留线索，不推进水位')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.4.7（P119）：work/state 写入前过滤过期证据（一次性已结束事件不当现状）', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-p119-'))
  try {
    const store = new MemoryStore({ root })
    const settings = new SettingsStore({ root })
    const l3 = new L3Store({ root })
    const l2 = new L2Store({ root })
    await store.init()
    await settings.load()
    await l3.init()
    await l2.init()
    const expired = await store.addCard({
      type: 'event', domain: 'user', status: 'active', confidence: 'verified',
      importance_user: null, situation: [], topic_keys: ['运动会'],
      sources: [{ session_id: 'session-p119', event_seq: 1, quote: '运动会我当志愿者', occurred_at: '2026-01-05T10:00:00+08:00' }],
      body: '用户在运动会当志愿者（事件日期 2026-01-05）',
    })
    await store.addCard({
      type: 'fact', domain: 'user', status: 'active', confidence: 'verified',
      importance_user: null, situation: [], topic_keys: ['备考'],
      sources: [{ session_id: 'session-p119', event_seq: 2, quote: '我在备考', occurred_at: new Date().toISOString() }],
      body: '用户在备考',
    })
    await l3.append('session-p119', { seq: 3, kind: 'user', text: '我还在备考', at: new Date().toISOString() })

    const complete = async (args) => {
      if (args.system !== L2_SYSTEM) return '[]'
      if (/只输出 overviews \/ l1/.test(args.prompt)) {
        return JSON.stringify({ overviews: { work: '用户目前的重心在长期目标上。' }, l1: [], conflicts: [] })
      }
      return JSON.stringify({
        outward: [], inward: [], self: [], relation: [],
        work: [
          { text: '用户在运动会做志愿者', evidence: [expired.id], confidence: 'hypothesized' },
          { text: '用户在持续备考', evidence: [], confidence: 'hypothesized' },
        ],
        state: [
          { text: '用户明天体检', evidence: [expired.id], confidence: 'hypothesized' },
          { text: '用户最近在忙体检', evidence: [expired.id], confidence: 'hypothesized' },
        ],
      })
    }
    const consolidator = new Consolidator({
      store, settings, l3, l2,
      complete, debug: () => {}, getRoute: () => ({ provider: 'test', model: 'test-model' }),
    })
    const result = await consolidator.run({ trigger: 'manual' })
    assert.equal(result.ok, true)
    const filtered = result.record.actions.find((action) => action.action === 'l2.filtered')
    assert.ok(filtered, '应记录过滤条数')
    assert.equal(filtered.count, 2)
    const work = await l2.read('work')
    assert.deepEqual(work.entries.map((entry) => entry.text), ['用户在持续备考'])
    const state = await l2.read('state')
    assert.deepEqual(state.entries.map((entry) => entry.text), ['用户最近在忙体检'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.4.6（P113）：证据里事件日期已过期要标注；L2 提示词含 work/state 分类定义', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-p113-'))
  try {
    const consolidator = new Consolidator({
      store: { root }, settings: {}, l3: {}, l2: {},
      complete: async () => '', debug: () => {},
    })
    const evidence = consolidator.buildEvidence(
      [
        { id: 'c-old', body: '用户明早体检（事件日期 2020-01-01）', type: 'event', domain: 'user', status: 'active', updated_at: '2020-01-01T00:00:00Z' },
        { id: 'c-new', body: '用户下周三交报告（事件日期 2099-01-01）', type: 'event', domain: 'user', status: 'active', updated_at: '2024-01-01T00:00:00Z' },
      ],
      [],
      {},
    )
    assert.match(evidence, /\[事件日期 2020-01-01，已过期\]/)
    assert.match(evidence, /\[事件日期 2099-01-01\]/)
    assert.doesNotMatch(evidence, /2099-01-01，已过期/)
    assert.match(L2_SYSTEM, /work 是「DSH项目」，只放用户在 \*\*DSH 各工作区里推进的项目\*\*/)
    assert.match(L2_SYSTEM, /state 放\*\*近期\*\*/)
    assert.match(L2_SYSTEM, /已过期/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.4.6（P117）：观察器纯文字输出算"模型表示没有"，不再记 invalid', () => {
  const prose = parseObserveOutputDetailed('（无输出）')
  assert.equal(prose.format, 'text')
  assert.equal(prose.candidates.length, 0)
  const prose2 = parseObserveOutputDetailed('本批内容都是插件系统的测试与讨论，没有值得记住的用户信息。')
  assert.equal(prose2.format, 'text')
  // JSON 路径不受影响。
  assert.equal(parseObserveOutputDetailed('{"claim":"用户喜欢美式咖啡","type":"preference"}').format, 'jsonl')
  assert.equal(parseObserveOutputDetailed('[{"claim":"用户喜欢美式咖啡","type":"preference"}]').format, 'array')
  assert.equal(parseObserveOutputDetailed('').format, 'empty')
  // 带花括号但坏掉的 JSON 仍算格式损坏。
  assert.equal(parseObserveOutputDetailed('{not json}').format, 'jsonl')
})

test('v0.4.8（P121）：L2 条目生命周期——过期事件退场 / 近重复压缩 / 自适应上限', async () => {
  const now = Date.parse('2026-11-15T12:00:00+08:00')
  const cards = [
    { id: 'card-active', type: 'preference', status: 'active', body: '用户喜欢美式咖啡' },
    { id: 'card-expired', type: 'event', status: 'active', body: '用户参加运动会（事件日期 2026-11-01）' },
    { id: 'card-future', type: 'event', status: 'active', body: '用户下周三交报告（事件日期 2026-12-01）' },
  ]
  // ① 过期事件退场：证据卡全部过期才删；部分过期 / 不可解析证据保留。
  const entries = [
    { text: '用户被安排为运动会项目志愿者', confidence: 'inferred', evidence: ['card-expired'] },
    { text: '用户下周三要交报告', confidence: 'verified', evidence: ['card-future'] },
    { text: '用户喜欢美式咖啡', confidence: 'verified', evidence: ['card-active'] },
    { text: '用户没有证据来源的旧条目', confidence: 'hypothesized', evidence: [] },
    { text: '用户混合证据条目', confidence: 'inferred', evidence: ['card-active', 'card-expired'] },
  ]
  const r = reconcileEntries('work', entries, { cards, now, expireDays: 7 })
  assert.equal(r.removed.expired, 1)
  assert.equal(r.entries.length, 4)
  assert.ok(!r.entries.some((e) => e.text.includes('志愿者')))

  // ② 近重复压缩：双向包含度 ≥ L2_NEAR_DUP 合并为一条（保留信息量更大者并合并证据）。
  const dup = reconcileEntries('profile-outward', [
    { text: '用户喜欢美式咖啡', confidence: 'verified', evidence: ['card-active'], updated_at: '2026-11-14T00:00:00Z' },
    { text: '用户喜欢美式咖啡和卡布奇诺', confidence: 'verified', evidence: ['card-future'], updated_at: '2026-11-15T00:00:00Z' },
    { text: '用户最近有点累', confidence: 'hypothesized', evidence: ['card-active'] },
    { text: '用户最近有点疲惫', confidence: 'hypothesized', evidence: ['card-future'] },
  ], { cards, now })
  assert.equal(dup.removed.deduped, 2)
  assert.equal(dup.entries.length, 2)
  const coffee = dup.entries.find((e) => e.text.includes('卡布奇诺'))
  assert.ok(coffee.evidence.includes('card-active') && coffee.evidence.includes('card-future'))

  // ③ 自适应上限：卡越多上限越高；超限按 置信度→证据数→更新时间 保留。
  assert.equal(l2EntryCap(0), 8)
  assert.equal(l2EntryCap(60), 11)
  assert.equal(l2EntryCap(120), 16)
  assert.equal(l2EntryCap(500), 24)
  const words = ['咖啡', '跑步', '阅读', '旅行', '摄影', '音乐', '登山', '游泳', '绘画', '书法', '烹饪', '园艺', '围棋', '电影', '话剧', '播客', '桌游', '骑行', '滑雪', '潜水']
  const many = words.map((w, i) => ({
    text: w + '相关偏好' + i,
    confidence: i === 0 ? 'hypothesized' : 'verified',
    evidence: ['card-active'],
    updated_at: '2026-11-1' + (i % 9) + 'T00:00:00Z',
  }))
  const capped = reconcileEntries('profile-outward', many, { cards, now, cap: 5 })
  assert.equal(capped.entries.length, 5)
  // 部分条目会被近重复压缩吃掉，先压缩再裁剪——裁剪数 = 压缩后条数 - 上限。
  assert.equal(capped.removed.trimmed, 20 - capped.removed.deduped - 5)
  assert.ok(!capped.entries.some((e) => e.confidence === 'hypothesized'))

  // ④ write 集成：upsert 时传入 cards，旧过期条目在写入前退场。
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-l2-'))
  try {
    const l2 = new L2Store({ root: dir })
    await l2.init()
    await l2.write('work', [{ text: '用户被安排为运动会项目志愿者', confidence: 'inferred', evidence: ['card-expired'] }])
    const saved = await l2.upsertEntries('work', [{ text: '用户正推进记忆系统 v0.4.8', confidence: 'hypothesized', evidence: ['card-active'] }], { cards, expireDays: 7 })
    assert.equal(saved.removed.expired, 1)
    const after = await l2.read('work')
    assert.ok(!after.entries.some((e) => e.text.includes('志愿者')))
    assert.ok(after.entries.some((e) => e.text.includes('v0.4.8')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('v0.4.8.1（T1/T2）：长措辞近重复合并 + 无新证据停滞守卫', async () => {
  const now = Date.parse('2026-11-15T12:00:00+08:00')
  const cards = [{ id: 'card-coffee', type: 'preference', status: 'active', body: '用户喜欢美式咖啡' }]

  // T1：四条饮品/饮食的长措辞改写，原始 bigram 只有 0.44 → 去框架词后应压成 1 条。
  const longWording = reconcileEntries('profile-outward', [
    { text: '饮食偏好稳定：常喝美式与卡布奇诺，不喜摩卡', confidence: 'verified', evidence: ['card-coffee'] },
    { text: '饮品口味并非固定，美式与卡布奇诺是常点，摩卡不喜欢', confidence: 'inferred', evidence: ['card-coffee'] },
    { text: '饮品偏好已经比较固定，主要喝美式与卡布奇诺，不喜欢摩卡', confidence: 'verified', evidence: ['card-coffee'] },
    { text: '饮品口味长期稳定在美式与卡布奇诺，明确不喜欢摩卡', confidence: 'verified', evidence: ['card-coffee'] },
  ], { cards, now })
  assert.equal(longWording.removed.deduped, 3)
  assert.equal(longWording.entries.length, 1)

  // 极性相反不合并（喜欢 vs 讨厌），避免把相反态度压成一条。
  assert.equal(dupSimilarity('用户喜欢美式咖啡', '用户讨厌美式咖啡').score, 0)

  // T2：证据没有新增、条目却变多 → 压回上一版数量。
  const previous = [
    { text: '用户喜欢美式咖啡', confidence: 'verified', evidence: ['card-coffee'] },
    { text: '用户常点卡布奇诺', confidence: 'inferred', evidence: ['card-coffee'] },
    { text: '用户不喜欢摩卡', confidence: 'verified', evidence: ['card-coffee'] },
  ]
  const growth = reconcileEntries('profile-outward', [
    ...previous,
    { text: '用户饮品口味偏奶咖', confidence: 'inferred', evidence: ['card-coffee'] },
    { text: '用户会把美式当作日常提神选择', confidence: 'inferred', evidence: ['card-coffee'] },
  ], { cards, now, previousEntries: previous })
  assert.equal(growth.entries.length, 3)
  assert.ok(growth.removed.stagnant > 0)
  assert.equal(growth.before, 3)
  assert.equal(growth.after, 3)

  // 有新增证据时允许增长。
  const fresh = reconcileEntries('profile-outward', [
    ...previous,
    { text: '用户新办了咖啡店会员卡', confidence: 'inferred', evidence: ['card-new'] },
  ], {
    cards: [...cards, { id: 'card-new', type: 'fact', status: 'active', body: '用户办了咖啡店会员卡' }],
    now,
    previousEntries: previous,
  })
  assert.equal(fresh.entries.length, 4)
})

test('v0.4.8.2（P132）：信息词共享度——报告原句能合并、喜欢↔讨厌仍拦截', () => {
  const now = Date.parse('2026-11-16T12:00:00+08:00')
  const cards = [{ id: 'card-coffee', type: 'preference', status: 'active', body: '用户喜欢美式咖啡' }]
  const e1 = '用户不喜摩卡，拒绝烫的饮品；美式与卡布奇诺也会喝，偶尔想换口味'
  const e2 = '饮品口味长期稳定在美式与卡布奇诺、不碰摩卡'
  const e3 = '饮食偏好稳定：常喝美式与卡布奇诺，不喜摩卡'
  // 信息词共享度应达到阈值的组合，字面 bigram 未必达标。
  assert.ok(sharedInformative(e1, e2) >= 5, 'e1/e2 shared=' + sharedInformative(e1, e2))
  assert.ok(sharedInformative(e2, e3) >= 5, 'e2/e3 shared=' + sharedInformative(e2, e3))
  const result = reconcileEntries('profile-outward', [
    { text: e1, confidence: 'verified', evidence: ['card-coffee'] },
    { text: e2, confidence: 'inferred', evidence: ['card-coffee'] },
    { text: e3, confidence: 'verified', evidence: ['card-coffee'] },
  ], { cards, now })
  assert.ok(result.removed.deduped >= 2, 'deduped=' + result.removed.deduped)
  assert.equal(result.entries.length, 1)

  // 明确相反的态度仍不能合并（共享信息词足够多时）。
  const oppose = reconcileEntries('profile-outward', [
    { text: '用户喜欢美式咖啡', confidence: 'verified', evidence: ['card-coffee'] },
    { text: '用户讨厌美式咖啡', confidence: 'verified', evidence: ['card-coffee'] },
  ], { cards, now })
  assert.equal(oppose.entries.length, 2)
  assert.equal(dupSimilarity('用户喜欢美式咖啡', '用户讨厌美式咖啡').score, 0)
})

test('v0.4.8.2（P133）：停滞守卫按 run 级 allowGrowth 判断', () => {
  const now = Date.parse('2026-11-16T12:00:00+08:00')
  const cards = [{ id: 'card-a', type: 'fact', status: 'active', body: 'x' }]
  const previous = [
    { text: '用户喜欢美式咖啡', confidence: 'verified', evidence: ['card-a'] },
    { text: '用户常点卡布奇诺', confidence: 'inferred', evidence: ['card-a'] },
    { text: '用户不喜欢摩卡', confidence: 'verified', evidence: ['card-a'] },
  ]
  const currentFull = [
    ...previous,
    { text: '用户饮品口味偏奶咖', confidence: 'inferred', evidence: ['card-a'] },
    { text: '用户会把美式当作日常提神选择', confidence: 'inferred', evidence: ['card-a'] },
  ]
  // 无新证据（allowGrowth=false）→ 即使引用了"旧证据"也不允许增长。
  const blocked = reconcileEntries('profile-outward', currentFull, { cards, now, previousEntries: previous, allowGrowth: false })
  assert.equal(blocked.entries.length, 3)
  assert.equal(blocked.removed.stagnant, 2)
  // 有新证据（allowGrowth=true）→ 允许增长。
  const allowed = reconcileEntries('profile-outward', currentFull, { cards, now, previousEntries: previous, allowGrowth: true })
  assert.equal(allowed.entries.length, 5)
  assert.equal(allowed.removed.stagnant, 0)
  // 旧调用兼容（allowGrowth=undefined）：没有新证据 id 时仍压回。
  const legacy = reconcileEntries('profile-outward', currentFull, { cards, now, previousEntries: previous })
  assert.equal(legacy.entries.length, 3)
})

test('v0.4.8.10（P147）：冲突案件入库去重与合并', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-conflict-dedupe-'))
  try {
    const conflicts = new ConflictStore({ root })
    await conflicts.init()
    const card = (id, body, type = 'fact') => ({ id, body, type, status: 'active' })

    const first = await conflicts.add({
      subject: '饮品偏好',
      cards: [card('c1', '用户喜欢美式咖啡'), card('c2', '用户最近想换个喝的东西')],
      source: 'l2',
      reason: '一边说固定美式、一边说想换口味',
    })
    assert.equal(first.status, 'open')
    assert.equal(first.merged_count, 0)

    // 1) 卡片集合完全相同 → 复用已有案件，不再新建。
    const same = await conflicts.add({
      subject: '饮品偏好',
      cards: [card('c1', '用户喜欢美式咖啡'), card('c2', '用户最近想换个喝的东西')],
      source: 'merge-judge',
      reason: '重复发现',
    })
    assert.equal(same.id, first.id)
    assert.equal(same.merged, true)
    assert.equal(same.merged_count, 1)
    assert.equal((await conflicts.list({ limit: 10 })).length, 1)

    // 2) 部分重叠（c2 共享）→ 并入已有案件，卡片取并集。
    const partial = await conflicts.add({
      subject: '想换饮品',
      cards: [card('c2', '用户最近想换个喝的东西'), card('c3', '用户周末想喝点别的')],
      source: 'l2',
    })
    assert.equal(partial.id, first.id)
    assert.equal(partial.merged_count, 2)
    assert.equal(partial.cards.length, 3)
    assert.ok(partial.merges.length >= 2)
    assert.ok(partial.last_seen_at)
    assert.equal((await conflicts.list({ limit: 10 })).length, 1)

    // 3) 无重叠卡片 → 新建独立案件。
    const other = await conflicts.add({
      subject: '工作时间',
      cards: [card('c9', '用户周一要上班'), card('c10', '用户周一休息')],
      source: 'l2',
    })
    assert.notEqual(other.id, first.id)
    assert.equal((await conflicts.list({ limit: 10 })).length, 2)

    // 4) 已裁决的同卡案件不再新建（避免"处理过的又冒出来"）。
    await conflicts.decide(first.id, { choice: 'keep-both' })
    const afterDecide = await conflicts.add({
      subject: '饮品偏好',
      cards: [card('c1', '用户喜欢美式咖啡'), card('c2', '用户最近想换个喝的东西')],
      source: 'merge-judge',
    })
    assert.equal(afterDecide.id, first.id)
    assert.equal(afterDecide.status, 'decided')
    assert.equal((await conflicts.list({ limit: 10 })).length, 2)

    // 5) 卡片无交集但标题相同 → 当前策略仍新建（P149 模型语义合并留待后续）。
    const sameTopic = await conflicts.add({
      subject: '饮品偏好',
      cards: [card('c7', '用户喜欢拿铁'), card('c8', '用户不喜欢拿铁')],
      source: 'l2',
    })
    assert.notEqual(sameTopic.id, first.id)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.4.8.12（P152）：CandidateStore.update 条件写（expectStatus）', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-mem-cand-cas-'))
  try {
    const store = new CandidateStore({ root: dir })
    await store.init()
    const cand = await store.add({
      sessionId: 's1',
      candidate: {
        claim: '用户最近想换一种喝的东西',
        type: 'preference',
        claim_kind: 'preference',
        topic_keys: ['饮品'],
        rationale: '「最近想换个口味」',
      },
    })
    // 状态不符：抛 candidate-status-changed，且文件不被改写。
    let err = null
    try {
      await store.update(cand.id, { status: 'accepted' }, { expectStatus: 'rejected' })
    } catch (e) {
      err = e
    }
    assert.ok(err, '状态不符应抛错')
    assert.equal(err.code, 'candidate-status-changed')
    assert.equal(err.currentStatus, 'hypothesized')
    assert.equal((await store.get(cand.id)).status, 'hypothesized')
    // 状态相符：允许写。
    const updated = await store.update(cand.id, { status: 'rejected', reason: 'test' }, { expectStatus: 'hypothesized' })
    assert.equal(updated.status, 'rejected')
    // 不传 expectStatus：保持旧行为（无条件写）向后兼容。
    const legacy = await store.update(cand.id, { status: 'hypothesized' })
    assert.equal(legacy.status, 'hypothesized')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('v0.5.0（P160）：记忆归类元指令不落卡', () => {
  const meta = classifyRememberItem('我转岗之后的打算和备考计划都属于表画像和现状')
  assert.equal(meta.kind, 'rejected')
  assert.equal(meta.reason, 'meta-instruction')
  // 正常表达不误伤（没有记忆类目词）。
  assert.notEqual(classifyRememberItem('这件事属于我们之间的约定，以后都这样').reason, 'meta-instruction')
  // 只是普通事实陈述，也不该命中。
  assert.notEqual(classifyRememberItem('我转岗之后的打算是先休息一段时间').reason, 'meta-instruction')
})

test('v0.5.0（P157/CR-2）：引用块不当作证据，quote 必须逐字命中', () => {
  const split = splitUserQuote('> Windows 上已知的坑（到时候我陪你排）\n那这么看好像没有装的必要了')
  assert.match(split.display, /引用，不是用户本人陈述/)
  assert.doesNotMatch(split.evidence, /Windows 上已知的坑/)
  assert.match(split.evidence, /装的必要/)

  const entries = selectObservationEntries([
    { seq: 1, text: '用户：我最近喜欢美式咖啡', evidenceText: '用户：我最近喜欢美式咖啡' },
    { seq: null, text: '助手：你之前说喜欢美式' },
  ])
  const userEntries = entries.filter((entry) => entry.text.startsWith('用户：'))
  assert.equal(userEntries.length, 1)
  assert.equal(userEntries[0].seq, 1)

  // 模型把助手的话/转述当 quote → 与用户证据不匹配，丢弃并计数。
  const bad = parseObserveOutputDetailed('{"claim":"用户使用 Windows 系统","type":"fact","quote":"你之前说喜欢美式"}', {
    evidenceText: '用户：我最近喜欢美式咖啡',
  })
  assert.equal(bad.candidates.length, 0)
  assert.equal(bad.quoteMismatched, 1)

  // 逐字命中 → 保留，并标记 quote_source。
  const good = parseObserveOutputDetailed('{"claim":"用户喜欢美式咖啡","type":"preference","quote":"我最近喜欢美式咖啡"}', {
    evidenceText: '用户：我最近喜欢美式咖啡',
  })
  assert.equal(good.candidates.length, 1)
  assert.equal(good.candidates[0].quote_source, 'model')
  assert.equal(good.candidates[0].quote, '我最近喜欢美式咖啡')
})

test('v0.5.0（P159）：分类归属争议不建冲突案件', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-conflict-misuse-'))
  try {
    const conflicts = new ConflictStore({ root })
    const res = await conflicts.add({
      subject: '转岗后打算与备考计划应归入哪个分类',
      cards: [
        { id: 'c1', body: '用户计划转岗后备考职业资格', type: 'fact', status: 'active' },
        { id: 'c2', body: '用户希望把备考计划归入表画像和现状', type: 'fact', status: 'active' },
      ],
      source: 'l2',
      reason: '一张卡把备考放工作类，用户后来说应算表画像/现状',
    })
    assert.equal(res.skipped, 'misuse')
    assert.equal((await conflicts.list({ limit: 10 })).length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.5.1（P161）：后台调用路由守卫（provider/model 必须齐全）', () => {
  // 路由守卫：v0.5.0 自我任务漏传 provider/model，llm.stream 收到 undefined 直接失败。
  assert.equal(hasBackgroundRoute(null), false)
  assert.equal(hasBackgroundRoute({}), false)
  assert.equal(hasBackgroundRoute({ provider: 'p' }), false)
  assert.equal(hasBackgroundRoute({ provider: 'p', model: 'm' }), true)
})

test('v0.5.0（D163）：SelfStore 写版本/四段渲染/摘要预算/清空备份/日记重名', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-self-'))
  try {
    const self = new SelfStore({ root })
    await self.init()
    const first = await self.writeEntries([
      { stance: 'describe', statement: '我是个会把话说清楚的人', basis: 'self-defined', check: '先给结论' },
      { stance: 'aspire', statement: '我想成为能安静陪着对方的人', basis: 'self-defined' },
      { stance: 'refuse', statement: '我不想成为一味迎合的人', basis: 'self-defined' },
      { stance: 'progress', statement: '我最近做到了先给结论', basis: 'mixed', progress: 2 },
    ], { by: 'ai', reason: 'test' })
    assert.equal(first.version, 1) // init 以 v0 落空状态，第一次写入 v1
    assert.equal(first.entries.length, 4)
    const md = await readFile(path.join(root, 'self', 'self.md'), 'utf8')
    assert.match(md, /我是谁/)
    assert.match(md, /我想成为谁/)
    assert.match(md, /我不想成为谁/)
    assert.match(md, /我做到了多少/)
    // 摘要只取 describe+aspire 且在预算内
    const summary = self.summary(40)
    assert.ok(summary.length <= 40)
    assert.ok(!summary.includes('我不想成为'))
    // 日记重名会加序号
    const j1 = await self.addJournal('diary', '今天回看：还不错。', { at: '2026-11-19T10:00:00.000Z' })
    const j2 = await self.addJournal('diary', '今天回看：第二次。', { at: '2026-11-19T11:00:00.000Z' })
    assert.equal(j1.name, '2026-11-19-diary.md')
    assert.equal(j2.name, '2026-11-19-diary-2.md')
    const journals = await self.listJournals({ limit: 5 })
    assert.equal(journals.length, 2)
    assert.ok(journals.some((j) => j.text.includes('第二次')))
    // v0.5.6：面板以 file 作为点击键，listJournals 必须同时给出 file 且与 name 一致。
    assert.ok(journals.every((j) => j.file === j.name))
    // 清空：备份整个目录并重建空状态
    const cleared = await self.clear({ by: 'user', reason: 'test' })
    assert.equal(cleared.ok, true)
    assert.equal(cleared.entries_cleared, 4)
    assert.ok(cleared.backup && cleared.backup.includes('backups'))
    const after = self.read()
    assert.equal(after.entries.length, 0)
    assert.ok(after.cleared_at)
    const entries = await readdir(path.join(root, 'self'))
    assert.ok(entries.includes('self.json'))
    // v0.5.4（P166/P167）：清空后 samples 目录也要重建，否则样本通道被误判为"从未有样本"。
    assert.ok(entries.includes('samples'))
    await self.appendSample('sess-test', { seq: 1, text: '我今天的回答有点急。' })
    const samplesAfter = await self.recentSamples({ limit: 5 })
    assert.equal(samplesAfter.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.5.0（D163）：SelfStore 坏 JSON 不阻塞初始化并写事件', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-self-bad-'))
  try {
    const self = new SelfStore({ root })
    await self.init()
    await writeFile(path.join(root, 'self', 'self.json'), '{bad json', 'utf8')
    const reloaded = new SelfStore({ root })
    await reloaded.init()
    assert.equal(reloaded.read().entries.length, 0)
    const events = await readFile(path.join(root, 'self', 'events.jsonl'), 'utf8')
    assert.match(events, /self.read_failed/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------- v0.5.0 阶段 5（D164）：自我任务（日记/做梦/回看） ----------

test('v0.5.0（D164）：活动时段判定（offpeak/weekend/anytime/window 跨午夜）', () => {
  const weekdayNoon = new Date('2026-11-19T04:00:00Z') // 北京 2026-11-19 12:00 周四
  const weekdayLate = new Date('2026-11-19T15:00:00Z') // 北京 23:00 周四
  const weekdayWork = new Date('2026-11-19T02:00:00Z') // 北京 10:00 周四
  const saturday = new Date('2026-11-21T02:00:00Z') // 北京 10:00 周六
  assert.equal(isActiveNow({ selfActivityMode: 'anytime' }, weekdayWork).active, true)
  assert.equal(isActiveNow({ selfActivityMode: 'offpeak' }, weekdayNoon).active, true)
  assert.equal(isActiveNow({ selfActivityMode: 'offpeak' }, weekdayLate).active, true)
  assert.equal(isActiveNow({ selfActivityMode: 'offpeak' }, weekdayWork).active, false)
  assert.equal(isActiveNow({ selfActivityMode: 'offpeak' }, saturday).active, true)
  assert.equal(isActiveNow({ selfActivityMode: 'weekend' }, saturday).active, true)
  assert.equal(isActiveNow({ selfActivityMode: 'weekend' }, weekdayNoon).active, false)
  // window 跨午夜：23:00–01:00
  const windowSettings = { selfActivityMode: 'window', selfWindowStart: '23:00', selfWindowEnd: '01:00' }
  assert.equal(isActiveNow(windowSettings, new Date('2026-11-19T23:30:00+08:00')).active, true)
  assert.equal(isActiveNow(windowSettings, new Date('2026-11-20T00:30:00+08:00')).active, true)
  assert.equal(isActiveNow(windowSettings, new Date('2026-11-19T22:30:00+08:00')).active, false)
})

test('v0.5.0（D164）：频率区间（n 日 m 次 ~ u 日 v 次）与 overdue', () => {
  const now = new Date('2026-11-19T03:30:00Z')
  const settings = { dreamFreqMinDays: 7, dreamFreqMinTimes: 1, dreamFreqMaxDays: 14, dreamFreqMaxTimes: 2 }
  const never = frequency('dream', settings, {}, now)
  assert.equal(never.due, true)
  const recent = frequency('dream', settings, { last_dream_at: new Date(now.getTime() - 2 * 86_400_000).toISOString() }, now)
  assert.equal(recent.due, false) // 距上次 2 天 < gapMinDays(14/2=7)
  const overdue = frequency('dream', settings, { last_dream_at: new Date(now.getTime() - 20 * 86_400_000).toISOString() }, now)
  assert.equal(overdue.due, true)
  assert.equal(overdue.overdue, true)
})

test('v0.5.0（D164）：助手样本清洗（去引用/转述/引号/压缩空白）', () => {
  const raw = '> 用户引用的话\n“引用” 我建议……\n按你说的做吧。\n\n用户说“这个可以”——嗯。'
  const cleaned = stripAssistantText(raw)
  assert.ok(!cleaned.includes('>'))
  assert.ok(!cleaned.includes('“引用”'))
  assert.ok(cleaned.includes('按你说的做吧'))
  assert.ok(cleaned.length <= 800)
})

test('v0.5.3（P164/D167）：adaptParams 触顶降量 1/0.75/0.6/0.5，下限 600', () => {
  const settings = { diaryMaxTokens: 1500, dreamMaxTokens: 2000 }
  assert.equal(adaptParams('diary', { diary: { adapted: 0 } }, settings).maxTokens, 1500)
  assert.equal(adaptParams('diary', { diary: { adapted: 1 } }, settings).maxTokens, 1125)
  assert.equal(adaptParams('diary', { diary: { adapted: 2 } }, settings).maxTokens, 900)
  assert.equal(adaptParams('diary', { diary: { adapted: 3 } }, settings).maxTokens, 750)
  assert.equal(adaptParams('dream', { dream: { adapted: 3 } }, settings).maxTokens, 1000)
  assert.ok(adaptParams('diary', { diary: { adapted: 3 } }, settings).maxTokens >= 600)
  assert.ok(adaptParams('review', { review: { adapted: 3 } }, settings).maxTokens >= 600)
})

test('v0.5.3（P164/D167）：parseReviewOutput 结构化解析（纯 JSON/围栏/数组/空 entries/非法）', () => {
  const one = parseReviewOutput('说明文字\n{"entries":[{"stance":"describe","statement":"我发现自己更容易在夜里安静下来"}],"note":"ok"}')
  assert.equal(one.ok, true)
  assert.equal(one.entries.length, 1)
  assert.equal(one.entries[0].statement.includes('夜里'), true)
  const fenced = parseReviewOutput('```json\n{"entries":[{"stance":"aspire","statement":"我想更耐心"}]}\n```')
  assert.equal(fenced.ok, true)
  assert.equal(fenced.entries.length, 1)
  const arrayForm = parseReviewOutput('[{"stance":"aspire","statement":"我想更耐心"}]')
  assert.equal(arrayForm.ok, true)
  assert.equal(arrayForm.entries.length, 1)
  const empty = parseReviewOutput('{"entries":[],"note":"无需更新"}')
  assert.equal(empty.ok, true)
  assert.equal(empty.entries.length, 0)
  assert.equal(empty.note, '无需更新')
  const bad = parseReviewOutput('不是 JSON')
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, 'invalid-json')
  assert.ok(bad.head.includes('不是 JSON'))
  const filtered = parseReviewOutput('{"entries":[{"stance":"unknown","statement":"x"}]}')
  assert.equal(filtered.ok, true)
  assert.equal(filtered.entries.length, 0)
  assert.equal(parseReviewOutput('').reason, 'empty')
  const sectionsForm = parseReviewOutput('{"sections":{"describe":"我是谁","aspire":"我想成为谁","refuse":"我不做什么","progress":"我做到多少"},"note":"ok"}')
  assert.equal(sectionsForm.ok, true)
  assert.equal(sectionsForm.sections.describe, '我是谁')
  assert.equal(sectionsForm.sections.progress, '我做到多少')
  const incomplete = parseReviewOutput('{"sections":{"describe":"我是谁","aspire":"我想成为谁","refuse":"","progress":""},"note":"ok"}')
  assert.equal(incomplete.ok, false)
  assert.equal(incomplete.reason, 'incomplete-sections')
  assert.deepEqual(incomplete.missing, ['refuse', 'progress'])
  assert.equal(incomplete.sections, null)
})

test('v0.6.0（D185）：SelfStore 四段长文与两次回顾后归档旧条目', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'dsh-self-sections-'))
  try {
    const self = new SelfStore({ root: tmp })
    await self.init()
    await self.writeSections({ describe: '第一段', aspire: '第二段', refuse: '第三段', progress: '第四段' }, { review: true })
    let st = self.read()
    assert.equal(st.sections.describe, '第一段')
    assert.equal(st.sections_reviews, 1)
    await self.writeEntries([{ stance: 'describe', statement: '旧条目' }])
    await self.writeSections({ describe: '第一段改', aspire: '第二段', refuse: '第三段', progress: '第四段' }, { review: true })
    st = self.read()
    assert.equal(st.sections_reviews, 2)
    assert.equal(st.entries.length, 0)
    assert.equal(st.archived_entries.length, 1)
    assert.equal(self.summary(200).includes('第一段改'), true)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('v0.5.0（D164）：SelfStore 样本追加/最近 N 条/裁剪与 markTask', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-self-task-'))
  try {
    const self = new SelfStore({ root })
    await self.init()
    await self.appendSample('sess-a', { seq: 1, text: '第一句' })
    // P163 复跑时发现：两次写入落在同一毫秒时 pruneSamples 按 mtime 排序会出现并列，
    // 保留哪个会话不确定，导致本测试偶发失败。写入间隔 20ms，让 mtime 可区分（只改测试夹具）。
    await new Promise((resolve) => setTimeout(resolve, 20))
    await self.appendSample('sess-a', { seq: 2, text: '第二句' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await self.appendSample('sess-b', { seq: 3, text: '第三句' })
    const recent = await self.recentSamples({ limit: 2 })
    assert.equal(recent.length, 2)
    assert.ok(recent.some((x) => x.text === '第三句'))
    const st = await self.markTask('dream', { ok: false, truncated: true, adapted: true })
    assert.equal(st.adapted, 1)
    assert.equal(st.truncated, 1)
    const after = self.read()
    // v0.5.1（P161）：失败不推进 last_*_at，频率判断要能重试。
    assert.equal(after.last_dream_at, null)
    assert.equal(after.task_state.dream.adapted, 1)
    await self.markTask('dream', { ok: true })
    assert.ok(self.read().last_dream_at)
    const pruned = await self.pruneSamples({ maxAgeDays: 14, keepSessions: 1 })
    assert.ok(pruned.removed >= 1)
    assert.equal((await self.recentSamples({ limit: 10 })).every((x) => x.sessionId === 'sess-b'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------- v0.5.4（P167/P168）：助手样本通道与无材料跳过 ----------

test('v0.5.4（P167）：assistant/message 事件的正文在 data.message 里也能取出', () => {
  const event = {
    type: 'assistant/message',
    seq: 12,
    data: {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '我记得你明天有体检。' }] },
    },
  }
  assert.equal(eventMessageText(event), '我记得你明天有体检。')
  // 旧形状（data 直接是消息）仍兼容
  assert.equal(
    eventMessageText({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '记一下' }] } }),
    '记一下',
  )
})

test('v0.5.4（P168）：没有样本也没有旧条目时，自我任务应跳过而不空想', () => {
  assert.equal(hasSelfMaterial([], []), false)
  assert.equal(hasSelfMaterial([{ text: '一次回答' }], []), true)
  assert.equal(hasSelfMaterial([], [{ stance: 'describe', statement: '我是…' }]), true)
})

// ---------- v0.5.4（P163）：rc.5 事件形状加固 ----------

test('v0.5.4（P163）：lastRoute 三条来源路径（pre-step / 只有 request / 都没有）', () => {
  // 路径 1：pre-step 有 modelSelection——首选来源直接得到路由。
  assert.deepEqual(routeFromSelection({ provider: 'deepseek', model: 'deepseek-chat' }), {
    provider: 'deepseek',
    model: 'deepseek-chat',
  })
  // 路径 2：pre-step 没给数据，只有 agent/request——兜底补空。
  assert.deepEqual(requestFallbackRoute(null, { provider: 'deepseek', model: 'deepseek-chat' }), {
    provider: 'deepseek',
    model: 'deepseek-chat',
  })
  // 路径 3：两者都没有——保持 null，后台守卫据此拒绝。
  assert.equal(requestFallbackRoute(null, null), null)
  assert.equal(requestFallbackRoute(null, {}), null)
  assert.equal(hasBackgroundRoute(null), false)
})

test('v0.5.4（P163）：pre-step 已记下的路由不被 agent/request 覆盖，脏数据不当作路由', () => {
  const current = { provider: 'deepseek', model: 'deepseek-chat' }
  assert.equal(requestFallbackRoute(current, { provider: 'other', model: 'other-model' }), current)
  assert.equal(routeFromSelection({ provider: 'deepseek' }), null)
  assert.equal(routeFromSelection({ provider: '  ', model: 'm' }), null)
  assert.equal(routeFromSelection({ provider: 42, model: 'm' }), null)
  assert.equal(routeFromSelection(null), null)
  assert.equal(routeFromSelection('provider:model'), null)
})

test('v0.5.4（P163）：session/event 按形状识别 rc.5 的 (session, event) 双签名', () => {
  const session = { id: 'sess-1' }
  const event = { type: 'user/message', seq: 3, data: { content: 'hi' } }
  const rc5 = sessionEventArgs(session, event)
  assert.equal(rc5.session, session)
  assert.equal(rc5.event, event)
})

test('v0.5.4（P163）：session/event 单参兼容，缺会话或脏参数不误判', () => {
  const event = { type: 'user/message', seq: 3, data: { content: 'hi' } }
  const single = sessionEventArgs(event)
  assert.equal(single.session, null)
  assert.equal(single.event, event)
  // 未来若变成 (event, 额外参数)：仍应认出第一个参数是事件。
  assert.equal(sessionEventArgs(event, { id: 'extra' }).event, event)
  assert.equal(sessionEventArgs(undefined, event).event, event)
  assert.equal(sessionEventArgs({ id: 'sess-1' }, {}).event, null)
  assert.equal(sessionEventArgs(null, null).event, null)
})

// ---------- v0.5.5（D169）：用户消息摘要卡与按需深读 ----------

test('v0.5.5（D169）：摘要提示词按编号引用消息，解析只收合法编号与反应标签', () => {
  const messages = [
    { session: 'sess-1', seq: 1, at: '2026-11-23T00:00:00.000Z', text: '以后回答别用 markdown' },
    { session: 'sess-1', seq: 2, at: '2026-11-23T00:01:00.000Z', text: '周末要早点睡' },
  ]
  const built = buildDigestPrompt(messages)
  assert.equal(built.used.length, 2)
  assert.match(built.prompt, /\[m1\]/)
  assert.match(built.prompt, /\[m2\]/)
  assert.match(built.prompt, /以后回答别用 markdown/)
  assert.match(DIGEST_SYSTEM, /最多 60 字/)

  const parsed = parseDigestOutput([
    '{"ref":"m2","summary":"用户提醒周末早睡","reaction":"补充"}',
    '{"ref":"m9","summary":"不存在的编号"}',
    '{"ref":"m1","summary":""}',
    '{"ref":"m1","summary":"用户要求不用 markdown","reaction":"困惑"}',
    'not json',
  ].join('\n'), built.used)
  assert.equal(parsed.records.length, 2)
  assert.equal(digestKey(parsed.records[0].session, parsed.records[0].seq), digestKey('sess-1', 2))
  assert.equal(parsed.records[0].reaction, '补充')
  assert.equal(parsed.records[1].summary, '用户要求不用 markdown')
  assert.equal(parsed.records[1].reaction, '')
  assert.equal(parsed.invalid, 2)

  const array = parseDigestOutput('[{"ref":"m1","summary":"用户要求不用 markdown"}]', built.used)
  assert.equal(array.records.length, 1)
  assert.equal(digestKey(array.records[0].session, array.records[0].seq), digestKey('sess-1', 1))
})

test('v0.5.5（D169）：摘要卡编号稳定，空摘要不丢卡', () => {
  const text = formatDigestCards([
    { summary: '用户纠正了时间', reaction: '纠正' },
    { summary: '', reaction: '' },
  ])
  assert.match(text, /- \[m1\] 用户纠正了时间（用户反应：纠正）/)
  assert.match(text, /- \[m2\] （摘要为空）/)
  assert.equal(formatDigestCards([]), '（暂无用户消息摘要）')
})

test('v0.5.5（D169）：深读只认第一行，最多 5 条，未知/重复编号不越界', () => {
  const first = parseDeepReadRefs('深读：m1,m2,m2,m8\n正文', { max: 5 })
  assert.deepEqual(first.refs, ['m1', 'm2', 'm8'])
  assert.equal(first.requested, 3)
  assert.equal(first.overflow, 0)
  assert.equal(first.body, '正文')

  const over = parseDeepReadRefs('深读：m1,m2,m3,m4,m5,m6,m7\n正文', { max: 5 })
  assert.deepEqual(over.refs, ['m1', 'm2', 'm3', 'm4', 'm5'])
  assert.equal(over.overflow, 2)

  // 不在第一行就不算指令，避免正文里提到「深读」被误触发。
  assert.deepEqual(parseDeepReadRefs('开头\n深读：m1\n正文').refs, [])
  const clear = parseDeepReadRefs('深读：m1\n', { max: 0 })
  assert.deepEqual(clear.refs, [])
  assert.equal(clear.body, '')

  const prompt = buildDeepReadPrompt({
    kind: 'dream',
    draft: '第一版草稿',
    originals: [{ ref: 'm2', text: '用户原话' }],
  })
  assert.match(prompt, /做梦/)
  assert.match(prompt, /第一版草稿/)
  assert.match(prompt, /【m2】/)
  assert.match(prompt, /不要再输出「深读：」标记/)
})

test('v0.5.5（D169）：待摘要队列去重、先到先摘要，完成后移入摘要卡', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-digest-'))
  try {
    const store = new UserDigestStore({ root })
    await store.init()
    assert.equal((await store.appendPending({ session: 's1', seq: 1, at: '2026-11-23T00:00:00.000Z' })).added, true)
    assert.equal((await store.appendPending({ session: 's1', seq: 1 })).added, false)
    await store.appendPending({ session: 's1', seq: 2 })
    await store.appendPending({ session: 's2', seq: 1 })
    const pending = await store.pending({ limit: 10 })
    assert.deepEqual(pending.map((row) => `${row.session}#${row.seq}`), ['s1#1', 's1#2', 's2#1'])

    const done = await store.complete([{ session: 's1', seq: 1, summary: '用户提醒周末早睡', reaction: '补充' }])
    assert.equal(done.added, 1)
    assert.equal(done.pending, 2)
    const cards = await store.recent({ limit: 10 })
    assert.equal(cards.length, 1)
    assert.equal(cards[0].summary, '用户提醒周末早睡')
    assert.deepEqual(await store.counts(), { pending: 2, digests: 1 })

    assert.equal(await store.dropPending([digestKey('s1', 2)]), 1)
    assert.deepEqual(await store.counts(), { pending: 1, digests: 1 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.5.5（D169）：日记/做梦提示词带上摘要卡与深读说明，回顾不接用户原文', () => {
  const samples = [{ text: '我答应先问清楚再动手' }]
  const now = new Date('2026-11-23T00:00:00.000Z')
  const digest = [{ summary: '用户纠正了时间安排', reaction: '纠正' }]
  const diary = buildDiaryPrompt({ samples, selfSummary: '我是会先确认的助手', now, userDigests: digest })
  assert.match(diary, /最近用户消息摘要/)
  assert.match(diary, /\[m1\] 用户纠正了时间安排/)
  assert.match(diary, /深读：m2,m5/)
  const dream = buildDreamPrompt({ samples, selfSummary: '', now, userDigests: digest })
  assert.match(dream, /最近用户消息摘要/)
  assert.match(dream, /\[m1\] 用户纠正了时间安排/)
})

test('v0.5.14.2：通知按实际保存条数说话，全部忽略时不再谎称已记好', () => {
  const allIgnored = noticeInstruction('full', [], { uncertainCount: 0, ignoredCount: 1 })
  assert.match(allIgnored, /\[\[MEMORY_NOTICE\]\]/)
  assert.match(allIgnored, /任务书或操作指令/)
  assert.match(allIgnored, /已自动忽略/)
  assert.doesNotMatch(allIgnored, /待确认区/)
  assert.doesNotMatch(allIgnored, /已按标准流程记好/)

  const mixed = noticeInstruction('full', ['用户喜欢美式咖啡'], { uncertainCount: 0, ignoredCount: 2 })
  assert.match(mixed, /记好/)
  assert.match(mixed, /另有 2 条像任务书\/操作指令/)
  assert.doesNotMatch(mixed, /待确认区/)

  const uncertainOnly = noticeInstruction('full', [], { uncertainCount: 2, ignoredCount: 0 })
  assert.match(uncertainOnly, /待确认区（2 条）/)
})

test('v0.5.14.2：日记/摘要带素材时间，旧素材不写成今天', () => {
  const now = new Date('2026-12-04T00:00:00.000Z') // 北京 2026-12-04 08:00
  const samples = [
    { text: '今天说的话', at: '2026-12-03T20:00:00.000Z' }, // 北京 12-04 04:00
    { text: '几天前的旧事', at: '2026-11-30T02:00:00.000Z' }, // 北京 11-30 10:00
  ]
  const diary = buildDiaryPrompt({ samples, selfSummary: '', now, userDigests: [] })
  assert.match(diary, /\[今天 04:00\] 今天说的话/)
  assert.match(diary, /\[2026-11-30 10:00\] 几天前的旧事/)
  assert.match(diary, /只有标“今天”的才写成今天发生/)

  const cards = formatDigestCards([{ summary: '用户纠正了时间安排', at: '2026-11-30T02:00:00.000Z' }], { now })
  assert.match(cards, /（2026-11-30 10:00） 用户纠正了时间安排/)
})


test('v0.5.6（D170）：两段式老化——60 天降置信、120 天归档、重新提及恢复', () => {
  const now = Date.parse('2026-06-01T00:00:00.000Z')
  const cards = [
    { id: 'c-stale', sources: [{ occurred_at: '2026-04-01T00:00:00.000Z' }] },
    { id: 'c-arch', sources: [{ occurred_at: '2026-01-01T00:00:00.000Z' }] },
    { id: 'c-rev', sources: [{ occurred_at: '2026-05-30T00:00:00.000Z' }] },
  ]
  const out = ageEntries('work', [
    { text: '还在推进的项目', confidence: 'verified', evidence: ['c-stale'] },
    { text: '很久没提的旧项目', confidence: 'inferred', evidence: ['c-arch'] },
    { text: '重新提起来的项目', confidence: 'hypothesized', evidence: ['c-rev'], lifecycle: 'stale', staleFromConfidence: 'verified' },
  ], { cards, now, staleDays: 60, archiveDays: 120 })

  assert.equal(out.entries[0].lifecycle, 'stale')
  assert.equal(out.entries[0].confidence, 'inferred')
  assert.equal(out.entries[0].staleFromConfidence, 'verified')

  assert.equal(out.entries[1].lifecycle, 'archived')
  assert.equal(out.entries[1].confidence, 'stale')
  assert.equal(out.entries[1].archivedFromConfidence, 'inferred')
  assert.ok(out.entries[1].archivedAt)

  assert.equal(out.entries[2].lifecycle, 'active')
  assert.equal(out.entries[2].confidence, 'verified')
  assert.equal(out.entries[2].staleFromConfidence, null)
  assert.deepEqual(out.changed, { aged: 1, archived: 1, revived: 1 })
})

test('v0.5.6（D170）：自动重写要同时满足天数与新增 L1 条数', () => {
  const now = Date.parse('2026-06-01T00:00:00.000Z')
  assert.equal(shouldAutoRewrite({ now, lastAt: null, newCards: 19, minNewCards: 20 }), false)
  assert.equal(shouldAutoRewrite({ now, lastAt: null, newCards: 20, minNewCards: 20 }), true)
  assert.equal(shouldAutoRewrite({ now, lastAt: '2026-05-26T00:00:00.000Z', newCards: 99, minDays: 7 }), false)
  assert.equal(shouldAutoRewrite({ now, lastAt: '2026-05-25T00:00:00.000Z', newCards: 20, minDays: 7, minNewCards: 20 }), true)
  assert.equal(shouldAutoRewrite({ now, lastAt: '2026-05-25T00:00:00.000Z', newCards: 19, minDays: 7, minNewCards: 20 }), false)
})

test('v0.5.6（D170）：归档条目可恢复，自动重写水位只存时间', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-l2-aging-'))
  try {
    const store = new L2Store({ root })
    await store.init()
    await store.write('work', [{
      text: '很久没提的旧项目',
      confidence: 'stale',
      evidence: ['c-1'],
      lifecycle: 'archived',
      archivedAt: '2026-06-01T00:00:00.000Z',
      archivedFromConfidence: 'verified',
    }], { overview: '工作概览' })

    const restored = await store.unarchive('work', '很久没提的旧项目')
    assert.equal(restored.entries[0].lifecycle, 'active')
    assert.equal(restored.entries[0].confidence, 'verified')
    assert.equal(restored.entries[0].archivedAt, null)
    assert.equal(restored.entries[0].archivedFromConfidence, null)
    assert.equal(restored.overview, '工作概览')
    await assert.rejects(() => store.unarchive('work', '不存在的条目'), /归档条目不存在/)

    await store.writeRewriteState({ lastAt: '2026-06-01T00:00:00.000Z', runId: 'run-1' })
    assert.deepEqual(await store.readRewriteState(), { lastAt: '2026-06-01T00:00:00.000Z' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.5.6（D170）：谷时整理里自动重写画像，成功后写水位', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-l2-rewrite-'))
  try {
    const store = new MemoryStore({ root })
    const settings = new SettingsStore({ root })
    const l3 = new L3Store({ root })
    const l2 = new L2Store({ root })
    await store.init()
    await settings.load()
    await l3.init()
    await l2.init()
    await settings.update({
      organizeAutoEnabled: true,
      l2AutoRewriteEnabled: true,
      l2RewriteMinDays: 1,
      l2RewriteMinNewCards: 1,
      maxModelCalls: 6,
      maxModelTokens: 30000,
      maxModelSeconds: 60,
      auditThinking: false,
    })
    const nowIso = new Date().toISOString()
    // v0.5.11（B-8）：先有“上次重写时间”，避免首次 L2 写入只记基线、当天就整段重写。
    await l2.writeRewriteState({ lastAt: new Date(Date.now() - 2 * 86400000).toISOString(), runId: 'run-baseline' })
    await l2.write('state', [{ text: '旧状态应被整段重写清掉', confidence: 'verified', evidence: ['x'] }], { overview: '旧状态概览' })
    await store.addCard({
      type: 'fact', domain: 'user', status: 'active', confidence: 'verified',
      importance_user: null, situation: [], topic_keys: ['项目'],
      sources: [{ session_id: 's1', event_seq: 1, quote: '我在做记忆插件', occurred_at: nowIso }],
      body: '用户在做记忆插件',
    })
    const calls = []
    const complete = async ({ system, prompt }) => {
      calls.push({ system, prompt })
      if (calls.length === 1) {
        return '{"overviews":{"outward":"用户在推进项目","inward":"","relation":"","work":"记忆插件","state":""},"l1":[],"conflicts":[]}'
      }
      if (calls.length === 2) {
        return '{"outward":[],"inward":[],"relation":[],"work":[{"text":"用户在推进记忆插件","evidence":["' + nowIso + '"],"confidence":"inferred"}],"state":[]}'
      }
      return '{"overviews":{"outward":"用户在持续推进记忆插件","inward":"","relation":"","work":"记忆插件","state":""},'
        + '"outward":[],"inward":[],"relation":[],"work":[{"text":"重写后的项目：记忆插件","evidence":["x"],"confidence":"inferred"}],"state":[]}'
    }
    const consolidator = new Consolidator({
      store, settings, l3, l2, complete,
      getRoute: () => ({ provider: 'test', model: 'test' }),
      debug: () => {},
    })
    const result = await consolidator.run({ trigger: 'daily' })
    assert.equal(result.ok, true)
    assert.equal(calls.length, 3)
    assert.match(calls[2].system, /整段重写/)
    assert.doesNotMatch(calls[2].system, /本提示词会分两次调用/)
    assert.ok(result.record.actions.some((action) => action.action === 'l2.rewrite'))
    assert.ok((await l2.readRewriteState()).lastAt)
    const work = await l2.read('work')
    assert.ok(work.entries.some((entry) => entry.text === '重写后的项目：记忆插件'))
    const stateAfter = await l2.read('state')
    assert.equal(stateAfter.entries.length, 0, '整段重写给空数组时应清空该份画像')
    assert.equal(stateAfter.overview, '')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.5.6（D170）：画像老化与自动重写设置默认值、范围与开关', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-l2-settings-'))
  try {
    const store = new SettingsStore({ root })
    await store.load()
    assert.equal(store.get().l2AgingEnabled, true)
    assert.equal(store.get().l2StaleDays, 60)
    assert.equal(store.get().l2ArchiveDays, 120)
    assert.equal(store.get().l2MentionBoost, 1.5)
    assert.equal(store.get().l2MentionDecay, 0.75)
    assert.equal(store.get().l2AutoRewriteEnabled, false)
    assert.equal(store.get().l2RewriteMinDays, 7)
    assert.equal(store.get().l2RewriteMinNewCards, 20)

    const ok = await store.update({
      l2StaleDays: 90,
      l2ArchiveDays: 180,
      l2MentionBoost: 2,
      l2MentionDecay: 0.5,
      l2AutoRewriteEnabled: true,
      l2RewriteMinDays: 10,
      l2RewriteMinNewCards: 30,
    })
    assert.equal(ok.settings.l2StaleDays, 90)
    assert.equal(ok.settings.l2ArchiveDays, 180)
    assert.equal(ok.settings.l2AutoRewriteEnabled, true)
    assert.equal(ok.settings.l2RewriteMinNewCards, 30)

    const bad = await store.update({
      l2StaleDays: 3,
      l2ArchiveDays: 20,
      l2MentionBoost: 4,
      l2MentionDecay: 0,
      l2RewriteMinDays: 0,
      l2RewriteMinNewCards: 500,
    })
    assert.equal(bad.settings.l2StaleDays, 90)
    assert.equal(bad.settings.l2ArchiveDays, 180)
    assert.equal(bad.settings.l2MentionBoost, 2)
    assert.equal(bad.settings.l2MentionDecay, 0.5)
    assert.equal(bad.settings.l2RewriteMinDays, 10)
    assert.equal(bad.settings.l2RewriteMinNewCards, 30)
    for (const key of ['l2StaleDays', 'l2ArchiveDays', 'l2MentionBoost', 'l2MentionDecay', 'l2RewriteMinDays', 'l2RewriteMinNewCards']) {
      assert.ok(bad.skipped.includes(key), key + ' 应被范围拒绝')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.5.5（D169）：摘要与深读预算默认 400/20/5，越界与字符串数字被拒绝', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-digest-settings-'))
  try {
    const store = new SettingsStore({ root })
    await store.load()
    assert.equal(store.get().selfDigestMaxTokens, 400)
    assert.equal(store.get().selfDigestMaxMessages, 20)
    assert.equal(store.get().selfDeepReadMax, 5)

    const ok = await store.update({ selfDigestMaxTokens: 800, selfDigestMaxMessages: 12, selfDeepReadMax: 4 })
    assert.equal(ok.settings.selfDigestMaxTokens, 800)
    assert.equal(ok.settings.selfDigestMaxMessages, 12)
    assert.equal(ok.settings.selfDeepReadMax, 4)

    const bad = await store.update({ selfDigestMaxTokens: '900', selfDigestMaxMessages: 21, selfDeepReadMax: 6 })
    assert.equal(bad.settings.selfDigestMaxTokens, 800)
    assert.equal(bad.settings.selfDigestMaxMessages, 12)
    assert.equal(bad.settings.selfDeepReadMax, 4)
    assert.ok(bad.skipped.includes('selfDigestMaxTokens'))
    assert.ok(bad.skipped.includes('selfDigestMaxMessages'))
    assert.ok(bad.skipped.includes('selfDeepReadMax'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.5.7（审查 A-1）：文件 id 白名单拒绝路径穿越，候选/自查都返回空', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-safe-id-'))
  try {
    assert.equal(safeFileId('../evil'), null)
    assert.equal(safeFileId('..\\evil'), null)
    assert.equal(safeFileId('/etc/passwd'), null)
    assert.equal(safeFileId('ok-id_1.json'), 'ok-id_1.json')

    const candidates = new CandidateStore({ root })
    assert.equal(await candidates.get('../evil'), null)
    assert.equal(await candidates.update('../evil', { status: 'accepted' }), null)

    const reviews = new ReviewStore({ root })
    assert.equal(await reviews.get('../../evil'), null)
    assert.equal(await reviews.update('..\\evil', { status: 'applied' }), null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.5.7（审查 B-1）：提交中途失败时保留 failed 标记，交给 P86 报告而非静默删除', async () => {
  const { store, dir } = await tempStore()
  try {
    await assert.rejects(
      store.commit('card.created', { id: 'card-x' }, async () => {
        throw new Error('boom-after-partial')
      }),
      /boom-after-partial/,
    )
    const names = (await readdir(path.join(dir, 'ops'))).filter((name) => name.endsWith('.json'))
    assert.equal(names.length, 1)
    const marker = JSON.parse(await readFile(path.join(dir, 'ops', names[0]), 'utf8'))
    assert.equal(marker.status, 'failed')
    assert.match(marker.error, /boom-after-partial/)

    const pending = await store.scanOps()
    assert.equal(pending.length, 1)
    const info = store.inspectOp(pending[0])
    assert.equal(info.action, 'report')
    assert.match(info.reason, /可能只完成了一半/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('v0.5.7（T1）：日记按北京时间取日期，凌晨不再落到前一天', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-self-date-'))
  try {
    const self = new SelfStore({ root })
    await self.init()
    const journal = await self.addJournal('diary', '凌晨写的一篇。', { at: '2026-11-24T17:53:44.832Z' })
    assert.equal(journal.name, '2026-11-25-diary.md')
    const listed = await self.listJournals()
    assert.equal(listed[0].file, '2026-11-25-diary.md')
    assert.equal(listed[0].date, '2026-11-25')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.6.0（D185）：回顾提示词要求四段整页长文', () => {
  const prompt = buildReviewPrompt({
    samples: [{ at: '2026-11-24T10:00:00.000Z', text: '样本' }],
    entries: [{ key: 'progress', text: '正在做' }],
    sections: { describe: '旧长文', aspire: '', refuse: '', progress: '' },
    personality: '说话直接',
    now: new Date('2026-11-25T00:00:00.000Z'),
  })
  assert.match(prompt, /四段整页长文/)
  assert.match(prompt, /每段 400–600 字/)
  assert.match(prompt, /四段分工/)
  assert.match(prompt, /describe 只写已经稳定的模式/)
  assert.match(prompt, /progress 只写相对上一版的变化/)
  assert.match(prompt, /材料不足时可以写短/)
  assert.match(prompt, /"sections"/)
  assert.match(prompt, /说话直接/)
})

test('v0.6.2（D188）：回顾四段提示词的互斥边界与不硬凑', () => {
  const prompt = buildReviewPrompt({ now: new Date('2026-12-10T00:00:00.000Z') })
  assert.match(prompt, /describe 只写已经稳定的模式（有重复证据的做事方式、价值取向），不写愿望、不写进步/)
  assert.match(prompt, /aspire 只写想成为的方向和差距，不重述已经稳定的特点/)
  assert.match(prompt, /refuse 只写底线和不愿成为的样子，不写正面描述/)
  assert.match(prompt, /progress 只写相对上一版的变化（进步\/退步\/不确定），不写完整自画像/)
  assert.match(prompt, /不要为凑字数重复同一件事，也不要拿别的段的内容来填充/)
  assert.doesNotMatch(prompt, /四段可以只写一段/)
})

test('v0.5.8（D171）：用量按滚动窗口与任务/模型汇总', () => {
  const now = Date.parse('2026-11-29T12:00:00.000Z')
  const rows = [
    buildUsageRow({ at: '2026-11-29T11:00:00.000Z', kind: 'self.diary', provider: 'p', model: 'm', usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } }),
    buildUsageRow({ at: '2026-11-27T12:00:00.000Z', kind: 'audit', provider: 'p', model: 'm', usage: { inputTokens: 15, outputTokens: 25 } }),
    buildUsageRow({ at: '2026-11-19T12:00:00.000Z', kind: 'observe', provider: 'p', model: 'm2', usage: { totalTokens: 50 } }),
    buildUsageRow({ at: '2026-10-20T12:00:00.000Z', kind: 'organize.overview', provider: 'p', model: 'm2', usage: { totalTokens: 60 } }),
    buildUsageRow({ at: '2026-11-29T10:00:00.000Z', kind: 'self.dream', provider: 'p', model: 'm', usage: null }),
  ]
  const summary = summarizeUsage(rows, { now })
  assert.equal(summary.windows.all.calls, 5)
  assert.equal(summary.windows.all.tokens, 180)
  assert.equal(summary.windows.day.calls, 2)
  assert.equal(summary.windows.week.calls, 3)
  assert.equal(summary.windows.month.calls, 4)
  assert.equal(summary.windows.day.missingUsage, 1)
  assert.equal(summary.byKind.find((row) => row.kind === 'audit').tokens, 40)
  assert.equal(summary.byKind.find((row) => row.kind === 'self.dream').missingUsage, 1)
  assert.equal(summary.byModel.find((row) => row.model === 'm2').tokens, 110)
  assert.equal(summary.recent[0].kind, 'self.diary')
})

test('v0.5.8（D171）：用量账本并发追加、坏行跳过、空账本汇总', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-usage-'))
  try {
    const store = new UsageStore({ root })
    await store.init()
    assert.equal((await store.summary()).totalRows, 0)
    await Promise.all(Array.from({ length: 12 }, (_, index) => store.append(buildUsageRow({
      at: new Date(Date.parse('2026-11-29T12:00:00.000Z') + index * 1000).toISOString(),
      kind: index % 2 ? 'observe' : 'self.diary',
      provider: 'p',
      model: index % 2 ? 'm2' : 'm',
      usage: { totalTokens: index + 1 },
    }))))
    const rows = await store.readAll()
    assert.equal(rows.length, 12)
    const summary = await store.summary({ now: Date.parse('2026-11-29T12:00:00.000Z') })
    assert.equal(summary.windows.all.calls, 12)
    assert.equal(summary.windows.all.tokens, 78)
    await writeFile(path.join(root, 'usage', 'ledger.jsonl'), 'not-json\n', 'utf8')
    assert.equal((await store.readAll()).length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.5.9（D174）：会话开关默认开，关闭写盘，重载保持，可恢复', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-session-flags-'))
  try {
    const flags = new SessionFlags({ root })
    await flags.init()
    assert.equal(flags.isEnabled('sess-a'), true)
    assert.equal(flags.isEnabled('sess-b'), true)
    await flags.setEnabled('sess-a', false)
    assert.equal(flags.isEnabled('sess-a'), false)
    assert.equal(flags.isEnabled('sess-b'), true)
    const again = new SessionFlags({ root })
    await again.init()
    assert.equal(again.isEnabled('sess-a'), false)
    assert.equal(again.count(), 1)
    await again.setEnabled('sess-a', true)
    assert.equal(again.isEnabled('sess-a'), true)
    const raw = JSON.parse(await readFile(path.join(root, 'session-flags.json'), 'utf8'))
    assert.deepEqual(raw.disabled, {})
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------- v0.5.10（D175）：候选分诊与自动转正资格 ----------

test('v0.5.10（D175）：自动转正只认长期、逐字原文、事实/偏好/约定且非敏感', () => {
  const base = {
    id: 'c1',
    status: 'hypothesized',
    scope: 'durable',
    type: 'preference',
    claim_kind: 'preference',
    claim: '用户喜欢喝美式咖啡',
    quote: '我平时喝美式比较多',
    quote_source: 'model',
    tone: 'statement',
  }
  assert.deepEqual(autoAcceptCheck(base), { eligible: true, reason: 'high_confidence' })
  assert.equal(autoAcceptCheck({ ...base, scope: 'session' }).reason, 'session')
  assert.equal(autoAcceptCheck({ ...base, quote_source: 'missing' }).reason, 'no_verbatim_quote')
  assert.equal(autoAcceptCheck({ ...base, related_to: 'card-1' }).reason, 'related_to_card')
  assert.equal(autoAcceptCheck({ ...base, type: 'event' }).reason, 'type_not_allowed')
  assert.equal(autoAcceptCheck({ ...base, tone: 'uncertain' }).reason, 'uncertain_tone')
  assert.equal(autoAcceptCheck({ ...base, claim: '用户有抑郁症' }).reason, 'sensitive')
  assert.equal(autoAcceptCheck({ ...base, status: 'accepted' }).eligible, false)
})

test('v0.5.10（D175）：分诊把 session/无原话/不确定/需确认分开，自动候选单列', () => {
  const make = (id, patch) => ({
    id,
    status: 'hypothesized',
    scope: 'durable',
    type: 'fact',
    claim_kind: 'fact',
    claim: '用户有一条记忆' + id,
    quote: '这是用户说的原话内容',
    quote_source: 'model',
    tone: 'statement',
    ...patch,
  })
  const records = [
    make('a'),
    make('b', { scope: 'session' }),
    make('c', { quote: '', quote_source: 'missing' }),
    make('d', { tone: 'rhetorical' }),
    make('e', { claim: '用户在准备考试' }),
    make('f', { status: 'accepted' }),
  ]
  const result = triageCandidates(records)
  assert.equal(result.total, 5)
  assert.deepEqual(result.counts, { needs_review: 2, low_priority: 3 })
  assert.deepEqual(result.auto.eligible, ['a', 'e'])
  assert.equal(triageCandidate(records[1]).group, 'low_priority')
  assert.equal(triageCandidate(records[2]).group, 'low_priority')
  assert.equal(triageCandidate(records[3]).group, 'low_priority')
})

test('v0.5.10（D175）：北京时间自然日按 UTC+8 取日', () => {
  assert.equal(beijingDay('2026-11-29T15:59:59.000Z'), '2026-11-29')
  assert.equal(beijingDay('2026-11-29T16:00:00.000Z'), '2026-11-30')
  assert.equal(beijingDay('bad'), '')
})

test('v0.5.13（D178）：无原话/本次任务指令写入前软忽略，敏感与真实会话保留', async () => {
  const base = {
    status: 'hypothesized',
    scope: 'durable',
    type: 'preference',
    claim_kind: 'fact',
    tone: 'statement',
    quote: '',
    quote_source: 'missing',
  }
  const fragment = { ...base, claim: '用户entries 分布' }
  assert.equal(classifyCandidate(fragment).ignore, true)
  assert.deepEqual(classifyCandidate(fragment).signals.sort(), ['no_quote', 'no_related'])

  const longNoQuote = { ...base, claim: '用户比较关心这件事，但模型没有留下逐字原话。' }
  assert.equal(classifyCandidate(longNoQuote).ignore, true, '无原话不再要求短句或元信息词')

  const taskInstruction = {
    ...base,
    scope: 'session',
    claim: '用户要求助手只拟定提示词和方案、整理资料，不要亲自动手改动课件，会交给其他Agent处理。',
    quote: '再提醒一次，你不必亲自动手做，拟定提示词和方案、整理好资料就行了',
    quote_source: 'model',
  }
  assert.equal(classifyCandidate(taskInstruction).ignore, true, '本次会话的任务指令即使有原话也要忽略')
  assert.deepEqual(classifyCandidate(taskInstruction).signals.sort(), ['no_related', 'session_task'])

  assert.equal(classifyCandidate({ ...base, claim: '用户喜欢喝美式咖啡' }).ignore, true, '无原话一律不保留')
  assert.equal(classifyCandidate({ ...base, claim: '用户反馈：抑郁症' }).ignore, false, '敏感候选不自动忽略')
  assert.equal(classifyCandidate({ ...base, claim: '用户喜欢猫', quote: '我喜欢猫', quote_source: 'model' }).ignore, false, '有逐字原话的普通偏好保留')
  assert.equal(classifyCandidate({ ...base, claim: '用户entries 分布', related_to: 'card-1' }).ignore, false, '有关联卡不忽略')
  assert.equal(
    classifyCandidate({ ...base, scope: 'session', claim: '用户表示自己有点累了', quote: '我有点累了', quote_source: 'model', related_to: 'card-1' }).ignore,
    false,
    '真实会话状态不误伤',
  )
  assert.equal(
    classifyCandidate({ ...taskInstruction, related_to: 'card-1' }).ignore,
    false,
    '有关联卡的任务指令不由写前过滤处理',
  )
  assert.deepEqual(
    filterIgnoreCandidates([
      { ...fragment, id: 'c1' },
      { ...taskInstruction, id: 'c3' },
      { ...base, id: 'c2', claim: '用户喜欢猫', quote: '我喜欢猫', quote_source: 'model' },
    ]).map((x) => x.id),
    ['c1', 'c3'],
  )

  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-candidate-ignore-'))
  try {
    const store = new CandidateStore({ root })
    await store.init()
    const record = await store.add({
      sessionId: 's1',
      candidate: { ...fragment, claim: '用户entries 分布' },
      status: 'rejected',
      ignore: classifyCandidate(fragment),
    })
    assert.equal(record.status, 'rejected')
    assert.equal(record.decided_by, 'auto-ignore')
    assert.equal(record.ignore_rule, 'v0.5.13/no_quote_or_session_task')
    assert.deepEqual(record.ignore_signals.sort(), ['no_quote', 'no_related'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v0.5.14.1（P1）：显式捕获按来源任务书过滤，不误伤普通待确认', () => {
  const noQuote = classifyExplicitCandidate({
    claim: '用户实际数字与失败用例原文',
    quote: '',
    quote_source: 'missing',
    type: 'fact',
  })
  assert.equal(noQuote.ignore, true)
  assert.equal(noQuote.reason, 'explicit_meta_fragment')
  assert.equal(noQuote.rule, 'v0.5.14.1/explicit_task_source')

  assert.equal(
    classifyExplicitCandidate({ claim: '用户喜欢猫', quote: '我喜欢猫', quote_source: 'model', type: 'preference' }).ignore,
    false,
    '有原话的普通待确认项保留',
  )
  assert.equal(
    classifyExplicitCandidate({ claim: '用户实际数字与失败用例原文', quote: '记录实际数字与失败用例原文', quote_source: 'model', type: 'fact' }).ignore,
    false,
    '没有任务书上下文时，有原话的元信息句先保留',
  )

  const taskBook = '任务书：请检查并记录。验收步骤：记录实际数字与失败用例原文，不要动手改代码。'
  const direct = classifyExplicitCandidate(
    { claim: '用户实际数字与失败用例原文，不要动手', quote: '记录实际数字与失败用例原文，不要动手改代码', quote_source: 'model', type: 'fact' },
    { sourceText: taskBook },
  )
  assert.equal(direct.ignore, true, '直接落卡在任务书来源下必须忽略')
  assert.equal(direct.reason, 'explicit_task_instruction')
  assert.ok(direct.signals.includes('task_source'))

  const normal = classifyExplicitCandidate(
    { claim: '用户下周要交报告', quote: '我下周要交报告', quote_source: 'model', type: 'fact' },
    { sourceText: '记住：我下周要交报告' },
  )
  assert.equal(normal.ignore, false, '普通记忆不因“报告”二字被误杀')

  assert.equal(
    classifyExplicitCandidate(
      { claim: '用户反馈：抑郁症', quote: '任务书里提到抑郁症', quote_source: 'model', type: 'fact' },
      { sourceText: taskBook },
    ).ignore,
    false,
    '敏感候选即使来自任务书也不自动忽略',
  )
  assert.equal(
    classifyExplicitCandidate({ claim: '用户实际数字与失败用例原文', quote: '', quote_source: 'missing', related_to: 'card-1' }).ignore,
    false,
    '有关联卡的候选不自动忽略',
  )
})

test('v0.5.14（P1）：子代理判定认 header.origin / delegationDepth', () => {
  assert.equal(isSubagentSession({ header: { origin: 'subagent' } }), true)
  assert.equal(isSubagentSession({ header: { delegationDepth: 1 } }), true)
  assert.equal(isSubagentSession({ header: { origin: 'user' } }), false)
  assert.equal(isSubagentSession({ header: {} }), false)
  assert.equal(isSubagentSession({ header: { origin: 'subagent' } }, true), false)
  assert.equal(isSubagentSession(null), false)
})

// ---------- v0.7.1（外部测试反馈）：总开关/写开关关闭后必须停止自动落盘 ----------

test('v0.7.1：isWriteAllowed 检查总开关、写开关和会话开关', () => {
  assert.equal(isWriteAllowed({ enabled: true, writeEnabled: true }), true)
  assert.equal(isWriteAllowed({ enabled: false, writeEnabled: true }), false)
  assert.equal(isWriteAllowed({ enabled: true, writeEnabled: false }), false)
  assert.equal(isWriteAllowed({ enabled: false, writeEnabled: false }), false)
  assert.equal(isWriteAllowed(null), false)

  const flags = { isEnabled: (id) => id !== 'session-off' }
  assert.equal(isWriteAllowed({ enabled: true, writeEnabled: true }, 'session-on', flags), true)
  assert.equal(isWriteAllowed({ enabled: true, writeEnabled: true }, 'session-off', flags), false)
  assert.equal(isWriteAllowed({ enabled: false, writeEnabled: true }, 'session-on', flags), false)
})

async function waitForFile(file, timeoutMs = 2000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      await readFile(file)
      return true
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  return false
}

async function waitForAbsent(file, timeoutMs = 2000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      await readFile(file)
      await new Promise((resolve) => setTimeout(resolve, 20))
    } catch (err) {
      if (err.code === 'ENOENT') return true
      throw err
    }
  }
  return false
}

async function withAppliedMemory(initialSettings, fn, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-memory-apply-'))
  await writeFile(
    path.join(root, 'settings.json'),
    JSON.stringify({ searchIndexBackend: 'legacy', ...initialSettings }),
    'utf8',
  )
  if (options.prepare) await options.prepare({ root })
  const handlers = new Map()
  const disposers = []
  const commands = []
  const effect = (register) => {
    const dispose = register()
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  const ctx = {
    on(type, handler) {
      handlers.set(type, [...(handlers.get(type) || []), handler])
    },
    effect,
    inject(names, register) {
      const scope = {
        commands: {
          register(def) {
            commands.push(def)
            return () => {}
          },
        },
        effect,
      }
      register(scope)
    },
    get() {
      return null
    },
    logger: { info() {}, warn() {} },
  }
  apply(ctx, { memoryRoot: root })
  const emit = async (type, ...args) => {
    for (const handler of handlers.get(type) || []) await handler(...args)
  }
  const session = { id: 's1', header: {} }
  const emitUser = (seq, text) =>
    emit('session/event', session, { type: 'user/message', seq, data: { text } })
  const emitAssistant = (seq, text) =>
    emit('session/event', session, {
      type: 'assistant/message',
      seq,
      data: { message: { content: [{ type: 'text', text }] } },
    })
  const emitPreStep = async (text, messageId = `m-${Date.now()}`) => {
    const handler = (handlers.get('agent/pre-step') || [])[0]
    assert.ok(handler, '应注册 agent/pre-step 处理器')
    const message = {
      id: messageId,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }
    return handler(
      {
        agent: { session: { id: 's1', header: {} } },
        modelSelection: { provider: 'deepseek', model: 'deepseek-flash' },
      },
      async () => ({ kind: 'enter', messages: [message] }),
    )
  }
  const paths = {
    l3: path.join(root, 'staging', 'l3', 's1.json'),
    pending: path.join(root, 'self', 'user-digests', 'pending.jsonl'),
    sample: path.join(root, 'self', 'samples', 's1.jsonl'),
    cursor: path.join(root, 'staging', 'observe-s1.json'),
  }
  try {
    await fn({
      root,
      paths,
      emitUser,
      emitAssistant,
      emitPreStep,
      runCommand: (rawInput) => {
        const command = commands.find((item) => item.name === 'memory')
        assert.ok(command, '应注册 /memory 命令')
        return command.handler({ rawInput })
      },
    })
  } finally {
    while (disposers.length) {
      try {
        disposers.pop()()
      } catch {
        /* 测试清理不覆盖原始失败 */
      }
    }
    await rm(root, { recursive: true, force: true })
  }
}

test('v0.7.1：/memory off 后用户/助手消息不再写 L3、摘要指针和自我样本', async () => {
  await withAppliedMemory({}, async ({ paths, emitUser, emitAssistant, runCommand }) => {
    const result = await runCommand('off')
    assert.equal(result.kind, 'success')
    assert.match(result.text, /总开关已关闭/)

    await emitUser(1, '我养了一只猫，它叫年糕。')
    await emitAssistant(2, '年糕这个名字很可爱。')
    await new Promise((resolve) => setTimeout(resolve, 120))

    assert.equal(await waitForFile(paths.l3, 100), false)
    assert.equal(await waitForFile(paths.pending, 100), false)
    assert.equal(await waitForFile(paths.sample, 100), false)
    assert.equal(await waitForFile(paths.cursor, 100), false)
  })
})

test('v0.7.1：/memory write off 后用户/助手消息不再写 L3、摘要指针和自我样本', async () => {
  await withAppliedMemory({}, async ({ paths, emitUser, emitAssistant, runCommand }) => {
    const result = await runCommand('write off')
    assert.equal(result.kind, 'success')
    assert.match(result.text, /写入.*关闭/)

    await emitUser(1, '我养了一只猫，它叫年糕。')
    await emitAssistant(2, '年糕这个名字很可爱。')
    await new Promise((resolve) => setTimeout(resolve, 120))

    assert.equal(await waitForFile(paths.l3, 100), false)
    assert.equal(await waitForFile(paths.pending, 100), false)
    assert.equal(await waitForFile(paths.sample, 100), false)
    assert.equal(await waitForFile(paths.cursor, 100), false)
  })
})

test('v0.7.1：默认开启时用户/助手消息仍正常落盘（正例对照）', async () => {
  await withAppliedMemory({}, async ({ paths, emitUser, emitAssistant }) => {
    await emitUser(1, '我养了一只猫，它叫年糕。')
    assert.equal(await waitForFile(paths.l3), true, 'L3 应写入用户消息')
    assert.equal(await waitForFile(paths.pending), true, '摘要指针应写入待整理')

    await emitAssistant(2, '年糕这个名字很可爱。')
    assert.equal(await waitForFile(paths.sample), true, '自我样本应写入助手消息')
  })
})

test('v0.7.1：总开关关闭时启动清理不删过期 L3；开启时正常清理', async () => {
  const oldRecord = {
    sessionId: 'old',
    clues: [{ seq: 1, kind: 'user', text: '很久以前的话', at: new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString() }],
    updated_at: new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString(),
    lastConsolidatedSeq: 0,
  }
  const prepare = async ({ root }) => {
    const dir = path.join(root, 'staging', 'l3')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'old.json'), JSON.stringify(oldRecord), 'utf8')
  }

  await withAppliedMemory(
    { enabled: false, l3MaxAgeDays: 1 },
    async ({ root, runCommand }) => {
      await runCommand('status')
      await new Promise((resolve) => setTimeout(resolve, 120))
      assert.equal(await waitForFile(path.join(root, 'staging', 'l3', 'old.json'), 100), true)
    },
    { prepare },
  )

  await withAppliedMemory(
    { l3MaxAgeDays: 1 },
    async ({ root, runCommand }) => {
      await runCommand('status')
      assert.equal(await waitForAbsent(path.join(root, 'staging', 'l3', 'old.json')), true)
    },
    { prepare },
  )
})

test('v0.7.2（D197）：总开关关闭后 pre-step 不再注入 memory-notice（显式记录与解析失败两条路径）', async () => {
  await withAppliedMemory({}, async ({ runCommand, emitPreStep }) => {
    const off = await runCommand('off')
    assert.equal(off.kind, 'success')

    const explicit = await emitPreStep('记住：用户喜欢美式咖啡', 'm-explicit')
    assert.equal(explicit.kind, 'enter')
    assert.equal(explicit.messages.length, 1)
    assert.equal(explicit.messages.some((message) => message.source?.kind === 'memory-notice'), false)

    // 日志里的 capture.miss 形状：普通句子含“记录”，但不是显式记录请求。
    const miss = await emitPreStep('这是今天的会议记录。', 'm-miss')
    assert.equal(miss.kind, 'enter')
    assert.equal(miss.messages.length, 1)
    assert.equal(miss.messages.some((message) => message.source?.kind === 'memory-notice'), false)
  })
})

test('v0.7.2（D197）：总开关开着但写关闭时，显式记录仍给出“写入已关闭”提示', async () => {
  await withAppliedMemory({}, async ({ runCommand, emitPreStep }) => {
    const writeOff = await runCommand('write off')
    assert.equal(writeOff.kind, 'success')

    const decision = await emitPreStep('记住：用户喜欢美式咖啡', 'm-write-off')
    const notice = decision.messages.find((message) => message.source?.kind === 'memory-notice')
    assert.ok(notice, '写关闭但总开关仍开时，应保留提示')
    assert.match(notice.content[0].text, /写入已关闭|记忆写入当前关闭/)
  })
})
