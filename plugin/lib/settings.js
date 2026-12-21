// 插件设置：写在记忆根目录 settings.json，纯 JSON、可手工编辑、带默认值合并。
// 设计依据：01 §8（控制面：三级作用域 + 读写分离）；M1 先做全局级。
// v0.3.10（P88）：严格校验——非法值不再被静默转成 true / 0，而是保留原值并记入 skipped。

import path from 'node:path'
import { atomicWrite, readText } from './util.js'

export const DEFAULT_SETTINGS = {
  enabled: true, // 总开关：关 = 不读不写
  readEnabled: true, // 读：检索 + 注入
  writeEnabled: true, // 写：捕获 + 巩固
  includeSubagents: false, // 子代理默认排除（D10）
  retrievalEffort: 'balanced', // economy | balanced | thorough（D62）
  // v0.5.15（D182）：全文索引后端。sqlite 默认；构建失败时运行时临时回退 legacy。
  searchIndexBackend: 'sqlite', // sqlite | legacy
  // 开发期注入预算（D111）：L1 直注期临时 500 字符（P50 时间标注需要空间）；L2/D109 落地后回落到 300。
  injectionBudgetChars: 500, // 每轮注入预算（字符）
  maxInjectionItems: 4,
  // 兜底注入：无命中时也塞一条高权重记忆。默认关——试用报告指出无关兜底会污染对话。
  allowFallback: false,
  // 独立面板端口（0 = 由系统分配；启动后写回实际端口，便于下次复用）。
  panelPort: 0,
  // 隐式观察（M1.1 P2 / v0.3.4 P44）：轻量模型后台观察对话里的候选记忆；需先拿到可用模型路由才会真正调用。
  observeEnabled: true,
  // 触发口径（v0.3.4 P44）：按真实用户消息条数触发，而不是按 turn 数——短对话也能在信息量足够时被观察。
  observeEveryUserMessages: 4,
  // 会话结束（session/disposed）补跑一次收尾观察（D107：尊重用户主权，可关）。
  observeOnSessionEnd: true,
  // 少于该 turn 数的会话不做收尾观察（默认 1 = 所有会话都补）。
  observeMinTurns: 1,
  observeMaxInputChars: 2000, // 观察时送入模型的输入上限（字符，P88 起真正生效）
  observeMaxCandidates: 3, // 每次观察最多生成候选条数（D113，范围 1-5；调高更耗 token 也更易截断）
  // 事件类记忆过期窗口（天，P50/D111）：超过后不注入（保留卡片与审计），被再次提起可恢复。
  eventExpiryDays: 7,
  // 检索最低分：低于该分数的命中不注入（M1 复盘 B07 检索卫生）。
  retrievalMinScore: 0.15,
  // P84/D132：抹除「合并结果卡」时如何处理被合并的原卡。
  //   block   = 拒绝并提示（先撤销合并，或改用 cascade）；开发版默认。
  //   cascade = 连同原卡一起抹除（正式发布默认）。
  purgeMergedPolicy: 'block',
  // ==== v0.4.0 L2 第一批（docs/31 §3；D128/D135-D140）====
  // 记忆操作权限：决定"模型判断完之后能动多少"，与检索档位 retrievalEffort 是两个维度。
  memoryAutonomy: 'balanced', // consult | balanced | autonomous | sovereign（D128）
  l2InjectionEnabled: false, // L2 是否注入；冷启动生成后默认关，用户确认再开
  sensitiveRecallEnabled: true, // 里画像/敏感内容是否可按需调用（D136）
  stateWindowDays: 7, // 现状画像（state.md）聚焦窗口（D140）
  workQuietDays: 14, // 工作画像静默阈值（D140）
  // v0.5.6（D170）：画像两段式老化 + 自动重写。
  l2AgingEnabled: true, // 两段式老化总开关
  l2StaleDays: 60, // 超过多少天未提及 → 降一级置信
  l2ArchiveDays: 120, // 超过多少天未提及 → 归档（可恢复）
  l2MentionBoost: 1.5, // 90 天内提及 ≥3 次：等效年龄除以 1.5（慢老化）
  l2MentionDecay: 0.75, // 90 天内一次没提：等效年龄除以 0.75（快老化）
  l2AutoRewriteEnabled: false, // 画像自动重写总开关；第一版默认关
  l2RewriteMinDays: 7, // 两次自动重写至少隔几天
  l2RewriteMinNewCards: 20, // 至少新增多少条 L1 才触发自动重写
  // 整理记忆 2.0 的批次与预算（D138）
  mergeBatchSize: 10, // 每轮最多处理多少对合并候选
  mergePairsPerCall: 10, // 单次模型调用最多判多少对
  maxModelCalls: 4, // 每轮模型调用上限（合并 1 + L2 归纳 1 + 自查 1；余量 1）
  maxModelTokens: 10000, // 每轮 token 上限
  maxModelSeconds: 120, // 每轮时长上限（秒）
  coldStartMaxCalls: 2, // 冷启动（首次生成 L2）调用上限
  coldStartMaxTokens: 30000, // 冷启动 token 上限
  coldStartMaxSeconds: 180, // 冷启动时长上限（秒）
  l2InferMaxItems: 30, // 每轮 L2 归纳最多读多少条素材
  auditBatchSize: 12, // 模型自查每批最多看多少条卡/候选（v0.4.8.8 P142：每批各 12 条，卡与候选按块配对调用）
  auditThinking: false, // v0.4.8.6（P139）：整理记忆是否允许模型思考；关=更快更省，开=可能更准
  // v0.4.8.7（P141/D150）：整理记忆自查的输出额度（tokens）；思考与正文共用（DSH 只有一个 maxTokens），范围 1000-30000。
  auditMaxTokens: 5000,
  // v0.4.8.8（P143/D151）：整理记忆单批调用超时（秒）。开思考时 45 秒常被掐断，可调到 300；范围 10-300。
  auditTimeoutSeconds: 45,
  // v0.5.10（D175）：候选分诊与保守自动转正。分诊只影响展示；自动转正默认关。
  candidateTriageEnabled: true,
  candidateAutoAcceptEnabled: false,
  candidateAutoAcceptDailyMax: 10,
  // 整理记忆 2.0 的触发与调度（D122/D137）
  organizeAutoEnabled: false, // 自动整理总开关；开发期默认关，只手动
  organizeIdleMinutes: 10, // 空闲达到多少分钟允许自动整理
  organizeWindowStart: '03:00', // 每日谷时窗口起
  organizeWindowEnd: '06:00', // 每日谷时窗口止
  organizeDailyMaxRuns: 1, // 每日自动整理最多几次
  organizeMinDaysBetween: 1, // 两次自动整理至少隔几天
  dormantAfterDays: 15, // 休眠阈值（天）；不注入不检索，可唤醒（D119）
  // ==== v0.4.5 L3 退出机制（P108/P109；D141）====
  // L3 只是线索缓存，不是事实源：巩固成功后必须清理已处理线索，否则会无限膨胀。
  l3RetainConsolidated: 5, // 每个会话巩固后保留多少条"已处理"线索（便于上下文/调试；0=全部清理）
  l3MaxAgeDays: 60, // 超过多少天未更新的会话整体清理（原文在 L0，可重建；启动时执行）
  // ==== v0.5.0 自我区（docs/47、docs/48 §4.3；D156/D159/D160）====
  selfAreaEnabled: true, // 自我区总开关：关=不生成不注入（面板只读保留）
  // v0.6.0（D185）：用户设定的性格基底，只给自我任务当写作方向；AI 不能自己改。
  selfPersonality: '',
  selfActivityMode: 'offpeak', // offpeak | weekend | anytime | window（谷时口径见 docs/47 §4.4）
  selfHolidayDates: [], // 覆盖/补充内置 2026 法定节假日表（YYYY-MM-DD，不联网）
  selfScanMaxTokens: 3000, // 摘要粗读单次输出上限（用户可调）
  selfScanTimeoutSeconds: 90, // 摘要粗读超时（秒，用户可调）
  selfScanThinking: false, // 粗读是否开思考（默认关，避免推理吃光额度）
  selfWindowStart: '01:00', // 仅 window 模式生效
  selfWindowEnd: '06:00',
  selfInjectionEnabled: true, // 是否常驻注入自我摘要
  selfInjectBudgetChars: 150, // 自我摘要独立注入预算（字符）
  diaryFreqMinDays: 1,
  diaryFreqMinTimes: 1,
  diaryFreqMaxDays: 1,
  diaryFreqMaxTimes: 1,
  dreamFreqMinDays: 7,
  dreamFreqMinTimes: 1,
  dreamFreqMaxDays: 7,
  dreamFreqMaxTimes: 1,
  diaryMaxTokens: 1500,
  dreamMaxTokens: 2000,
  // v0.5.5（D169）：自我区的用户消息摘要与按需深读预算（三个数字均可由用户改）
  selfDigestMaxTokens: 400,
  selfDigestMaxMessages: 20,
  selfDeepReadMax: 5,
  selfReviewMode: 'with-journal', // with-journal | weekly
  // 自我回顾（self-review）独立频率：默认每周 1 次（docs/47 §十.4）。
  reviewFreqMinDays: 7,
  reviewFreqMinTimes: 1,
  reviewFreqMaxDays: 7,
  reviewFreqMaxTimes: 1,
}

