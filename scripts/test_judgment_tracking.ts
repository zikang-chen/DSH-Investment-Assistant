import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { evaluateTracking, validateTrackingPlan } from '../src/invest/tracking-model.js'
import { TrackingStore } from '../src/invest/tracking-store.js'
import { trackingAction, markCombinedRead, combinedReminders } from '../src/invest/tracking-actions.js'
import { ReminderStore } from '../src/reminders.js'
import type { InvestmentAdvice } from '../src/invest/schema.js'
const root = await mkdtemp(path.join(tmpdir(), 'judgment-tracking-'))
const file = path.join(root, 'rules.json')
let now = new Date('2026-12-10T09:00:00Z')
const advice = { adviceId: 'adv-test', userPrompt: '公用事业 fixture', assets: ['600900'], market: 'cn', recommendation: 'WATCH', status: 'open', reviews: [] } as unknown as InvestmentAdvice
const plan = validateTrackingPlan({ asset: { market: 'cn', type: 'stock', code: '600900' }, expiresOn: '2027-01-02', minOptional: 1,
  conditions: [{ metric: 'close', op: 'between', value: 19, high: 21, required: true }, { metric: 'peTtm', op: 'lte', value: 12, required: false }, { metric: 'revenueYoYPct', op: 'gte', value: 2, required: false }, { metric: 'manual', label: '续约业务核验', required: true }] }, now)
const sample = (value: number, asOf = '2026-12-10', period?: string) => ({ value, asOf, source: 'fixture', period })
const manual = { outcome: 'met' as const, asOf: '2026-12-10', source: '公告', note: '复核' }
assert.throws(() => validateTrackingPlan({ ...plan, asset: { ...plan.asset, type: 'etf', code: '510300' } }, now), /不支持/)
assert.throws(() => validateTrackingPlan({ ...plan, expiresOn: '2026-02-30' }, now), /日期/)
assert.equal(evaluateTracking(plan, { close: sample(20), peTtm: sample(10) }, {}, now).matched, false)
assert.equal(evaluateTracking(plan, { close: sample(20), peTtm: sample(10, '2026-12-09') }, { 3: manual }, now).matched, false)
assert.equal(evaluateTracking(plan, { close: sample(20), revenueYoYPct: sample(4, '2026-10-20') }, { 3: manual }, now).matched, false)
assert.equal(evaluateTracking(plan, { close: sample(20), revenueYoYPct: sample(4, '2026-10-20', '2026-09-30') }, { 3: manual }, now).matched, true)
const etf = validateTrackingPlan({ asset: { code: '510300', type: 'etf', market:'cn' }, expiresOn: '2027-01-02', minOptional: 0, conditions: [{metric:'premiumPct', op:'lte', value: 1, required:true}] }, now)
assert.equal(evaluateTracking(etf, { close: sample(4), premiumPct: sample(.5, '2026-12-09') }, {}, now).matched, false)
assert.equal(evaluateTracking(etf, { close: sample(4), premiumPct: sample(-.3) }, {}, now).matched, true)
let hits = 0
const reader = async () => { hits++; return { close: sample(20), peTtm: sample(10) } }
const adviceReader = async (id: string) => id === advice.adviceId ? advice : undefined
try {
  const store = new TrackingStore(file, adviceReader, reader, () => {}, () => now)
  assert.deepEqual(await store.list(), [])
  const draft = await store.propose(advice.adviceId, plan)
  assert.equal((await store.propose(advice.adviceId, plan)).id, draft.id)
  assert.equal((await trackingAction(store, { action: 'activate', id: draft.id, revision: 1 }, false)).ok, false)
  assert.equal((await trackingAction(store, { action: 'evidence', id: draft.id, revision: 1, index: 3, evidence: manual }, false)).ok, false)
  assert.equal((await store.scan()).length, 0); assert.equal(hits, 0)
  const active = await store.activate(draft.id, 1)
  const duplicate = await store.propose(advice.adviceId, { ...plan, expiresOn: '2027-01-03' })
  await assert.rejects(store.activate(duplicate.id, duplicate.revision), /已有/)
  assert.equal((await store.scan()).length, 0)
  const amended = await store.recordEvidence(active.id, active.revision, 3, manual)
  await assert.rejects(store.pause(active.id, active.revision), /已变更/)
  const a = store.scan(), b = store.scan(); assert.equal(a, b)
  assert.equal((await b).length, 1)
  assert.equal((await store.scan()).length, 0)
  const restart = new TrackingStore(file, adviceReader, reader, undefined, () => now)
  assert.equal((await restart.scan()).length, 0)
  const bells = new ReminderStore(path.join(root, 'other-reminders.json'))
  await bells.add([{ kind:'move', type:'stock', code:'600000', level:'info', pct:5, title:'fixture', detail:'fixture' }])
  const merged = await combinedReminders(bells, restart)
  assert.equal(merged.unread, 2)
  assert.equal(merged.items.find(x => x.kind === 'tracking')?.adviceId, advice.adviceId)
  assert.equal(await markCombinedRead(bells, restart, [amended.id]), 1)
  assert.equal((await combinedReminders(bells, restart)).unread, 1)
  const waiting = await restart.activate(duplicate.id, duplicate.revision)
  advice.reviews.push({ outcome:'contradicted', reviewedAt:'2026-12-10', dataAsOf:'2026-12-10', note:'fixture' })
  assert.equal((await restart.scan()).length, 0)
  assert.equal((await restart.list(advice.adviceId)).find(x => x.id === waiting.id)?.status, 'invalidated')
  const broken = path.join(root, 'broken.json'); await writeFile(broken, '{bad')
  const brokenStore = new TrackingStore(broken, adviceReader, reader)
  assert.deepEqual((await trackingAction(brokenStore, {action:'list'}, true)).ok, false)
} finally { await rm(root, { recursive: true, force: true }) }
console.log('PASS judgment tracking: quorum, dates, evidence gates, confirm-only, duplicate detection, persisted one-shot, merged bell and invalidation')
