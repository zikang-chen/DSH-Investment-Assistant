import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { InvestmentAdvice } from '../invest/schema.js'
import {
  availableTrackingMetrics, isTrackingDay, trackableAsset, trackingConditionText, trackingDay,
  validateManualTrackingEvidence, validateTrackingPlan, TRACKING_METRICS,
  type ManualTrackingEvidence, type TrackingAsset, type TrackingCondition, type TrackingMetric,
  type TrackingPlan, type TrackingRow,
} from '../invest/tracking-model.js'
import { Button, StatusBadge } from './design-system/index.js'
import type { ReadApi, UsePanelBus } from './workbench-model.js'

const ENDPOINT = '/judgment-tracking'
type Reply = { ok: boolean; error?: string }
type Mutation = { action: 'propose'; adviceId: string; plan: TrackingPlan }
  | { action: 'activate' | 'pause' | 'remove'; id: string; revision: number }
  | { action: 'evidence'; id: string; revision: number; index: number; evidence: ManualTrackingEvidence }
  | { action: 'scan' }
type Post = <T>(path: string, body: unknown) => Promise<T>
type EditorProps = { advice: InvestmentAdvice; get: ReadApi; post: Post; useBus: UsePanelBus; focusId?: string }
type EditorRow = { metric: TrackingMetric | 'manual' | ''; op: 'lte' | 'gte' | 'between' | ''; value: string; high: string; label: string; required: boolean }
type PlanInput = { asset: TrackingAsset | undefined; conditions: EditorRow[]; minOptional: string; expiresOn: string }

const STATUS = {
  draft: ['草稿', 'neutral'], active: ['跟踪中', 'info'], ready: ['已触发 · 待调研', 'warning'],
  paused: ['已暂停', 'neutral'], expired: ['已到期', 'neutral'], invalidated: ['已失效', 'neutral'],
} as const
const PRIORITY = { ready: 0, active: 1, draft: 2, paused: 3, expired: 4, invalidated: 5 } as const
const CHECK = { met: '已满足', unmet: '未满足', unknown: '待核验' } as const
const isActive = (row: TrackingRow) => row.status === 'active'
const isTracked = (row: TrackingRow) => isActive(row) || row.status === 'ready'
const assetKey = (a: TrackingAsset) => `${a.type}:${a.code}`
const assetLabel = (a: TrackingAsset) => `${a.code} · ${a.type === 'etf' ? '场内 ETF' : 'A 股'}`
const emptyCondition = (): EditorRow => ({ metric: '', op: '', label: '', value: '', high: '', required: true })
const metricLabel = (metric: TrackingMetric | 'manual', asset: TrackingAsset) => metric !== 'manual' ? TRACKING_METRICS[metric]
  : asset.type === 'etf' ? '人工核验（指数估值或其他依据）' : '人工核验（业务、竞争优势等）'
