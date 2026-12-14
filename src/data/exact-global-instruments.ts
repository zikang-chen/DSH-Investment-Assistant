import { httpGetText } from './http.js'
import { globalSourceTime, globalQuoteMeta } from './metric.js'

const SINA_REFERER = 'https://finance.sina.com.cn/'
export const SINA_SPOT_FX_SOURCE = 'sina-spot-fx' as const
export const SINA_NIKKEI_DAILY_SOURCE = 'sina-global-index' as const
export const NIKKEI_SECID = '100.N225'

export const SPOT_FX_INSTRUMENTS = [
  { secid: '119.USDCNY', code: 'USDCNY', name: '美元兑在岸人民币', base: 'USD', counter: 'CNY', unit: 'CNY/USD',
    kind: 'spot-fx', venue: 'onshore', sinaSymbol: 'fx_susdcny', sinaName: '在岸人民币', eastmoney: false },
  { secid: '119.USDJPY', code: 'USDJPY', name: '美元兑日元', base: 'USD', counter: 'JPY', unit: 'JPY/USD',
    kind: 'spot-fx', venue: 'spot', sinaSymbol: 'fx_susdjpy', sinaName: '美元兑日元即期汇率', eastmoney: true },
] as const
export type SpotFxInstrument = typeof SPOT_FX_INSTRUMENTS[number]
export const NIKKEI_INSTRUMENT = { secid: NIKKEI_SECID, code: 'N225', name: '日经225', kind: 'cash-index', unit: '指数点', sourceSymbol: 'NKY' } as const

export function exactSpotFx(secid: string): SpotFxInstrument | undefined {
  return SPOT_FX_INSTRUMENTS.find(pair => pair.secid === secid.toUpperCase())
}

/** Local public IDs use secid shape; 119.USDCNY is NOT a working Eastmoney market code. */
export function exactSpotFxAlias(value: unknown): SpotFxInstrument | undefined {
  if (typeof value !== 'string') return undefined
  const key = value.trim().toUpperCase().replace(/\s+/g, '').replace('／', '/')
  return exactSpotFx(key) ?? SPOT_FX_INSTRUMENTS.find(pair => key === pair.code || key === `${pair.base}/${pair.counter}` || key === pair.name) ??
    (key === '美元兑人民币' || key === '美元兑人民币即期' || key === '在岸美元兑人民币' ? SPOT_FX_INSTRUMENTS[0] : undefined)
}

export function spotFxQuoteMeta(pair: SpotFxInstrument, asOf: string | null | undefined, fetchedAt: string | null, now: number | undefined, source: string) {
  const meta = globalQuoteMeta(pair.secid, asOf, fetchedAt, now, source)
  return { ...meta, unit: pair.unit, note: `${pair.name}即期；非中间价${pair.venue === 'onshore' ? '、非离岸人民币（CNH）' : ''}。${meta.note ?? ''}` }
}

function decimal(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value.trim())) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

export function sinaSpotFxQuoteUrl(pair: SpotFxInstrument): string {
  return `https://hq.sinajs.cn/list=${pair.sinaSymbol}`
}

export function parseSinaSpotFxFields(pair: SpotFxInstrument, fields: string[]) {
  if (fields[9]?.trim() !== pair.sinaName) throw new Error(`新浪 ${pair.sinaSymbol} 行情响应品种不一致`)
  const price = decimal(fields[8])
  const stamp = globalSourceTime(`${fields[17]}T${fields[0]}+08:00`)
  if (price === null || price <= 0 || stamp === null) throw new Error(`新浪 ${pair.sinaSymbol} 无可核验价格或行情时间`)
  return {
    name: pair.name, price, asOf: new Date(stamp).toISOString(), change: decimal(fields[11]), changePct: decimal(fields[10]),
    previousClose: decimal(fields[3]), open: decimal(fields[5]), high: decimal(fields[6]), low: decimal(fields[7]),
    raw: { sourceSymbol: pair.sinaSymbol, fields: [...fields], sourceUrl: sinaSpotFxQuoteUrl(pair) },
  }
}

