/** ETF quote/overview zero-vs-unknown sanitation (pure, offline). */
import assert from 'node:assert/strict'
import { isMainlandEtf, normalizeWestockEtfQuoteRow, normalizeWestockEtfOverviewRow } from '../src/data/etf-overview.js'
import { rowToQuote } from '../src/data/westock.js'

assert.equal(isMainlandEtf('sh513500'), true)
assert.equal(isMainlandEtf('510300'), true)
assert.equal(isMainlandEtf('600519'), false)
assert.equal(isMainlandEtf('hk00700'), false)

const q = normalizeWestockEtfQuoteRow({ code: 'sh513500', price: '2.15', volume: '0', amount: '0', turnover_rate: '0' })
assert.equal(q.volume, null, 'ETF 0 volume is unknown, not a real zero')
assert.equal(q.amount, null, 'ETF 0 amount is unknown, not a real zero')
assert.equal(q.turnoverRate, null)
assert.ok(Array.isArray(q.activity.zeroOrMissingFields) && q.activity.zeroOrMissingFields.includes('amount'))

const q2 = normalizeWestockEtfQuoteRow({ code: 'sh513500', price: '2.15', volume: '1200', amount: '2580000', turnover_rate: '0.8' })
assert.equal(q2.volume, 1200); assert.equal(q2.amount, 2580000); assert.equal(q2.turnoverRate, 0.8)
assert.deepEqual(q2.activity.zeroOrMissingFields, [])

const quote = rowToQuote({ code: 'sh513500', name: '标普500ETF', price: '2.15', change: '0', change_percent: '0', volume: '0', amount: '0', turnover_rate: '0' } as any)
assert.equal(quote.raw?.amount, '0', 'raw vendor value preserved for provenance')
assert.equal((quote as any).amount, null)

const o: any = normalizeWestockEtfOverviewRow({ code: '513500', date: '2026-12-11', etfSize: '12000000000', etfSizeWChg: '0', etfSizeMChg: '0', etfSizeQChg: '0', etfSizeYChg: '0', turnoverValue: '215000000' })
assert.equal(o.etfSizeWChg, null, 'a 0 scale change with positive level is an unpopulated placeholder, not a real flat week')
assert.equal(o.etfSizeMChg, null); assert.equal(o.etfSizeYChg, null)
assert.equal(o.metrics.totals.etfSize.value, 12000000000, 'genuine positive size level retained')
assert.equal(o.metrics.totals.etfSize.scope, 'source-reported-size-level')
console.log('PASS etf-overview: fake zeros become unknown with raw preserved; genuine level retained')