const numeric = (value: string) => value.trim() === '' ? NaN : Number(value)
const errorText = (err: unknown) => err instanceof Error ? err.message : String(err)
const shiftDay = (day: string, offset: number) => new Date(Date.parse(`${day}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10)
const dateTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const formatCheckTime = (value?: string) => value && Number.isFinite(Date.parse(value)) ? dateTime.format(new Date(value)) : '未记录'

export function trackingAdviceAssets(advice: Pick<InvestmentAdvice, 'market' | 'assets'>): TrackingAsset[] {
  if (advice.market !== 'cn' && advice.market !== 'fund') return []
  const result = new Map<string, TrackingAsset>()
  for (const code of advice.assets ?? []) {
    const asset = trackableAsset(code, 'etf') ?? (advice.market === 'cn' ? trackableAsset(code, 'stock') : undefined)
    if (asset?.code === code) result.set(assetKey(asset), asset)
  }
  return [...result.values()]
}

export function trackingAdviceBlock(advice: Pick<InvestmentAdvice, 'recommendation' | 'reviews'>): string | undefined {
  if (advice.recommendation === 'INSUFFICIENT_DATA') return '原判断证据不足。请补充证据并保存新的判断后再设置跟踪。'
  if (advice.reviews?.some(review => review.invalidationTriggered || review.outcome === 'contradicted')) return '原判断已失效。请保存新的判断后再设置跟踪。'
  return undefined
}

export function trackingActivationBlock(row: TrackingRow, rows: TrackingRow[], today: string): string | undefined {
  if (row.triggeredAt || (row.status !== 'draft' && row.status !== 'paused')) return '仅可启用未触发的草稿或已暂停跟踪。'
  if (!isTrackingDay(row.expiresOn) || row.expiresOn < today) return '有效期已过，请另存草稿并设置新的有效期。'
  if (rows.some(other => other.id !== row.id && isActive(other) && other.asset.code === row.asset.code && other.adviceId === row.adviceId && other.expiresOn >= today)) {
    return '同一判断下已有该标的的跟踪，请先暂停再启用此规则。'
  }
  return undefined
}

function sortRows(rows: TrackingRow[]) {
  return [...rows].sort((a, b) => PRIORITY[a.status] - PRIORITY[b.status]
    || (b.triggeredAt ?? b.checkedAt ?? b.activatedAt ?? b.createdAt).localeCompare(a.triggeredAt ?? a.checkedAt ?? a.activatedAt ?? a.createdAt)
    || a.id.localeCompare(b.id))
}
const OVERVIEW_LIMIT = 3
const overviewPriority = (row: TrackingRow) => row.status === 'ready' && !row.read ? 0 : row.status === 'active' ? 1 : row.status === 'ready' ? 2 : PRIORITY[row.status]
export function trackingOverviewRows(rows: TrackingRow[], page = 0): TrackingRow[] {
  return sortRows(rows.filter(row => row.status !== 'draft')).sort((a, b) => overviewPriority(a) - overviewPriority(b))
    .slice(page * OVERVIEW_LIMIT, (page + 1) * OVERVIEW_LIMIT)
}

/** Missing values are not zero, and a copied price band still needs normal review and activation. */
export function trackingPlanFromInput(input: PlanInput, now: Date): TrackingPlan {
  return validateTrackingPlan({ ...input, minOptional: input.conditions.some(c => !c.required) ? numeric(input.minOptional) : 0,
    conditions: input.conditions.map(c => c.metric === 'manual' ? { metric: c.metric, label: c.label, required: c.required }
      : { metric: c.metric, required: c.required, op: c.op, value: numeric(c.value), ...(c.op === 'between' ? { high: numeric(c.high) } : {}) }),
  }, now)
}

function initialPlan(assets: TrackingAsset[], from?: TrackingRow): PlanInput {
  return from ? {
    asset: from.asset, expiresOn: from.expiresOn, minOptional: String(from.minOptional),
    conditions: from.conditions.map(c => c.metric === 'manual' ? { ...emptyCondition(), ...c }
      : { ...emptyCondition(), ...c, value: String(c.value), high: c.high === undefined ? '' : String(c.high) }),
  } : { asset: assets.length === 1 ? assets[0] : undefined, expiresOn: '', minOptional: '', conditions: [emptyCondition()] }
}

export function trackingCheckSummary(row: Pick<TrackingRow, 'conditions' | 'minOptional' | 'evaluation'>) {
  const evaluation = row.evaluation
  if (!evaluation) return ['尚未核验']
  const bits: string[] = []
  if (row.conditions.some(c => c.required)) bits.push(evaluation.requiredPending ? `${evaluation.requiredPending} 条必需条件阻断` : '必需条件均满足')
  if (row.minOptional > 0) bits.push(`加分项 ${evaluation.optionalMet}/${row.minOptional}${evaluation.optionalMet >= row.minOptional ? ' 已达门槛' : ' 未达门槛'}`)
  if (evaluation.unknown) bits.push(`${evaluation.unknown} 条待核验`)
  if (!evaluation.close) bits.push('缺有效收盘价')
  return bits
}

function useTrackingRows(get: ReadApi, useBus: UsePanelBus, adviceId?: string) {
  const [state, setState] = useState<{ items: TrackingRow[]; pending: boolean; error?: string }>({ items: [], pending: true })
  const seq = useRef(0)
  const path = adviceId === undefined ? ENDPOINT : `${ENDPOINT}?adviceId=${encodeURIComponent(adviceId)}`
  const reload = useCallback(async () => {
    const request = ++seq.current
    setState(prev => ({ ...prev, pending: true, error: undefined }))
    try {
      const response = await get<Reply & { items: TrackingRow[] }>(path)
      if (!response?.ok || !Array.isArray(response.items)) throw new Error(response?.error || '无法读取判断跟踪')
      if (seq.current === request) setState({ items: response.items, pending: false })
    } catch (err) {
      if (seq.current === request) setState(prev => ({ ...prev, pending: false, error: errorText(err) }))
    }
  }, [get, path])
  const accept = (row: TrackingRow) => setState(prev => {
    const known = prev.items.find(item => item.id === row.id)
    if (known && known.revision > row.revision) return prev
    return { ...prev, items: [...prev.items.filter(item => item.id !== row.id), row] }
  })
  useEffect(() => { void reload(); return () => { seq.current++ } }, [reload])
  useBus(event => { if (event.kind === 'tracking' || event.kind === '__resync') void reload() })
  const discard = (id: string) => setState(prev => ({ ...prev, items: prev.items.filter(item => item.id !== id) }))
  return { ...state, reload, accept, discard }
}

export function TrackingOverview({ get, useBus, onOpenAdvice }: { get: ReadApi; useBus: UsePanelBus; onOpenAdvice: (id: string, ruleId: string) => void }) {
  const state = useTrackingRows(get, useBus)
  const [page, setPage] = useState(0)
  const count = state.items.filter(row => row.status !== 'draft').length
  const lastPage = Math.max(0, Math.ceil(count / OVERVIEW_LIMIT) - 1)
  const currentPage = Math.min(page, lastPage)
  const rows = trackingOverviewRows(state.items, currentPage)
  if (!rows.length) return null
  return <section className="fia-tracking fia-tracking--overview fia-card" aria-label="判断跟踪">
    <style>{trackingCss}</style>
    <div className="fia-tracking__head"><h2>判断跟踪</h2>{state.error && <span className="fia-tracking__muted">未能刷新，显示上次记录</span>}</div>
    <ul className="fia-tracking__list">{rows.map(row => <li key={row.id}>
      <button type="button" className="fia-tracking__overview-row" onClick={() => onOpenAdvice(row.adviceId, row.id)}>
        <span className="fia-tracking__copy"><strong>{assetLabel(row.asset)}</strong>{isTracked(row) && <span className="fia-tracking__muted">{trackingCheckSummary(row).join(' · ')}</span>}</span>
        <span className="fia-tracking__actions"><StatusBadge tone={STATUS[row.status][1]}>{STATUS[row.status][0]}{row.status === 'ready' && !row.read ? ' · 未读' : ''}</StatusBadge><span className="fia-tracking__open">查看原判断 <span aria-hidden="true">→</span></span></span>
      </button>
    </li>)}</ul>
    {lastPage > 0 && <div className="fia-tracking__actions" role="group" aria-label="浏览其余跟踪">
      <span className="fia-tracking__muted" role="status">第 {currentPage + 1}/{lastPage + 1} 组 · 共 {count} 条</span>
      <Button variant="ghost" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>上一组</Button>
      <Button variant="ghost" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}>下一组</Button>
    </div>}
  </section>
}

export function TrackingEditor({ advice, get, post, useBus, focusId }: EditorProps) {
  return <TrackingEditorInstance key={advice.adviceId} advice={advice} get={get} post={post} useBus={useBus} focusId={focusId} />
}

function TrackingEditorInstance({ advice, get, post, useBus, focusId }: EditorProps) {
  const state = useTrackingRows(get, useBus, advice.adviceId)
  const assets = trackingAdviceAssets(advice)
  const block = trackingAdviceBlock(advice) ?? (!assets.length ? '原判断没有可跟踪的沪深个股或场内 ETF 代码。' : undefined)
  const heading = useId()
  const [form, setForm] = useState<{ key: number; from?: TrackingRow }>()
  const [confirm, setConfirm] = useState<{ action: 'activate' | 'remove'; id: string; revision: number }>()
  const [work, setWork] = useState<Mutation['action']>()
  const [feedback, setFeedback] = useState<{ error?: boolean; text: string; rowId?: string }>()
  const confirmationFocus = useRef<HTMLDivElement>(null)
  const requestedRow = useRef<HTMLElement>(null)
  const appliedFocus = useRef<string | undefined>(undefined)
  useEffect(() => { if (confirm) confirmationFocus.current?.focus() }, [confirm])
  useEffect(() => {
    if (!focusId) { appliedFocus.current = undefined; return }
    if (appliedFocus.current === focusId || !requestedRow.current) return
    const row = requestedRow.current
    const details = row.querySelector<HTMLDetailsElement>('.fia-tracking__details')
    if (details) details.open = true
    row.focus({ preventScroll: true })
    row.scrollIntoView({ block: 'nearest' })
    appliedFocus.current = focusId
  }, [focusId, state.items])
  const sequence = useRef(0)
  const locking = useRef(false)
  const alive = useRef(false)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const openDraft = (from?: TrackingRow) => {
    setConfirm(undefined)
    setFeedback(undefined)
    setForm({ key: ++sequence.current, from })
  }
  type MutationReply = Reply & { item?: TrackingRow; triggered?: number }
  const save = async (payload: Mutation, success: string | ((result: MutationReply) => string), done?: () => void): Promise<boolean> => {
    if (locking.current) return false
    locking.current = true
    const rowId = 'id' in payload ? payload.id : undefined
    setWork(payload.action)
    setFeedback(undefined)
    try {
      const result = await post<MutationReply>(ENDPOINT, payload)
      if (!result?.ok || (payload.action === 'propose' && result.item?.adviceId !== advice.adviceId)) throw new Error(result?.error || '未收到有效结果，请重试')
      if (alive.current) {
        if (result.item?.adviceId === advice.adviceId) state.accept(result.item)
        if (payload.action === 'remove') state.discard(payload.id)
        setFeedback({ text: typeof success === 'string' ? success : success(result), rowId: payload.action === 'remove' ? undefined : rowId })
        done?.()
        void state.reload()
      }
      return true
    } catch (err) {
      if (alive.current) { setFeedback({ error: true, text: errorText(err), rowId }); void state.reload() }
      return false
    } finally {
      locking.current = false
      if (alive.current) setWork(undefined)
    }
  }
  const rows = sortRows(state.items)
  const busy = work !== undefined
  const active = rows.some(isActive)
  const today = trackingDay(new Date())
  const feedbackAt = (rowId?: string) => feedback && (rows.some(row => row.id === feedback.rowId) ? feedback.rowId : undefined) === rowId
    ? <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'fia-tracking__error' : undefined}>{feedback.text}</p> : null
  return <section className="fia-tracking fia-tracking--editor" aria-labelledby={heading}>
    <style>{trackingCss}</style>
    <header className="fia-tracking__head"><h3 id={heading}>判断跟踪</h3><div className="fia-tracking__actions">
      {!form && !block && <Button variant={rows.length ? 'secondary' : 'primary'} disabled={busy} onClick={() => openDraft()}>新建跟踪草稿</Button>}
      {active && <Button disabled={busy} title="核验全部跟踪中的规则" onClick={() => void save({ action: 'scan' }, ({ triggered }) =>
        triggered == null ? '已完成核验请求。' : triggered ? `本次核验新增 ${triggered} 条待调研提醒。` : '本次核验未新增待调研提醒。')}>{work === 'scan' ? '正在核验…' : '立即核验'}</Button>}
    </div></header>
    <p className="fia-tracking__muted">{block ?? '保存草稿后，确认启用才开始跟踪。本机运行时检查；触发仅提醒调研。'}</p>
    {active && <p className="fia-tracking__muted">立即核验会检查所有进行中的跟踪；同一规则至少间隔 10 分钟。</p>}
    {state.pending && !state.items.length && <p className="fia-tracking__muted" role="status">正在读取跟踪记录…</p>}
    {state.error && <div className="fia-tracking__actions"><p role="alert">{state.error}</p><Button disabled={state.pending} onClick={() => void state.reload()}>重新读取</Button></div>}
    {busy && <p role="status" className="fia-tracking__muted">{work === 'scan' ? '正在核验已启用的跟踪…' : '正在保存…'}</p>}
    {feedbackAt()}
    {form && !block && <DraftForm key={form.key} assets={assets} advice={advice} from={form.from} disabled={busy} cancel={() => setForm(undefined)}
      submit={plan => void save({ action: 'propose', adviceId: advice.adviceId, plan }, '草稿已保存，尚未启用。请在下方查看。', () => setForm(undefined))} />}
    <div className="fia-tracking__records">{rows.map(row => {
      const active = isActive(row)
      const startable = !block && ['draft', 'paused'].includes(row.status)
      const activationBlock = startable ? trackingActivationBlock(row, rows, today) : undefined
      const activate = startable && !activationBlock
      const confirmRow = confirm?.id === row.id && confirm.revision === row.revision ? confirm : undefined
      const reviewing = activate && confirmRow?.action === 'activate'
      const removable = !active && (!row.triggeredAt || row.read === true)
      const rowActions = !block || active
      return <article key={row.id} className="fia-tracking__record" ref={row.id === focusId ? requestedRow : undefined} tabIndex={row.id === focusId ? -1 : undefined} aria-label={`${assetLabel(row.asset)} 跟踪规则`}>
        <div className="fia-tracking__head"><div className="fia-tracking__actions"><h4>{assetLabel(row.asset)}</h4><StatusBadge tone={STATUS[row.status][1]}>{STATUS[row.status][0]}</StatusBadge></div><span className="fia-tracking__muted">有效期至 {row.expiresOn}</span></div>
        {row.status === 'draft' ? <p className="fia-tracking__muted">{row.conditions.length} 条条件{row.conditions[0] ? ` · ${trackingConditionText(row.conditions[0])}` : ''}</p>
          : <p className="fia-tracking__muted">{trackingCheckSummary(row).join(' · ')}</p>}
        {row.status === 'ready' && row.read !== true && <p className="fia-tracking__muted">在提醒中查看后可删除此规则。</p>}
        {rowActions && <div className="fia-tracking__actions">
          {!block && <Button variant="ghost" disabled={busy || !!form} onClick={() => openDraft(row)}>{row.status === 'draft' ? '编辑为新草稿' : '复制为新草稿'}</Button>}
          {activate && !reviewing && <Button disabled={busy || !!form} onClick={() => { setFeedback(undefined); setConfirm({ action: 'activate', id: row.id, revision: row.revision }) }}>{row.status === 'paused' ? '恢复跟踪…' : '启用跟踪…'}</Button>}
          {active && <Button disabled={busy} onClick={() => void save({ action: 'pause', id: row.id, revision: row.revision }, '跟踪已暂停。', () => setConfirm(undefined))}>暂停跟踪</Button>}
        </div>}
        {activationBlock && <p className="fia-tracking__muted">{activationBlock}</p>}
        {reviewing && <div className="fia-tracking__confirm" ref={confirmationFocus} tabIndex={-1} role="group" aria-label="确认启用跟踪">
          <strong>确认{row.status === 'paused' ? '恢复' : '启用'} {assetLabel(row.asset)} 的跟踪？</strong>
          <ul>{row.conditions.map((condition, index) => <li key={index}>{condition.required ? '必需条件' : '加分项'} · {trackingConditionText(condition)}</li>)}</ul>
          <p>{row.conditions.some(condition => condition.required) ? '全部必需条件须满足' : '无必需条件'}{row.minOptional > 0 ? `，加分项至少满足 ${row.minOptional} 条` : ''}；有效期至 {row.expiresOn}。</p>
          <div className="fia-tracking__actions"><Button variant="primary" disabled={busy} onClick={() => void save({ action: 'activate', id: row.id, revision: row.revision }, row.status === 'paused' ? '已恢复跟踪。' : '跟踪已启用。', () => setConfirm(undefined))}>{row.status === 'paused' ? '确认恢复' : '确认启用'}</Button><Button variant="ghost" disabled={busy} onClick={() => setConfirm(undefined)}>取消</Button></div>
        </div>}
        {feedbackAt(row.id)}
        <RowDetails row={row} busy={busy} editable={!block} submit={(index, evidence) => save({ action: 'evidence', id: row.id, revision: row.revision, index, evidence }, '人工证据已保存。')}>
          {removable && (confirmRow?.action === 'remove' ? <div className="fia-tracking__confirm" ref={confirmationFocus} tabIndex={-1} role="group" aria-label="确认删除跟踪规则">
            <p>删除此规则将移除其核验记录，不影响原投资判断。</p>
            <div className="fia-tracking__actions"><Button disabled={busy} onClick={() => void save({ action: 'remove', id: row.id, revision: row.revision }, '跟踪规则已删除。', () => setConfirm(undefined))}>确认删除</Button><Button variant="ghost" disabled={busy} onClick={() => setConfirm(undefined)}>取消</Button></div>
          </div> : <Button variant="ghost" disabled={busy || !!form} onClick={() => { setFeedback(undefined); setConfirm({ action: 'remove', id: row.id, revision: row.revision }) }}>删除规则…</Button>)}
        </RowDetails>
      </article>
    })}</div>
  </section>
}

function DraftForm({ assets, advice, from, disabled, submit, cancel }: { assets: TrackingAsset[]; advice: InvestmentAdvice; from?: TrackingRow; disabled: boolean; submit: (plan: TrackingPlan) => void; cancel: () => void }) {
  const [input, setInput] = useState(() => initialPlan(assets, from))
  const [error, setError] = useState('')
  const [copiedBand, setCopiedBand] = useState(false)
  const heading = useId()
  const headingRef = useRef<HTMLHeadingElement>(null)
  useEffect(() => { headingRef.current?.focus() }, [])
  const today = trackingDay(new Date())
  const options = input.asset ? availableTrackingMetrics(input.asset) : []
  const optional = input.conditions.filter(c => !c.required).length
  const originalBand = advice.proposedAction?.priceZone
  const availableBand = !from && assets.length === 1 && advice.assets.length === 1 && !!input.asset
    && advice.calculationRefs?.some(ref => ref.trim()) && originalBand && typeof originalBand.basis === 'string' && originalBand.basis.trim()
    && Number.isFinite(originalBand.low) && Number.isFinite(originalBand.high) && originalBand.low > 0 && originalBand.high >= originalBand.low
    && !input.conditions.some(c => c.metric === 'close') && (input.conditions.some(c => !c.metric) || input.conditions.length < 8)
  const changeCondition = (index: number, change: Partial<EditorRow>) => {
    setInput(prev => ({ ...prev, conditions: prev.conditions.map((c, i) => i === index ? { ...c, ...change } : c) }))
  }
  const closeCondition = input.conditions.find(c => c.metric === 'close')
  const bandChanged = copiedBand && closeCondition && (closeCondition.op !== 'between' || Number(closeCondition.value) !== originalBand?.low || Number(closeCondition.high) !== originalBand?.high)
  return <form className="fia-tracking__form" aria-labelledby={heading} onSubmit={event => {
    event.preventDefault()
    if (disabled) return
    try { const plan = trackingPlanFromInput(input, new Date()); setError(''); submit(plan) }
    catch (err) { setError(errorText(err)) }
  }}>
    <h4 id={heading} ref={headingRef} tabIndex={-1}>{from ? '另存为跟踪草稿' : '新建跟踪草稿'}</h4>
    <fieldset disabled={disabled} className="fia-tracking__fields">
      <div className="fia-tracking__grid">
        <label>跟踪标的<select required value={input.asset ? assetKey(input.asset) : ''} onChange={event => {
          const asset = assets.find(a => assetKey(a) === event.target.value)
          setInput(prev => ({ ...prev, asset, conditions: [emptyCondition()], minOptional: '' }))
          setCopiedBand(false)
        }}><option value="">选择原判断中的标的</option>{assets.map(a => <option value={assetKey(a)} key={assetKey(a)}>{assetLabel(a)}</option>)}</select></label>
        <label>有效期至（北京时间）<input required type="date" min={today} max={shiftDay(today, 180)} value={input.expiresOn} onChange={e => setInput(prev => ({ ...prev, expiresOn: e.target.value }))} /></label>
      </div>
      <p className="fia-tracking__muted">{assets.length > 1 ? '更换标的会清空条件。' : ''}必需条件任一未满足或待核验，都不会触发。加分项只计算已满足的条数。</p>
      {availableBand && <div><Button onClick={() => {
        const condition = { ...emptyCondition(), metric: 'close' as const, op: 'between' as const, value: String(originalBand.low), high: String(originalBand.high) }
        setInput(prev => {
          const empty = prev.conditions.findIndex(c => !c.metric)
          return { ...prev, conditions: empty === -1 ? [...prev.conditions, condition] : prev.conditions.map((c, i) => i === empty ? { ...condition, required: c.required } : c) }
        })
        setCopiedBand(true)
      }}>载入原判断的价格区间</Button></div>}
      {copiedBand && closeCondition && originalBand && <p className="fia-tracking__muted">{bandChanged ? '已改为你填写的收盘价条件。' : '已载入原判断区间，请核对其收盘价口径。'} 原判断依据：{originalBand.basis}</p>}
      {input.asset && input.conditions.map((c, index) => <fieldset key={index} className="fia-tracking__condition">
        <legend>条件 {index + 1}</legend><div className="fia-tracking__grid">
          <label>指标<select required value={c.metric} onChange={e => changeCondition(index, { ...emptyCondition(), required: c.required, metric: e.target.value as EditorRow['metric'] })}>
            <option value="">选择指标</option>{options.map(metric => <option key={metric} value={metric}>{metricLabel(metric, input.asset!)}</option>)}</select></label>
          <label>条件类型<select value={c.required ? 'required' : 'optional'} onChange={e => changeCondition(index, { required: e.target.value === 'required' })}><option value="required">必需条件</option><option value="optional">加分项</option></select></label>
          {c.metric === 'manual' && <label className="fia-tracking__wide">人工核验条件<input required maxLength={180} value={c.label} onChange={e => changeCondition(index, { label: e.target.value })} placeholder={input.asset?.type === 'etf' ? '写明跟踪指数、估值口径和达标要求' : '写明需要核实的业务事实与达标要求'} /></label>}
          {c.metric && c.metric !== 'manual' && <>
            <label>比较方式<select required value={c.op} onChange={e => changeCondition(index, { op: e.target.value as EditorRow['op'] })}><option value="">选择比较方式</option><option value="lte">小于或等于</option><option value="gte">大于或等于</option><option value="between">在区间内（含两端）</option></select></label>
            <label>{c.op === 'between' ? '下限' : '阈值'}<input required type="number" step="any" value={c.value} onChange={e => changeCondition(index, { value: e.target.value })} /></label>
            {c.op === 'between' && <label>上限<input required type="number" step="any" value={c.high} onChange={e => changeCondition(index, { high: e.target.value })} /></label>}
          </>}
        </div>{input.conditions.length > 1 && <Button variant="ghost" aria-label={`移除条件 ${index + 1}`} onClick={() => setInput(prev => ({ ...prev, conditions: prev.conditions.filter((_, i) => i !== index) }))}>移除条件</Button>}
      </fieldset>)}
      {optional > 0 && <label className="fia-tracking__quorum">至少满足的加分项条数<select required value={Number(input.minOptional) > optional ? '' : input.minOptional} onChange={e => setInput(prev => ({ ...prev, minOptional: e.target.value }))}><option value="">选择条数</option>{Array.from({ length: optional }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1} 条</option>)}</select></label>}
      {error && <p className="fia-tracking__error" role="alert">{error}</p>}
      <div className="fia-tracking__actions">
        {input.asset && <Button disabled={input.conditions.length >= 8} onClick={() => setInput(prev => ({ ...prev, conditions: [...prev.conditions, emptyCondition()] }))}>添加条件</Button>}
        <Button type="submit" variant="primary" disabled={!input.asset}>保存草稿</Button><Button variant="ghost" onClick={cancel}>取消</Button>
      </div>
    </fieldset>
  </form>
}

function RowDetails({ row, busy, editable, submit, children }: { row: TrackingRow; busy: boolean; editable: boolean; submit: (index: number, evidence: ManualTrackingEvidence) => Promise<boolean>; children?: ReactNode }) {
  const evaluation = row.evaluation
  const canRecord = editable && ['draft', 'active', 'paused'].includes(row.status) && row.expiresOn >= trackingDay(new Date())
  return <details className="fia-tracking__details">
    <summary>查看条件、核验来源{row.conditions.some(c => c.metric === 'manual') ? '与人工证据' : ''}（{row.conditions.length}）</summary>
    {row.checkedAt && <p className="fia-tracking__muted">最近核验：{formatCheckTime(row.checkedAt)}（北京时间）</p>}
    {row.triggeredAt && <p className="fia-tracking__muted">触发复核：{formatCheckTime(row.triggeredAt)}（北京时间）</p>}
    {evaluation?.close && <p className="fia-tracking__muted">有效收盘价 {evaluation.close.value} 元 · 数据日期 {evaluation.close.asOf} · 来源 {evaluation.close.source}</p>}
    {evaluation && !evaluation.close && <p className="fia-tracking__muted">缺有效收盘价，暂不触发复核。</p>}
    <ol className="fia-tracking__list">{row.conditions.map((c, index) => {
      const check = evaluation?.checks[index]
      const saved = c.metric === 'manual' ? row.manual[index] : undefined
      const manual = check?.manual
      const moreRecent = saved && (!manual || saved.asOf !== manual.asOf || saved.source !== manual.source || saved.note !== manual.note || saved.outcome !== manual.outcome)
      const state = check?.state ?? 'unknown'
      return <li className="fia-tracking__item" key={index}>
        <div className="fia-tracking__actions"><strong>{c.required ? '必需条件' : '加分项'} · {trackingConditionText(c)}</strong><StatusBadge tone={state === 'met' ? 'success' : state === 'unmet' && c.required ? 'warning' : 'neutral'}>{CHECK[state]}{c.required && check && state !== 'met' ? ' · 阻断' : ''}</StatusBadge></div>
        {check?.sample && <p className="fia-tracking__muted">观测值 {check.sample.value} · 数据日期 {check.sample.asOf}{check.sample.period ? ` · 报告期 ${check.sample.period}` : ''} · 来源 {check.sample.source}</p>}
        {manual && <EvidenceText evidence={manual} />}
        {moreRecent && <EvidenceText evidence={saved} label="最新记录，未纳入上次核验" />}
        {state === 'unknown' && !saved && <p className="fia-tracking__muted">{c.metric === 'manual' ? '尚未记录可用的人工证据。' : '尚无可用于核验的数据。'}</p>}
        {canRecord && c.metric === 'manual' && <EvidenceForm disabled={busy} hasEvidence={!!saved} submit={evidence => submit(index, evidence)} />}
      </li>
    })}</ol>
    {children}
  </details>
}

function EvidenceText({ evidence, label = '人工证据' }: { evidence: ManualTrackingEvidence; label?: string }) {
  return <p className="fia-tracking__muted">{label}：{CHECK[evidence.outcome]} · 证据日期 {evidence.asOf} · 来源 {evidence.source} · {evidence.note}</p>
}

function EvidenceForm({ disabled, hasEvidence, submit }: { disabled: boolean; hasEvidence: boolean; submit: (evidence: ManualTrackingEvidence) => Promise<boolean> }) {
  const [open, setOpen] = useState(false)
  const [outcome, setOutcome] = useState('')
  const [asOf, setAsOf] = useState('')
  const [source, setSource] = useState('')
  const [note, setNote] = useState('')
  const [status, setStatus] = useState<{ error?: boolean; text: string }>()
  const today = trackingDay(new Date())
  return !open ? <>
    <Button variant="ghost" disabled={disabled} onClick={() => { setStatus(undefined); setOpen(true) }}>{hasEvidence ? '更新人工证据' : '记录人工证据'}</Button>
    {status && <p role="status" className="fia-tracking__muted">{status.text}</p>}
  </> : <form className="fia-tracking__form" aria-label="记录人工证据" onSubmit={async event => {
    event.preventDefault()
    if (disabled) return
    let evidence: ManualTrackingEvidence
    try { evidence = validateManualTrackingEvidence({ outcome, asOf, source, note }, new Date()) }
    catch (err) { setStatus({ error: true, text: errorText(err) }); return }
    setStatus(undefined)
    if (await submit(evidence)) { setOpen(false); setOutcome(''); setAsOf(''); setSource(''); setNote(''); setStatus({ text: '证据已保存。' }) }
    else setStatus({ error: true, text: '未能保存，内容已保留。请核对上方提示并重试。' })
  }}><fieldset disabled={disabled} className="fia-tracking__fields">
    <div className="fia-tracking__grid">
      <label>核验结果<select required value={outcome} onChange={e => setOutcome(e.target.value)}><option value="">选择结果</option><option value="met">满足</option><option value="unmet">不满足</option></select></label>
      <label>证据日期（北京时间）<input required type="date" min={shiftDay(today, -30)} max={today} value={asOf} onChange={e => setAsOf(e.target.value)} /></label>
      <label className="fia-tracking__wide">出处<input required maxLength={300} value={source} onChange={e => setSource(e.target.value)} placeholder="原文链接，或发布方与资料名称" /></label>
      <label className="fia-tracking__wide">核验说明<textarea required rows={2} maxLength={500} value={note} onChange={e => setNote(e.target.value)} placeholder="记录指标口径、原始事实及判断理由" /></label>
    </div>
    {status?.error && <p role="alert" className="fia-tracking__error">{status.text}</p>}
    <div className="fia-tracking__actions"><Button type="submit" variant="primary">保存证据</Button><Button variant="ghost" onClick={() => { setOpen(false); setStatus(undefined) }}>取消</Button></div>
  </fieldset></form>
}

const trackingCss = `
.fia-root .fia-tracking{min-width:0;display:grid;gap:var(--fia-space-2);overflow-wrap:anywhere;color:var(--fia-text)}
.fia-root .fia-tracking--editor{padding-block:var(--fia-space-3);border-block-start:1px solid var(--fia-border)}
.fia-root .fia-tracking :is(h2,h3,h4,p){margin:0}
.fia-root .fia-tracking :is(h2,h3){font-size:var(--fia-font-lg)}
.fia-root .fia-tracking h4{font-size:var(--fia-font-base)}
.fia-root .fia-tracking__head,.fia-root .fia-tracking__actions{display:flex;flex-wrap:wrap;align-items:center;gap:var(--fia-space-2);min-width:0}
.fia-root .fia-tracking__head{justify-content:space-between}
.fia-root .fia-tracking__muted{color:var(--fia-muted);font-size:var(--fia-font-sm)}
.fia-root .fia-tracking__error{color:var(--fia-danger)}
.fia-root .fia-tracking__list{list-style:none;margin:0;padding:0;min-width:0}
.fia-root .fia-tracking__overview-row{display:flex;align-items:center;flex-wrap:wrap;justify-content:space-between;gap:var(--fia-space-2);width:100%;min-width:0;padding:var(--fia-space-2) 0;border:0;border-block-start:1px solid var(--fia-border);background:transparent;text-align:start;cursor:pointer}
.fia-root .fia-tracking__overview-row:hover{background:var(--fia-hover)}
.fia-root .fia-tracking__copy{display:grid;gap:var(--fia-space-1);flex:1 1 13rem;min-width:0}
.fia-root .fia-tracking__copy strong{overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.fia-root .fia-tracking__open{color:var(--fia-brand);font-size:var(--fia-font-sm);white-space:nowrap}
.fia-root .fia-tracking__records,.fia-root .fia-tracking__fields,.fia-root .fia-tracking__item{display:grid;gap:var(--fia-space-2);min-width:0}
.fia-root .fia-tracking__record,.fia-root .fia-tracking__form,.fia-root .fia-tracking__confirm{display:grid;gap:var(--fia-space-2);min-width:0;padding:var(--fia-space-3);border:1px solid var(--fia-border);border-radius:var(--fia-radius-sm);background:var(--fia-surface)}
.fia-root .fia-tracking__confirm{background:var(--fia-info-soft)}
.fia-root .fia-tracking__confirm ul{margin:0;padding-inline-start:var(--fia-space-5)}
.fia-root .fia-tracking__details{min-width:0;font-size:var(--fia-font-sm)}
.fia-root .fia-tracking__details summary{cursor:pointer;color:var(--fia-brand);padding-block:var(--fia-space-1)}
.fia-root .fia-tracking__details[open]>p{margin-block:var(--fia-space-2)}
.fia-root .fia-tracking__item{padding-block:var(--fia-space-2);border-block-start:1px solid var(--fia-border)}
.fia-root .fia-tracking__fields{border:0;margin:0;padding:0}
.fia-root .fia-tracking__grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%, 11rem),1fr));gap:var(--fia-space-2);min-width:0}
.fia-root .fia-tracking__grid label,.fia-root .fia-tracking__quorum{display:grid;gap:var(--fia-space-1);min-width:0;color:var(--fia-secondary);font-size:var(--fia-font-sm)}
.fia-root .fia-tracking__grid :is(input,select,textarea){width:100%;min-width:0}
.fia-root .fia-tracking__wide{grid-column:1/-1}
.fia-root .fia-tracking__condition{border:1px solid var(--fia-border);border-radius:var(--fia-radius-sm);min-width:0;padding:var(--fia-space-2);margin:0}
.fia-root .fia-tracking__condition legend{color:var(--fia-secondary);font-size:var(--fia-font-sm);padding-inline:var(--fia-space-1)}
.fia-root .fia-tracking .fia-button{max-width:100%;min-height:var(--fia-control-height);height:auto;white-space:normal;overflow-wrap:anywhere;padding-block:var(--fia-space-1)}
`
