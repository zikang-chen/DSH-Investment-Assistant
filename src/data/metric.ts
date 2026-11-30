/**
 * 数值元信息（横切约定）。
 *
 * 一个数字要能被引用，必须同时回答：单位是什么、什么时候的、算的是哪个窗口、
 * 谁给的、新不新、跟别的来源冲不冲突。缺任何一项，结论就只能写「大约」。
 *
 * 这里只提供纯函数与类型；具体数据仍由各自 provider 取，不做二次加工。
 */

/** 新鲜度：fresh=当期；t1=滞后一期（如 T+1 净值）；t2=更快滞后/未核准。 */
export type Freshness = 'fresh' | 't1' | 't2' | 'stale' | 'unknown'

export interface MetricMeta {
  unit: string
  /** 数据时点（YYYY-MM-DD，可含时间）。缺失即 null，绝不用抓取时间顶替。 */
  asOf: string | null
  /** 统计/计算窗口，如 5y / 20d / 当日。 */
  window?: string
  source: string
  stale: Freshness
  /** 与其他来源/内部反算不一致时为 true；此时不得单独引用。 */
  conflict: boolean
  /** 冲突或口径说明；没有就省略。 */
  note?: string
}

export interface Metric<T extends number = number> extends MetricMeta {
  value: T | null
}

export function metric<T extends number>(value: T | null, meta: MetricMeta): Metric<T> {
  return { value, ...meta }
}

const DAY = 86_400_000

/** 按预期更新节奏推算新鲜度；不判断市场是否开市。 */
export function staleness(asOf: string | null, cadence: 'intraday' | 'daily' | 't1' | 'monthly' | 'quarterly', now = Date.now()): Freshness {
  if (!asOf) return 'unknown'
  const time = Date.parse(asOf.length === 10 ? `${asOf}T00:00:00Z` : asOf)
  if (!Number.isFinite(time)) return 'unknown'
  const ageDays = (now - time) / DAY
  if (ageDays < 0 && ageDays > -2) return 'fresh'
  if (ageDays < 0) return 'unknown'
  switch (cadence) {
    case 'intraday': return ageDays <= 1 ? 'fresh' : ageDays <= 3 ? 't1' : 'stale'
    case 'daily': return ageDays <= 3 ? 'fresh' : ageDays <= 7 ? 't1' : 'stale'
    case 't1': return ageDays <= 3 ? 't1' : ageDays <= 7 ? 't2' : 'stale'
    case 'monthly': return ageDays <= 45 ? 'fresh' : ageDays <= 75 ? 't1' : 'stale'
    case 'quarterly': return ageDays <= 120 ? 'fresh' : ageDays <= 200 ? 't1' : 'stale'
  }
}

/**
 * 两个独立得到的同一个量：差异超过容差就算冲突。
 * 冲突时不给出「谁对」——只标记，让人去看口径。
 */
export function conflictOf(a: number | null, b: number | null, tolerance: number): { conflict: boolean; diff?: number } {
  if (a === null || b === null || !Number.isFinite(a) || !Number.isFinite(b)) return { conflict: false }
  const diff = Math.abs(a - b)
  return { conflict: diff > tolerance, diff: Math.round(diff * 10000) / 10000 }
}

export type Market = 'a' | 'hk' | 'us'
export type SessionPhase = 'pre' | 'am' | 'lunch' | 'pm' | 'closed'

export interface SessionState {
  market: Market
  phase: SessionPhase
  /** 是否完整交易日（半日市/提前收市时 false）。 */
  fullSession: boolean
  note: string
}

/**
 * 交易时段标记。用固定时段 + 周末判断，**不接交易所节假日日历**：
 * 因此 holiday 只能由「工作日但没有当日数据」推断，不能在这里断言。
 */
export function sessionOf(market: Market, now: Date = new Date()): SessionState {
  // 把 UTC 平移到市场当地墙钟后，统一用 getUTC* 取值；不要再叠加本机时区差。
  const offsets: Record<Market, number> = { a: 8, hk: 8, us: -5 }
  const local = new Date(now.getTime() + offsets[market] * 3600_000)
  const day = local.getUTCDay()
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes()
  const weekday = day >= 1 && day <= 5
  if (!weekday) return { market, phase: 'closed', fullSession: false, note: '周末休市（未接节假日日历）' }
  if (market === 'a') {
    if (minutes < 9 * 60 + 30) return { market, phase: 'pre', fullSession: false, note: '开盘前' }
    if (minutes <= 11 * 60 + 30) return { market, phase: 'am', fullSession: true, note: '上午连续竞价' }
    if (minutes < 13 * 60) return { market, phase: 'lunch', fullSession: false, note: '午间休市' }
    if (minutes <= 15 * 60) return { market, phase: 'pm', fullSession: true, note: '下午连续竞价' }
    return { market, phase: 'closed', fullSession: false, note: '已收盘' }
  }
  if (market === 'hk') {
    if (minutes < 9 * 60 + 30) return { market, phase: 'pre', fullSession: false, note: '开盘前' }
    if (minutes <= 12 * 60) return { market, phase: 'am', fullSession: true, note: '上午市' }
    if (minutes < 13 * 60) return { market, phase: 'lunch', fullSession: false, note: '午间休市' }
    if (minutes <= 16 * 60) return { market, phase: 'pm', fullSession: true, note: '下午市' }
    return { market, phase: 'closed', fullSession: false, note: '已收盘' }
  }
  if (minutes < 9 * 60 + 30) return { market, phase: 'pre', fullSession: false, note: '盘前' }
  if (minutes <= 16 * 60) return { market, phase: 'am', fullSession: false, note: '常规交易时段（美股连续）' }
  return { market, phase: 'closed', fullSession: false, note: '已收盘' }
}

