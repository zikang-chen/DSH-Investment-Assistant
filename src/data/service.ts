import { valuation, quoteCurrency } from '../valuation.js'
import type { AssetType, Holding, KlineBar, PortfolioHolding, SearchResult, StockInfo, StockQuote, SymbolMatch } from '../types.js'
import type { NormalizedHolding } from '../fund-analysis.js'
import { stripMarketSuffix } from './http.js'
import { fetchGlobalMacroReport } from './providers.js'
import { normalizeGlobalRegion, type GlobalIndicesReport } from './global-indices.js'
import type { GlobalFinancialsResult } from './global-financials.js'
import type { ProviderRegistry } from './registry.js'
import {
  westockRaw as westockRawImpl,
  westockReportDetail,
  westockStatus,
  type WestockReportRow,
  type WestockStatus,
} from './westock.js'
import type { Capability, ProviderCallResult } from '../types.js'

export { routeCode, type RoutedCode } from './route-code.js'
import { routeCode } from './route-code.js'

export function calculateMA(closes: number[], period: number): number[] {
  return closes.map((_, i) => {
    if (i < period - 1) return Number.NaN
    const slice = closes.slice(i - period + 1, i + 1)
    return Number((slice.reduce((a, b) => a + b, 0) / period).toFixed(2))
  })
}

function ema(data: number[], period: number): number[] {
  const out: number[] = []
  const k = 2 / (period + 1)
  for (let i = 0; i < data.length; i++) {
    if (i === 0) out.push(data[i]!)
    else out.push(Number(((data[i]! - out[i - 1]!) * k + out[i - 1]!).toFixed(4)))
  }
  return out
}

export function calculateMACD(closes: number[]) {
  const ema12 = ema(closes, 12)
  const ema26 = ema(closes, 26)
  const dif = closes.map((_, i) => Number((ema12[i]! - ema26[i]!).toFixed(3)))
  const dea = ema(dif, 9)
  const macd = dif.map((v, i) => Number(((v - dea[i]!) * 2).toFixed(3)))
  return { dif, dea, macd }
}

export function calculateRSI(closes: number[], period = 14): number[] {
  const rsi: number[] = []
  for (let i = 0; i < closes.length; i++) {
    if (i < period) {
      rsi.push(Number.NaN)
      continue
    }
    let gains = 0
    let losses = 0
    for (let j = i - period + 1; j <= i; j++) {
      const change = closes[j]! - closes[j - 1]!
      if (change > 0) gains += change
      else losses -= change
    }
    const avgLoss = losses / period
    if (avgLoss === 0) rsi.push(100)
    else {
      const rs = (gains / period) / avgLoss
      rsi.push(Number((100 - 100 / (1 + rs)).toFixed(2)))
    }
  }
  return rsi
}

export function calculateKDJ(bars: KlineBar[]) {
  const period = 9
  const k: number[] = []
  const d: number[] = []
  const j: number[] = []
  for (let i = 0; i < bars.length; i++) {
    if (i < period - 1) {
      k.push(50); d.push(50); j.push(50)
      continue
    }
    let lowest = Infinity
    let highest = -Infinity
    for (let t = i - period + 1; t <= i; t++) {
      lowest = Math.min(lowest, bars[t]!.low)
      highest = Math.max(highest, bars[t]!.high)
    }
    const rsv = highest === lowest ? 50 : ((bars[i]!.close - lowest) / (highest - lowest)) * 100
    const prevK = k[i - 1] ?? 50
    const prevD = d[i - 1] ?? 50
    const newK = (2 / 3) * prevK + (1 / 3) * rsv
    const newD = (2 / 3) * prevD + (1 / 3) * newK
    k.push(Number(newK.toFixed(2)))
    d.push(Number(newD.toFixed(2)))
    j.push(Number((3 * newK - 2 * newD).toFixed(2)))
  }
  return { k, d, j }
}

export class FinanceDataService {
  constructor(
    private readonly registry: ProviderRegistry,
    private getHoldings: () => PortfolioHolding[],
    private setHoldings: (next: PortfolioHolding[]) => Promise<void>,
  ) {}

  getHealth() {
    return this.registry.getHealth()
  }

  getProviderCatalog() {
    return this.registry.getCatalog()
  }

  /** Cache/latency counters for the panel footnote. */
  getStats() {
    return this.registry.getStats()
  }

