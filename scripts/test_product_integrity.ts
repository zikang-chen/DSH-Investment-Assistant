/** Regressions for PM review. Isolated ledger + real async callbacks, no browser or personal data. */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import vm from 'node:vm'
import ts from 'typescript'
import { CapitalStore } from '../src/capital/ledger.js'
import { deriveState } from '../src/capital/performance.js'
import { registerCapitalTools } from '../src/capital/tools.js'
import type { CapitalEvent } from '../src/capital/types.js'
import { capitalTransactionsRead } from '../src/server-capital-read.js'
import { CapitalLedgerReader, ledgerReadForRequest, type LedgerReadState } from '../src/client/capital-ledger-read.js'
import { capitalLedgerRequest, EMPTY_LEDGER_QUERY, type CapitalTransactionsPayload } from '../src/client/capital-product.js'
import type { ReadApi } from '../src/client/workbench-model.js'

let passed = 0
async function check(name: string, run: () => unknown) { await run(); passed++; console.log('PASS', name) }
const root = new URL('../', import.meta.url)
const product = await readFile(new URL('src/client/capital-product.tsx', root), 'utf8')
const page = await readFile(new URL('src/client/index.tsx', root), 'utf8')
const routes = await readFile(new URL('src/server-routes.ts', root), 'utf8')
const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-product-integrity-'))
const makeEvent = (i: number): CapitalEvent => ({
  eventId: `evt-${i}`, accountId: 'fixture', assetId: '', eventType: 'DEPOSIT',
  occurredAt: new Date(Date.UTC(2010, 0, 1) + i * 86_400_000).toISOString().slice(0, 10), settledAt: '',
  quantity: 0, price: 0, grossAmount: 1, netAmount: 1, fee: 0, tax: 0, currency: 'CNY', fxRate: 0, fxCurrency: '',
  source: 'offline-fixture', sourceTransactionId: String(i), importBatchId: '',
  createdAt: new Date(Date.UTC(2026, 0, 1) + i).toISOString(), correctionOf: '', note: '',
})
try {
  const events = Array.from({ length: 5002 }, (_, i) => makeEvent(i))
  events.push({ ...makeEvent(5002), eventType: 'WITHDRAWAL', occurredAt: '2026-01-01', grossAmount: 100, netAmount: 100 })
  events.push({ ...makeEvent(0), eventId: 'correction', correctionOf: 'evt-0', grossAmount: 3, netAmount: 3 })
  await writeFile(path.join(dir, 'events.json'), JSON.stringify({ data: events }))
  const store = new CapitalStore(dir); await store.load()
  await check('calculations use all 5003 active events; corrections applied before paging', () => {
    assert.equal(store.listEvents({ limit: 5000 }).length, 5000)
    assert.equal(store.allEvents().length, 5003)
    const state = deriveState(store.allEvents())
    assert.equal(state.cashByCurrency.CNY, 490400)
    assert.equal(state.netInvestedByCurrency.CNY, 490400)
    assert.ok(!store.allEvents().some(event => event.eventId === 'evt-0'))
    assert.match(routes, /const events = store\.allEvents\(\)/)
  })
  await check('Agent account count, net-worth and performance no longer truncate at 5000', async () => {
    const tools: Record<string, any> = {}
    registerCapitalTools({ tools: { register(tool: any) { tools[tool.name] = tool } } } as never, { store })
    assert.equal((await tools.capital_account_list.execute({})).events, 5003)
    const page = await tools.capital_transaction_list.execute({ offset: 5000, order: 'desc' })
    assert.equal(page.total, 5003); assert.equal(page.count, 3); assert.equal(page.nextOffset, null)
    assert.equal((await tools.capital_transaction_list.execute({ from: '2026-02-30' })).ok, false)
    assert.equal((await tools.capital_networth_snapshot.execute({ asOf: '2026-11-30' })).netWorth.totalCents, 490400)
    const result = await tools.capital_performance.execute({ asOf: '2026-11-30' })
    assert.equal(result.ok, true); assert.equal(result.netInvested.CNY, 4904)
  })
  await check('ledger latest-first pagination reports total, pages beyond 5000, and filters before slicing', () => {
    const first = capitalTransactionsRead(store, new URLSearchParams('limit=100'))
    assert.equal(first.events[0]?.eventType, 'WITHDRAWAL'); assert.equal(first.total, 5003)
    assert.equal(first.nextOffset, 100); assert.equal(first.order, 'desc')
    const last = capitalTransactionsRead(store, new URLSearchParams('limit=100&offset=5000'))
    assert.equal(last.count, 3); assert.equal(last.nextOffset, null)
    const sale = capitalTransactionsRead(store, new URLSearchParams('limit=1&eventType=WITHDRAWAL'))
    assert.equal(sale.total, 1); assert.equal(sale.count, 1); assert.equal(sale.nextOffset, null)
    assert.equal(capitalTransactionsRead(store, new URLSearchParams('offset=9000')).count, 0)
    for (const query of ['offset=-1', 'offset=1.5', 'order=bad', 'limit=0', 'from=2026-99-01', 'from=2026-02-30']) {
      assert.throws(() => capitalTransactionsRead(store, new URLSearchParams(query)), query)
    }
  })
  await check('corrupt ledger fails closed and can recover after repair, not reseed to empty', async () => {
    const file = path.join(dir, 'accounts.json')
    for (const content of ['broken-json', '{}', 'null', '{"data":{}}']) {
      await writeFile(file, content)
      const broken = new CapitalStore(dir)
      await assert.rejects(broken.load(), /拒绝按空账本覆盖/)
      assert.equal(broken.isLoaded(), false)
      assert.equal(await readFile(file, 'utf8'), content)
    }
    await writeFile(file, '{"data":[]}')
    await store.load(); assert.equal(store.allEvents().length, 5003)
  })
} finally {
  assert.ok(path.resolve(dir).startsWith(path.join(os.tmpdir(), 'dsh-product-integrity-')))
  await rm(dir, { recursive: true, force: true })
}

