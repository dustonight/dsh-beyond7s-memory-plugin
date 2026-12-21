// 关系域常驻（M1.2 第二批）：称呼、约定、边界等"每轮都该知道"的薄层记忆。
// 设计依据：01 §5.2（关系域常驻 ≤3 条、每条 ≤60 字符）、02 D97（存储统一"用户"、不自动替换称呼，
//   由模型按称呼卡自主决定怎么称呼）、§8.3（状态契约：读关闭/隐藏态不注入）。
// 说明：常驻走 system 段而不是 pre-step 消息——不占会话历史、不会被 bili 折叠、每轮重建。

import { scoreCard } from './salience.js'

export const RELATION_HEADER = '[[MEMORY_RELATION]]'
const MAX_ITEMS = 3
const MAX_CHARS = 60

// 选卡：只取关系域 active 卡，按 salience 排序取前 3 条。
export function pickRelationCards(store, settings = {}) {
  if (settings.enabled === false || settings.readEnabled === false) return []
  const cards = store.listCards({ status: 'active' }).filter((card) => card.domain === 'relation')
  return cards
    .map((card) => ({ card, ...scoreCard(card, store.statsFor(card.id)) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_ITEMS)
}

// 渲染成 system 段里的一小段；没有关系卡就返回空串（不留空标题）。
export function renderRelationBlock(picked) {
  if (!Array.isArray(picked) || picked.length === 0) return ''
  const lines = []
  for (const item of picked) {
    const body = String((item.card && item.card.body) || '').replace(/\s+/g, ' ').trim()
    if (!body) continue
    const text = body.length > MAX_CHARS ? `${body.slice(0, MAX_CHARS)}…` : body
    lines.push(`- ${text}`)
  }
  if (lines.length === 0) return ''
  return [
    RELATION_HEADER,
    '（关系记忆：你和用户之间确认过的事，每轮都作参考。用自然的方式体现，不要机械复述；称呼是可用选项，不必每轮都带——用户没提及、语境也不需要时，自然带过即可。）',
    ...lines,
  ].join('\n')
}