export function parseSinaSpotFxQuote(pair: SpotFxInstrument, text: string) {
  const line = text.split(/\r?\n/).map(s => /^\s*var hq_str_([a-z_]+)="([^"\r\n]*)";\s*$/.exec(s)).find(m => m?.[1] === pair.sinaSymbol)
  if (!line) throw new Error(`新浪未返回确切品种 ${pair.sinaSymbol}`)
  return parseSinaSpotFxFields(pair, line[2]!.split(','))
}

function dailyCallback(secid: string): string {
  const pair = exactSpotFx(secid)
  if (pair) return `dsh_${pair.sinaSymbol}`
  if (secid === NIKKEI_SECID) return `dsh_index_${NIKKEI_INSTRUMENT.sourceSymbol}`
  throw new Error(`新浪没有经核验的日K品种：${secid}`)
}

/** Published by Sina's datas.k chart SDK. Fixed mappings only; no funds, futures or offshore substitutions. */
export function sinaExactDailyUrl(secid: string, count: number): string {
  const cb = encodeURIComponent(`var ${dailyCallback(secid)}=`)
  const pair = exactSpotFx(secid)
  if (pair) return `https://vip.stock.finance.sina.com.cn/forex/api/jsonp.php/${cb}/NewForexService.getDayKLine?symbol=${pair.sinaSymbol}`
  return `https://stock.finance.sina.com.cn/usstock/api/jsonp.php/${cb}/Global_IndexService.getDayLine?symbol=${NIKKEI_INSTRUMENT.sourceSymbol}&num=${count}`
}

/** Never evaluate JSONP. Require the fixed symbol-specific assignment from the requested route. */
function dailyJsonpPayload(secid: string, text: string): unknown {
  if (text.length > 1_000_000) throw new Error('新浪日K响应超出大小上限')
  const normalized = text.trim().replace(/^\/\*[^]*?\*\/\s*/, '')
  const start = `var ${dailyCallback(secid)}=(`
  if (!normalized.startsWith(start) || !normalized.endsWith(');')) throw new Error('新浪日K响应缺少预期品种回调')
  return JSON.parse(normalized.slice(start.length, -2)) as unknown
}

function dailyBar(date: unknown, rawOpen: unknown, rawHigh: unknown, rawLow: unknown, rawClose: unknown, rawVolume?: unknown) {
  if (typeof date !== 'string' || globalSourceTime(`${date}T00:00:00Z`) === null) return null
  const open = decimal(rawOpen), high = decimal(rawHigh), low = decimal(rawLow), close = decimal(rawClose)
  if (open === null || high === null || low === null || close === null ||
      Math.min(open, high, low, close) <= 0 || high < Math.max(open, close) || low > Math.min(open, close)) return null
  const v = decimal(rawVolume)
  return { date, open, high, low, close, volume: v !== null && v > 0 ? v : null }
}

export function parseSinaExactDaily(secid: string, text: string) {
  const payload = dailyJsonpPayload(secid, text)
  const pair = exactSpotFx(secid)
  const bars = new Map<string, NonNullable<ReturnType<typeof dailyBar>>>()
  if (pair) {
    if (typeof payload !== 'string') throw new Error('新浪即期汇率日K数据为空或格式不符')
    // SDK wire order is date,open,low,high,close. Source does not supply traded volume.
    for (const row of payload.split('|')) {
      const [date, open, low, high, close] = row.split(',')
      const bar = dailyBar(date, open, high, low, close)
      if (bar) bars.set(bar.date, bar)
    }
  } else {
    if (!Array.isArray(payload)) throw new Error('新浪日经225日K数据为空或格式不符')
    for (const row of payload) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue
      const { d, o, h, l, c, v } = row as Record<string, unknown>
      const bar = dailyBar(d, o, h, l, c, v)
      if (bar) bars.set(bar.date, bar)
    }
  }
  if (!bars.size) throw new Error('新浪日K没有合法行情')
  return [...bars.values()].sort((a, b) => a.date.localeCompare(b.date))
}

export async function fetchSinaExactText(url: string, signal?: AbortSignal, timeoutMs = 8_000): Promise<string> {
  return httpGetText(url, {}, { timeoutMs, signal, referer: SINA_REFERER, encoding: 'gbk' })
}
