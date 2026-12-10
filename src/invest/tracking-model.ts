export type TrackingAsset = { market: 'cn'; code: string; type: 'stock' | 'etf' }
export const TRACKING_METRICS = {
  close: '收盘价（元）', peTtm: '个股 PE TTM（倍）', pb: '个股 PB（倍）', premiumPct: '场内折溢价（%）',
  revenueYoYPct: '累计营收同比（%）', profitYoYPct: '累计归母净利润同比（%）', roePct: '报告期加权 ROE（%）', debtRatioPct: '资产负债率（%）',
} as const
export type TrackingMetric = keyof typeof TRACKING_METRICS
export type TrackingSample = { value: number; asOf: string; source: string; period?: string }
export type TrackingEvidenceReader = (asset: TrackingAsset, metrics: readonly TrackingMetric[], now: Date) => Promise<Partial<Record<TrackingMetric, TrackingSample>>>
export type TrackingCondition = { required: boolean } & (
  { metric: 'manual'; label: string }
  | { metric: TrackingMetric; op: 'lte' | 'gte' | 'between'; value: number; high?: number }
)
export type TrackingPlan = { asset: TrackingAsset; conditions: TrackingCondition[]; minOptional: number; expiresOn: string }
export type ManualTrackingEvidence = { outcome: 'met' | 'unmet'; asOf: string; source: string; note: string }
export type TrackingStatus = 'draft' | 'active' | 'ready' | 'paused' | 'expired' | 'invalidated'
export interface TrackingCheck { state: 'met' | 'unmet' | 'unknown'; sample?: TrackingSample; manual?: ManualTrackingEvidence }
export interface TrackingEvaluation {
  matched: boolean; met: number; total: number; unknown: number; optionalMet: number; requiredPending: number; checks: TrackingCheck[]; close?: TrackingSample
}
export interface TrackingRow extends TrackingPlan {
  id: string; adviceId: string; adviceVersion: string; title: string; revision: number; status: TrackingStatus; createdAt: string;
  activatedAt?: string; checkedAt?: string; evaluation?: TrackingEvaluation; manual: Record<number, ManualTrackingEvidence>;
  triggeredAt?: string; read?: boolean;
}
const cnDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
export function trackingDay(now: Date): string { return cnDate.format(now) }
export function isTrackingDay(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false
  const ms = Date.parse(`${v}T00:00:00Z`)
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === v
}
const daysBetween = (old: string, day: string) => (Date.parse(day) - Date.parse(old)) / 86_400_000
export function trackableAsset(raw: unknown, type: unknown): TrackingAsset | undefined {
  const code = String(raw ?? '').trim()
  if (type === 'etf' && /^(?:15|51|52|56|58)\d{4}$/.test(code)) return { market: 'cn', code, type }
  if (type === 'stock' && /^(?:00[0-3]|30[01]|60[0135]|688)\d{3}$/.test(code)) return { market: 'cn', code, type }
  return undefined
}
export const financialTrackingMetrics: readonly TrackingMetric[] = ['revenueYoYPct', 'profitYoYPct', 'roePct', 'debtRatioPct']
export function availableTrackingMetrics(asset: TrackingAsset): Array<TrackingMetric | 'manual'> {
  return asset.type === 'etf' ? ['close', 'premiumPct', 'manual'] : ['close', 'peTtm', 'pb', ...financialTrackingMetrics, 'manual']
}
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const cleanText = (v: unknown, max: number) => typeof v === 'string' ? v.trim().slice(0, max) : ''
export function validateTrackingPlan(input: unknown, now: Date): TrackingPlan {
  const obj = record(input), src = record(obj.asset)
  const asset = trackableAsset(src.code, src.type)
  if (!asset || src.market !== 'cn') throw new Error('仅支持沪深上市个股和场内 ETF，请确认代码和类型')
  const today = trackingDay(now)
  const expiresOn = obj.expiresOn
  if (!isTrackingDay(expiresOn) || daysBetween(today, expiresOn) < 0 || daysBetween(today, expiresOn) > 180) throw new Error('有效期须为今天至未来 180 天内的日期')
  if (!Array.isArray(obj.conditions) || obj.conditions.length < 1 || obj.conditions.length > 8) throw new Error('请设置 1–8 条条件')
  const seen = new Set<string>()
  const conditions = obj.conditions.map((raw): TrackingCondition => {
    const c = record(raw)
    if (typeof c.required !== 'boolean' || !availableTrackingMetrics(asset).includes(c.metric as TrackingMetric)) throw new Error('该标的不支持所选指标，或未区分硬条件和加分项')
    if (c.metric === 'manual') {
      const label = cleanText(c.label, 180)
      if (!label || seen.has(`manual:${label}`)) throw new Error('人工核验条件需要说明，不可重复')
      seen.add(`manual:${label}`)
      return { metric: 'manual', label, required: c.required }
    }
    const metric = c.metric as TrackingMetric, op = c.op, value = c.value, high = c.high
    if (seen.has(metric)) throw new Error('同一指标只能设置一次；上下限请用区间')
    seen.add(metric)
    if ((op !== 'lte' && op !== 'gte' && op !== 'between') || typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e9) throw new Error('比较方式或阈值无效')
    if (op === 'between' && (typeof high !== 'number' || !Number.isFinite(high) || high < value || high > 1e9)) throw new Error('区间上下限无效')
    if (['close','peTtm','pb'].includes(metric) && value <= 0) throw new Error('价格及估值倍数阈值须大于零')
    return { metric, op, value, ...(op === 'between' ? { high: high as number } : {}), required: c.required }
  })
  const optional = conditions.filter(c => !c.required).length
  const minOptional = obj.minOptional === undefined ? optional : obj.minOptional
  if (typeof minOptional !== 'number' || !Number.isInteger(minOptional) || minOptional > optional || minOptional < (optional ? 1 : 0)) throw new Error('请为加分项选择实际需要满足的数量')
  return { asset, conditions, minOptional, expiresOn }
}
export function validateManualTrackingEvidence(input: unknown, now: Date): ManualTrackingEvidence {
  const o = record(input), { outcome, asOf } = o
  const source = cleanText(o.source, 300), note = cleanText(o.note, 500)
  if ((outcome !== 'met' && outcome !== 'unmet') || !isTrackingDay(asOf) || daysBetween(asOf, trackingDay(now)) < 0 || daysBetween(asOf, trackingDay(now)) > 30 || !source || !note) throw new Error('请填近 30 日证据日期、出处、核验说明和结果')
  return { outcome, asOf, source, note }
}
function usable(sample: TrackingSample | undefined, today: string, days: number): sample is TrackingSample {
  return !!sample && Number.isFinite(sample.value) && isTrackingDay(sample.asOf) && !!sample.source?.trim()
    && daysBetween(sample.asOf, today) >= 0 && daysBetween(sample.asOf, today) <= days
}
export function evaluateTracking(plan: TrackingPlan, samples: Partial<Record<TrackingMetric, TrackingSample>>, manual: Record<number, ManualTrackingEvidence>, now: Date): TrackingEvaluation {
  const today = trackingDay(now)
  const close = usable(samples.close, today, 8) && samples.close.value > 0 ? samples.close : undefined
  const checks = plan.conditions.map((c, i): TrackingCheck => {
    if (c.metric === 'manual') {
      const evidence = manual[i]
      return evidence && isTrackingDay(evidence.asOf) && daysBetween(evidence.asOf, today) >= 0 && daysBetween(evidence.asOf, today) <= 30
        ? { state: evidence.outcome, manual: evidence } : { state: 'unknown' }
    }
    const sample = samples[c.metric], financial = financialTrackingMetrics.includes(c.metric)
    if (!usable(sample, today, financial ? 160 : 8) || (financial
      ? !isTrackingDay(sample.period) || sample.period > sample.asOf || daysBetween(sample.period, today) > 240
      : !close || sample.asOf !== close.asOf || (['peTtm', 'pb'].includes(c.metric) && sample.value <= 0))) return { state: 'unknown' }
    const met = c.op === 'lte' ? sample.value <= c.value : c.op === 'gte' ? sample.value >= c.value : sample.value >= c.value && sample.value <= c.high!
    return { state: met ? 'met' : 'unmet', sample }
  })
  const requiredPending = checks.filter((check, i) => plan.conditions[i]!.required && check.state !== 'met').length
  const optionalMet = checks.filter((check, i) => !plan.conditions[i]!.required && check.state === 'met').length
  return { matched: !!close && requiredPending === 0 && optionalMet >= plan.minOptional,
    met: checks.filter(c => c.state === 'met').length, total: checks.length, unknown: checks.filter(c => c.state === 'unknown').length,
    optionalMet, requiredPending, checks, ...(close ? { close } : {}) }
}
export function trackingConditionText(c: TrackingCondition): string {
  return c.metric === 'manual' ? c.label : `${TRACKING_METRICS[c.metric]} ${c.op === 'between' ? `${c.value}–${c.high}` : `${c.op === 'lte' ? '≤' : '≥'} ${c.value}`}`
}