  async setProviderPolicy(policy: Record<string, string[]>) {
    await this.registry.setPolicy(policy as never)
    return this.registry.getCatalog()
  }

  async probe(signal?: AbortSignal) {
    return this.registry.probeAll(undefined, signal)
  }

  async getStockList(signal?: AbortSignal) {
    return this.registry.call<Array<{ code: string; name: string }>>('stock_list', {}, signal)
  }

  async searchStock(keyword: string, signal?: AbortSignal) {
    const list = await this.getStockList(signal)
    if (!list.ok || !Array.isArray(list.data)) return list
    const kw = keyword.trim()
    const stocks = list.data.filter((s) => s.code.includes(kw) || (s.name ?? '').includes(kw))
    return { ...list, data: stocks }
  }

  async getRealtimeQuote(code: string, signal?: AbortSignal) {
    return this.registry.call<StockQuote>('quote', { code }, signal)
  }

  /**
   * 批量行情：优先一次 WeStock 调用拿全部标的（`quote a,b,c`），
   * 拿不到再并发逐个回落——面板首屏与组合分析的主要提速点。
   */
  async getQuotes(
    codes: Array<string | { code: string; type?: AssetType }>,
    signal?: AbortSignal,
  ) {
    const entries = codes.map(c => typeof c === 'string' ? { code: c.trim(), type: 'stock' as AssetType } : { code: c.code.trim(), type: c.type ?? 'stock' }).filter(c => c.code)
    const unique = new Map(entries.map(e => [`${e.type}:${routeCode(e.code, e.type).code}`, e]))
    if (!unique.size) return { ok: false as const, capability: 'quotes_batch' as const, error: 'empty codes' }
    const list = [...unique.values()], stocks = list.filter(e => e.type !== 'fund')
    const batch = stocks.length ? await this.registry.call<StockQuote[]>('quotes_batch', { codes: stocks.map(e => e.code) }, { signal }) : undefined
    const valid = (q: StockQuote) => typeof q?.price === 'number' && Number.isFinite(q.price) && q.price >= 0
    const batched = new Map((batch?.ok && Array.isArray(batch.data) ? batch.data : []).filter(valid).map(q => [routeCode(q.code).code, q]))
    const resolved = await Promise.all(list.map(async e => {
      const code = routeCode(e.code, e.type).code
      const hit = e.type !== 'fund' ? batched.get(code) : undefined
      if (hit) return { ...hit, code, type: e.type, provider: batch?.provider }
      const r = await this.getAutoQuote(e.code, signal, e.type)
      return r.ok && r.data && valid(r.data) ? { ...r.data, code, type: e.type, provider: r.provider } : undefined
    }))
    const rows = resolved.filter(r => r !== undefined)
    if (!rows.length) return { ok: false as const, capability: 'quotes_batch' as const, error: batch?.error ?? 'quotes unavailable', attempts: batch?.attempts }
    return { ok: true as const, capability: 'quotes_batch' as const, provider: rows.every(r => r.provider === rows[0]?.provider) ? rows[0]?.provider : 'mixed', data: rows }
  }

