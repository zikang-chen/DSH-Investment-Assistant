import assert from 'node:assert/strict'
import type { FinanceDataService } from '../src/data/service.ts'
import { createTrackingEvidenceReader } from '../src/invest/tracking-evidence.ts'
import type { TrackingAsset, TrackingMetric } from '../src/invest/tracking-model.ts'

const CLOCK = new Date('2026-12-10T16:30:00+08:00'), TODAY = '2026-12-10', PREV = '2026-12-09'
const STOCK: TrackingAsset = { market: 'cn', type: 'stock', code: '600519' }
const ETF: TrackingAsset = { market: 'cn', type: 'etf', code: '510300' }
const FIN = ['revenueYoYPct', 'profitYoYPct', 'roePct', 'debtRatioPct'] as const
const trials: Array<{ name: string; run: () => Promise<void> }> = []
const check = (name: string, run: () => Promise<void>) => trials.push({ name, run })
const calendar = (date = TODAY, isTrading: unknown = 'true') => ({ date, isTrading })
const daily = (code: string, date = TODAY, market = 1, line?: string) => ({ rc: 0, data: { code, market, klines: [line ?? `${date},100,103,105,99,1000`] } })
function nav(code: string, date = TODAY, value = 100) {
  const x = Date.parse(`${date}T00:00:00+08:00`)
  return `/* response remains data */var fS_name = "test";var fS_code = "${code}";var Data_netWorthTrend = ${JSON.stringify([{ x, y: value }])};`
}
const statement = (overrides: Record<string, unknown> = {}) => ({
  SECURITY_CODE: STOCK.code, SECUCODE: `${STOCK.code}.SH`, REPORT_DATE: '2026-09-30 00:00:00',
  REPORT_TYPE: '三季报', REPORT_DATE_NAME: '2026年三季报', NOTICE_DATE: '2026-10-30 00:00:00', UPDATE_DATE: '2026-10-30 00:00:00',
  TOTALOPERATEREVETZ: '-8.25', PARENTNETPROFITTZ: 0, ROEJQ: 11.75, ZCFZL: 32.5, ...overrides,
})
const f10 = (...rows: unknown[]) => ({ success: true, result: { data: rows } })
const val = (overrides: Record<string, unknown> = {}) => ({ success: true, result: { count: 1, pages: 1, data: [
  { SECURITY_CODE: STOCK.code, SECUCODE: `${STOCK.code}.SH`, TRADE_DATE: `${TODAY} 00:00:00`, PE_TTM: 24.5, PE_LAR: 23, PB_MRQ: 5.2, CLOSE_PRICE: 103, ...overrides },
] } })

