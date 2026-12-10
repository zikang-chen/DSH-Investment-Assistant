import type { AdviceInput, AdviceEvidence } from './schema.js'

export type StrategyBranch = 'stock' | 'etf' | 'fund'
type Gate = { step: string; status: 'pass' | 'fail' | 'unknown'; note: string; refs: number[] }
export type StrategyCheck = { version: 'long-term-v3'; branch: StrategyBranch; gates: Gate[] }
const STEPS = {
  stock: { industry: '赛道与新增价值', capture: '企业护城河与股东价值留存', perShare: '跨周期每股价值及资本配置', price: '价格与安全边际', fit: '期限与承受力' },
  etf: { exposure: '指数规则与底层暴露', vehicle: '费用、跟踪、折溢价与流动性', price: '底层估值与实际买入成本', fit: '期限与承受力' },
  fund: { exposure: '基金策略、基准与风险来源', vehicle: '费用、赎回与运作约束', price: '收益来源、成本与压力情景', fit: '期限与承受力' },
} as const
const asRecord = (raw: unknown): Record<string, unknown> => raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
const MARKET = new Set(['cn', 'hk', 'us', 'fund'])
const TECHNICAL_ONLY = new Set(['market', 'news', 'macro', 'policy'])
function validDatedEvidence(row: AdviceEvidence | undefined) {
  if (!row?.source?.trim() || !row.claim?.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(row.asOf)) return false
  const ms = Date.parse(row.asOf + 'T00:00:00Z')
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === row.asOf && row.asOf <= new Date().toISOString().slice(0, 10)
}
/** Structural gate only: refs are indexes into the submitted evidence, not independently verified facts. */
export function checkLongTermAdvice(input: AdviceInput, raw: unknown, enforce = true): { check?: StrategyCheck; errors: string[] } {
  const required = enforce && input.recommendation === 'CONSIDER_BUY' && MARKET.has(input.market)
  if (raw === undefined || raw === null || raw === '') return { errors: required ? ['个股/ETF/基金的考虑买入需要 strategyCheck；核心证据不足时请保存观察或证据不足，而不是凑字段'] : [] }
  const v = asRecord(raw), branch = v.branch
  if (branch !== 'stock' && branch !== 'etf' && branch !== 'fund') return { errors: ['strategyCheck.branch 必须是 stock、etf 或 fund'] }
  if (input.market === 'fund' && branch === 'stock') return { errors: ['基金市场记录不能套用个股质量分析'] }
  const errors: string[] = [], evidence = input.supporting ?? []
  const gates: Gate[] = [], expected = Object.entries(STEPS[branch])
  if (!Array.isArray(v.gates) || v.gates.length !== expected.length) return { errors: [`${branch} 须提交这些关口：${expected.map(([step, label]) => `${step}（${label}）`).join('、')}`] }
  for (const [step, label] of expected) {
    const matches = v.gates.map(asRecord).filter(g => g.step === step)
    const g = matches[0], status = g?.status, note = typeof g?.note === 'string' ? g.note.trim() : ''
    const refs = g?.refs === undefined ? [] : g.refs
    if (matches.length !== 1 || !['pass','fail','unknown'].includes(String(status)) || !note || note.length > 600 || !Array.isArray(refs) || refs.length > 10 || refs.some(i => !Number.isInteger(i) || i < 0 || !validDatedEvidence(evidence[i]))) { errors.push(`${label}缺少状态、说明或有效的支持证据下标（从 0 起）`); continue }
    if (required && status !== 'pass') errors.push(`${label}尚未通过，不能保存为考虑买入`)
    if (status === 'pass' && !refs.length) errors.push(`${label}通过必须引用带来源和日期的证据`)
    if (status === 'pass' && step !== 'fit' && refs.length && refs.every(i => TECHNICAL_ONLY.has(evidence[i]!.kind))) errors.push(`${label}不能仅用行情、新闻、宏观或政策证明`)
    gates.push({ step, status: status as Gate['status'], note, refs: [...new Set<number>(refs)] })
  }
  if (required && !input.valuationSummary?.trim()) errors.push('考虑买入须给保守估值/合理成本与现价的比较，不能只引用短期走势')
  if (required && input.horizon === 'years' && !input.riskConstraints?.length) errors.push('长期判断须说明流动性、集中度或回撤承受力约束；未知不代填')
  return errors.length ? { errors } : { check: { version: 'long-term-v3', branch, gates }, errors }
}