  async getKline(
    code: string,
    period = 'daily',
    start?: string,
    end?: string,
    signal?: AbortSignal,
    days = 60,
    adjust: 'qfq' | 'hfq' | '' = 'qfq',
    maxBars = 10_000,
  ) {
    // `days` is a calendar-day default window, NOT a period/bar count. An
    // explicit start must not be shortened to the old 60-bar WeStock default.
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
    const validDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v
    const requestedEnd = end ?? today
    const requestedStart = start ?? (validDate(requestedEnd) && Number.isFinite(days)
      ? new Date(Date.parse(`${requestedEnd}T00:00:00Z`) - Math.max(1, days) * 86400_000).toISOString().slice(0, 10) : '')
    const normalizedPeriod = ({ day: 'daily', week: 'weekly', month: 'monthly' } as Record<string, string>)[period] ?? period
    const adjustment = adjust === '' ? 'none' : adjust
    const baseCoverage = {
      requestedStart, requestedEnd, firstDate: null as string | null, lastDate: null as string | null,
      returnedBars: 0, sourceReturnedBars: 0, sourceLimit: null as number | null,
      reachedSourceLimit: false, truncated: null as boolean | null,
      rangeStatus: 'no-data' as 'complete' | 'partial' | 'unknown' | 'no-data', warnings: [] as string[],
    }
    const fail = (error: string) => {
      const result: ProviderCallResult<KlineBar[]> = { ok: false, capability: 'kline', error }
      return { ...result, adjustment, coverage: { ...baseCoverage, warnings: [error] } }
    }
    if (!validDate(requestedStart) || !validDate(requestedEnd) || requestedStart > requestedEnd) return fail('K线日期须为有效YYYY-MM-DD，且start_date不得晚于end_date')
    if (!['daily', 'weekly', 'monthly'].includes(normalizedPeriod)) return fail('K线period仅支持daily/weekly/monthly')
    if (!['qfq', 'hfq', ''].includes(adjust)) return fail('K线adjust仅支持qfq/hfq/不复权')
    if (!Number.isSafeInteger(maxBars) || maxBars < 1 || maxBars > 10_000) return fail('maxBars须为1–10000的整数')
    const res = await this.registry.call<KlineBar[]>('kline', {
      code, period: normalizedPeriod, start: requestedStart, end: requestedEnd, days, adjust,
      // Reject sources with undeclared adjustment rather than silently relabel them.
      requireCoverage: true,
    }, signal)
    if (!res.ok || !Array.isArray(res.data)) return { ...res, adjustment, coverage: { ...baseCoverage, warnings: [res.error ?? '行情源未提供请求范围内的数据；不补造早期K线'] } }
    const sourceLimit = res.provider === 'em_kline' ? 10_000 : res.provider === 'tx_kline' ? 640 : null
    const sorted = new Map(res.data.filter(b => validDate(b.date) && b.date >= requestedStart && b.date <= requestedEnd).map(b => [b.date, b]))
    const inRange = [...sorted.values()].sort((a, b) => a.date.localeCompare(b.date))
    // 前复权把最新价往回推，遇到大比例分红/送转时早期价格可能变成 0 或负数：
    // 数学上算得出来，但不是可引用的价格，也不能静默过滤后冒充完整序列。
    const nonPositive = inRange.find(b => [b.open, b.high, b.low, b.close].some(v => typeof v !== 'number' || !Number.isFinite(v) || v <= 0))
    if (nonPositive) {
      return fail(`请求的${adjustment === 'qfq' ? '前复权' : adjustment === 'hfq' ? '后复权' : ''}序列在 ${nonPositive.date} 出现非正价格；复权因子在早期已失真（大比例分红/送转累积）。改用 adjust=hfq 或 none 重取，或缩短到复权仍有效的区间；不返回不可引用的负价格`)
    }
    const bars = inRange.slice(-maxBars)
    const firstDate = bars[0]?.date ?? null, lastDate = bars.at(-1)?.date ?? null
    const reachedSourceLimit = sourceLimit !== null && res.data.length >= sourceLimit
    const outputTruncated = inRange.length > maxBars
    const first = inRange[0]?.date
    // Exchange holidays and monthly/weekly candle labels need tolerance; this
    // only checks endpoint coverage, never proves a gap-free or since-listing series.
    const startGap = first ? (Date.parse(first) - Date.parse(requestedStart)) / 86400_000 : Infinity
    const startCovered = !!first && (normalizedPeriod === 'monthly' ? first.slice(0, 7) === requestedStart.slice(0, 7) : startGap <= (normalizedPeriod === 'weekly' ? 14 : 10))
    const endGap = lastDate ? (Date.parse(requestedEnd) - Date.parse(lastDate)) / 86400_000 : Infinity
    const endCovered = !!lastDate && (normalizedPeriod === 'monthly' ? lastDate.slice(0, 7) === requestedEnd.slice(0, 7) : endGap <= (normalizedPeriod === 'weekly' ? 14 : 10))
    const warnings: string[] = []
    // 复权序列是「可比价格指数」，不是当日可成交报价：后复权价会远高于现价。
    if (adjustment === 'hfq') warnings.push('后复权价格含历史分红/送转累积，最后价不等于当前报价；可比收益与形态，不可当作可交易价格或市值')
    if (adjustment === 'qfq') warnings.push('前复权价格以最新价为基准回推；只用于形态与收益比较，不是历史成交价')
    if (res.provider === 'tx_kline') warnings.push('腾讯适配器本次单页请求上限640根；上游更大根数/更早分页未核实，不据此声称十年或上市以来完整覆盖')
    if (outputTruncated) warnings.push(`maxBars=${maxBars}仅返回区间最新${bars.length}根；不可把裁剪样本称为整个请求期间`)
    if (res.data.length > inRange.length) warnings.push('源返回范围外或重复/无效日期，已过滤；仅返回请求日期范围内的K线')
    if (reachedSourceLimit) warnings.push(`已触及源单次${sourceLimit}根上限，可能缺失更早数据；本次未自动分页`)
    if (!startCovered && bars.length) warnings.push(`请求起点${requestedStart}，实际最早${firstDate}；早期覆盖不足，不能区分上市前无数据、停牌或源截断`)
    if (!endCovered && bars.length) warnings.push(`请求终点${requestedEnd}，实际最晚${lastDate}；尾部覆盖未确认`)
    if (!bars.length) warnings.push('请求范围内无可用K线；不补造早期bars，不将最近样本冒充该期间')
    const truncated = outputTruncated || (reachedSourceLimit && !startCovered) ? true : startCovered && endCovered ? false : null
    const rangeStatus = !bars.length ? 'no-data' : truncated === true ? 'partial' : startCovered && endCovered ? 'complete' : 'unknown'
    const coverage = { ...baseCoverage, firstDate, lastDate, returnedBars: bars.length, sourceReturnedBars: res.data.length,
      sourceLimit, reachedSourceLimit, truncated, rangeStatus, warnings }
    return { ...res, ok: bars.length > 0, data: bars, adjustment, coverage,
      ...(!bars.length ? { error: '请求范围内无可用K线（可能早于上市/源覆盖或源未遵循范围）' } : {}) }
  }

