import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { trackingActivationBlock, trackingAdviceAssets, trackingAdviceBlock, trackingCheckSummary, trackingOverviewRows, trackingPlanFromInput } from '../src/client/tracking-panel.js'
import { evaluateTracking, type TrackingRow } from '../src/invest/tracking-model.js'

const now = new Date('2026-12-10T16:20:00+08:00')
const today = '2026-12-10'
const [stock, etf] = trackingAdviceAssets({ market: 'cn', assets: ['000001', '510300', '000001', '600519 ', '0700', 'AAPL'] })
assert.deepEqual([stock, etf], [{ market: 'cn', code: '000001', type: 'stock' }, { market: 'cn', code: '510300', type: 'etf' }])
assert.deepEqual(trackingAdviceAssets({ market: 'fund', assets: ['000001', '510300'] }), [etf])
assert.deepEqual(trackingAdviceAssets({ market: 'hk', assets: ['510300'] }), [])
assert.match(trackingAdviceBlock({ recommendation: 'INSUFFICIENT_DATA', reviews: [] })!, /证据不足/)
assert.match(trackingAdviceBlock({ recommendation: 'WATCH', reviews: [{ outcome: 'supported', invalidationTriggered: true, dataAsOf: today, reviewedAt: today, note: '' }] })!, /失效/)
assert.equal(trackingAdviceBlock({ recommendation: 'WATCH', reviews: [] }), undefined)

const numeric = { metric: 'premiumPct', op: 'lte', label: '', value: '', high: '', required: false } as const
const manual = { metric: 'manual', op: '', label: '按公开资料核验跟踪指数的估值口径', value: '', high: '', required: true } as const
const input = { asset: etf, conditions: [manual, numeric], minOptional: '1', expiresOn: '2026-12-31' }
assert.throws(() => trackingPlanFromInput(input, now), /阈值无效/, 'a blank number must not become zero')
assert.throws(() => trackingPlanFromInput({ ...input, conditions: [manual, { ...numeric, value: '0' }], minOptional: '' }, now), /条数|数量/)
assert.throws(() => trackingPlanFromInput({ ...input, conditions: [{ ...numeric, metric: 'peTtm', value: '2' }], minOptional: '1' }, now), /不支持/)
const plan = trackingPlanFromInput({ ...input, conditions: [manual, { ...numeric, value: '0' }] }, now)
assert.deepEqual(plan.conditions, [{ metric: 'manual', label: manual.label, required: true }, { metric: 'premiumPct', op: 'lte', value: 0, required: false }])
const row = (id: string, status: TrackingRow['status'], patch: Partial<TrackingRow> = {}): TrackingRow => ({ ...plan,
  id, status, adviceId: 'origin', adviceVersion: 'v1', title: 'fixture', revision: 1, createdAt: `${today}T08:00:00.000Z`, manual: {}, ...patch })
const rows = [row('draft', 'draft'), row('old-ready', 'ready', { read: true }), row('active', 'active'), row('new-ready', 'ready'), row('other-active', 'active'), row('paused', 'paused')]
assert.deepEqual(trackingOverviewRows(rows).map(entry => entry.id), ['new-ready', 'active', 'other-active'])
assert.deepEqual(trackingOverviewRows(rows, 1).map(entry => entry.id), ['old-ready', 'paused'])
assert.deepEqual(trackingOverviewRows([rows[0]]), [])
assert.match(trackingActivationBlock(rows[0], rows, today)!, /先暂停/)
assert.equal(trackingActivationBlock(rows[0], rows.filter(entry => entry.status !== 'active'), today), undefined, 'ready is terminal and does not occupy an active slot')
assert.equal(trackingActivationBlock(rows[5], [], today), undefined, 'paused requires the same explicit confirmation but may resume')
assert.match(trackingActivationBlock(row('past', 'paused', { expiresOn: '2026-12-09' }), [], today)!, /有效期/)

const sample = { asOf: today, source: '测试公开数据', value: 0 }
const blocked = evaluateTracking(plan, { close: { ...sample, value: 3 }, premiumPct: sample }, {}, now)
assert.deepEqual(trackingCheckSummary({ ...plan, evaluation: blocked }), ['1 条必需条件阻断', '加分项 1/1 已达门槛', '1 条待核验'])
const missing = evaluateTracking(plan, {}, { 0: { outcome: 'met', asOf: today, source: '测试资料', note: '人工记录' } }, now)
assert.deepEqual(trackingCheckSummary({ ...plan, evaluation: missing }), ['必需条件均满足', '加分项 0/1 未达门槛', '1 条待核验', '缺有效收盘价'])
assert.deepEqual(trackingCheckSummary(plan), ['尚未核验'])

// Static checks complement model tests; no browser, DOM emulation, network or private records.
const source = await readFile(new URL('../src/client/tracking-panel.tsx', import.meta.url), 'utf8')
const overview = source.slice(source.indexOf('export function TrackingOverview'), source.indexOf('export function TrackingEditor'))
const details = source.slice(source.indexOf('function RowDetails'), source.indexOf('const trackingCss'))
const editor = source.slice(source.indexOf('function TrackingEditorInstance'), source.indexOf('function DraftForm'))
assert.match(source, /event\.kind === 'tracking' \|\| event\.kind === '__resync'/)
assert.match(source, /\?adviceId=\$\{encodeURIComponent\(adviceId\)\}/)
assert.match(overview, /if \(!rows\.length\) return null/)
assert.match(overview, /onOpenAdvice\(row\.adviceId, row\.id\)/)
assert.doesNotMatch(overview, /evaluation\.(?:close|checks)|\.source|\.asOf/)
assert.match(details, /return <details[\s\S]*数据日期[\s\S]*报告期[\s\S]*来源[\s\S]*<\/details>/)
assert.match(details, /'draft', 'active', 'paused'/)
assert.match(editor, /submit=\{plan => void save\(\{ action: 'propose', adviceId: advice\.adviceId, plan \}/)
assert.match(editor, /reviewing && <div[\s\S]*?onClick=\{\(\) => void save\(\{ action: 'activate', id: row\.id, revision: row\.revision \}/)
assert.match(editor, /details\.open = true[\s\S]*row\.focus\(/)
assert.match(source, /\.fia-root \.fia-tracking__grid\{[^}]*min\(100%, 11rem\)/)
console.log('PASS tracking panel eligibility, draft inputs, one-active rule, compact overview, evidence affordance and endpoint wiring')
