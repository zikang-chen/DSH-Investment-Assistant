import type { CapitalStore } from './capital/ledger.js'
import { EVENT_TYPES, type EventType } from './capital/types.js'
/** Read-only ledger query shared by the page and tests; never records a transaction. */
export function capitalTransactionsRead(store: CapitalStore, params: URLSearchParams) {
  const eventType = params.get('eventType') || undefined
  if (eventType && !(EVENT_TYPES as readonly string[]).includes(eventType)) throw new Error('无效的流水类型')
  const from = params.get('from') || undefined, to = params.get('to') || undefined
  for (const date of [from, to]) {
    if (!date) continue
    const parsed = new Date(`${date}T00:00:00Z`)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.valueOf()) || parsed.toISOString().slice(0,10) !== date) throw new Error('日期格式须为有效的 YYYY-MM-DD')
  }
  if (from && to && from > to) throw new Error('起始日期须早于结束日期')
  const limit = Number(params.get('limit') || 100)
  if (!Number.isInteger(limit) || limit < 1 || limit > 5000) throw new Error('limit 只支持 1–5000')
  const offset = Number(params.get('offset') || 0)
  const order = params.get('order') || 'desc'
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset 必须是非负整数')
  if (order !== 'asc' && order !== 'desc') throw new Error('order 只支持 asc / desc')
  return { ok: true, ...store.queryEvents({ accountId: params.get('accountId') || undefined, assetId: params.get('assetId') || undefined,
    eventType: eventType as EventType | undefined, from, to, limit, offset, order }) }
}