  async getMarketOverview(signal?: AbortSignal) {
    return this.registry.call('indices', {}, signal)
  }

  /** 分时：当日或近 5 日分钟级价格（A/H/美股）。返回 registry 结果，序列在 `data`。 */
  async getIntraday(code: string, kind: 'a' | 'hk' | 'us' | 'global' = 'a', days = 1, signal?: AbortSignal, secid?: string) {
    if (!Number.isInteger(days) || days < 1 || days > 5) throw new Error('days 只支持 1–5 的整数')
    if (secid) {
      const match = /^(\d{1,3})\.([A-Za-z0-9._-]{1,24})$/.exec(secid.trim())
      if (!match) throw new Error('无效的 secid')
      const market = match[1]!, symbol = match[2]!
      if (code.trim() && code.trim().toUpperCase() !== symbol.toUpperCase()) throw new Error('分时 secid 与 code 不匹配')
      code = symbol
      kind = ['0','1'].includes(market) ? 'a' : market === '116' ? 'hk' : ['105','106','107'].includes(market) ? 'us' : 'global'
    }
    if (!code.trim()) throw new Error('code 或 secid 必填')
    return this.registry.call<import('./intraday.js').IntradaySeries>('intraday', { code, kind, days, ...(secid ? { secid: secid.trim() } : {}) }, signal)
  }

  /**
   * 全球主要指数：默认美国，region=us/asia/europe/china/all。
   * 走 provider 能力 global_indices（东财 push2）；顶层 at 是抓取时间，行内 asOf 是
   * 源侧行情时间，两者不混用；字段缺失为 null 不补 0，单行失败只影响该行。
   */
  async getGlobalIndices(region: string = 'us', signal?: AbortSignal): Promise<GlobalIndicesReport> {
    const normalized = normalizeGlobalRegion(region)
    const at = new Date().toISOString()
    if (!normalized) {
      return {
        ok: false, at, region: null, rows: [], cacheHits: 0, failed: 0,
        error: `未知区域：${String(region ?? '')}；可选 us/asia/europe/china/all`,
      }
    }
    const r = await this.registry.call<GlobalIndicesReport>('global_indices', { region: normalized }, signal)
    if (r.ok && r.data) return { ...r.data, ...(r.provider ? { provider: r.provider } : {}) }
    return {
      ok: false, at, region: normalized, rows: [], cacheHits: 0, failed: 0,
      ...(r.provider ? { provider: r.provider } : {}),
      error: r.error ?? '全球指数行情不可用',
      ...(r.attempts?.length ? { attempts: r.attempts } : {}),
    }
  }

  async getUsQuote(code: string, signal?: AbortSignal) {
    return this.registry.call<StockQuote>('us_quote', { code }, signal)
  }

  async getUsKline(code: string, period = 'daily', start?: string, end?: string, signal?: AbortSignal, days = 120, adjust: 'qfq' | 'hfq' | '' = 'qfq') {
    return this.registry.call<KlineBar[]>('us_kline', { code, period, start, end, days, adjust }, signal)
  }