type Fixture = { date?: string; close?: unknown; nav?: string; financials?: unknown; valuation?: unknown; calendar?: unknown; etfIdentity?: unknown }
async function withFixture(f: Fixture, run: (read: ReturnType<typeof createTrackingEvidenceReader>, calls: URL[], capabilities: string[]) => Promise<void>) {
  const originalFetch = globalThis.fetch
  const calls: URL[] = [], capabilities: string[] = []
  const date = f.date ?? TODAY
  const finance = { async westock(capability: string, args: Record<string, unknown>, signal: AbortSignal) {
    assert.ok(!signal.aborted)
    capabilities.push(capability)
    if (capability === 'trade_calendar') {
      assert.deepEqual(args, { start: args.start, end: date, tradingOnly: false, limit: 9 })
      assert.ok(Date.parse(date) - Date.parse(String(args.start)) <= 8 * 86_400_000)
      return { ok: true, provider: 'ws_trade_calendar', data: f.calendar ?? [calendar(date)] }
    }
    if (capability === 'etf_overview') return { ok: true, provider: 'ws_etf_overview', data: f.etfIdentity ?? [{ code: args.code, date, peTtm: 999, pb: 999, netValue: 999 }] }
    assert.fail(`Unexpected capability: ${capability}`)
  } } as unknown as FinanceDataService
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input))
    calls.push(url)
    assert.equal(init?.redirect, 'error')
    assert.ok(init?.signal && !init.signal.aborted)
    const path = `${url.hostname}${url.pathname}`
    if (path === 'push2his.eastmoney.com/api/qt/stock/kline/get') {
      const secid = url.searchParams.get('secid')
      assert.ok(secid && /^(0|1)\.\d{6}$/.test(secid))
      assert.equal(url.searchParams.get('fqt'), '0')
      assert.equal(url.searchParams.get('klt'), '101')
      assert.equal(url.searchParams.get('lmt'), '1')
      assert.equal(url.searchParams.get('beg'), url.searchParams.get('end'))
      const raw = url.searchParams.get('beg')!, day = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}`
      return Response.json(f.close ?? daily(secid.slice(2), day, Number(secid[0])))
    }
    if (path.startsWith('fund.eastmoney.com/pingzhongdata/')) return new Response(f.nav ?? nav(ETF.code, date))
    if (path === 'datacenter-web.eastmoney.com/api/data/v1/get') {
      assert.match(url.searchParams.get('filter') ?? '', /\(SECUCODE="600519\.SH"\).*TRADE_DATE/)
      assert.equal(url.searchParams.get('reportName'), 'RPT_VALUEANALYSIS_DET')
      assert.equal(url.searchParams.get('pageNumber'), '1')
      return Response.json(f.valuation ?? val())
    }
    if (path === 'datacenter.eastmoney.com/securities/api/data/get') {
      assert.equal(url.searchParams.get('type'), 'RPT_F10_FINANCE_MAINFINADATA')
      assert.equal(url.searchParams.get('filter'), '(SECUCODE="600519.SH")')
      assert.equal(url.searchParams.get('ps'), '5')
      return Response.json(f.financials ?? f10(statement()))
    }
    assert.fail(`Unconfigured fetch (network forbidden): ${url}`)
  }) as typeof fetch
  try { await run(createTrackingEvidenceReader(finance), calls, capabilities) }
  finally { globalThis.fetch = originalFetch }
}

check('one exact latest raw stock close and same-day PE_TTM/PB with dated provenance', () => withFixture({}, async (read, calls, caps) => {
  const samples = await read(STOCK, ['close', 'peTtm', 'pb', 'premiumPct', 'close'], CLOCK)
  assert.deepEqual(Object.keys(samples).sort(), ['close', 'pb', 'peTtm'])
  assert.equal(samples.close?.value, 103)
  assert.equal(samples.peTtm?.value, 24.5)
  assert.equal(samples.pb?.value, 5.2)
  for (const row of Object.values(samples)) { assert.equal(row.asOf, TODAY); assert.ok(row.source) }
  assert.equal(calls.length, 2)
  assert.deepEqual(caps, ['trade_calendar'])
}))
check('prefers prior session before Beijing close including the exact cutoff moment', () => withFixture({ date: PREV }, async (read, calls) => {
  for (const time of ['08:30', '14:59', '15:00']) {
    assert.equal((await read(STOCK, ['close'], new Date(`${TODAY}T${time}:00+08:00`))).close?.asOf, PREV)
  }
  assert.equal(calls.length, 3)
  assert.ok(calls.every(url => url.searchParams.get('end') === '20261209'))
}))
check('weekend and explicitly closed weekdays use the latest proven open session', () => withFixture({ date: '2026-10-04', calendar: [calendar('2026-10-02', false), calendar('2026-10-01', '否'), calendar('2026-09-30')] }, async read => {
  assert.equal((await read(STOCK, ['close'], new Date('2026-10-04T23:00:00+08:00'))).close?.asOf, '2026-09-30')
}))
check('a missing weekday, malformed date, or contradictory calendar row is not a holiday', async () => {
  for (const rows of [[calendar(PREV)], [calendar(TODAY, 'closed-ish'), calendar(PREV)], [calendar(TODAY, false), calendar(TODAY), calendar(PREV)], [calendar('2026-02-30')]]) {
    await withFixture({ calendar: rows }, async (read, calls) => { assert.deepEqual(await read(STOCK, ['close'], CLOCK), {}); assert.equal(calls.length, 0) })
  }
})
check('closing price refuses stale/future/absent bars, exchange/code mismatch, and invalid OHLC or volume', async () => {
  const cases = [daily(STOCK.code, PREV), daily(STOCK.code, '2026-12-11'), daily(STOCK.code, TODAY, 0), daily('600000'),
    daily(STOCK.code, TODAY, 1, `${TODAY},100,103,102,99,1000`), daily(STOCK.code, TODAY, 1, `${TODAY},100,103,105,99,0`),
    daily(STOCK.code, TODAY, 1, `${TODAY},100,103,105,99,`), { data: { code: STOCK.code, market: 1, klines: [] } },
    { data: { code: STOCK.code, market: 1, klines: [`${TODAY},100,103,105,99,1000`, `${TODAY},100,103,105,99,1000`] } },
    { overBudget: 'x'.repeat(65_000) }]
  for (const close of cases) await withFixture({ close }, async (read, calls) => {
    assert.deepEqual(await read(STOCK, ['close', 'peTtm', 'pb'], CLOCK), {})
    assert.equal(calls.length, 1)
  })
})
check('wrong-day, wrong-code, wrong-exchange and price-basis conflicts leave valuations unavailable', async () => {
  for (const vals of [val({ TRADE_DATE: PREV }), val({ SECURITY_CODE: '600000' }), val({ SECUCODE: '600519.SZ' }), val({ CLOSE_PRICE: 102 })])
    await withFixture({ valuation: vals }, async read => assert.deepEqual(Object.keys(await read(STOCK, ['close', 'peTtm', 'pb'], CLOCK)), ['close']))
})
check('no annualized PE/PB aliases, negative PE, or zero PB substituted', async () => {
  for (const vals of [val({ PE_TTM: null, PB_MRQ: null, PB: 5 }), val({ PE_TTM: -8, PB_MRQ: 0 })])
    await withFixture({ valuation: vals }, async read => assert.deepEqual(Object.keys(await read(STOCK, ['close', 'peTtm', 'pb'], CLOCK)), ['close']))
})
check('ETF closed price and exact independent unit NAV compute return in percent; ETF PE/PB never accepted', () => withFixture({}, async (read, calls, caps) => {
  const metrics: TrackingMetric[] = ['close', 'premiumPct', 'peTtm', 'pb', ...FIN]
  const samples = await read(ETF, metrics, CLOCK)
  assert.deepEqual(Object.keys(samples).sort(), ['close', 'premiumPct'])
  assert.equal(samples.close?.value, 103)
  assert.ok(Math.abs(samples.premiumPct!.value - 3) < 1e-10)
  assert.equal(samples.close?.asOf, TODAY)
  assert.equal(samples.premiumPct?.asOf, TODAY)
  assert.match(samples.premiumPct!.source, /场内日K收盘.*同日单位净值/)
  assert.deepEqual(caps, ['trade_calendar', 'etf_overview'])
  assert.deepEqual(calls.map(url => url.hostname), ['push2his.eastmoney.com', 'fund.eastmoney.com'])
}))
check('Shenzhen ETF explicitly uses code plus exchange, not the Shanghai route', () => withFixture({ nav: nav('159915', TODAY, 104) }, async (read, calls) => {
  const result = await read({ ...ETF, code: '159915' }, ['close', 'premiumPct'], CLOCK)
  assert.equal(calls[0]?.searchParams.get('secid'), '0.159915')
  assert.ok(result.premiumPct!.value < 0)
}))
check('ETF code-prefix guesses, wrong/ambiguous identification, and OTC codes cannot produce price', async () => {
  for (const rows of [[], [{ code: '510310', date: TODAY }], [{ code: 'sz510300', date: TODAY }], [{ code: 'sh510300', date: '2026-11-01' }],
    [{ code: 'sh510300', date: TODAY }, { code: 'sh510300', date: TODAY }]]) await withFixture({ etfIdentity: rows }, async (read, calls) => {
    assert.deepEqual(await read(ETF, ['close', 'premiumPct'], CLOCK), {})
    assert.equal(calls.length, 0)
  })
  await withFixture({}, async (read, calls, caps) => {
    assert.deepEqual(await read({ ...ETF, code: '110022' }, ['close', 'premiumPct'], CLOCK), {})
    assert.deepEqual(calls, []); assert.deepEqual(caps, [])
  })
})
check('premium rejects lagged/future, mismatched, ambiguous, non-daily and invalid NAV', async () => {
  const midnight = Date.parse(`${TODAY}T00:00:00+08:00`)
  const series = (points: unknown[]) => `var fS_code="${ETF.code}";var Data_netWorthTrend=${JSON.stringify(points)};`
  for (const text of [nav(ETF.code, PREV), nav(ETF.code, '2026-12-11'), nav('510310'), nav(ETF.code, TODAY, 0),
    nav(ETF.code).replace('var fS_code', 'var other_code'), nav(ETF.code).replace('Data_netWorthTrend', 'FakeData_netWorthTrend'),
    series([{ x: midnight + 60_000, y: 100 }]), series([{ x: midnight, y: 100 }, { x: midnight + 60_000, y: 101 }])])
    await withFixture({ nav: text }, async read => assert.deepEqual(Object.keys(await read(ETF, ['close', 'premiumPct'], CLOCK)), ['close']))
})
check('no NAV fallback when ETF exchange daily bar is stale', () => withFixture({ close: daily(ETF.code, PREV) }, async (read, calls) => {
  assert.deepEqual(await read(ETF, ['close', 'premiumPct'], CLOCK), {})
  assert.deepEqual(calls.map(url => url.hostname), ['push2his.eastmoney.com'])
}))
check('financials are reported YTD percentages with announcement and report period, retain true zero', () => withFixture({}, async (read, calls, caps) => {
  const result = await read(STOCK, FIN, CLOCK)
  assert.deepEqual(FIN.map(metric => result[metric]?.value), [-8.25, 0, 11.75, 32.5])
  for (const row of Object.values(result)) {
    assert.equal(row.asOf, '2026-10-30'); assert.equal(row.period, '2026-09-30'); assert.match(row.source, /报告期累计\/期末，%；公告日/)
  }
  assert.equal(calls.length, 1); assert.deepEqual(caps, [])
}))
check('the latest statement is used without older or quarter-segment field backfill', () => withFixture({ financials: f10(
  statement({ TOTALOPERATEREVETZ: null, YYZSRGDHBZC: 999, PARENTNETPROFITTZ: '--', NETPROFITRPHBZC: 999 }),
  statement({ REPORT_TYPE: '半年报', REPORT_DATE_NAME: '2026半年报', REPORT_DATE: '2026-06-30', NOTICE_DATE: '2026-08-10' }),
) }, async read => {
  const result = await read(STOCK, FIN, CLOCK)
  assert.deepEqual(Object.keys(result), ['roePct', 'debtRatioPct'])
  assert.equal(result.roePct?.period, '2026-09-30')
}))
check('future disclosure timestamps are not used; a prior verified already disclosed statement may remain', () => withFixture({ financials: f10(
  statement({ REPORT_DATE: '2026-12-31', NOTICE_DATE: '2027-01-02', TOTALOPERATEREVETZ: 200 }),
  statement({ NOTICE_DATE: `${TODAY} 18:00:01`, TOTALOPERATEREVETZ: 100 }),
  statement({ REPORT_DATE: '2026-06-30', NOTICE_DATE: '2026-08-30', REPORT_TYPE: '半年报', REPORT_DATE_NAME: '2026半年报', TOTALOPERATEREVETZ: 10 }),
) }, async read => {
  const result = await read(STOCK, FIN, CLOCK)
  assert.equal(result.revenueYoYPct?.value, 10); assert.equal(result.revenueYoYPct?.asOf, '2026-08-30'); assert.equal(result.revenueYoYPct?.period, '2026-06-30')
}))
check('bad identity, publication, stale, non-quarter, conflicting, duplicate or single-quarter statements are unknown', async () => {
  const cases = [f10(statement({ SECURITY_CODE: '600000' })), f10(statement({ SECUCODE: '600519.SZ' })),
    f10(statement({ NOTICE_DATE: null })), f10(statement({ NOTICE_DATE: '2026-02-30', UPDATE_DATE: TODAY })),
    f10(statement({ NOTICE_DATE: '2026-09-29' })), f10(statement({ NOTICE_DATE: `${TODAY} 22:61:01` })),
    f10(statement({ UPDATE_DATE: '2026-12-11' })), f10(statement({ REPORT_DATE: '2026-09-29' })),
    f10(statement({ REPORT_TYPE: '单季度' })), f10(statement({ REPORT_DATE_NAME: '2026年一季报' })),
    f10(statement(), statement({ ROEJQ: 3 })), f10(statement({ REPORT_DATE: '2026-03-31', NOTICE_DATE: '2026-04-15' }))]
  for (const financials of cases) await withFixture({ financials }, async read => assert.deepEqual(await read(STOCK, FIN, CLOCK), {}))
})
check('ETF company metrics alone do not call any finance source', () => withFixture({}, async (read, calls, caps) => {
  assert.deepEqual(await read(ETF, ['peTtm', 'pb', ...FIN], CLOCK), {})
  assert.deepEqual(calls, []); assert.deepEqual(caps, [])
}))

for (const { name, run } of trials) {
  try { await run() } catch (error) { throw new Error(name, { cause: error }) }
}
console.log(`PASS ${trials.length} offline tracking evidence fixtures (no network, portfolio, or browser)`)
