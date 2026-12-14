import assert from 'node:assert/strict'
import { httpGetJson, httpGetText } from '../src/data/http.js'
import { parseGlobalQuote, parseGlobalKline, parseTencentGlobalKline, fetchGlobalKline, fetchGlobalQuote } from '../src/data/global-quotes.js'
import { buildSinaGlobalRows, parseSinaQuote } from '../src/data/sina-global-indices.js'
import { fetchSinaGlobalQuote } from '../src/data/sina-single-quote.js'
import { globalQuoteMeta, globalSourceTime } from '../src/data/metric.js'
import { readFileSync } from 'node:fs'
import { GLOBAL_INDEX_DEFS } from '../src/data/global-indices.js'
import { ProviderRegistry } from '../src/data/registry.js'
let count = 0
async function test(name: string, run: () => unknown) { await run(); console.log('PASS', name); count++ }
const original = globalThis.fetch
try {
  await test('HTTP body读取也受超时约束', async () => {
    globalThis.fetch = (async (_url, init) => ({ ok: true, json: () => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
    }) })) as typeof fetch
    await assert.rejects(httpGetJson('https://unit.test', {}, { timeoutMs: 20 }), /timeout/)
  })
  await test('响应头返回后取消仍能终止body读取', async () => {
    const ctrl = new AbortController()
    globalThis.fetch = (async (_url, init) => ({ ok: true, text: () => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
      ctrl.abort(new Error('user cancelled'))
    }) })) as typeof fetch
    await assert.rejects(httpGetText('https://unit.test', {}, { timeoutMs: 500, signal: ctrl.signal }), /user cancelled/)
  })
  await test('网络重置重试一次，HTTP错误不重试', async () => {
    let calls=0
    globalThis.fetch = (async () => {
      if (++calls === 1) throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } })
      return new Response('{"value":42}')
    }) as typeof fetch
    assert.deepEqual(await httpGetJson('https://unit.test', {}, { timeoutMs: 100 }), { value: 42 })
    assert.equal(calls, 2)
    calls=0
    globalThis.fetch = (async () => { calls++; return new Response('', { status: 403 }) }) as typeof fetch
    await assert.rejects(httpGetJson('https://unit.test', {}, { timeoutMs: 100 }), /403/)
    assert.equal(calls, 1)
  })
} finally { globalThis.fetch=original }
await test('全球报价拒绝请求与响应代码/市场不一致', () => {
  assert.equal(parseGlobalQuote('105.NVDA', { data: { f57:'AAPL', f43:42 } }).ok, false)
  assert.equal(parseGlobalQuote('105.NVDA', { data: { f57:'NVDA', f107:106, f43:42 } }).ok, false)
  assert.equal(parseGlobalKline('100.HSI', { data: { code:'SPX', klines:['2026-11-20,1,1,1,1,0'] } }).ok, false)
})
await test('腾讯仅匹配指定symbol或已知别名，不取首个key', () => {
  const data={ 'us.INX': { day: [['2026-11-20','1','1','1','1','0']] } }
  assert.equal(parseTencentGlobalKline('100.HSI', { data }).ok,false)
  assert.equal(parseTencentGlobalKline('100.SPX', { data }).ok,true)
})
await test('缺OHLC/量不制造平盘蜡烛或零量', () => {
  assert.equal(parseGlobalKline('100.SPX', { data: { klines:['2026-11-20,,1,1,1,0'] } }).bars.length,0)
  assert.equal(parseTencentGlobalKline('100.SPX', { data:{'us.INX':{day:[['2026-11-20','','1','1','1','0']]}} }).bars.length,0)
})
await test('取消全球K线请求不再尝试备源', async () => {
  const ctrl=new AbortController(); ctrl.abort(new Error('cancelled'))
  let calls=0
  await assert.rejects(fetchGlobalKline('100.SPX',60,{signal:ctrl.signal,fetchJson:async()=>{calls++;return {}}}),/cancelled/)
  assert.equal(calls,0)
  const ctrl2=new AbortController()
  await assert.rejects(fetchGlobalKline('100.SPX',60,{signal:ctrl2.signal,fetchJson:async()=>{calls++; ctrl2.abort(new Error('cancelled')); throw new Error('fetch failed')}}),/cancelled/)
  assert.equal(calls,1)
})
await test('旧探测报告仍会补入新默认来源，显式用户policy不变', async () => {
  const registry = new ProviderRegistry({cacheTtlSec:0,requestGapMs:0,timeoutMs:100} as never)
  registry.applyReport({probedAt:'2026-11-17',results:[],providerOrder:{global_indices:['em_global_indices']}} as never)
  assert.deepEqual(registry.getCatalog().find(r=>r.capability==='global_indices')!.selected,['em_global_indices','sina_global_indices'])
  await registry.setPolicy({global_indices:['em_global_indices']},false)
  assert.deepEqual(registry.getCatalog().find(r=>r.capability==='global_indices')!.selected,['em_global_indices'])
})
await test('陈旧TSX/无时间快照不能成为成功行情，伦铜不冒用COMEX铜', () => {
  const defs=GLOBAL_INDEX_DEFS.filter(d=>['100.TSX','101.HG00Y'].includes(d.secid))
  const r=buildSinaGlobalRows('var hq_str_znb_SPTSX="TSX,29761.28,29.3,0.1,9/26/2025,1758859200";\nvar hq_str_hf_CAD="12000,,,,,,,,,,,,,伦铜";',defs,'2026-11-23T03:00:00Z')
  assert.equal(r.failed,2); assert.ok(r.rows.every(r=>r.price===null))
  assert.match(r.rows[0]!.error!,/过期/)
})
// Thanksgiving regression: these are source timestamps, not fetch timestamps.
const close25 = '2026-11-25T21:00:00.000Z'
const earlyClose27 = '2026-11-27T18:00:00.000Z'
const stamp = (time: string) => Date.parse(time)
await test('11/26感恩节：保留11/25合法收盘，不把旧涨幅标盘中fresh', () => {
  const fetchedAt = '2026-11-26T17:00:00.000Z'
  const quote = parseGlobalQuote('100.SPX', { data: { f43: 7000, f170: 1.2, f86: stamp(close25) / 1000 } }, { now: stamp(fetchedAt), fetchedAt }).quote!
  assert.equal(quote.asOf, close25)
  assert.equal(quote.fetchedAt, fetchedAt)
  assert.equal(quote.meta.asOf, close25)
  assert.equal(quote.meta.fetchedAt, fetchedAt)
  assert.equal(quote.meta.marketState, 'holiday')
  assert.equal(quote.meta.stale, 't1')
  assert.equal(quote.meta.quoteStatus, 'latest-close')
  assert.equal(quote.meta.latestCompleteClose, true)
  assert.equal(quote.meta.fullTradingDay, true)
  assert.equal(quote.price, 7000, '休市不丢弃最新合法收盘')
  assert.equal(quote.changePct, 1.2, '源涨幅保留但不假冒隔夜新行情')
})
await test('北京时间跨日：11/26早晨仍是纽约11/25，不能拿UTC/北京时间作交易日', () => {
  const meta = globalQuoteMeta('100.SPX', close25, null, stamp('2026-11-26T02:00:00Z'))
  assert.equal(meta.marketDate, '2026-11-25')
  assert.equal(meta.sourceTradingDate, '2026-11-25')
  assert.equal(meta.marketState, 'closed')
  assert.equal(meta.latestCompleteClose, true)
  assert.notEqual(meta.stale, 'fresh')
})
await test('11/27提前收市：12:59ET仍盘中，13:00ET后完整半日收盘不等于全天', () => {
  const before = globalQuoteMeta('100.SPX', '2026-11-27T17:58:00Z', null, stamp('2026-11-27T17:59:00Z'))
  assert.equal(before.marketState, 'open'); assert.equal(before.stale, 'fresh')
  assert.equal(before.quoteStatus, 'intraday'); assert.equal(before.latestCompleteClose, false)
  assert.equal(before.fullTradingDay, false)
  const after = globalQuoteMeta('100.SPX', earlyClose27, null, stamp('2026-11-27T18:01:00Z'))
  assert.equal(after.marketState, 'closed'); assert.equal(after.quoteStatus, 'latest-close')
  assert.equal(after.latestCompleteClose, true); assert.equal(after.fullTradingDay, false)
  assert.notEqual(after.stale, 'fresh', '刚收盘也不伪称盘中新鲜')
  const incomplete = globalQuoteMeta('100.SPX', '2026-11-27T17:59:00Z', null, stamp('2026-11-27T18:01:00Z'))
  assert.notEqual(incomplete.quoteStatus, 'latest-close', '盘中最后一条记录不能自动充当完整收盘')
})
await test('周末/周一盘前保留最新提前收市收盘，旧星期三收盘不冒充最新', () => {
  for (const now of ['2026-11-28T17:00:00Z', '2026-11-29T17:00:00Z', '2026-11-30T10:00:00Z']) {
    const meta = globalQuoteMeta('100.DJIA', earlyClose27, null, stamp(now))
    assert.equal(meta.quoteStatus, 'latest-close'); assert.equal(meta.latestCompleteClose, true)
    assert.equal(meta.fullTradingDay, false); assert.notEqual(meta.stale, 'fresh')
  }
  const old = globalQuoteMeta('100.SPX', close25, null, stamp('2026-11-28T17:00:00Z'))
  assert.equal(old.marketState, 'weekend'); assert.equal(old.latestCompleteClose, false)
  assert.equal(old.quoteStatus, 'outdated')
})
await test('未核日历区间与缺失/日期精度/非法/未来时点一律不标盘中fresh', () => {
  for (const time of [null, '', 'bad', '2026-11-26', '2026-11-26T17:00:00', '2026-02-30T12:00:00Z', '2026-11-26T24:00:00Z', '2026-11-26T18:00:00Z']) {
    const meta = globalQuoteMeta('100.SPX', time, '2026-11-26T17:00:00Z', stamp('2026-11-26T17:00:00Z'))
    assert.equal(meta.stale, 'unknown', String(time)); assert.equal(meta.latestCompleteClose, null)
  }
  assert.equal(globalSourceTime('2026-02-30T12:00:00Z'), null)
  const unknown = globalQuoteMeta('100.SPX', '2026-12-14T15:00:00Z', null, stamp('2026-12-14T15:01:00Z'))
  assert.equal(unknown.calendarStatus, 'unknown'); assert.equal(unknown.marketState, 'unknown')
  assert.equal(unknown.stale, 'unknown'); assert.equal(unknown.quoteStatus, 'unknown')
  const dst = globalQuoteMeta('100.SPX', '2026-07-02T00:00:00Z', null, stamp('2026-07-02T00:01:00Z'))
  assert.equal(dst.marketDate, '2026-07-01', '纽约夏令时不能固定减5小时')
})
await test('非美股指数仅判断源时间年龄，不借用NYSE日历断言商品开盘或收盘', () => {
  const recent = globalQuoteMeta('101.GC00Y', '2026-11-26T16:59:00Z', null, stamp('2026-11-26T17:00:00Z'))
  assert.equal(recent.quoteStatus, 'recent'); assert.equal(recent.marketState, 'unknown')
  assert.equal(recent.latestCompleteClose, null)
  const old = globalQuoteMeta('101.GC00Y', close25, null, stamp('2026-11-26T17:00:00Z'))
  assert.notEqual(old.stale, 'fresh')
})
await test('全球quote实际抓取/缓存：f86不变，fetchedAt不伪装刷新，新鲜度按查询时刻重算', async () => {
  let now = stamp('2026-11-27T17:59:50Z'), calls = 0
  const cache = new Map()
  const options = { now: () => now, cache, fetchJson: async () => { calls++; return { data: { f43: 7000, f86: stamp('2026-11-27T17:59:40Z') / 1000 } } } }
  const first = (await fetchGlobalQuote('100.SPX', options)).quote!
  assert.equal(first.meta.stale, 'fresh')
  now += 20_000
  const second = (await fetchGlobalQuote('100.SPX', options)).quote!
  assert.equal(calls, 1); assert.equal(second.asOf, first.asOf)
  assert.equal(second.fetchedAt, first.fetchedAt); assert.equal(second.meta.fetchedAt, first.fetchedAt)
  assert.equal(second.meta.marketState, 'closed'); assert.notEqual(second.meta.stale, 'fresh')
  assert.equal(first.meta.stale, 'fresh', '缓存重评估不能修改先前返回的元数据')
  const missing = (await fetchGlobalQuote('100.DJIA', { now: () => now, cache: new Map(), fetchJson: async () => ({ data: { f43: 50000 } }) })).quote!
  assert.equal(missing.asOf, undefined); assert.ok(missing.fetchedAt); assert.equal(missing.meta.stale, 'unknown')
})
await test('Sina真实字段夹具：北京时间源报价时间不等于抓取时点，半日收盘保留', async () => {
  // 2026-11-30 one bounded real-source batch: f[3]=2026-11-28 02:19:44,
  // f[25]=Nov 27 01:19PM EST; never replace either with the Monday fetch time.
  const text = 'var hq_str_gb_$inx="标普500指数,7297.4902,1.6,2026-11-28 02:19:44,114.71";'
  const now = stamp('2026-11-30T02:39:30.171Z')
  const quote = await fetchSinaGlobalQuote('100.SPX', { now, fetchText: async url => { assert.match(url, /gb_\$inx$/); return text } })
  assert.ok(quote); assert.equal(quote.asOf, '2026-11-27T18:19:44.000Z')
  assert.equal(quote.fetchedAt, '2026-11-30T02:39:30.171Z')
  assert.equal(quote.meta.source, quote.source)
  assert.equal(quote.meta.quoteStatus, 'latest-close'); assert.equal(quote.meta.fullTradingDay, false)
  assert.notEqual(quote.meta.stale, 'fresh')
  const defs = GLOBAL_INDEX_DEFS.filter(d => d.secid === '100.SPX')
  const built = buildSinaGlobalRows(text, defs, quote.fetchedAt).rows[0]!
  assert.equal(built.meta!.asOf, quote.asOf); assert.equal(built.meta!.fetchedAt, quote.fetchedAt)
})
await test('Sina无真实时点/不存在日期/未来时点不能被抓取时间洗成fresh', async () => {
  const now = stamp('2026-11-26T17:00:00Z')
  const missing = await fetchSinaGlobalQuote('100.SPX', { now, fetchText: async () => 'var hq_str_gb_$inx="标普500,7000,1.2,,10";' })
  assert.ok(missing); assert.equal(missing.asOf, null); assert.equal(missing.meta.stale, 'unknown')
  assert.equal(parseSinaQuote('gb_$inx', ['SPX', '7000', '1', '2026-02-30 17:00:00'])!.asOf, null)
  assert.equal(await fetchSinaGlobalQuote('100.SPX', { now, fetchText: async () => 'var hq_str_gb_$inx="SPX,7000,1,2026-11-27 02:00:00,1";' }), null)
})
await test('快照接线：东财与Sina都使用源meta，不以非空asOf强行标fresh', () => {
  const register = readFileSync(new URL('../src/tools/register.ts', import.meta.url), 'utf8')
  const block = register.slice(register.indexOf("name: 'get_global_market_snapshot'"), register.indexOf("name: 'get_us_real_yields'"))
  assert.match(block, /meta: (?:q|res\.quote\??)\.meta/)
  assert.match(block, /meta: fallback\.meta/)
  assert.doesNotMatch(block, /asOf\s*\?\s*'fresh'/)
})
await test('真实注册快照离线执行：东财与Sina两条路径都不把11/25收盘洗成fresh', async () => {
  const { registerTools } = await import('../src/tools/register.js')
  const tools: Record<string, { execute(args: object, exec: object): Promise<any> }> = {}
  registerTools({ tools: { register: (tool: { name: string; execute(args: object, exec: object): Promise<any> }) => { tools[tool.name] = tool } } } as never,
    {} as never, {} as never, {} as never, {} as never)
  const savedFetch = globalThis.fetch, savedNow = Date.now
  let now = stamp('2026-11-26T17:00:00Z'), fallback = false, calls = 0
  Date.now = () => now
  globalThis.fetch = (async (input) => {
    calls++
    const url = new URL(String(input))
    if (url.hostname === 'push2.eastmoney.com') return Response.json({ data: fallback ? null : { f43: 7000, f170: 1.2, f86: stamp(close25) / 1000 } })
    assert.equal(url.hostname, 'hq.sinajs.cn', '离线夹具绝不访问其它主机')
    const symbol = url.pathname.replace('/list=', '')
    return new Response(`var hq_str_${symbol}="SPX,7000,1.2,2026-11-26 05:00:00,10";`)
  }) as typeof fetch
  try {
    const em = await tools.get_global_market_snapshot.execute({}, {})
    const row = em.rows.find((row: { secid: string }) => row.secid === '100.SPX')
    assert.equal(row.source, 'eastmoney-push2'); assert.equal(row.asOf, close25)
    assert.equal(row.meta.asOf, close25); assert.equal(row.meta.fetchedAt, '2026-11-26T17:00:00.000Z')
    assert.equal(row.marketState, 'holiday'); assert.equal(row.quoteStatus, 'latest-close')
    assert.notEqual(row.meta.stale, 'fresh'); assert.ok(em.notFresh.includes(row.label))
    fallback = true; now += 60_000
    const sina = await tools.get_global_market_snapshot.execute({}, {})
    const alternate = sina.rows.find((row: { secid: string }) => row.secid === '100.SPX')
    assert.equal(alternate.source, 'sina'); assert.equal(alternate.asOf, close25)
    assert.equal(alternate.meta.fetchedAt, '2026-11-26T17:01:00.000Z')
    assert.equal(alternate.quoteStatus, 'latest-close'); assert.equal(alternate.meta.stale, 't1')
    assert.ok(calls > 11, '测试确实执行了备源而非只读主源缓存')
  } finally { globalThis.fetch = savedFetch; Date.now = savedNow }
})
console.log(`[market-integrity] ${count} checks passed`)