const ENUM_SETTINGS = {
  retrievalEffort: ['economy', 'balanced', 'thorough'],
  searchIndexBackend: ['sqlite', 'legacy'],
  purgeMergedPolicy: ['block', 'cascade'],
  memoryAutonomy: ['consult', 'balanced', 'autonomous', 'sovereign'],
  selfActivityMode: ['offpeak', 'weekend', 'anytime', 'window'],
  selfReviewMode: ['with-journal', 'weekly'],
}

const INTEGER_SETTINGS = new Set([
  'maxInjectionItems',
  'panelPort',
  'observeMaxCandidates',
  'observeEveryUserMessages',
  'observeMinTurns',
  'stateWindowDays',
  'workQuietDays',
  'l2StaleDays',
  'l2ArchiveDays',
  'l2RewriteMinDays',
  'l2RewriteMinNewCards',
  'mergeBatchSize',
  'mergePairsPerCall',
  'maxModelCalls',
  'maxModelTokens',
  'maxModelSeconds',
  'coldStartMaxCalls',
  'coldStartMaxTokens',
  'coldStartMaxSeconds',
  'l2InferMaxItems',
  'auditBatchSize',
  'auditMaxTokens',
  'auditTimeoutSeconds',
  'candidateAutoAcceptDailyMax',
  'organizeIdleMinutes',
  'organizeDailyMaxRuns',
  'organizeMinDaysBetween',
  'dormantAfterDays',
  'l3RetainConsolidated',
  'l3MaxAgeDays',
  // v0.5.0 自我区
  'selfScanMaxTokens',
  'selfScanTimeoutSeconds',
  'selfInjectBudgetChars',
  'diaryFreqMinDays',
  'diaryFreqMinTimes',
  'diaryFreqMaxDays',
  'diaryFreqMaxTimes',
  'dreamFreqMinDays',
  'dreamFreqMinTimes',
  'dreamFreqMaxDays',
  'dreamFreqMaxTimes',
  'reviewFreqMinDays',
  'reviewFreqMinTimes',
  'reviewFreqMaxDays',
  'reviewFreqMaxTimes',
  'diaryMaxTokens',
  'dreamMaxTokens',
  // v0.5.5（D169）
  'selfDigestMaxTokens',
  'selfDigestMaxMessages',
  'selfDeepReadMax',
])
const TIME_SETTINGS = new Set(['organizeWindowStart', 'organizeWindowEnd', 'selfWindowStart', 'selfWindowEnd'])
// v0.4.8.7（P141）：少数整数键有安全区间，越界直接拒绝（避免预算被调到 0 或天价）。
const RANGE_SETTINGS = {
  auditMaxTokens: [1000, 30000],
  auditTimeoutSeconds: [10, 300],
  // v0.5.10（D175）：自动转正每日上限
  candidateAutoAcceptDailyMax: [1, 50],
  // v0.5.0 自我区（docs/48 §4.3）
  selfScanMaxTokens: [1000, 8000],
  selfScanTimeoutSeconds: [30, 300],
  selfInjectBudgetChars: [0, 500],
  diaryFreqMinDays: [1, 30],
  diaryFreqMinTimes: [1, 10],
  diaryFreqMaxDays: [1, 30],
  diaryFreqMaxTimes: [1, 10],
  dreamFreqMinDays: [1, 30],
  dreamFreqMinTimes: [1, 10],
  dreamFreqMaxDays: [1, 30],
  dreamFreqMaxTimes: [1, 10],
  reviewFreqMinDays: [1, 90],
  reviewFreqMinTimes: [1, 10],
  reviewFreqMaxDays: [1, 90],
  reviewFreqMaxTimes: [1, 10],
  diaryMaxTokens: [500, 8000],
  dreamMaxTokens: [500, 8000],
  // v0.5.5（D169）：摘要调用独立预算；深读上限默认 5，最多 5。
  selfDigestMaxTokens: [100, 2000],
  selfDigestMaxMessages: [1, 20],
  selfDeepReadMax: [1, 5],
  // v0.5.6（D170）
  l2StaleDays: [7, 365],
  l2ArchiveDays: [30, 730],
  l2MentionBoost: [1, 3],
  l2MentionDecay: [0.25, 1],
  l2RewriteMinDays: [1, 90],
  l2RewriteMinNewCards: [1, 200],
}
const NUMBER_SETTINGS = new Set([
  'injectionBudgetChars',
  'observeMaxInputChars',
  'eventExpiryDays',
  'retrievalMinScore',
])

