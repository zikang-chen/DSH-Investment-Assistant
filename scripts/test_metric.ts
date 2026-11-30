/**
 * 数值元信息与市场工具（横切约定）离线测试。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { EARLY_CLOSE_DATES, conflictOf, isEarlyClose, metric, sessionOf, staleness } from '../src/data/metric.js'
import { parseTreasuryCurve, pickTerms, treasuryDate } from '../src/data/us-real-yields.js'
import { registerMetricTools } from '../src/tools/metrics.js'

let checks = 0
function check(name: string, run: () => void) { run(); checks++; console.log('PASS', name) }

const DAY = 86_400_000
const NOW = Date.parse('2026-11-24T05:00:00Z')

check('新鲜度：按节奏判断，缺 asOf 一律 unknown（不用抓取时间顶替）', () => {
  assert.equal(staleness(null, 'daily', NOW), 'unknown')
  assert.equal(staleness('2026-11-23', 'daily', NOW), 'fresh')
  assert.equal(staleness(new Date(NOW - 5 * DAY).toISOString().slice(0, 10), 'daily', NOW), 't1')
  assert.equal(staleness(new Date(NOW - 30 * DAY).toISOString().slice(0, 10), 'daily', NOW), 'stale')
  // T+1 净值：即使当天拿到，也只是 t1
  assert.equal(staleness('2026-11-23', 't1', NOW), 't1')
  // 同一天的分时价才算 fresh；隔了一天就是 t1
  assert.equal(staleness('2026-11-24T04:00:00Z', 'intraday', NOW), 'fresh')
  assert.equal(staleness('2026-11-23', 'intraday', NOW), 't1')
  assert.equal(staleness('2026-06-24', 'daily', NOW), 'stale', '半年前的数据必须判 stale')
})

check('冲突判定：只在两边都有数时比较，容差内不算冲突', () => {
  assert.deepEqual(conflictOf(22.56, 4.5, 1), { conflict: true, diff: 18.06 })
  assert.equal(conflictOf(4.8, 4.5, 1).conflict, false)
  assert.equal(conflictOf(null, 4.5, 1).conflict, false, '缺一边不制造冲突')
  assert.equal(conflictOf(Number.NaN, 4.5, 1).conflict, false)
})

check('metric：value + 单位/时点/窗口/来源/新鲜度/冲突', () => {
  const m = metric(73.9, { unit: '%', asOf: '2026-11-24', window: '5y', source: '东财', stale: 'fresh', conflict: false })
  assert.equal(m.value, 73.9)
  assert.equal(m.unit, '%')
  assert.equal(m.window, '5y')
  assert.equal(m.conflict, false)
  // 缺失保持 null，不补 0
  assert.equal(metric(null, { unit: '%', asOf: null, source: 'x', stale: 'unknown', conflict: false }).value, null)
})

check('交易时段：A 股午休/收盘，周末休市；未把工作日休市冒充 holiday', () => {
  const am = sessionOf('a', new Date('2026-11-24T02:00:00Z')) // 北京 10:00
  assert.equal(am.phase, 'am')
  assert.equal(am.fullSession, true)
  const lunch = sessionOf('a', new Date('2026-11-24T04:00:00Z')) // 北京 12:00
  assert.equal(lunch.phase, 'lunch')
  assert.equal(lunch.fullSession, false)
  const close = sessionOf('a', new Date('2026-11-24T08:00:00Z')) // 北京 16:00
  assert.equal(close.phase, 'closed')
  const weekend = sessionOf('a', new Date('2026-11-28T02:00:00Z')) // 周六
  assert.equal(weekend.phase, 'closed')
  assert.match(weekend.note, /周末/)
  assert.match(sessionOf('a', new Date('2026-11-24T02:00:00Z')).note, /未接节假日日历|竞价|开盘|午间|收盘|常规/)
})

check('提前收市只对登记过的日期成立', () => {
  assert.equal(isEarlyClose('us', EARLY_CLOSE_DATES.us[0]!), true)
  assert.equal(isEarlyClose('us', '2026-11-24'), false)
  assert.equal(isEarlyClose('a', '2026-11-24'), false)
})

check('财政部 CSV：日期/表头/缺失值', () => {
  assert.equal(treasuryDate('11/23/2026'), '2026-11-23')
  assert.equal(treasuryDate('2026-11-23'), null)
  const csv = 'Date,"5 YR","10 YR","30 YR"\n11/23/2026,2.59,2.79,3.17\n11/20/2026,2.53,2.77,3.17\n'
  const curve = parseTreasuryCurve(csv)!
  assert.equal(curve.asOf, '2026-11-23')
  assert.equal(curve.rates['10 YR'], 2.79)
  assert.deepEqual(pickTerms(curve.rates, ['10 YR', '30 YR']), { '10 YR': 2.79, '30 YR': 3.17 })
  assert.equal(parseTreasuryCurve('not,a,curve'), null)
  // 全是 N/A 的一行不算有效数据：返回 null，而不是把 N/A 当 0
  assert.equal(parseTreasuryCurve('Date,"10 YR"\n11/23/2026,N/A\n'), null)
  const partial = parseTreasuryCurve('Date,"5 YR","10 YR"\n11/23/2026,2.59,N/A\n')!
  assert.equal(partial.rates['10 YR'], undefined, 'N/A 不能当 0')
  assert.equal(partial.rates['5 YR'], 2.59)
})

check('接线：三个新工具已注册，且不写任何持久状态', () => {
  const register = readFileSync('src/tools/register.ts', 'utf8')
  assert.match(register, /name: 'get_us_real_yields'/)
  assert.match(register, /registerMetricTools\(ctx\)/)
  const metrics = readFileSync('src/tools/metrics.ts', 'utf8')
  assert.match(metrics, /name: 'get_market_session'/)
  assert.match(metrics, /name: 'check_etf_premium'/)
  assert.doesNotMatch(metrics, /writeFile|appendEvent|upsert_holding/)
  const historyTools = readFileSync('src/history/tools.ts', 'utf8')
  assert.match(historyTools, /name: 'get_history_coverage'/)
  // 全球快照每行带真实源时点元信息：stale 由 globalQuoteMeta 判定，不能再按 asOf 非空写死 fresh。
  assert.match(register, /meta: q\.meta/)
  assert.match(register, /meta: fallback\.meta/)
  assert.doesNotMatch(register, /stale: (?:res\.quote\?\.asOf|fallback\.asOf) \? 'fresh'/)
})

// Invoke the registered production tool, not a duplicated premium formula.
const tools: Record<string, { execute(args: Record<string, unknown>, exec: object): Promise<any>; parameters: { properties: Record<string, unknown> } }> = {}
registerMetricTools({ tools: { register: (tool: typeof tools[string] & { name: string }) => { tools[tool.name] = tool } } } as never)
const premium = async (args: Record<string, unknown>) => {
  const saved = Date.now
  Date.now = () => NOW
  try { return await tools.check_etf_premium.execute(Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined)), {}) }
  catch (error) {
    if ((error as { code?: string }).code === 'INVALID_ARGS') return { ok: false, error: String(error) }
    throw error
  }
  finally { Date.now = saved }
}
const sameDay = { sourcePremium: 5, price: 1.05, nav: 1, navAsOf: '2026-11-24', priceAsOf: '2026-11-24', sourceAsOf: '2026-11-24' }
async function checkAsync(name: string, run: () => Promise<void>) { await run(); checks++; console.log('PASS', name) }

await checkAsync('溢价来源日期未知时不得套用价格日期或宣称一致', async () => {
  const r = await premium({ ...sameDay, sourceAsOf: undefined })
  assert.equal(r.ok, true)
  assert.equal(r.comparable, false)
  assert.equal(r.verdict, 'not-comparable')
  assert.equal(r.source.asOf, null)
  assert.equal(r.source.stale, 'unknown')
  assert.equal(r.conflict, false)
})

await checkAsync('T+1净值或陈旧来源日期与价格日期不一致时不作冲突比较', async () => {
  const t1 = await premium({ ...sameDay, navAsOf: '2026-11-23' })
  assert.equal(t1.comparable, false)
  assert.equal(t1.computed, null)
  assert.match(t1.reasons.join(';'), /T\+1/)
  const stale = await premium({ ...sameDay, sourcePremium: 25, sourceAsOf: '2026-10-01' })
  assert.equal(stale.comparable, false)
  assert.equal(stale.source.asOf, '2026-10-01')
  assert.equal(stale.source.stale, 'stale')
  assert.equal(stale.conflict, false, '不同日期不得制造数值冲突')
  assert.equal(stale.diffPct, undefined)
})

await checkAsync('严格日期校验：相同垃圾字符串/不存在日期/未来日期不算可比', async () => {
  for (const day of ['unknown', '2026-02-30', '2026-11-25', '2099-01-01']) {
    const r = await premium({ ...sameDay, navAsOf: day, priceAsOf: day, sourceAsOf: day })
    assert.equal(r.comparable, false, day)
    assert.equal(r.verdict, 'not-comparable')
    assert.equal(r.source.stale, 'unknown')
  }
  for (const field of ['priceAsOf', 'navAsOf', 'sourceAsOf']) {
    assert.equal((await premium({ ...sameDay, [field]: '' })).comparable, false, field)
  }
})

await checkAsync('同日一致/冲突/容差边界，与元信息独立一致', async () => {
  const r = await premium(sameDay)
  assert.equal(r.comparable, true)
  assert.equal(r.computed.value, 5)
  assert.equal(r.verdict, 'consistent')
  assert.equal(r.source.asOf, '2026-11-24')
  const conflict = await premium({ ...sameDay, sourcePremium: 22.56 })
  assert.equal(conflict.verdict, 'conflict')
  assert.equal(conflict.diffPct, 17.56)
  const boundary = await premium({ ...sameDay, sourcePremium: 6, tolerancePct: 1 })
  assert.equal(boundary.verdict, 'consistent')
  assert.equal((await premium({ ...sameDay, sourcePremium: 6.0001, tolerancePct: 1 })).verdict, 'conflict')
  const historical = await premium({ ...sameDay, navAsOf: '2026-01-01', priceAsOf: '2026-01-01', sourceAsOf: '2026-01-01' })
  assert.equal(historical.comparable, true, '历史同日数据仍可作历史算术对照，不等于实时可引用')
  assert.equal(historical.source.stale, 'stale')
  assert.match(historical.guidance, /历史|实时/)
  assert.match(r.guidance, /不.*套利|非.*套利/)
})

await checkAsync('数值输入：null不能冒充0，负容差/非有限数拒绝，缺价格净值不计算', async () => {
  for (const value of [null, '', '5', Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal((await premium({ ...sameDay, sourcePremium: value })).ok, false)
  }
  for (const tolerance of [-1, Number.NaN, Number.POSITIVE_INFINITY, null]) {
    assert.equal((await premium({ ...sameDay, tolerancePct: tolerance })).ok, false)
  }
  for (const value of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    for (const field of ['nav', 'price']) {
      const r = await premium({ ...sameDay, [field]: value })
      assert.ok(r.ok === false || r.comparable === false, `${field}=${String(value)} must be rejected or not comparable`)
    }
  }
  const overflow = await premium({ ...sameDay, price: Number.MAX_VALUE, nav: Number.MIN_VALUE })
  assert.equal(overflow.comparable, false, '有限输入的比值溢出不能被标记为一致')
  assert.equal(overflow.computed, null)
  assert.ok(tools.check_etf_premium.parameters.properties.sourceAsOf, '注册schema应暴露来源自身日期')
})

console.log(`\n[metric] ${checks} 组通过（离线；未验证上游可达性）`)
