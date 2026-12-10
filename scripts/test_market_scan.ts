import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fetchGlobalIndices, GLOBAL_OVERVIEW_SECIDS, globalIndicesForRegion, normalizeGlobalRegion } from '../src/data/global-indices.js'
import { readSectorSide, sectorBoardSide } from '../src/data/market-sector-board.js'
import { parseMarketNews, safeMarketNewsUrl, scanForPath, sourceClock } from '../src/client/market-scan.js'

assert.equal(normalizeGlobalRegion(' Overview '), 'overview')
assert.deepEqual(globalIndicesForRegion('overview').map(x => x.secid), [...GLOBAL_OVERVIEW_SECIDS])
assert.equal(new Set(GLOBAL_OVERVIEW_SECIDS).size, 8)
assert.ok(globalIndicesForRegion('all').length > GLOBAL_OVERVIEW_SECIDS.length)
const touched: string[] = []
const report = await fetchGlobalIndices({ region: 'overview', fetchJson: async (_url, params) => {
  const id = String(params.secid)
  touched.push(id)
  if (id === '100.HSI') throw new Error('fixture offline')
  return { data: { f43: 102, f170: 0, f169: 0, f86: 1796860800 } }
} })
assert.deepEqual([...touched].sort(), [...GLOBAL_OVERVIEW_SECIDS].sort())
assert.equal(report.ok, true)
assert.equal(report.failed, 1)
assert.equal(report.rows.find(r => r.secid === '100.HSI')?.price, null)
assert.equal(report.rows.find(r => r.secid === '100.SPX')?.changePct, 0)

const gain = [{ code: 'a', name: 'A', zdf: '1.7%' }, { code: 'b', name: 'B', changePct: '-1' },
  { code: 'c', name: 'C', changePercent: 0 }, { code: 'd', name: 'D', changePct: ' ' }]
assert.deepEqual(sectorBoardSide({ ok: true, data: gain }, 'desc').rows.map(x => x.code), ['a'])
assert.deepEqual(sectorBoardSide({ ok: true, data: gain }, 'asc').rows.map(x => x.code), ['b'])
assert.equal(sectorBoardSide({ ok: true, data: [gain[3]] }, 'asc').ok, false)
assert.equal(sectorBoardSide({ ok: true, data: [gain[0]] }, 'asc').ok, true)
assert.deepEqual(sectorBoardSide({ ok: true, data: [gain[0]] }, 'asc').rows, [])
let resolveLoss!: (value: { ok: boolean; error: string }) => void
const loss = new Promise<{ ok: boolean; error: string }>(resolve => { resolveLoss = resolve })
const reader = async (order: string) => order === 'desc' ? { ok: true, data: gain } : loss
const pendingLoss = readSectorSide(reader, 'asc')
assert.equal((await readSectorSide(reader, 'desc')).rows.length, 1, 'loss delay must not delay gains')
resolveLoss({ ok: false, error: 'timeout' })
assert.deepEqual((await pendingLoss).rows, [])
assert.equal((await pendingLoss).error, 'timeout')
assert.equal((await readSectorSide(async () => { throw Error('network') }, 'asc')).error, 'network')

const previous = { path: '/china', pending: false, data: ['cn'] }
assert.equal(scanForPath(previous, '/china'), previous)
assert.deepEqual(scanForPath(previous, '/us'), { path: '/us', pending: true })
assert.throws(() => parseMarketNews({ ok: false, news: [], error: 'HTTP 200 but source unavailable' }), /source unavailable/)
assert.equal(parseMarketNews({ ok: true, news: [{ title: ' ', url: 'https://example.org' }] }).length, 0)
assert.equal(safeMarketNewsUrl('javascript:alert(1)'), undefined)
assert.equal(safeMarketNewsUrl('//example.org'), undefined)
assert.equal(safeMarketNewsUrl('https://user:pass@example.org'), undefined)
assert.equal(safeMarketNewsUrl('https://example.org/x'), 'https://example.org/x')
assert.match(sourceClock('2026-12-10T03:10:00Z'), /11:10 北京时间/)
assert.match(sourceClock('2026-12-10 11:10:00'), /时区未核/)
assert.match(sourceClock('2026-12-09'), /源日期/)
assert.equal(sourceClock(null), '时点未知')
const entry = readFileSync('src/client/index.tsx', 'utf8')
const scan = readFileSync('src/client/market-scan.tsx', 'utf8')
const quoteUi = entry.slice(entry.indexOf('function GlobalIndicesPanel('), entry.indexOf('// ---- 持仓 tab'))
assert.doesNotMatch(quoteUi + scan, /ws_sector_ranking|行情时点未提供|本次缓存命中|state\.data\.source|row\.source/)
assert.match(quoteUi, /非最新/)
assert.match(scan, /更新失败，显示上次结果/)
assert.match(quoteUi, /view === 'chart' \? h\('section'/)
assert.equal((quoteUi.match(/h\(SearchAdd,/g) ?? []).length, 1)
assert.doesNotMatch(quoteUi, /MarketScanBrief/)
console.log('PASS market scan: bounded data, independent failures, market/watch/chart separation and clean visible labels (offline)')