  async getHkQuote(code: string, signal?: AbortSignal) {
    return this.registry.call<StockQuote>('hk_quote', { code }, signal)
  }

  async getHkKline(code: string, period = 'daily', start?: string, end?: string, signal?: AbortSignal, days = 120, adjust: 'qfq' | 'hfq' | '' = 'qfq') {
    return this.registry.call<KlineBar[]>('hk_kline', { code, period, start, end, days, adjust }, signal)
  }

  async getHkList(signal?: AbortSignal) {
    return this.registry.call<Array<{ code: string; name: string }>>('hk_list', {}, signal)
  }

  async getFundQuote(code: string, signal?: AbortSignal) {
    return this.registry.call<StockQuote>('fund_quote', { code }, signal)
  }

  async getFundKline(code: string, signal?: AbortSignal) {
    return this.registry.call<KlineBar[]>('fund_kline', { code, days: 120 }, signal)
  }

  /**
   * 开放式基金排行。sortBy: m1/m3/m6/y1/y2/y3/ytd（默认 m6=近6月；货币基金固定近1年收益口径），
   * page 从 1 起，size ≤ 50。排序键映射见 providers.fundRankRequest。
   */
  async getFundRank(fundType = 'all', size = 20, sortBy?: string, page?: number, signal?: AbortSignal) {
    return this.registry.call('fund_rank', { fundType, size, sortBy, page }, signal)
  }

  /** 基金重仓持仓（穿透分析）：东财 f10 JJCC，防御式解析，失败显式报错。 */
  async getFundHoldings(code: string, topN = 10, signal?: AbortSignal) {
    return this.registry.call<NormalizedHolding[]>('fund_holdings', { code, topN }, signal)
  }

  async getMacro(series: string, signal?: AbortSignal) {
    return this.registry.call('macro', { series }, signal)
  }

  /**
   * 全球宏观结构化数据（OECD SDMX / Eurostat / World Bank / ECB data-api）。
   * 工具 get_macro_global 与 HTTP GET /macro/global 共用这一方法：
   * 每条序列返回 source/unit/asOf(统计期，不是抓取时间)/points/latest/provenance，失败序列显式 error，不补 0。
   */
  async getMacroGlobal(series?: string[] | string, signal?: AbortSignal, limit?: number) {
    return fetchGlobalMacroReport({ series, signal, limit })
  }

  /**
   * 港股/美股财务：港股走东财 HKF10（累计口径，非单季），美股走 SEC XBRL
   * companyfacts（10-K 年度 / 10-Q 单季）。返回 source/currency/rows，缺数据显式 error；
   * 美股缺 SEC User-Agent 时明确失败，不伪造。缺省不猜市场，调用方必须给 hk/us。
   */
  async getGlobalFinancials(code: string, market: 'hk' | 'us' | string, signal?: AbortSignal) {
    const m = String(market ?? '').trim().toLowerCase()
    const normalized = m === 'hk' || m === '港股' ? 'hk' : m === 'us' || m === '美股' ? 'us' : undefined
    if (!normalized) {
      return {
        ok: false as const,
        capability: 'global_financials' as const,
        data: undefined,
        error: `market 必须是 hk 或 us（收到：${m || '空'}）`,
      }
    }
    return this.registry.call<GlobalFinancialsResult>('global_financials', { code: String(code ?? '').trim(), market: normalized }, signal)
  }

  /**
   * 资金流：优先东财逐日 20 日明细（EM 独占能力 money_flow_detail），失败再回退
   * 既有 money_flow 链（WeStock 汇总，可再回落 EM）。registry 默认 preferWestock
   * 会把 ws_* 提到最前，所以必须在这里显式先走 EM 独占能力，否则 get_money_flow
   * 与 dossier 拿到的会是 WeStock 汇总而不是逐日明细。
   */
  async getMoneyFlow(
    code: string,
    opts: { days?: number } = {},
    signal?: AbortSignal,
  ): Promise<ProviderCallResult<unknown>> {
    const trimmed = String(code ?? '').trim()
    if (!trimmed) return { ok: false, capability: 'money_flow', error: 'code is required' }
    // 东财逐日明细仅 A 股；港美股直接走既有回退链，避免无效请求。
    if (routeCode(trimmed).market !== 'A股') {
      return this.registry.call<unknown>('money_flow', { code: trimmed }, signal)
    }
    const detail = await this.registry.call<unknown>('money_flow_detail', { code: trimmed, days: opts.days ?? 20 }, signal)
    if (detail.ok) return detail
    const fallback = await this.registry.call<unknown>('money_flow', { code: trimmed }, signal)
    if (fallback.ok) return fallback
    return {
      ...fallback,
      ok: false,
      capability: 'money_flow',
      error: `EM 逐日资金流不可用：${detail.error ?? '未知错误'}；回退源失败：${fallback.error ?? '未知错误'}`,
      attempts: [...(detail.attempts ?? []), ...(fallback.attempts ?? [])],
    }
  }

