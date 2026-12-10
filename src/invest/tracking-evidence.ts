import { fundNavDay } from '../data/fund-nav.js'
import { DEFAULT_UA } from '../data/http.js'
import type { FinanceDataService } from '../data/service.js'
import { fetchValuationHistory, valuationDay } from '../data/valuation-history.js'
import {
  financialTrackingMetrics, isTrackingDay, trackableAsset, trackingDay,
  type TrackingAsset, type TrackingEvidenceReader, type TrackingMetric, type TrackingSample,
} from './tracking-model.js'

type Evidence = Partial<Record<TrackingMetric, TrackingSample>>
type Row = Record<string, unknown>
type Exchange = 'SH' | 'SZ'
const DAY = 86_400_000
const CN_OFFSET = 8 * 3_600_000
const MAX_CLOSE_AGE = 8 // Align with the tracker; longer breaks remain unknown.
const READ_TIMEOUT_MS = 16_000
const QUARTER_END = /-(?:03-31|06-30|09-30|12-31)$/
const FINANCIAL_FIELDS = {
  revenueYoYPct: 'TOTALOPERATEREVETZ', profitYoYPct: 'PARENTNETPROFITTZ',
  roePct: 'ROEJQ', debtRatioPct: 'ZCFZL',
} as const

const object = (v: unknown): Row => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Row : {}
const age = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / DAY
const shift = (day: string, days: number) => new Date(Date.parse(day) + days * DAY).toISOString().slice(0, 10)
const sample = (value: number, asOf: string, source: string, period?: string): TrackingSample =>
  period ? { value, asOf, source, period } : { value, asOf, source }
function numeric(raw: unknown): number | undefined {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(raw))) return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}
async function unavailableOnError<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try { return await fn() } catch { return undefined }
}

function tradingFlag(v: unknown): boolean | undefined {
  if (v === true || v === 'true' || v === 1 || v === '1' || v === '是') return true
  if (v === false || v === 'false' || v === 0 || v === '0' || v === '否') return false
  return undefined
}

/** Adjacent dates with no compatible calendar row do not establish holidays. */
async function latestCompletedDay(finance: FinanceDataService, now: Date, signal: AbortSignal): Promise<string | undefined> {
  const today = trackingDay(now), local = new Date(now.getTime() + CN_OFFSET)
  const pastClose = local.getTime() - Date.parse(today) > 15 * 3_600_000
  const cutoff = pastClose ? today : shift(today, -1), start = shift(today, -MAX_CLOSE_AGE)
  const res = await finance.westock<unknown>('trade_calendar', { start, end: cutoff, tradingOnly: false, limit: 9 }, signal)
  if (res.ok !== true || res.provider !== 'ws_trade_calendar' || !Array.isArray(res.data) || res.data.length > 9) return undefined
  const calendar = new Map<string, boolean>()
  for (const raw of res.data) {
    const row = object(raw), day = row.date, trading = tradingFlag(row.isTrading)
    if (!isTrackingDay(day) || day < start || day > cutoff || trading === undefined || calendar.has(day)) return undefined
    calendar.set(day, trading)
  }
  for (let day = cutoff; day >= start; day = shift(day, -1)) {
    const weekend = [0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay())
    const state = calendar.get(day)
    if (weekend && state !== true) continue
    if (weekend || state === undefined) return undefined
    if (state) return day
  }
  return undefined
}

// The generic K-line and fund quote interfaces do not retain response identity.
// These fixed public requests use the same endpoints but verify that identity before quoting a value.
async function boundedText(url: URL, referer: string, maxBytes: number, signal: AbortSignal): Promise<string> {
  const response = await fetch(url, { signal, redirect: 'error', headers: { 'User-Agent': DEFAULT_UA, Referer: referer } })
  if (!response.ok || response.redirected || !response.body) {
    await response.body?.cancel()
    throw new Error(`Tracking evidence unavailable: HTTP ${response.status}`)
  }
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0, text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      bytes += value.byteLength
      if (bytes > maxBytes) throw new Error('Tracking evidence response exceeds budget')
      text += decoder.decode(value, { stream: true })
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  } finally { reader.releaseLock() }
}
function buildUrl(base: string, params: Record<string, string>): URL {
  const url = new URL(base)
  url.search = new URLSearchParams(params).toString()
  return url
}