/**
 * 半日市判定：只有已知的「提前收市」日期才标记。
 * 这里只放可维护的少量日期，避免把普通交易日误判成半日市。
 */
export const EARLY_CLOSE_DATES: Readonly<Record<Market, readonly string[]>> = {
  a: [],
  hk: [],
  us: ['2026-11-27', '2026-12-24'],
}

export function isEarlyClose(market: Market, date: string): boolean {
  return EARLY_CLOSE_DATES[market].includes(date)
}

/**
 * 全球报价专用：源行情时点、抓取时间、交易日完整性是三件不同的事。
 * NYSE 官网 https://www.nyse.com/trade/hours-calendars（2026-11-30核验）：
 * 本轮只覆盖 11/25..11/30；11/26 休市，11/27 13:00 ET 提前收市。
 * 不把有限核验外推成全年/其它交易所日历，也不改通用 staleness 的基金等口径。
 */
export const GLOBAL_US_CALENDAR = Object.freeze({
  from: '2026-11-25', to: '2026-11-30',
  source: 'https://www.nyse.com/trade/hours-calendars',
  holiday: '2026-11-26', earlyClose: '2026-11-27',
})

export interface GlobalQuoteMeta extends MetricMeta {
  /** 实际源请求完成时间；缓存命中不刷新。null 表示纯解析/未知。 */
  fetchedAt: string | null
  ageSeconds: number | null
  quoteStatus: 'intraday' | 'recent' | 'latest-close' | 'outdated' | 'unknown'
  marketState: 'open' | 'pre' | 'closed' | 'holiday' | 'weekend' | 'unknown'
  calendarStatus: 'verified-window' | 'weekend-only' | 'unknown'
  sourceTradingDate: string | null
  marketDate: string | null
  /** latest-close 可仍为 t1；完整提前收市的收盘也不等于完整长度交易日。 */
  latestCompleteClose: boolean | null
  fullTradingDay: boolean | null
}

const nyClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})

function newYorkParts(time: number): { date: string; minutes: number; weekend: boolean } {
  const parts = Object.fromEntries(nyClock.formatToParts(time).map(part => [part.type, part.value]))
  const date = `${parts.year}-${parts.month}-${parts.day}`
  const day = new Date(`${date}T00:00:00Z`).getUTCDay()
  return { date, minutes: Number(parts.hour) * 60 + Number(parts.minute) + Number(parts.second) / 60, weekend: day === 0 || day === 6 }
}

function usCalendarDay(date: string): 'regular' | 'early' | 'holiday' | 'weekend' | 'unknown' {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay()
  if (day === 0 || day === 6) return 'weekend'
  if (date < GLOBAL_US_CALENDAR.from || date > GLOBAL_US_CALENDAR.to) return 'unknown'
  if (date === GLOBAL_US_CALENDAR.holiday) return 'holiday'
  return date === GLOBAL_US_CALENDAR.earlyClose ? 'early' : 'regular'
}

/** Explicit-zone timestamps only. A date alone cannot prove an intraday quote. */
export function globalSourceTime(value: string | null | undefined): number | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null
  const date = value.slice(0, 10)
  const day = new Date(`${date}T00:00:00Z`)
  const time = Date.parse(value)
  if (!Number.isFinite(time) || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date) return null
  const clock = /T(\d{2}):(\d{2}):(\d{2})/.exec(value)!
  return Number(clock[1]) < 24 && Number(clock[2]) < 60 && Number(clock[3]) < 60 ? time : null
}

/**
 * Nonempty asOf must NEVER imply fresh. Only a recent source observation can be
 * fresh; a still-valid latest close is retained as latest-close/t1, not live.
 * US cash indices use exchange-local dates (including DST). Other instruments
 * have age-only 'recent' metadata, never a fabricated cash-market session.
 */
