/**
 * 带元信息的市场工具：
 * - get_market_session：交易所时段/半日市标记（P1-8）
 * - check_etf_premium：ETF 溢价一致性检查（T+1 净值 vs 盘中价不得直接相除）
 * 历史库覆盖度在 history/tools.ts（那里才有 store）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { conflictOf, isEarlyClose, metric, sessionOf, staleness, type Market } from '../data/metric.js'

function asJson(value: unknown): import('@deepseek-ai/dsh-util-values').JsonValue {
  return JSON.parse(JSON.stringify(value)) as import('@deepseek-ai/dsh-util-values').JsonValue
}

const jsonOut = {
  schema: { type: 'json' as const },
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
}

function premiumDate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const day = value.trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null
  const time = Date.parse(`${day}T00:00:00Z`)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day ? day : null
}

export function registerMetricTools(ctx: Context) {
  ctx.tools.register(defineTool({
    name: 'get_market_session',
    description: '交易所交易时段标记：给定市场（a/hk/us）与时间，返回 pre/am/lunch/pm/closed、是否完整交易日、是否为已知提前收市日。用来判断「今天这份数据是不是完整交易日」，避免把半日盘当全天。注意：未接交易所节假日日历，工作日休市不会在这里被识别为 holiday。',
    parameters: {
      market: { type: 'string', enum: ['a', 'hk', 'us'], description: '市场，默认 a' },
      at: { type: 'string', description: '可选 ISO 时间，默认现在' },
    },
    output: jsonOut,
    async execute(args) {
      const market = (['a', 'hk', 'us'].includes(String(args.market)) ? String(args.market) : 'a') as Market
      const at = typeof args.at === 'string' && args.at.trim() ? new Date(args.at) : new Date()
      if (!Number.isFinite(at.getTime())) return asJson({ ok: false, error: 'at 不是合法时间' })
      const state = sessionOf(market, at)
      const date = at.toISOString().slice(0, 10)
      const early = isEarlyClose(market, date)
      return asJson({
        ok: true,
        at: at.toISOString(),
        ...state,
        fullSession: state.fullSession && !early,
        ...(early ? { note: `${state.note} · 已知提前收市日` } : {}),
        caveat: '未接交易所节假日日历；holiday 需由「工作日但无当日数据」另行判断。',
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'check_etf_premium',
    description: 'ETF 溢价一致性检查：把「来源给的溢价率」与「你手算的溢价」放在一起对照，并判定口径是否可比。QDII/跨境 ETF 的净值是 T+1、价格是盘中，两者直接相除会算出假溢价——这种情况下本工具返回 comparable=false，不给单一结论。用于回答「这个溢价能不能直接引用」。',
    parameters: {
      sourcePremium: { type: 'number', required: true, description: '来源给的溢价率（%），如 22.56' },
      sourceAsOf: { type: 'string', description: '来源溢价自身的数据日期 YYYY-MM-DD（不是抓取日）；缺失或与价格/净值日期不同则不可比' },
      price: { type: 'number', description: '盘中价格' },
      nav: { type: 'number', description: '单位净值（若为 T+1 净值请同时给 navAsOf）' },
      navAsOf: { type: 'string', description: '净值日期 YYYY-MM-DD；与价格日期不同则不可直接相除' },
      priceAsOf: { type: 'string', description: '价格日期 YYYY-MM-DD' },
      tolerancePct: { type: 'number', description: '允许的差异（百分点），默认 1' },
    },
    output: jsonOut,
    async execute(args) {
      const sourcePremium = args.sourcePremium
      if (typeof sourcePremium !== 'number' || !Number.isFinite(sourcePremium)) return asJson({ ok: false, error: 'sourcePremium 必须是有限数字（百分数）' })
      const price = typeof args.price === 'number' ? args.price : Number.NaN
      const nav = typeof args.nav === 'number' ? args.nav : Number.NaN
      const tolerance = args.tolerancePct === undefined ? 1 : args.tolerancePct
      if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0) return asJson({ ok: false, error: 'tolerancePct 必须是非负有限数字（百分点）' })
      const navAsOf = premiumDate(args.navAsOf)
      const priceAsOf = premiumDate(args.priceAsOf)
      const sourceAsOf = premiumDate(args.sourceAsOf)
      const todayCn = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
      const future = [navAsOf, priceAsOf, sourceAsOf].some(day => day !== null && day > todayCn)
      const rawComputed = (price / nav - 1) * 100
      const priceNavComparable = Boolean(!future && navAsOf && priceAsOf && navAsOf === priceAsOf && Number.isFinite(nav) && nav > 0 && Number.isFinite(price) && price > 0 && Number.isFinite(rawComputed))
      // A mathematically computable ratio does NOT establish that the source
      // premium came from that date. Never borrow priceAsOf for the source.
      const comparable = Boolean(priceNavComparable && sourceAsOf && sourceAsOf === priceAsOf)
      const computed = priceNavComparable ? Number(rawComputed.toFixed(4)) : null
      const { conflict, diff } = conflictOf(sourcePremium, comparable ? computed : null, tolerance)
      const reasons: string[] = []
      if (!navAsOf || !priceAsOf) reasons.push('缺少有效净值/价格日期（须为真实 YYYY-MM-DD），无法独立反算溢价')
      if (navAsOf && priceAsOf && navAsOf !== priceAsOf) reasons.push(`净值日期 ${navAsOf} 与价格日期 ${priceAsOf} 不同（如 T+1 净值），不能直接相除`)
      if (!Number.isFinite(nav) || nav <= 0 || !Number.isFinite(price) || price <= 0) reasons.push('价格与净值须为正有限数字')
      else if (!Number.isFinite(rawComputed)) reasons.push('price/nav 计算溢出，无法给出有限溢价')
      if (!sourceAsOf) reasons.push('来源溢价的数据日期缺失或无效，不能用价格日期或抓取日替代')
      else if (priceAsOf && sourceAsOf !== priceAsOf) reasons.push(`来源溢价日期 ${sourceAsOf} 与价格日期 ${priceAsOf} 不同，不作数值冲突比较`)
      if (future) reasons.push('包含未来日期，不能作为已发生行情比较')
      if (Math.abs(sourcePremium) >= 15) reasons.push(`来源溢价 ${sourcePremium}% 幅度较大，需核对来源和时点；该阈值不是套利判据`)
      return asJson({
        ok: true,
        source: metric(sourcePremium, {
          unit: '%', asOf: sourceAsOf, window: '来源所示日期', source: '来源字段（口径未核准）',
          stale: sourceAsOf && sourceAsOf > todayCn ? 'unknown' : staleness(sourceAsOf, 'intraday'), conflict,
          ...(conflict && diff !== undefined ? { note: `与反算值相差 ${diff} 个百分点` } : {}),
        }),
        computed: computed === null ? null : metric(computed, {
          unit: '%', asOf: priceAsOf, window: '所示日期', source: 'price/nav 反算（非 IOPV）',
          stale: staleness(navAsOf, 't1'), conflict,
        }),
        comparable,
        priceNavComparable,
        conflict,
        ...(diff !== undefined ? { diffPct: diff } : {}),
        verdict: !comparable ? 'not-comparable'
          : conflict ? 'conflict' : 'consistent',
        reasons,
        guidance: conflict || !comparable
          ? '不要单独引用任一溢价数字；先核对来源溢价、价格与净值各自的数据日期/时点及口径。跨境产品另需可核实的同刻参考净值；本工具不提供 IOPV 或套利结论。'
          : '仅所示日期的算术对照一致；历史一致不代表实时溢价，日期一致也不证明同一盘中时刻。本工具不验证 IOPV、申赎可行性或套利空间。',
      })
    },
  }))
}
