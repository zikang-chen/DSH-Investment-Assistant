import assert from 'node:assert/strict'
import { fetchCnDataset, listCnDatasets, clearCnDatasetCache } from '../src/data/cn-datasets.js'
import { collectPublicBrief } from '../src/tools/morning-brief.js'
import { deriveStatus } from '../src/client/cn-datasets-model.js'

const runner = async () => { throw new Error('Python ENOENT') }
const catalog = await listCnDatasets({ runner, force: true })
for (const key of ['CN_MARKET_TURNOVER', 'CN_A_SHARE_VALUATION', 'CN_INDEX_COMPONENTS', 'CN_CREDIT_TSFIN_FLOW', 'CN_CREDIT_TSFIN_STOCK', 'CN_FISCAL_EXPENDITURE', 'CN_GOVERNMENT_BONDS', 'CN_CORPORATE_ANNOUNCEMENTS', 'CN_INDUSTRY_ELECTRONICS', 'CN_INDUSTRY_AUTOMOTIVE', 'CN_INDUSTRY_SOFTWARE']) {
  assert.ok(catalog.find(row => row.dataset === key && row.available && row.provider?.startsWith('public-')), key)
}
const mismatch = async () => JSON.stringify({ datasets:[{ dataset:'CN_MARKET_TURNOVER', provider:null, available:false }, { dataset:'CN_OTHER', provider:'akshare', available:true }] })
const merged = await listCnDatasets({ runner: mismatch, force:true })
assert.equal(merged.filter(row => row.dataset === 'CN_MARKET_TURNOVER').length, 1)
assert.equal(merged.find(row => row.dataset === 'CN_MARKET_TURNOVER')?.available, true)
assert.ok(merged.some(row => row.dataset === 'CN_OTHER'))
assert.equal(deriveStatus(catalog[0]!, { ok:false, error:'Python ENOENT' }, undefined), 'untested')
let hits = 0
const now = () => Date.parse('2026-12-14T02:00:01Z')
const publicReader: NonNullable<Parameters<typeof fetchCnDataset>[1]>['publicReader'] = async (_meta, params, limit, signal) => {
  hits++; assert.equal(params.symbol, '000300'); assert.equal(limit, 3); assert.ok(!signal.aborted)
  return { rows:[{ date:'2026-12-11', v:0, missing:null }], as_of:'2026-12-11', source:'fixture', source_url:'https://example.test/', warnings:['fixture'], period_field:'date', truncated:true, row_count:300 }
}
const base = await fetchCnDataset('CN_A_SHARE_VALUATION', { runner, publicReader, now, params:{ symbol:'000300', tag:'fixture' },limit:3 })
assert.equal(base.asOf, '2026-12-11'); assert.equal(base.fetchedAt,'2026-12-14T02:00:01.000Z'); assert.deepEqual(base.rows?.[0], { date:'2026-12-11', v:0, missing:null }); assert.equal(base.truncated,true); assert.equal(base.rowCount,300)
const cached = await fetchCnDataset('CN_A_SHARE_VALUATION', { runner, publicReader, now, params:{ tag:'fixture', symbol:'000300' },limit:3 })
assert.equal(cached.cached,true); assert.equal(hits,1)
const failed = await fetchCnDataset('CN_MARKET_TURNOVER', { runner, publicReader:async () => { throw new Error('拒绝无对齐日期') }, cache:false })
assert.equal(failed.ok,false); assert.match(failed.error!, /无对齐/)
assert.equal((await fetchCnDataset('CN_MARKET_TURNOVER', { limit:-1, runner, publicReader })).ok,false)
assert.equal((await fetchCnDataset('CN_INDEX_COMPONENTS', { params:[] as any, runner, publicReader })).ok,false)
clearCnDatasetCache()

const brief = await collectPublicBrief({
  indices: async () => ({ok:true, rows:[{asOf:'2026-12-11', price:1}],source:'fixture'}),
  missing: async () => ({ok:true, rows:[]}),
  failure: async () => { throw new Error('fixture') },
}, new Date('2026-12-13T17:00:00Z'))
assert.equal(brief.reportDate, '2026-12-14')
assert.deepEqual(brief.missing,['missing','failure'])
assert.equal(brief.sections[0]?.asOf,null)
assert.equal(brief.ok, true)
const ctrl = new AbortController(); ctrl.abort()
const aborted = await collectPublicBrief({ a: async () => { throw new Error('must not call') } }, new Date(), ctrl.signal)
assert.equal(aborted.ok,false); assert.match(aborted.sections[0]!.error!, /取消/)
console.log('PASS public-data dispatch: independent of Python/MCP, metadata, fail-closed, exact dates, and isolated brief gaps')