async function etfIdentity(finance: FinanceDataService, code: string, exchange: Exchange, today: string, signal: AbortSignal): Promise<boolean> {
  const symbol = `${exchange.toLowerCase()}${code}`
  const res = await finance.westock<unknown>('etf_overview', { code: symbol }, signal)
  if (res.ok !== true || res.provider !== 'ws_etf_overview' || !Array.isArray(res.data) || res.data.length !== 1) return false
  // This is the dedicated ETF metadata endpoint, not a generic name/prefix test.
  // Its displayed valuation and NAV fields are deliberately not used.
  const row = object(res.data[0])
  return (row.code === symbol || row.code === code || row.code === `${code}.${exchange}`)
    && isTrackingDay(row.date) && age(row.date, today) >= 0 && age(row.date, today) <= 15
}

async function exchangeClose(asset: TrackingAsset, exchange: Exchange, day: string, signal: AbortSignal): Promise<TrackingSample | undefined> {
  const market = exchange === 'SH' ? 1 : 0, dateParam = day.replace(/-/g, '')
  const url = buildUrl('https://push2his.eastmoney.com/api/qt/stock/kline/get', {
    fields1: 'f1,f2,f3,f4,f5,f6', fields2: 'f51,f52,f53,f54,f55,f56', ut: '7eea3edcaed734bea9cbfc24409ed989',
    klt: '101', fqt: '0', secid: `${market}.${asset.code}`, beg: dateParam, end: dateParam, lmt: '1',
  })
  const body = object(JSON.parse(await boundedText(url, 'https://quote.eastmoney.com/', 64_000, signal)))
  const data = object(body.data)
  if ((body.rc !== undefined && body.rc !== 0) || data.code !== asset.code || data.market !== market
    || !Array.isArray(data.klines) || data.klines.length !== 1 || typeof data.klines[0] !== 'string') return undefined
  const columns = data.klines[0].split(',')
  const [open, close, high, low, volume] = columns.slice(1, 6).map(numeric)
  if (columns.length !== 6 || columns[0] !== day || open === undefined || close === undefined || high === undefined || low === undefined
    || volume === undefined || low <= 0 || low > Math.min(open, close) || high < Math.max(open, close) || volume <= 0) return undefined
  return sample(close, day, '东方财富场内日K（不复权收盘；WeStock 交易日历核验）')
}