  async getSectorBoard(order: 'desc' | 'asc' = 'desc', signal?: AbortSignal) {
    return this.registry.call('sectors', { order }, signal)
  }

  async getNewsFlash(size = 20, signal?: AbortSignal) {
    return this.registry.call('news_flash', { size }, signal)
  }

  async getStockNews(code: string, size = 10, signal?: AbortSignal) {
    return this.registry.call('stock_news', { code, size }, signal)
  }

  async searchSymbol(query: string, signal?: AbortSignal, limit?: number) {
    const requested = typeof limit === 'number' && Number.isFinite(limit) ? Math.min(50, Math.max(1, Math.trunc(limit))) : undefined
    return this.registry.call<SymbolMatch[]>('symbol_search', { query, ...(requested === undefined ? {} : { limit: requested }) }, signal)
  }

  async getStockInfo(code: string, signal?: AbortSignal) {
    return this.registry.call<StockInfo>('stock_info', { code }, signal)
  }

  async webSearch(query: string, signal?: AbortSignal) {
    return this.registry.call<SearchResult[]>('web_search', { query }, signal)
  }

  /** 券商研报列表（WeStock report list）— 投研资料库的主要素材来源。 */
  async getResearchReports(code: string, size = 10, signal?: AbortSignal) {
    return this.registry.call<WestockReportRow[]>('research_report', { code, size }, signal)
  }