export function globalQuoteMeta(secid: string, asOf: string | null | undefined, fetchedAt: string | null = null, now = Date.now(), source = 'eastmoney-push2'): GlobalQuoteMeta {
  const sourceTime = globalSourceTime(asOf)
  const age = sourceTime === null || !Number.isFinite(now) ? null : now - sourceTime
  const meta: GlobalQuoteMeta = {
    unit: '指数点/合约价（随品种）', asOf: asOf ?? null, fetchedAt,
    window: '源时点报价', source, stale: 'unknown', conflict: false,
    ageSeconds: age === null ? null : Math.floor(age / 1000), quoteStatus: 'unknown',
    marketState: 'unknown', calendarStatus: 'unknown', sourceTradingDate: null, marketDate: null,
    latestCompleteClose: null, fullTradingDay: null,
    note: '交易所日历/交易时段未核实；asOf是源报价时间，fetchedAt只是抓取时间。',
  }
  const usCashIndex = ['100.SPX', '100.DJIA', '100.NDX'].includes(secid)
  let current: ReturnType<typeof newYorkParts> | undefined
  if (usCashIndex && Number.isFinite(now)) {
    current = newYorkParts(now)
    const day = usCalendarDay(current.date)
    meta.marketDate = current.date
    meta.calendarStatus = current.date >= GLOBAL_US_CALENDAR.from && current.date <= GLOBAL_US_CALENDAR.to ? 'verified-window' : current.weekend ? 'weekend-only' : 'unknown'
    const close = day === 'early' ? 13 * 60 : 16 * 60
    meta.marketState = day === 'unknown' ? 'unknown' : day === 'holiday' ? 'holiday' : day === 'weekend' ? 'weekend'
      : current.minutes < 9 * 60 + 30 ? 'pre' : current.minutes < close ? 'open' : 'closed'
    meta.note = `纽约当地日期/时段；NYSE日历仅核验${GLOBAL_US_CALENDAR.from}至${GLOBAL_US_CALENDAR.to}，区间外工作日unknown。行情时点不是抓取时点；涨跌幅属于源交易日，不自动等于隔夜行情。`
  }
  if (sourceTime === null || age === null || age < 0) {
    meta.note += ' 源行情时间缺失、无时区、非法或在未来，不能声称盘中新鲜。'
    return meta
  }
  meta.stale = age <= 3 * DAY ? 't1' : 'stale'
  meta.quoteStatus = 'outdated'
  if (!usCashIndex) {
    if (age <= 15 * 60_000) { meta.stale = 'fresh'; meta.quoteStatus = 'recent' }
    return meta
  }
  const observed = newYorkParts(sourceTime)
  meta.sourceTradingDate = observed.date
  const sourceDay = usCalendarDay(observed.date)
  if (sourceDay === 'regular' || sourceDay === 'early') meta.fullTradingDay = sourceDay === 'regular'
  const close = sourceDay === 'early' ? 13 * 60 : 16 * 60
  // An index observation during a known closure is not proof of a new trading session.
  if (sourceDay === 'unknown' || sourceDay === 'holiday' || sourceDay === 'weekend') {
    meta.stale = sourceDay === 'unknown' ? 'unknown' : meta.stale
    meta.quoteStatus = sourceDay === 'unknown' ? 'unknown' : 'outdated'
    return meta
  }
  if (meta.marketState === 'open' && observed.date === current!.date && observed.minutes >= 9 * 60 + 30 && observed.minutes < close && age <= 15 * 60_000) {
    meta.stale = 'fresh'; meta.quoteStatus = 'intraday'; meta.latestCompleteClose = false
    meta.window = '源交易日盘中'
    return meta
  }
  // Walk only the verified interval; stop at unknown rather than assume a holiday table.
  let expected = current!.date
  const currentDay = usCalendarDay(expected)
  if (currentDay === 'unknown') { meta.stale = 'unknown'; meta.quoteStatus = 'unknown'; return meta }
  const todayClose = currentDay === 'early' ? 13 * 60 : 16 * 60
  if (!['regular', 'early'].includes(currentDay) || current!.minutes < todayClose) {
    for (let n = 0; n < 7; n++) {
      expected = new Date(Date.parse(`${expected}T00:00:00Z`) - DAY).toISOString().slice(0, 10)
      const prior = usCalendarDay(expected)
      if (prior === 'unknown') { expected = ''; break }
      if (prior === 'regular' || prior === 'early') break
    }
  }
  if (expected && observed.date === expected && observed.minutes >= close) {
    meta.latestCompleteClose = true; meta.quoteStatus = 'latest-close'; meta.stale = 't1'
    meta.window = `最新已结束交易日收盘参考（${expected}）`
    meta.note += ' 按源日期与已核收市时段识别；不是逐笔成交或官方收盘价核验。提前收市完成不代表完整长度交易日。'
  } else meta.latestCompleteClose = expected ? false : null
  return meta
}
