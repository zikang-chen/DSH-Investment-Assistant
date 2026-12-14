import { globalSourceTime } from './metric.js'

/** Exchange-listed mainland ETF namespaces. Excludes LOF (16xx), stocks and offshore tickers. */
export function isMainlandEtf(code: unknown): boolean {
  return /^(?:sh)?(?:51|56|58)\d{4}(?:\.sh)?$|^(?:sz)?159\d{3}(?:\.sz)?$/i.test(String(code ?? '').trim())
}

function numeric(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !/^[+-]?\d+(?:\.\d+)?$/.test(value.trim())) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function positive(value: unknown) {
  const n = numeric(value)
  return n !== null && n > 0 ? n : null
}

function chinaDate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim().replace(' ', 'T')
  const scoped = /^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00+08:00` : `${text}+08:00`
  const n = globalSourceTime(scoped)
  return n === null ? null : text.length === 10 ? text : new Date(n).toISOString()
}

export interface EtfQuoteFields {
  volume: number | null
  amount: number | null
  turnoverRate: number | null
  /** Session OHLC + true turnover prove a printed flat quote, not a fallback to previous close. */
  unchangedVerified: boolean
  activity: {
    source: 'westock' | 'eastmoney-push2'
    asOf: string | null
    timePrecision: 'date' | 'timestamp' | 'unknown'
    scope: 'exchange-session-cumulative'
    units: { volume: 'hand (100 ETF units)'; amount: 'CNY'; turnoverRate: '%' }
    zeroOrMissingFields: string[]
    note: string
  }
}

export function etfQuoteFields(raw: Record<string, unknown>, source: EtfQuoteFields['activity']['source']): EtfQuoteFields {
  const em = source === 'eastmoney-push2'
  const volume = positive(raw[em ? 'f47' : 'volume'])
  const amount = positive(raw[em ? 'f48' : 'amount'])
  const rawRate = numeric(raw[em ? 'f168' : 'turnover_rate'])
  // A rate can round to 0% when the source independently verifies actual trading.
  const traded = volume !== null && amount !== null
  const turnoverRate = rawRate !== null && (rawRate > 0 || (rawRate === 0 && traded)) ? rawRate : null
  const prev = positive(raw[em ? 'f60' : 'prev_close'])
  const price = positive(raw[em ? 'f43' : 'price'])
  const reportedChange = numeric(raw[em ? 'f169' : 'change'])
  const reportedPct = numeric(raw[em ? 'f170' : 'change_percent'])
  const unchangedVerified = traded && price !== null && price === prev && reportedChange === 0 && reportedPct === 0 &&
    ['open', 'high', 'low'].every((key, i) => positive(raw[em ? ['f46', 'f44', 'f45'][i]! : key]) !== null)
  const stamp = em ? positive(raw.f86) : null
  const date = stamp === null ? null : new Date(stamp >= 1e12 ? stamp : stamp * 1000)
  const asOf = em ? date && Number.isFinite(date.getTime()) ? date.toISOString() : null : chinaDate(raw.time)
  return {
    volume, amount, turnoverRate, unchangedVerified,
    activity: { source, asOf, timePrecision: !asOf ? 'unknown' : asOf.length === 10 ? 'date' : 'timestamp', scope: 'exchange-session-cumulative',
      units: { volume: 'hand (100 ETF units)', amount: 'CNY', turnoverRate: '%' },
      zeroOrMissingFields: [...(volume === null ? ['volume'] : []), ...(amount === null ? ['amount'] : []), ...(turnoverRate === null ? ['turnoverRate'] : [])],
      note: '交易所当场累计，非完整交易日结论；量/额为 0 无法区分停牌、未成交和占位，归为未知，不以 ETF 概览日额补齐。换手率 0 仅在同时有正成交量、额时作为源舍入值保留。' },
  }
}

export function verifiedEtfChange(raw: unknown, fields: EtfQuoteFields, roundedNonzero = false): number | null {
  const n = numeric(raw)
  if (n !== 0) return n
  return fields.unchangedVerified || (roundedNonzero && fields.volume !== null && fields.amount !== null) ? n : null
}

export function normalizeWestockEtfQuoteRow(row: Record<string, string>) {
  if (!isMainlandEtf(row.code ?? row.symbol)) return row
  const fields = etfQuoteFields(row, 'westock')
  return {
    ...row, ...fields, raw: { ...row }, turnover_rate: fields.turnoverRate, asOf: fields.activity.asOf,
    change: verifiedEtfChange(row.change, fields),
    change_percent: verifiedEtfChange(row.change_percent, fields, numeric(row.change) !== 0 && numeric(row.change) !== null),
    open: positive(row.open), high: positive(row.high), low: positive(row.low), avg_price: positive(row.avg_price),
    ...(Object.hasOwn(row, 'pre_quote_volume') ? { pre_quote_volume: positive(row.pre_quote_volume) } : {}),
    ...(Object.hasOwn(row, 'pre_quote_amount') ? { pre_quote_amount: positive(row.pre_quote_amount) } : {}),
    ...(Object.hasOwn(row, 'pre_quote_turnover_rate') ? { pre_quote_turnover_rate: positive(row.pre_quote_turnover_rate) } : {}),
    ...(Object.hasOwn(row, 'inner_volume') ? { inner_volume: positive(row.inner_volume) } : {}),
    ...(Object.hasOwn(row, 'outer_volume') ? { outer_volume: positive(row.outer_volume) } : {}),
  }
}

const SIZE_DELTA_FIELDS = ['etfSizeWChg', 'etfSizeMChg', 'etfSizeQChg', 'etfSizeYChg'] as const
const AMOUNT_AVG_FIELDS = ['etfTurnoverAvgW', 'etfTurnoverAvgM', 'etfTurnoverAvgQ', 'etfTurnoverAvgY'] as const
const RATE_AVG_FIELDS = ['etfTurnoverRAvgW', 'etfTurnoverRAvgM', 'etfTurnoverRAvgQ', 'etfTurnoverRAvgY'] as const

/** Normalize the dedicated ETF overview without converting its date into a timestamp. */
export function normalizeWestockEtfOverviewRow(row: Record<string, string>) {
  const day = chinaDate(row.date)
  const asOf = day?.length === 10 ? day : null
  // W/M/Q/Y labels exist, but no dated endpoints or documented units for deltas.
  // A zero (all four are zero in the live fixture) is not proof of unchanged size.
  const sizeChanges = Object.fromEntries(SIZE_DELTA_FIELDS.map(key => [key, numeric(row[key]) || null]))
  const amount = positive(row.turnoverValue)
  const etfTurnover = positive(row.etfTurnover)
  const turnover = { turnoverValue: amount, etfTurnover,
    turnoverRate: positive(row.turnoverRate), etfTurnoverR: positive(row.etfTurnoverR),
    ...Object.fromEntries([...AMOUNT_AVG_FIELDS, ...RATE_AVG_FIELDS].map(key => [key, positive(row[key])])),
  }
  return {
    ...row, ...sizeChanges, ...turnover, raw: { ...row },
    // The raw `netValue` label is ambiguous and equals the aggregate in live samples.
    // Never present it as a unit NAV / intraday IOPV.
    netValue: null,
    metrics: {
      source: 'ws_etf_overview', asOf, timePrecision: asOf ? 'date' : 'unknown',
      totals: {
        totalAsset: { value: positive(row.totalAsset), unit: 'CNY', scope: 'total-assets' },
        netValueTotal: { value: positive(row.netValueTotal), unit: 'CNY', scope: 'net-assets-total' },
        etfSize: { value: positive(row.etfSize), unit: null, scope: 'source-reported-size-level' },
      },
      sizeChanges: { unit: null, windows: ['W', 'M', 'Q', 'Y'], verifiedUnchanged: false },
      turnover: { amountUnit: 'CNY', rateUnit: '%', scope: 'source-overview-date', matchedQuoteWindow: false },
    },
    warnings: [
      '规模变化缺可核验起止值、确切期间与单位；源报 0 不等于规模不变。',
      'totalAsset / netValueTotal 是资产合计，不是单份净值或 IOPV；etfSize 单位未核。',
      '概览只有源披露日期，没有盘口时点/是否收盘证明；成交额为元、换手率为％，不得填补报价的缺失成交。',
    ],
  }
}