function coerce(key, value) {
  const defaultValue = DEFAULT_SETTINGS[key]
  if (typeof defaultValue === 'boolean') {
    // P98（v0.3.12）：只接受真正的 JSON 布尔。'false'/1/0 这类"看起来像布尔"的值
    // 一律拒绝并记入 skipped——此前 Boolean('false') === true 造成过惊吓，
    // 而字符串化的 0/1 同样容易被误读，宁可让调用方改对类型。
    return typeof value === 'boolean' ? { ok: true, value } : { ok: false }
  }
  if (typeof defaultValue === 'number') {
    // P100（v0.3.13）：数字键只接受真正的 JSON number。验收发现 '5' 这种数字字符串
    // 会被 Number() 悄悄接受——与 P98 布尔口径不一致，统一为"只认真类型"。
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return { ok: false }
    if (INTEGER_SETTINGS.has(key) && !Number.isInteger(value)) return { ok: false }
    const range = RANGE_SETTINGS[key]
    if (range && (value < range[0] || value > range[1])) return { ok: false }
    return { ok: true, value }
  }
  if (ENUM_SETTINGS[key]) {
    return ENUM_SETTINGS[key].includes(value) ? { ok: true, value } : { ok: false }
  }
  // v0.5.0（docs/48 §4.3）：数组键（目前只有 selfHolidayDates）只接受 YYYY-MM-DD 字符串数组。
  if (Array.isArray(defaultValue)) {
    if (!Array.isArray(value) || value.length > 400) return { ok: false }
    if (!value.every((v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v))) return { ok: false }
    return { ok: true, value }
  }
  if (TIME_SETTINGS.has(key)) {
    // 谷时窗口：只接受 HH:MM 24 小时制字符串。
    if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return { ok: false }
    return { ok: true, value }
  }
  if (key === 'selfPersonality') {
    return typeof value === 'string' ? { ok: true, value: value.slice(0, 500) } : { ok: false }
  }
  if (typeof defaultValue === 'string') return { ok: true, value: String(value) }
  return { ok: false }
}

