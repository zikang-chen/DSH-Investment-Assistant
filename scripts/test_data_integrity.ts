/** P0 data-integrity regressions: quote freshness, valuation history, ETF NAV, fund NAV dates. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { globalQuoteMeta } from '../src/data/metric.js'
import { annotateEtfNav } from '../src/data/etf-nav.js'
import { fundNavDay, parseUnitNavTrend } from '../src/data/fund-nav.js'
import { fetchValuationHistory, normalizeValuationHistoryPage, valuationDay, weeklyValuations } from '../src/data/valuation-history.js'
import { valuationPercentile } from '../src/data/eastmoney-f10.js'

let passed = 0
async function check(name: string, run: () => unknown) { await run(); passed++; console.log('PASS', name) }
const at = (iso: string) => Date.parse(iso)

await check('休市/周末沿用上一收盘不等于盘中新鲜', () => {
  // 11/26 感恩节：源仍是 11/25 16:00 纽约收盘，抓取在 11/26 白天。
  const holiday = globalQuoteMeta('100.SPX', '2026-11-25T16:00:00-05:00', '2026-11-26T23:00:00Z', at('2026-11-26T23:00:00Z'))
  assert.notEqual(holiday.stale, 'fresh')
  assert.equal(holiday.marketState, 'holiday')
  assert.equal(holiday.quoteStatus, 'latest-close')
  assert.equal(holiday.latestCompleteClose, true)
  const weekend = globalQuoteMeta('100.SPX', '2026-11-27T13:00:00-05:00', '2026-11-29T12:00:00Z', at('2026-11-29T12:00:00Z'))
  assert.equal(weekend.marketState, 'weekend')
  assert.notEqual(weekend.stale, 'fresh')
  const early = globalQuoteMeta('100.SPX', '2026-11-27T13:00:00-05:00', '2026-11-28T02:00:00Z', at('2026-11-28T02:00:00Z'))
  assert.equal(early.fullTradingDay, false, '提前收市完成不代表完整长度交易日')
})

await check('缺时区/缺时点/未来时间一律不判fresh，非美股指不编交易时段', () => {
  for (const asOf of [null, undefined, '2026-11-27', '2026-11-27T16:00:00', 'not-a-time']) {
    const meta = globalQuoteMeta('100.SPX', asOf, '2026-11-30T00:00:00Z', at('2026-11-30T00:00:00Z'))
    assert.notEqual(meta.stale, 'fresh', String(asOf))
  }
  const future = globalQuoteMeta('100.SPX', '2099-01-01T16:00:00-05:00', null, at('2026-11-30T00:00:00Z'))
  assert.notEqual(future.stale, 'fresh')
  const gold = globalQuoteMeta('101.GC00Y', '2026-11-27T14:00:00-05:00', '2026-11-27T19:05:00Z', at('2026-11-27T19:05:00Z'))
  // 商品合约没有已核的现金市场时段，但「5 分钟前刚取到」本身就该是 fresh；
  // 不能做的是把 fresh 叙事成美股盘中或把它的日期当交易日历。
  assert.equal(gold.marketState, 'unknown', '商品合约不能套用美股现金指数交易时段')
  assert.equal(gold.calendarStatus, 'unknown')
  assert.equal(gold.latestCompleteClose, null)
  const goldStale = globalQuoteMeta('101.GC00Y', '2026-11-27T14:00:00-05:00', '2026-11-27T21:00:00Z', at('2026-11-27T21:00:00Z'))
  assert.equal(goldStale.quoteStatus, 'outdated'); assert.notEqual(goldStale.stale, 'fresh')
})

await check('盘中报价只在核验窗口内判fresh', () => {
  const live = globalQuoteMeta('100.SPX', '2026-11-30T10:00:00-05:00', '2026-11-30T15:02:00Z', at('2026-11-30T15:02:00Z'))
  assert.equal(live.quoteStatus, 'intraday'); assert.equal(live.stale, 'fresh')
  const outside = globalQuoteMeta('100.SPX', '2026-12-15T10:00:00-05:00', '2026-12-15T15:02:00Z', at('2026-12-15T15:02:00Z'))
  assert.equal(outside.calendarStatus, 'unknown'); assert.notEqual(outside.quoteStatus, 'intraday')
})

const page = (rows: unknown[], extra: Record<string, unknown> = {}) => ({ success: true, result: { data: rows, count: rows.length, pages: 1, ...extra } })
const row = (date: string, pe: number, pb: number, close = 40) => ({ SECURITY_CODE: '600036', SECUCODE: '600036.SH', TRADE_DATE: `${date} 00:00:00`, PE_TTM: pe, PE_LAR: pe + 0.1, PB_MRQ: pb, CLOSE_PRICE: close, TOTAL_MARKET_CAP: 1e12, NOTLIMITED_MARKETCAP_A: 9e11 })

await check('估值历史只按真实窗口返回，越窗/错代码/重复日期拒绝', () => {
  assert.equal(valuationDay('2026-11-27 00:00:00'), '2026-11-27')
  assert.equal(valuationDay('2026-02-30 00:00:00'), null)
  const parsed = normalizeValuationHistoryPage(page([row('2026-11-27', 7.02, 0.90), row('2026-11-26', 7.15, 0.92)]), '600036', '2026-01-01', '2026-11-30')
  assert.equal(parsed.rows.length, 2); assert.equal(parsed.rows[0]!.date, '2026-11-27')
  assert.equal(parsed.rows[0]!.bpsImplied!.toFixed(6), (40 / 0.90).toFixed(6))
  assert.throws(() => normalizeValuationHistoryPage(page([row('2026-12-01', 7, 0.9)]), '600036', '2026-01-01', '2026-11-30'), /超出请求窗口/)
  assert.throws(() => normalizeValuationHistoryPage(page([{ ...row('2026-11-27', 7, 0.9), SECURITY_CODE: '000001', SECUCODE: '000001.SZ' }]), '600036', '2026-01-01', '2026-11-30'), /代码与请求不一致/)
  assert.throws(() => normalizeValuationHistoryPage(page([row('2026-11-27', 7, 0.9), row('2026-11-27', 7, 0.9)]), '600036', '2026-01-01', '2026-11-30'), /重复/)
  assert.throws(() => normalizeValuationHistoryPage({ success: false, message: 'boom' }, '600036', '2026-01-01', '2026-11-30'), /boom/)
})

await check('周频取各周最后交易日；分位公式不受未来样本影响', () => {
  const rows = [1, 2, 3].map(n => ({ date: `2026-03-0${n}`, peTtm: 10 + n, peLyr: null, peAnnualized: 12, pb: 1, dividendYieldTtm: null, bpsReported: null, bpsImplied: null, close: 40, marketCap: null, circulatingAMarketCap: null }))
  const weeks = weeklyValuations(rows)
  // 2026-03-01 是周日，归上一个周一起算的那一周；周频取各周最后一个交易日。
  assert.equal(weeks.length, 2); assert.equal(weeks.at(-1)!.date, '2026-03-03')
  assert.equal(weeks.at(-1)!.peTtm, 13)
  const history = Array.from({ length: 80 }, (_, i) => ({ date: new Date(Date.UTC(2024, 0, 1) + i * 86400000).toISOString().slice(0, 10), value: 10 + i % 7 }))
  const cut = history[59]!.date
  const partial = valuationPercentile(history, { metric: 'pb', windowDays: 3650, minSamples: 60, asOf: cut })
  assert.equal(partial.ok, true); assert.equal(partial.asOf, cut); assert.ok(partial.samples! <= 60, 'asOf 之后的样本不能参与分位')
  assert.equal(valuationPercentile(history, { metric: 'pb', windowDays: 0, minSamples: 60 }).ok, false)
  assert.equal(valuationPercentile([{ date: '2026-13-01', value: 3 }], { metric: 'pb', windowDays: 10 }).ok, false)
})

await check('估值工具拒绝未来/倒置窗口与越界页数，且失败不返回空成功', async () => {
  const fetcher = async () => ({ ok: true, redirected: false, body: null })
  await assert.rejects(fetchValuationHistory('600036', { start: '2026-05-01', end: '2026-04-01', fetch: fetcher as never }), /起止有序/)
  await assert.rejects(fetchValuationHistory('600036', { end: '2099-01-01', fetch: fetcher as never }), /未来/)
  await assert.rejects(fetchValuationHistory('600036', { maxPages: 9, fetch: fetcher as never }), /1—5/)
  await assert.rejects(fetchValuationHistory('510300', { fetch: fetcher as never }), /A股股票代码/)
})

await check('ETF净值重复上一日时隐含溢价置空并给出警告', () => {
  const result = annotateEtfNav([
    { date: '2026-11-26', nav: '3.9741', closePrice: '3.959' },
    { date: '2026-11-27', nav: '3.9741', closePrice: '4.162' },
    { date: '2026-11-30', nav: '4.115', closePrice: '4.115' },
    { date: '2026-12-01', closePrice: '' },
  ])
  assert.equal(result.rows[0]!.navStatus, 'usable')
  assert.equal(result.rows[1]!.navStatus, 'repeated-nav')
  assert.equal(result.rows[1]!.impliedPremiumPct, null, '重复净值算出的2%溢价是假的')
  assert.equal(result.rows[2]!.impliedPremiumPct, 0)
  assert.equal(result.rows[2]!.navEqualsClose, true, '净值与收盘价相同要标注，不能当作已核实溢价')
  assert.match(result.warnings.join(''), /与收盘价完全相同/)
  assert.equal(result.rows[3]!.navStatus, 'missing-nav')
  assert.match(result.warnings.join(''), /2026-11-27/)
  assert.equal(result.navAsOf, '2026-11-30')
})

await check('基金净值日期按UTC+8日历换算，不再整体早一天', () => {
  assert.equal(fundNavDay(Date.UTC(2026, 10, 27) - 8 * 3600_000), '2026-11-27')
  assert.equal(fundNavDay(Date.UTC(2026, 0, 1)), '2026-01-01')
  assert.equal(fundNavDay('2026-01-01'), undefined)
  const trend = parseUnitNavTrend('var Data_netWorthTrend = [{"x":1795708800000,"y":4.115}];')
  assert.equal(trend[0]!.date, '2026-11-27'); assert.equal(trend[0]!.nav, 4.115)
  assert.throws(() => parseUnitNavTrend('var other = [];'), /不以市场价格代替/)
})

await check('工具层不静默裁剪K线，估值/快照/ETF接线正确', () => {
  const register = readFileSync('src/tools/register.ts', 'utf8')
  assert.doesNotMatch(register, /data: res\.data\.slice\(-30\)/, 'A股/美股/港股K线工具都不该只回30根却报全量count')
  assert.match(register, /sourceCount: res\.data\.length/)
  assert.match(register, /coverage: res\.coverage/)
  assert.match(register, /name: 'get_valuation_history'/)
  assert.doesNotMatch(register, /stale: (?:res\.quote\?\.asOf|fallback\.asOf) \? 'fresh'/)
  assert.match(register, /meta: q\.meta/)
  assert.match(readFileSync('src/tools/westock.ts', 'utf8'), /annotateEtfNav/)
})
console.log(`[data-integrity] ${passed} groups passed (offline; live sources not exercised)`)
