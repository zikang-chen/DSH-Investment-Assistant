/** Live structural + honesty checks for the independent public CN datasets. Skips (never fakes PASS) when the network is unavailable. */
import assert from 'node:assert/strict'
import { fetchCnDataset } from '../src/data/cn-datasets.js'

const cases: Array<{ ds: string; params: Record<string, string> }> = [
  { ds: 'CN_MARKET_TURNOVER', params: {} },
  { ds: 'CN_A_SHARE_VALUATION', params: { symbol: '000300' } },
  { ds: 'CN_INDEX_COMPONENTS', params: { symbol: '000300' } },
  { ds: 'CN_CREDIT_TSFIN_FLOW', params: {} },
  { ds: 'CN_CREDIT_TSFIN_STOCK', params: {} },
  { ds: 'CN_FISCAL_EXPENDITURE', params: {} },
  { ds: 'CN_GOVERNMENT_BONDS', params: {} },
  { ds: 'CN_CORPORATE_ANNOUNCEMENTS', params: { symbol: '600519' } },
  { ds: 'CN_INDUSTRY_ELECTRONICS', params: {} },
]
let passed = 0, skipped = 0, failed = 0
for (const { ds, params } of cases) {
  let r
  try { r = await fetchCnDataset(ds, { params, limit: 2, cache: false }) } catch (err) {
    if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|network|fetch failed/i.test(String((err as Error).message))) { skipped++; console.log(`SKIP ${ds} (network): ${(err as Error).message.slice(0, 80)}`); continue }
    failed++; console.log(`FAIL ${ds} threw: ${(err as Error).message.slice(0, 120)}`); continue
  }
  try {
    if (!r.ok) {
      // A live upstream failure must be an explicit error with a reason, never fabricated rows.
      if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|network|fetch failed|aborted/i.test(String(r.error))) { skipped++; console.log(`SKIP ${ds} (network reach): ${String(r.error).slice(0, 80)}`); continue }
      assert.ok(typeof r.error === 'string' && r.error.length > 0, `${ds} failure must carry a reason`)
      failed++; console.log(`FAIL ${ds}: ${r.error?.slice(0, 140)}`); continue
    }
    assert.ok(r.source && r.sourceUrl, `${ds} must cite source/sourceUrl`)
    assert.ok(Array.isArray(r.rows) && r.rows.length > 0, `${ds} ok:true needs rows`)
    if (ds !== 'CN_INDUSTRY_ELECTRONICS') assert.ok(r.asOf, `${ds} must expose a statistical period`)
    // No fabricated 0: numeric fields must be finite numbers or explicitly null, never strings like '-' coerced to 0.
    for (const row of r.rows!) for (const [k, v] of Object.entries(row)) {
      assert.ok(v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v!)), `${ds}.${k} has a non-finite value`)
    }
    passed++; console.log(`PASS ${ds} @${r.asOf} rows=${r.rows!.length} src=${r.source}`)
  } catch (err) { failed++; console.log(`FAIL ${ds}: ${(err as Error).message.slice(0, 140)}`) }
}
console.log(`[cn-public-datasets] passed ${passed}, skipped ${skipped}, failed ${failed}`)
if (failed) process.exit(1)
