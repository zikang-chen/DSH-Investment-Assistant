/** Bounded Eastmoney valuation history. No price-percentile substitution or inferred dividend history. */
import { valuationPercentile } from './eastmoney-f10.js'
export const VALUATION_HISTORY_URL = 'https://datacenter-web.eastmoney.com/api/data/v1/get'
export interface ValuationHistoryPoint {
  date: string; peTtm: number | null; peLyr: number | null; peAnnualized: number | null; pb: number | null
  dividendYieldTtm: number | null; bpsReported: number | null; bpsImplied: number | null
  close: number | null; marketCap: number | null; circulatingAMarketCap: number | null
}
export interface ValuationHistoryOptions {
  start?: string; end?: string; frequency?: 'daily' | 'weekly'; maxPages?: number
  signal?: AbortSignal; fetch?: typeof globalThis.fetch; now?: () => number
}
export function valuationDay(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{4}-\d{2}-\d{2})(?: 00:00:00)?$/.exec(value)
  if (!match) return null
  const date = new Date(`${match[1]}T00:00:00Z`)
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0,10) === match[1] ? match[1]! : null
}
const number = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '' || value === '-' || value === '--') return null
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value))) throw new Error('估值数值字段格式变化，拒绝猜测')
  const result = Number(value); if (!Number.isFinite(result)) throw new Error('估值数值不是有限数字')
  return result
}
export function normalizeValuationHistoryPage(raw: unknown, code: string, start: string, end: string) {
  const json = raw as { success?: boolean; message?: string; result?: { data?: Record<string, unknown>[]; count?: number; pages?: number } }
  if (!json || json.success !== true || !Array.isArray(json.result?.data)) throw new Error(`估值历史来源失败：${json?.message ?? '契约无有效列表'}`)
  const rows = json.result.data.map(row => {
    if (row.SECURITY_CODE !== code || (row.SECUCODE !== undefined && row.SECUCODE !== `${code}.${/^(6|9)/.test(code) ? 'SH' : /^(4|8)/.test(code) ? 'BJ' : 'SZ'}`)) throw new Error('估值历史代码与请求不一致')
    const date = valuationDay(row.TRADE_DATE)
    if (!date || date < start || date > end) throw new Error('估值历史日期无效或超出请求窗口')
    const close = number(row.CLOSE_PRICE), pb = number(row.PB_MRQ)
    const point: ValuationHistoryPoint = {
      date, close, peTtm: number(row.PE_TTM), peLyr: number(row.PE_LYR), peAnnualized: number(row.PE_LAR), pb,
      dividendYieldTtm: number(row.DIVIDEND_YIELD_TTM), bpsReported: number(row.BPS),
      bpsImplied: close !== null && pb !== null && close > 0 && pb > 0 && Number.isFinite(close / pb) ? close / pb : null,
      marketCap: number(row.TOTAL_MARKET_CAP), circulatingAMarketCap: number(row.NOTLIMITED_MARKETCAP_A),
    }
    return point
  })
  const total = json.result.count, pages = json.result.pages
  if (!Number.isSafeInteger(total) || total! < 0 || !Number.isSafeInteger(pages) || pages! < 0) throw new Error('估值来源缺少有效分页元数据')
  if (rows.some((row,i) => i > 0 && row.date >= rows[i-1]!.date)) throw new Error('估值来源日期重复或未按降序返回')
  return { rows, total: total!, pages: pages!, name: String(json.result.data[0]?.SECURITY_NAME_ABBR ?? code) }
}
async function boundedJson(url: URL, fetcher: typeof fetch, signal: AbortSignal) {
  const response = await fetcher(url, { signal, redirect: 'error', headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://data.eastmoney.com/' } })
  if (!response.ok || response.redirected) { await response.body?.cancel(); throw new Error(`估值来源 HTTP ${response.status}`) }
  if (!response.body) throw new Error('估值来源空响应')
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let bytes = 0
  try {
    for (;;) { const part = await reader.read(); if (part.done) break; bytes += part.value.byteLength; if (bytes > 3_000_000) { await reader.cancel(); throw new Error('估值响应超过3MB预算') }; chunks.push(part.value) }
  } finally { reader.releaseLock() }
  const joined = new Uint8Array(bytes); let offset = 0; for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.length }
  return JSON.parse(new TextDecoder().decode(joined)) as unknown
}
export function weeklyValuations(rows: ValuationHistoryPoint[]): ValuationHistoryPoint[] {
  const weeks = new Map<string, ValuationHistoryPoint>()
  for (const row of rows) {
    const date = new Date(`${row.date}T00:00:00Z`), day = date.getUTCDay() || 7
    date.setUTCDate(date.getUTCDate() - day + 1)
    weeks.set(date.toISOString().slice(0,10), row)
  }
  return [...weeks.values()]
}
export async function fetchValuationHistory(code: string, options: ValuationHistoryOptions = {}) {
  if (!/^(?:60|68|00|30|43|83|87|92)\d{4}$/.test(code)) throw new Error('估值历史仅支持明确的6位A股股票代码')
  const now = options.now?.() ?? Date.now(), today = new Date(now + 8 * 3600_000).toISOString().slice(0,10)
  const defaultStart = new Date(`${today}T00:00:00Z`); defaultStart.setUTCFullYear(defaultStart.getUTCFullYear() - 10)
  const start = options.start ?? defaultStart.toISOString().slice(0,10), end = options.end ?? today
  if (!valuationDay(start) || !valuationDay(end) || start > end || end > today) throw new Error('估值日期须有效、起止有序，且不能使用未来数据')
  const maxPages = options.maxPages ?? 3
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 5) throw new Error('maxPages只支持1—5；每页最多2000条，不无限翻页')
  const frequency = options.frequency ?? 'weekly'
  if (!['daily','weekly'].includes(frequency)) throw new Error('frequency只支持daily/weekly')
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(new Error('估值历史整轮45秒超时')),45000)
  const abort = () => controller.abort(options.signal?.reason); options.signal?.addEventListener('abort',abort,{once:true})
  const raw: ValuationHistoryPoint[] = [], urls: string[] = []; let sourceTotal = 0, sourcePages = 0, name = code
  try {
    options.signal?.throwIfAborted()
    for (let page = 1; page <= maxPages; page++) {
      controller.signal.throwIfAborted()
      const url = new URL(VALUATION_HISTORY_URL)
      const suffix = /^(6|9)/.test(code) ? 'SH' : /^(4|8)/.test(code) ? 'BJ' : 'SZ'
      const params = { reportName: 'RPT_VALUEANALYSIS_DET', columns: 'ALL', filter: `(SECUCODE="${code}.${suffix}")(TRADE_DATE>='${start}')(TRADE_DATE<='${end}')`, pageNumber: String(page), pageSize: '2000', sortColumns: 'TRADE_DATE', sortTypes: '-1', source: 'WEB', client: 'WEB' }
      for (const [key,value] of Object.entries(params)) url.searchParams.set(key,value)
      const request = new AbortController(), requestTimer = setTimeout(() => request.abort(new Error('估值单请求12秒超时')),12000)
      const cancel = () => request.abort(controller.signal.reason); controller.signal.addEventListener('abort',cancel,{once:true})
      let result: unknown
      try { result = await boundedJson(url, options.fetch ?? globalThis.fetch, request.signal) } finally { clearTimeout(requestTimer); controller.signal.removeEventListener('abort',cancel) }
      const part = normalizeValuationHistoryPage(result,code,start,end)
      if (page > 1 && (part.total !== sourceTotal || part.pages !== sourcePages || (part.rows[0] && raw.at(-1) && part.rows[0].date >= raw.at(-1)!.date))) throw new Error('估值分页边界或总数变化，拒绝拼接不一致快照')
      sourceTotal = part.total; sourcePages = part.pages; name = part.name; raw.push(...part.rows); urls.push(String(url))
      if (page >= part.pages) break
    }
  } finally { clearTimeout(timer); options.signal?.removeEventListener('abort',abort) }
  raw.reverse()
  if (new Set(raw.map(row => row.date)).size !== raw.length) throw new Error('估值历史跨页日期重复')
  const rows = frequency === 'weekly' ? weeklyValuations(raw) : raw
  const asOf = rows.at(-1)?.date ?? null, truncated = raw.length < sourceTotal
  const percentiles = Object.fromEntries((['peTtm','pb'] as const).map(metric => [metric, valuationPercentile(rows.map(row => ({ date: row.date, value: row[metric] ?? undefined })), { metric, windowDays: Math.max(1, Math.floor((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000)), minSamples: 60, asOf: asOf ?? undefined })]))
  return { ok: true, code, name, source: '东方财富估值分析聚合', sourceUrl: VALUATION_HISTORY_URL, sourceUrls: urls,
    fetchedAt: new Date(now).toISOString(), asOf, frequency, requested: { start, end },
    coverage: { firstDate: rows[0]?.date ?? null, lastDate: asOf, dailySourceRows: raw.length, sourceTotal, pagesFetched: urls.length, sourcePages, truncated, rangeStatus: truncated ? 'partial' : rows.length ? 'observed' : 'no-data', note: '仅覆盖来源实际提供的期间；全量分页不证明来源含上市以来或完整10年。周频取各周最后可得交易日。' },
    fields: { peTtm: 'PE_TTM，倍', peLyr: 'PE_LYR，倍；未提供为null', peAnnualized: 'PE_LAR，倍；年化口径不冒充静态PE_LYR', pb: 'PB_MRQ，倍', close: 'CLOSE_PRICE，CNY元/股，源侧收盘价', bpsReported: 'BPS，CNY元/股，源未提供为null', bpsImplied: 'close/PB，仅隐含值，非已核财报每股净资产', dividendYieldTtm: 'DIVIDEND_YIELD_TTM，%；源未提供为null', marketCap: 'TOTAL_MARKET_CAP，CNY元', circulatingAMarketCap: 'NOTLIMITED_MARKETCAP_A，CNY元，仅流通A股' },
    rows, percentiles, warnings: ['PE/PB分位只用正有效值和实际样本；不是价格分位，不是买卖结论。', 'PB变化归因还需同口径每股净资产/复权/公司行动；仅有分位不能区分价格与净资产驱动。', 'PE_LYR、股息率TTM和财报BPS未在已核真实响应中出现，不能补成PE_LAR、现时股息率或推算财报值。', ...(truncated ? ['已达页数预算，样本截断，不能称完整历史。'] : [])] }
}