  /** 研报正文（WeStock report detail）；不经过 registry，参数是研报 id 而非代码。 */
  async getResearchReportDetail(id: string, signal?: AbortSignal) {
    try {
      const detail = await westockReportDetail(id, { timeoutMs: 30_000, signal })
      return { ok: true as const, capability: 'research_report' as const, provider: 'ws_research', data: detail }
    } catch (err) {
      return {
        ok: false as const,
        capability: 'research_report' as const,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  /** WeStock CLI status (binary path / availability / version) for the panel + tests. */
  async getWestockStatus(): Promise<WestockStatus> {
    return westockStatus()
  }

  /**
   * 通用能力调用：覆盖 WeStock 的全部 capability（资金流/股东/一致预期/事件/选股…）。
   * 新增 CLI 能力只需加一行 spec，无需改 service。
   */
  async westock<T = unknown>(capability: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
    // 资金流是唯一「已有 WeStock 汇总、又要求 EM 逐日明细优先」的能力：
    // registry 会提权 ws_*，所以在 service 层显式先走 EM 独占能力再回退。
    // 显式给 start/end 的调用保持 WeStock 区间语义，不被 20 日窗口覆盖。
    if (capability === 'money_flow' && args.start === undefined && args.end === undefined) {
      const days = typeof args.days === 'number' ? { days: args.days } : {}
      return this.getMoneyFlow(String(args.code ?? ''), days, signal) as Promise<ProviderCallResult<T>>
    }
    return this.registry.call<T>(capability as Capability, args, signal)
  }

  /** 通用 CLI 桥：直接执行 `westock <argv...>`（只读白名单内的任意子命令）。 */
  async westockRaw(argv: unknown, signal?: AbortSignal) {
    try {
      const result = await westockRawImpl(argv, { timeoutMs: 30_000, signal })
      return { ok: true as const, capability: 'westock_raw' as const, provider: 'ws_raw' as const, data: result }
    } catch (err) {
      return {
        ok: false as const,
        capability: 'westock_raw' as const,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  /** 市场情绪：涨跌分布。 */
  async getMarketBreadth(date?: string, signal?: AbortSignal) {
    return this.westock('market_breadth', date ? { date } : {}, signal)
  }

  /** 热搜榜：stock / sector / etf / news。 */
  async getHotRank(kind = 'stock', limit = 10, signal?: AbortSignal) {
    return this.westock('hot_rank', { kind, limit }, signal)
  }

  /** 智能选股（排行 / 条件 / 策略 / 标签 / 事件）。 */
  async screenStocks(capability: string, args: Record<string, unknown>, signal?: AbortSignal) {
    return this.westock(capability, args, signal)
  }

  /**
   * Route a code to the right market. Funds are explicit (`type: 'fund'`) since they share the
   * 6-digit shape with A-shares; stocks route by shape: letters→US, 4-5 digits→HK, else A-share.
   * Suffixes like `.HK` / `.US` / `.SH` are stripped first so they are not mistaken for US tickers.
   */
  async getAutoQuote(code: string, signal?: AbortSignal, type: AssetType = 'stock') {
    const r = routeCode(code, type)
    if (r.market === '基金') return { market: r.market, ...(await this.getFundQuote(r.code, signal)) }
    if (r.market === '美股') return { market: r.market, ...(await this.getUsQuote(r.code, signal)) }
    if (r.market === '港股') return { market: r.market, ...(await this.getHkQuote(r.code, signal)) }
    return { market: 'A股', ...(await this.getRealtimeQuote(r.code, signal)) }
  }

  /** Same market routing as getAutoQuote, for daily K-line (sparkline source). */
  async getAutoKline(code: string, signal?: AbortSignal, type: AssetType = 'stock') {
    const r = routeCode(code, type)
    if (r.market === '基金') return this.getFundKline(r.code, signal)
    if (r.market === '美股') return this.getUsKline(r.code, 'daily', undefined, undefined, signal)
    if (r.market === '港股') return this.getHkKline(r.code, 'daily', undefined, undefined, signal)
    return this.getKline(r.code, 'daily', undefined, undefined, signal)
  }

  async getFinancials(code: string, signal?: AbortSignal) {
    return this.registry.call('financials', { code }, signal)
  }

  async getSectors(signal?: AbortSignal) {
    return this.registry.call('sectors', {}, signal)
  }

  async getTechnicalIndicators(code: string, indicators: string[], signal?: AbortSignal) {
    const kline = await this.getKline(code, 'daily', undefined, undefined, signal)
    if (!kline.ok || !Array.isArray(kline.data) || !kline.data.length) {
      return { ok: false as const, capability: 'kline' as const, error: kline.error, attempts: kline.attempts }
    }
    const bars = kline.data
    const closes = bars.map((b) => b.close)
    const out: Array<{ name: string; latest: number; previous?: number }> = []
    for (const ind of indicators) {
      const key = ind.toUpperCase()
      if (key.startsWith('MA')) {
        const period = Number(key.replace('MA', ''))
        const series = calculateMA(closes, period)
        out.push({ name: key, latest: series.at(-1)!, previous: series.at(-2) })
      } else if (key === 'MACD') {
        const macd = calculateMACD(closes)
        out.push({ name: 'DIF', latest: macd.dif.at(-1)!, previous: macd.dif.at(-2) })
        out.push({ name: 'DEA', latest: macd.dea.at(-1)!, previous: macd.dea.at(-2) })
        out.push({ name: 'MACD', latest: macd.macd.at(-1)!, previous: macd.macd.at(-2) })
      } else if (key === 'RSI') {
        const series = calculateRSI(closes)
        out.push({ name: 'RSI14', latest: series.at(-1)!, previous: series.at(-2) })
      } else if (key === 'KDJ') {
        const kdj = calculateKDJ(bars)
        out.push({ name: 'K', latest: kdj.k.at(-1)!, previous: kdj.k.at(-2) })
        out.push({ name: 'D', latest: kdj.d.at(-1)!, previous: kdj.d.at(-2) })
        out.push({ name: 'J', latest: kdj.j.at(-1)!, previous: kdj.j.at(-2) })
      }
    }
    return { ok: true as const, capability: 'kline' as const, provider: kline.provider, data: out }
  }

  listHoldings(): PortfolioHolding[] {
    return this.getHoldings()
  }

  async upsertHolding(holding: PortfolioHolding): Promise<PortfolioHolding[]> {
    const code = holding.code.trim()
    const type = holding.type ?? 'stock'
    const next = this.getHoldings().filter((h) => !(h.code === code && h.type === type))
    next.push({ ...holding, code, type })
    await this.setHoldings(next)
    return next
  }

  async removeHolding(code: string): Promise<PortfolioHolding[]> {
    const next = this.getHoldings().filter((h) => h.code !== code.trim())
    await this.setHoldings(next)
    return next
  }

  async analyzePortfolio(signal?: AbortSignal) {
    const holdings = this.getHoldings()
    // 一次批量行情拉全部持仓，拿不到再并发单取（原来是逐只串行）。
    const batch = await this.getQuotes(holdings.filter(h => h.type !== 'fund').map((h) => ({ code: h.code, type: h.type })), signal).catch(() => undefined)
    const batchBy = new Map<string, StockQuote>()
    for (const q of (batch?.ok && Array.isArray(batch.data) ? batch.data : [])) batchBy.set(q.code, q)

    const enriched: Holding[] = []
    const markets: string[] = []
    let quoteOk = false
    const loadOne = async (h: PortfolioHolding) => {
      const item: Holding = { ...h, type: h.type ?? 'stock' }
      const batched = item.type !== 'fund' ? batchBy.get(h.code.trim()) ?? batchBy.get(routeCode(h.code, item.type).code) : undefined
      const quote = batched
        ? { ok: true as const, market: routeCode(h.code, item.type).market, data: batched }
        : await this.getAutoQuote(h.code, signal, item.type)
      const market = quote.market ?? (item.type === 'fund' ? '基金' : 'A股')
      item.market = market
      if (quote.ok && typeof quote.data?.price === 'number' && Number.isFinite(quote.data.price) && quote.data.price >= 0) {
        quoteOk = true
        item.currentPrice = quote.data.price
        item.name = item.name ?? quote.data.name
        item.marketValue = quote.data.price * h.quantity
        item.profit = (quote.data.price - h.avgCost) * h.quantity
        item.profitPercent = h.avgCost > 0 ? ((quote.data.price - h.avgCost) / h.avgCost) * 100 : undefined
      }
      return { item, market }
    }
    const loaded = await Promise.all(holdings.map(loadOne))
    for (const { item, market } of loaded) {
      markets.push(market)
      enriched.push(item)
    }
    const valued = valuation(enriched.map(h => ({ ...h, price: h.currentPrice, currency: quoteCurrency(h.code, h.type) })))
    // Concentration/market weights are only meaningful with one currency and complete quotes.
    const totalValue = valued.consolidated?.value
    return {
      ok: true as const,
      quoteAvailable: quoteOk,
      summary: {
        holdingCount: enriched.length,
        totalCost: valued.consolidated?.cost ?? null,
        totalValue: valued.consolidated?.value ?? null,
        totalProfit: valued.consolidated?.profit ?? null,
        profitPercent: valued.consolidated?.profitPercent ?? null,
        valuation: valued,
      },
      risk: totalValue != null ? computeRisk(enriched, markets, totalValue) : null,
      holdings: enriched,
    }
  }
}

/**
 * Deterministic exposure/concentration snapshot (adapted from the portfolio-risk idea in
 * zhang787jun/dsh-finance). Weights are share of market value; concentration uses top-N and HHI.
 */
export function computeRisk(holdings: Holding[], markets: string[], totalValue: number) {
  const val = (h: Holding) => h.marketValue ?? h.avgCost * h.quantity
  const denom = totalValue > 0 ? totalValue : holdings.reduce((s, h) => s + val(h), 0) || 1
  const pct = (n: number) => Number(((n / denom) * 100).toFixed(2))

  const byType: Record<string, number> = {}
  const byMarket: Record<string, number> = {}
  const weights = holdings.map((h, i) => {
    const w = pct(val(h))
    byType[h.type] = (byType[h.type] ?? 0) + w
    const mkt = markets[i] ?? (h.type === 'fund' ? '基金' : 'A股')
    byMarket[mkt] = (byMarket[mkt] ?? 0) + w
    return { code: h.code, name: h.name, type: h.type, weight: w }
  }).sort((a, b) => b.weight - a.weight)

  const round = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Number(v.toFixed(2))]))
  const hhi = Number(weights.reduce((s, w) => s + (w.weight / 100) ** 2, 0).toFixed(4))
  return {
    byType: round(byType),
    byMarket: round(byMarket),
    top1: weights[0]?.weight ?? 0,
    top3: Number(weights.slice(0, 3).reduce((s, w) => s + w.weight, 0).toFixed(2)),
    hhi, // 0..1; higher = more concentrated (1 = single position)
    largest: weights[0],
    weights,
  }
}