export class SettingsStore {
  constructor({ root }) {
    this.file = path.join(root, 'settings.json')
    this.settings = { ...DEFAULT_SETTINGS }
    this.skipped = []
  }

  async load() {
    const text = await readText(this.file, '')
    if (text) {
      try {
        const parsed = JSON.parse(text)
        const merged = { ...DEFAULT_SETTINGS }
        const skipped = []
        for (const [key, value] of Object.entries(parsed && typeof parsed === 'object' ? parsed : {})) {
          if (!(key in DEFAULT_SETTINGS)) continue
          const result = coerce(key, value)
          if (result.ok) merged[key] = result.value
          else skipped.push(key)
        }
        this.settings = merged
        this.skipped = skipped
      } catch {
        /* 坏文件回落到默认值，不阻塞启动 */
      }
    }
    return this.settings
  }

  get() {
    return { ...this.settings }
  }

  async update(patch) {
    const next = { ...this.settings }
    const skipped = []
    for (const [key, value] of Object.entries(patch || {})) {
      if (!(key in DEFAULT_SETTINGS)) continue
      const result = coerce(key, value)
      if (result.ok) next[key] = result.value
      else skipped.push(key)
    }
    this.settings = next
    this.skipped = skipped
    await atomicWrite(this.file, JSON.stringify(next, null, 2) + '\n')
    return { settings: this.get(), skipped }
  }
}
