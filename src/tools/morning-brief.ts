import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { FinanceDataService } from '../data/service.js'
import { fetchCnDataset } from '../data/cn-datasets.js'
import { readSectorSide } from '../data/market-sector-board.js'

const cnDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
type Reply = { ok: boolean; rows?: unknown[]; data?: unknown; source?: string; provider?: string | null; asOf?: string | null; error?: string }
type Readers = { [section: string]: (signal: AbortSignal) => Promise<Reply> }
const gap = '上游暂未提供可用数据'
/** Isolate failures and use one overall collection budget. Outputs are source observations, not causal analysis. */
export async function collectPublicBrief(readers: Readers, now = new Date(), signal?: AbortSignal, timeoutMs = 23_000) {
  const scope = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
  const sections = await Promise.all(Object.entries(readers).map(async ([section, read]) => {
    let onAbort: (() => void) | undefined
    try {
      const r = await Promise.race([Promise.resolve().then(() => { scope.throwIfAborted(); return read(scope) }), new Promise<never>((_resolve, reject) => {
        if (scope.aborted) { reject(scope.reason); return }
        onAbort = () => reject(scope.reason)
        scope.addEventListener('abort', onAbort, { once: true })
      })])
      const data = r.rows ?? r.data
      if (!r.ok || data == null || (Array.isArray(data) && !data.length)) return { section, ok: false, error: r.error || gap }
      return { section, ok: true, source: r.source ?? r.provider ?? null, asOf: r.asOf ?? null, data }
    } catch (err) {
      return { section, ok: false, error: scope.aborted ? '采集已取消或超过时限' : err instanceof Error ? err.message : gap }
    } finally { if (onAbort) scope.removeEventListener('abort', onAbort) }
  }))
  const missing = sections.filter(x => !x.ok).map(x => x.section)
  return { ok: missing.length < sections.length, mode: 'public-data', reportDate: cnDay.format(now), requestedAt: now.toISOString(), timeZone: 'Asia/Shanghai',
    sections, missing, optionalNotIncluded: ['盈米市场温度计', '基金经理/投顾观点', '且慢陪伴总结'],
    notes: ['数据时点以单行或板块记录为准；requestedAt/reportDate 不是行情日期。', '两市成交仅比较同范围全日数据；盘中或上日引用不要标成当日收盘。', '板块与热搜是来源样本；热搜不等于资金流，新闻不验证因果。', '仅为公开资料，不构成投资建议。'] }
}

export function registerMorningBriefTool(ctx: Context, finance: FinanceDataService) {
  ctx.tools.register(defineTool({
    name: 'get_market_brief_data',
    description: '不依赖盈米的当日公开市场早报素材：重点跨市场报价、沪深全日可比成交、涨跌分布、分开取领涨/领跌板块、热搜和新闻。每块独立降级；非历史回放；不读取持仓，不生成在线PDF。',
    parameters: {},
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    async execute(_args, exec) {
      const report = await collectPublicBrief({
        indices: async signal => {
          const r = await finance.getGlobalIndices('overview', signal)
          return { ...r, rows: r.rows, source: r.provider }
        },
        turnover: signal => fetchCnDataset('CN_MARKET_TURNOVER', { limit: 2, signal }).then(r => ({ ...r, data: r.rows, rows: undefined, error: r.error })),
        breadth: signal => finance.getMarketBreadth(undefined, signal),
        gainers: signal => readSectorSide(order => finance.getSectorBoard(order, signal), 'desc'),
        laggards: signal => readSectorSide(order => finance.getSectorBoard(order, signal), 'asc'),
        hotTopics: signal => finance.getHotRank('sector', 10, signal),
        headlines: signal => finance.getNewsFlash(15, signal),
      }, new Date(), exec.signal)
      return JSON.parse(JSON.stringify(report)) as JsonValue
    },
  }))
}