async function etfPremium(code: string, close: TrackingSample, signal: AbortSignal): Promise<TrackingSample | undefined> {
  const url = new URL(`https://fund.eastmoney.com/pingzhongdata/${code}.js`)
  const text = await boundedText(url, 'https://fund.eastmoney.com/', 3_000_000, signal)
  // Never execute this script or assume the requested URL is the response's fund identity.
  const identities = [...text.matchAll(/(?:^|[;\r\n])\s*var\s+fS_code\s*=\s*["'](\d{6})["']\s*(?=;)/g)]
  if (identities.length !== 1 || identities[0]?.[1] !== code) return undefined
  const series = [...text.matchAll(/(?:^|[;\r\n])\s*var\s+Data_netWorthTrend\s*=\s*(\[[\s\S]*?\])\s*(?=;)/g)]
  if (series.length !== 1) return undefined
  const rows: unknown = JSON.parse(series[0]![1]!)
  if (!Array.isArray(rows) || rows.length > 25_000) return undefined
  const target = Date.parse(close.asOf) - CN_OFFSET
  const observations = rows.map(object).filter(row => fundNavDay(row.x) === close.asOf)
  const nav = observations[0]?.y
  if (observations.length !== 1 || observations[0]?.x !== target || typeof nav !== 'number' || !Number.isFinite(nav) || nav <= 0) return undefined
  const value = (close.value / nav - 1) * 100
  return Number.isFinite(value) ? sample(value, close.asOf, '东方财富场内日K收盘 ÷ 天天基金同日单位净值 − 1（%）') : undefined
}

async function stockValuation(code: string, close: TrackingSample, wanted: Set<TrackingMetric>, now: Date, signal: AbortSignal): Promise<Evidence> {
  const res = await fetchValuationHistory(code, { start: close.asOf, end: close.asOf, frequency: 'daily', maxPages: 1, now: () => now.getTime(), signal })
  const row = res.rows[0]
  if (!row || res.rows.length !== 1 || res.coverage.truncated || row.date !== close.asOf) return {}
  // A conflicting source-reported close can indicate the wrong price/valuation basis.
  if (row.close !== null && Math.abs(row.close - close.value) > 0.005000001) return {}
  const out: Evidence = {}
  if (wanted.has('peTtm') && row.peTtm !== null && row.peTtm > 0) out.peTtm = sample(row.peTtm, row.date, '东方财富个股估值日序列（PE_TTM）')
  if (wanted.has('pb') && row.pb !== null && row.pb > 0) out.pb = sample(row.pb, row.date, '东方财富个股估值日序列（PB_MRQ）')
  return out
}

/** The source dates are Beijing-local. Midnight/date-only signifies a calendar day, not a fabricated announcement instant. */
function sourceDate(raw: unknown): { day: string; time?: number } | undefined {
  if (typeof raw !== 'string') return undefined
  const match = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?$/.exec(raw)
  if (!match || !isTrackingDay(match[1])) return undefined
  const [, day, hour, minute, second] = match
  if (hour === undefined) return { day: day! }
  if (+hour > 23 || +minute! > 59 || +second! > 59) return undefined
  const offset = (+hour * 3600 + +minute! * 60 + +second!) * 1000
  return offset ? { day: day!, time: Date.parse(day!) - CN_OFFSET + offset } : { day: day! }
}
const inFuture = (date: NonNullable<ReturnType<typeof sourceDate>>, today: string, now: Date) => date.day > today || (date.time !== undefined && date.time > now.getTime())

async function stockFinancials(code: string, exchange: Exchange, wanted: Set<TrackingMetric>, now: Date, signal: AbortSignal): Promise<Evidence> {
  const secucode = `${code}.${exchange}`, today = trackingDay(now)
  const url = buildUrl('https://datacenter.eastmoney.com/securities/api/data/get', {
    type: 'RPT_F10_FINANCE_MAINFINADATA', sty: 'APP_F10_MAINFINADATA', quoteColumns: '', filter: `(SECUCODE="${secucode}")`,
    p: '1', ps: '5', sr: '-1', st: 'REPORT_DATE', source: 'HSF10', client: 'PC',
  })
  const body = object(JSON.parse(await boundedText(url, 'https://emweb.securities.eastmoney.com/', 160_000, signal)))
  const rows = object(body.result).data
  if (body.success !== true || !Array.isArray(rows) || rows.length > 5) return {}
  const eligible = new Map<string, { row: Row; published: ReturnType<typeof sourceDate> }>()
  for (const raw of rows) {
    const row = object(raw), period = valuationDay(row.REPORT_DATE), published = sourceDate(row.NOTICE_DATE)
    if (row.SECURITY_CODE !== code || row.SECUCODE !== secucode || !period || !QUARTER_END.test(period)) return {}
    // A valid future revelation is not yet known. An undated row, however, cannot prove that the prior row is latest.
    if (period > today || (published && inFuture(published, today, now))) continue
    if (eligible.has(period)) return {}
    eligible.set(period, { row, published })
  }
  const period = [...eligible.keys()].sort().at(-1)
  if (!period) return {}
  const { row, published } = eligible.get(period)!
  if (!published || age(period, published.day) < 0 || age(period, published.day) > 150
    || age(published.day, today) > 160 || age(period, today) > 240) return {}
  if (row.UPDATE_DATE !== undefined && row.UPDATE_DATE !== null && row.UPDATE_DATE !== '') {
    const update = sourceDate(row.UPDATE_DATE)
    if (!update || inFuture(update, today, now)) return {}
  }
  // RPT_F10_FINANCE_MAINFINADATA is the regular cumulative report series. Do not interpret forecast,
  // standalone quarterly, annualized, or differently labeled fields as a cumulative disclosure.
  const expected = { '03-31': /一季|第一季度/, '06-30': /中报|半年|第二季度/, '09-30': /三季|第三季度/, '12-31': /年报|年度/ }[period.slice(5)]!
  for (const label of [row.REPORT_TYPE, row.REPORT_DATE_NAME]) {
    if (typeof label !== 'string') continue
    if (/单季|当季|本季度|年化|预告|快报|预计/.test(label)) return {}
    if (/季[度报]|中报|半年|年报|年度/.test(label) && !expected.test(label)) return {}
  }
  const out: Evidence = {}
  for (const metric of Object.keys(FINANCIAL_FIELDS) as Array<keyof typeof FINANCIAL_FIELDS>) {
    if (!wanted.has(metric)) continue
    const field = FINANCIAL_FIELDS[metric], value = numeric(row[field])
    if (value === undefined || (metric === 'debtRatioPct' && value < 0)) continue
    out[metric] = sample(value, published.day, `东方财富 F10 ${field}（报告期累计/期末，%；公告日）`, period)
  }
  return out
}

export function createTrackingEvidenceReader(finance: FinanceDataService): TrackingEvidenceReader {
  return async (asset, metrics, now) => {
    if (!Number.isFinite(now.getTime()) || asset.market !== 'cn' || !trackableAsset(asset.code, asset.type) || !/^\d{6}$/.test(asset.code)) return {}
    const wanted = new Set(metrics), exchange: Exchange = /^[56]/.test(asset.code) ? 'SH' : 'SZ'
    const marketRequested = wanted.has('close') || (asset.type === 'etf' ? wanted.has('premiumPct') : wanted.has('peTtm') || wanted.has('pb'))
    const signal = AbortSignal.timeout(READ_TIMEOUT_MS)
    const financials = asset.type === 'stock' && financialTrackingMetrics.some(metric => wanted.has(metric))
      ? unavailableOnError(() => stockFinancials(asset.code, exchange, wanted, now, signal)) : undefined
    const markets = marketRequested ? unavailableOnError(async (): Promise<Evidence> => {
      const [day, identified] = await Promise.all([
        latestCompletedDay(finance, now, signal),
        asset.type === 'etf' ? etfIdentity(finance, asset.code, exchange, trackingDay(now), signal) : true,
      ])
      if (!day || !identified) return {}
      const close = await exchangeClose(asset, exchange, day, signal)
      if (!close) return {}
      const out: Evidence = wanted.has('close') ? { close } : {}
      if (asset.type === 'etf') {
        // ETF constituent/index PE/PB are not company multiples; no such samples are exposed.
        if (wanted.has('premiumPct')) {
          const premium = await unavailableOnError(() => etfPremium(asset.code, close, signal))
          if (premium) out.premiumPct = premium
        }
      } else if (wanted.has('peTtm') || wanted.has('pb')) {
        Object.assign(out, await unavailableOnError(() => stockValuation(asset.code, close, wanted, now, signal)))
      }
      return out
    }) : undefined
    const [marketEvidence, financialEvidence] = await Promise.all([markets, financials])
    return { ...marketEvidence, ...financialEvidence }
  }
}
