import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Reminder } from '../reminders.js'
import type { InvestmentAdvice } from './schema.js'
import { evaluateTracking, isTrackingDay, trackingDay, validateManualTrackingEvidence, validateTrackingPlan, type TrackingEvidenceReader, type TrackingRow } from './tracking-model.js'

const ACTIVE_LIMIT = 12
const ROW_LIMIT = 200
export function trackingAdviceVersion(advice: InvestmentAdvice): string {
  const { reviews: _reviews, status: _status, ...original } = advice
  return createHash('sha256').update(JSON.stringify(original)).digest('hex')
}
export function reminderFromTracking(row: TrackingRow): Reminder {
  const e = row.evaluation
  return { id: row.id, kind: 'tracking', type: row.asset.type === 'etf' ? 'fund' : 'stock', code: row.asset.code,
    adviceId: row.adviceId, title: `${row.asset.code} · 值得调研`, level: 'info',
    detail: `${e?.close?.asOf ?? '—'} 收盘 ${e?.close?.value ?? '—'} 元；满足 ${e?.met ?? '—'}/${row.conditions.length} 项。查看原判断，复核未满足或待核验条件。`,
    read: row.read === true, at: row.triggeredAt! }
}
export class TrackingStore {
  private rows: TrackingRow[] = []
  private loaded = false
  private tail: Promise<unknown> = Promise.resolve()
  private flight?: Promise<TrackingRow[]>
  constructor(readonly file: string, private readonly loadAdvice: (id: string) => Promise<InvestmentAdvice | undefined>,
    private readonly evidence: TrackingEvidenceReader, private readonly notify: (triggered: boolean) => void = () => {},
    private readonly clock: () => Date = () => new Date()) {}

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.tail.then(async () => { await this.ensure(); return fn() })
    this.tail = task.catch(() => {})
    return task
  }
  private async ensure() {
    if (this.loaded) return
    try {
      const value = JSON.parse(await readFile(this.file, 'utf8'))
      if (value?.version !== 1 || !Array.isArray(value.rows) || value.rows.some((row: TrackingRow) => !row?.id || !row?.adviceId || !row?.asset?.code || !Array.isArray(row?.conditions) || !isTrackingDay(row?.expiresOn) || !Number.isSafeInteger(row?.revision))) throw new Error('跟踪文件格式无效')
      this.rows = value.rows
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('无法读取判断跟踪，原文件未改动')
    }
    this.loaded = true
  }
  private async save(next: TrackingRow[], triggered = false) {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.tmp`
    await writeFile(tmp, `${JSON.stringify({ version: 1, rows: next }, null, 2)}\n`, { mode: 0o600 })
    await rename(tmp, this.file)
    this.rows = next
    try { this.notify(triggered) } catch { /* panel bus is best effort */ }
  }
  private checked(id: string, revision: number) {
    const row = this.rows.find(r => r.id === id)
    if (!row || row.revision !== revision) throw new Error('跟踪已变更，请刷新后重试')
    return row
  }
  private replace(next: TrackingRow) { return this.rows.map(r => r.id === next.id ? next : r) }
  private async invalid(row: TrackingRow, now: Date) {
    if (row.expiresOn < trackingDay(now)) return 'expired' as const
    const advice = await this.loadAdvice(row.adviceId)
    if (!advice || trackingAdviceVersion(advice) !== row.adviceVersion || advice.reviews?.some(r => r.invalidationTriggered || r.outcome === 'contradicted')) return 'invalidated' as const
    return undefined
  }
  list(adviceId?: string) {
    return this.exclusive(async () => {
      const now = this.clock()
      const candidates = this.rows.filter(row => adviceId ? row.adviceId === adviceId : row.status === 'active' || row.status === 'ready')
      const visible = await Promise.all(candidates.map(async row => {
        const status = ['active', 'ready', 'draft'].includes(row.status) ? await this.invalid(row, now) : undefined
        return status ? { ...row, status } : row
      }))
      return visible.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    })
  }
  propose(adviceId: string, input: unknown) {
    return this.exclusive(async () => {
      const now = this.clock(), plan = validateTrackingPlan(input, now), advice = await this.loadAdvice(adviceId)
      if (!advice || !advice.assets?.includes(plan.asset.code)) throw new Error('标的代码必须精确匹配一条已保存判断')
      if (!['cn', 'fund'].includes(advice.market)) throw new Error('首版只支持沪深个股与场内 ETF')
      if (advice.recommendation === 'INSUFFICIENT_DATA' || advice.reviews?.some(r => r.invalidationTriggered || r.outcome === 'contradicted')) throw new Error('原判断证据不足或已经失效，请先补充并重新保存判断')
      const adviceVersion = trackingAdviceVersion(advice)
      const prior = this.rows.find(row => row.status === 'draft' && row.adviceId === adviceId && row.adviceVersion === adviceVersion && JSON.stringify({ asset: row.asset, conditions: row.conditions, minOptional: row.minOptional, expiresOn: row.expiresOn }) === JSON.stringify(plan))
      if (prior) return prior
      if (this.rows.length >= ROW_LIMIT) throw new Error('已达跟踪容量上限，请先删除旧草稿或历史规则')
      const row: TrackingRow = { ...plan, id: `jt-${randomUUID()}`, title: advice.assets.length === 1 ? advice.userPrompt.slice(0, 120) : plan.asset.code, adviceId, adviceVersion, status: 'draft', revision: 1, createdAt: now.toISOString(), manual: {} }
      await this.save([...this.rows, row]); return row
    })
  }
  activate(id: string, revision: number) {
    return this.exclusive(async () => {
      const now = this.clock(), row = this.checked(id, revision)
      if (!['draft', 'paused'].includes(row.status) || row.triggeredAt || await this.invalid(row, now)) throw new Error('规则已触发、到期或失效，请重新建立条件')
      const active = this.rows.filter(r => r.status === 'active' && r.expiresOn >= trackingDay(now))
      if (active.length >= ACTIVE_LIMIT) throw new Error(`最多同时跟踪 ${ACTIVE_LIMIT} 条规则`)
      if (active.some(r => r.adviceId === row.adviceId && r.asset.code === row.asset.code)) throw new Error('此判断已有同标的跟踪，请先暂停旧规则')
      const next: TrackingRow = { ...row, status: 'active', revision: row.revision + 1, activatedAt: now.toISOString(), checkedAt: undefined, evaluation: undefined }
      await this.save(this.replace(next)); return next
    })
  }
  pause(id: string, revision: number) {
    return this.exclusive(async () => {
      const row = this.checked(id, revision)
      if (row.status !== 'active') throw new Error('仅可暂停进行中的跟踪')
      const next: TrackingRow = { ...row, status: 'paused', revision: row.revision + 1 }
      await this.save(this.replace(next)); return next
    })
  }
  remove(id: string, revision: number) {
    return this.exclusive(async () => {
      const row = this.checked(id, revision)
      if (row.status === 'active' && !await this.invalid(row, this.clock())) throw new Error('请先暂停进行中的规则')
      if (row.triggeredAt && !row.read) throw new Error('请先查看提醒')
      await this.save(this.rows.filter(r => r.id !== id))
    })
  }
  recordEvidence(id: string, revision: number, index: number, input: unknown) {
    return this.exclusive(async () => {
      const now = this.clock(), row = this.checked(id, revision)
      if (!['draft','paused','active'].includes(row.status) || row.conditions[index]?.metric !== 'manual' || await this.invalid(row, now)) throw new Error('规则不可更新，或不是人工核验条件')
      const next = { ...row, manual: { ...row.manual, [index]: validateManualTrackingEvidence(input, now) }, checkedAt: undefined, evaluation: undefined, revision: row.revision + 1 }
      await this.save(this.replace(next)); return next
    })
  }
  reminders() {
    return this.exclusive(async () => this.rows.filter(row => row.triggeredAt).map(reminderFromTracking))
  }
  markRead(ids?: string[]) {
    return this.exclusive(async () => {
      const targets = new Set(ids ?? [])
      let count = 0
      const next = this.rows.map(row => {
        if (!row.triggeredAt || row.read || (targets.size && !targets.has(row.id))) return row
        count++; return { ...row, read: true }
      })
      if (count) await this.save(next)
      return count
    })
  }
  scan(): Promise<TrackingRow[]> {
    if (this.flight) return this.flight
    const run = this.run()
    this.flight = run
    void run.finally(() => { if (this.flight === run) this.flight = undefined }).catch(() => {})
    return run
  }
  private async run() {
    const started = this.clock()
    const work = await this.exclusive(async () => {
      let changed = false
      const next: TrackingRow[] = []
      for (const row of this.rows) {
        const status = row.status === 'active' ? await this.invalid(row, started) : undefined
        if (status) { changed = true; next.push({ ...row, status, revision: row.revision + 1 }) }
        else next.push(row)
      }
      if (changed) await this.save(next)
      return next.filter(r => r.status === 'active' && (!r.checkedAt || started.getTime() - Date.parse(r.checkedAt) >= 10 * 60_000))
    })
    if (!work.length) return []
    const outcomes = new Map<string, { row: TrackingRow; samples: Awaited<ReturnType<TrackingEvidenceReader>> }>()
    // Limit concurrent symbols and never hold the write queue while waiting for upstream I/O.
    for (let i = 0; i < work.length; i += 2) await Promise.all(work.slice(i, i + 2).map(async row => {
      const metrics = [...new Set(['close' as const, ...row.conditions.flatMap(c => c.metric === 'manual' ? [] : [c.metric])])]
      const samples = await this.evidence(row.asset, metrics, started).catch(() => ({}))
      outcomes.set(row.id, { row, samples })
    }))
    return this.exclusive(async () => {
      const now = this.clock(), at = now.toISOString(), ready: TrackingRow[] = [], next: TrackingRow[] = []
      let changed = false
      for (const current of this.rows) {
        const outcome = outcomes.get(current.id)
        if (!outcome || current.status !== 'active' || current.revision !== outcome.row.revision) { next.push(current); continue }
        changed = true
        const invalid = await this.invalid(current, now)
        if (invalid) { next.push({ ...current, status: invalid, revision: current.revision + 1 }); continue }
        const evaluation = evaluateTracking(current, trackingDay(started) === trackingDay(now) ? outcome.samples : {}, current.manual, now)
        const updated: TrackingRow = { ...current, checkedAt: at, evaluation, ...(evaluation.matched ? { status: 'ready', revision: current.revision + 1, triggeredAt: at, read: false } : {}) }
        if (evaluation.matched) ready.push(updated)
        next.push(updated)
      }
      // Rule, evidence snapshot and unread event share one atomic write, including after a restart.
      if (changed) await this.save(next, ready.length > 0)
      return ready
    })
  }
}