function deferred<T>() { let resolve!: (value: T) => void; let reject!: (reason: unknown) => void; const promise = new Promise<T>((a,b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
const response = (currency = 'CNY'): CapitalTransactionsPayload => ({ ok: true, events: [{ eventId: currency, occurredAt: '2026-11-30', eventType: 'DEPOSIT', accountId: currency, currency, grossAmount: 1000 }], count: 1, total: 1, offset: 0, limit: 100, nextOffset: null })
await check('switching account hides old rows immediately and ignores late responses', async () => {
  let state!: LedgerReadState
  const reader = new CapitalLedgerReader(value => { state = value })
  const a = deferred<CapitalTransactionsPayload>(), b = deferred<CapitalTransactionsPayload>()
  const get = ((url: string) => url === '/a' ? a.promise : b.promise) as ReadApi
  const first = reader.read(get, { path: '/a', title: 'A' })
  const second = reader.read(get, { path: '/b', title: 'B' })
  b.resolve(response('USD')); await second
  a.resolve(response('CNY')); await first
  assert.equal(state.title, 'B'); assert.equal(state.data?.events?.[0]?.currency, 'USD')
  assert.equal(ledgerReadForRequest(state, { path: '/c', title: 'C' }).data, undefined)
  assert.equal(ledgerReadForRequest(state, { path: '/c', title: 'C' }).pending, true)
})
await check('same-query refresh failure retains labeled snapshot; different query failure never leaks old rows', async () => {
  let state!: LedgerReadState
  const reader = new CapitalLedgerReader(value => { state = value })
  await reader.read((async () => response()) as ReadApi, { path: '/a', title: 'A' })
  const bad = (async () => { throw new Error('offline') }) as ReadApi
  await reader.read(bad, { path: '/a', title: 'A' })
  assert.ok(state.data); assert.equal(state.error, 'offline')
  await reader.read(bad, { path: '/b', title: 'B' })
  assert.equal(state.data, undefined); assert.equal(state.title, 'B')
  const late = deferred<CapitalTransactionsPayload>()
  const request = reader.read((() => late.promise) as ReadApi, { path: '/c', title: 'C' })
  reader.cancel(); late.resolve(response('HKD')); await request
  assert.equal(state.data, undefined)
})
await check('account entry auto-submits, top refresh invalidates current query, and every row shows original currency', () => {
  assert.match(product, /setQuery\(next\); setSubmittedQuery\(next\)/)
  assert.match(product, /useState<LedgerQuery>\(\{ \.\.\.EMPTY_LEDGER_QUERY \}\)/)
  assert.match(product, /useEffect\(\(\) => \{ setLedgerOffset\(0\); setLedgerNonce\(value => value \+ 1\) \}, \[data\]\)/)
  assert.match(product, /<td>\{event\.currency \|\| '未知'\}<\/td>/)
  assert.doesNotMatch(product, /仅显示最近/)
  const query = capitalLedgerRequest({ ...EMPTY_LEDGER_QUERY, accountId: 'USD' }, [{ accountId: 'USD', name: '美元账户', baseCurrency: 'USD', accountType: 'bank' }], 100)
  assert.equal(query.ok, true)
  if (query.ok) { assert.match(query.path, /accountId=USD/); assert.match(query.path, /offset=100/); assert.match(query.path, /order=desc/) }
})

/** Execute actual source callbacks as plain async units; no React/DOM simulation. */
const ast = ts.createSourceFile('index.tsx', page, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
function callback(marker: string, context: Record<string, unknown>) {
  const candidates: ts.ArrowFunction[] = []
  const visit = (node: ts.Node) => { if (ts.isArrowFunction(node) && node.getText(ast).includes(marker)) candidates.push(node); ts.forEachChild(node, visit) }
  visit(ast); candidates.sort((a,b) => a.getWidth(ast) - b.getWidth(ast))
  assert.ok(candidates[0], marker)
  const js = ts.transpile(`(${candidates[0]!.getText(ast)})`, { target: ts.ScriptTarget.ES2022 })
  return vm.runInNewContext(js, context) as (...args: unknown[]) => Promise<void>
}
await check('failed research note keeps draft; success does not erase newer typing or reopen another document', async () => {
  let draft = 'must keep', opened = 0, loaded = 0
  const make = (ok: boolean, newDraft?: string) => callback("act('/research/note'", {
    note: 'must keep', it: { id: 'A' }, act: async () => { if (newDraft) draft = newDraft; return ok },
    setNote: (value: (old: string) => string) => { draft = value(draft) },
    detailIdRef: { current: 'B' }, open: async () => { opened++ }, load: async () => { loaded++ },
  })
  await make(false)(); assert.equal(draft, 'must keep'); assert.equal(loaded, 0)
  await make(true, 'newer draft')(); assert.equal(draft, 'newer draft'); assert.equal(opened, 0); assert.equal(loaded, 1)
  assert.match(page, /noteDrafts\[detail\.item\.id\]/)
  assert.match(page, /sequence !== openSequenceRef\.current/)
})
await check('failed archive keeps detail and restores latch; success closes only its own detail', async () => {
  let closed = 0
  const latch = { current: undefined as string | undefined }
  const run = (ok: boolean, current: string) => callback("act('/research/archive'", {
    it: { id: 'A', status: 'active' }, dismissedRef: latch, detailIdRef: { current },
    act: async () => ok, close: () => { closed++ }, load: async () => {},
  })()
  await run(false, 'A'); assert.equal(closed, 0); assert.equal(latch.current, undefined)
  await run(true, 'B'); assert.equal(closed, 0)
  await run(true, 'A'); assert.equal(closed, 1)
})
await check('research detail ignores late, mismatched and closed responses', async () => {
  let selected: unknown
  const a = deferred<unknown>(), b = deferred<unknown>(), c = deferred<unknown>()
  const version = { current: 0 }
  const open = callback('const sequence = ++openSequenceRef.current', {
    openSequenceRef: version, dismissedRef: { current: undefined },
    apiGet: (url: string) => url.includes('id=A') ? a.promise : url.includes('id=B') ? b.promise : c.promise,
    setDetail: (value: unknown) => { selected = value }, setEditing() {}, setRaw() {}, setEditor() {},
    encodeURIComponent,
  })
  const first = open('A'), second = open('B')
  const recordB = { ok: true, item: { id: 'B' }, body: 'B' }
  b.resolve(recordB); await second
  a.resolve({ ok: true, item: { id: 'A' }, body: 'A' }); await first
  assert.equal(selected, recordB)
  const closing = open('C'); version.current++
  c.resolve({ ok: true, item: { id: 'C' }, body: 'C' }); await closing
  assert.equal(selected, recordB)
  let mismatchedCommitted = false
  const wrong = callback('const sequence = ++openSequenceRef.current', {
    openSequenceRef: { current: 0 }, dismissedRef: { current: undefined },
    apiGet: async () => recordB, setDetail: () => { mismatchedCommitted = true },
    setEditing() {}, setRaw() {}, setEditor() {}, encodeURIComponent,
  })
  await wrong('A'); assert.equal(mismatchedCommitted, false)
})
console.log(`[product-integrity] ${passed} offline behavioral/static groups passed; no browser acceptance`)
