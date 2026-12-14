import type { CnDatasetMeta } from './cn-datasets.js'

type PublicGroup = 'market' | 'macro' | 'notices'
export type PublicDatasetReply = {
  rows: Record<string, string | number | boolean | null>[]
  as_of: string | null
  source: string
  source_url: string
  warnings: string[]
  period_field?: string
  unit?: string
  row_count?: number
  truncated?: boolean
}
const symbol = (code: string) => ({ name: 'symbol', default: code })
const windowParams = [{ name: 'start_date' }, { name: 'end_date' }]
function spec(group: PublicGroup, dataset: string, source: string, unit: string, frequency: string, periodField: string, params: CnDatasetMeta['params'] = []): CnDatasetMeta & { group: PublicGroup } {
  return { group, dataset, provider: `public-${group}`, available: true, source, unit, frequency, periodField, params }
}
export const CN_PUBLIC_CATALOG = [
  spec('market', 'CN_MARKET_TURNOVER', '上交所 / 深交所 · 沪深 A 股全日成交', '亿元', 'daily', '日期', windowParams),
  spec('market', 'CN_A_SHARE_VALUATION', '指数发布方估值原表', '倍 / %（按字段）', 'daily', '日期', [symbol('000300'), ...windowParams]),
  spec('market', 'CN_INDEX_COMPONENTS', '指数发布方成分表', '证券代码 / 权重%（若提供）', 'snapshot', '日期', [symbol('000300')]),
  spec('market', 'CN_INDUSTRY_ELECTRONICS', '新浪申万行业成分（不等于业务收入）', '证券代码 / 分类', 'snapshot', '日期', [{ name: 'segment' }]),
  spec('market', 'CN_INDUSTRY_AUTOMOTIVE', '新浪申万行业成分（不等于业务收入）', '证券代码 / 分类', 'snapshot', '日期', [{ name: 'segment' }]),
  spec('market', 'CN_INDUSTRY_SOFTWARE', '新浪申万行业成分（不等于业务收入）', '证券代码 / 分类', 'snapshot', '日期', [{ name: 'segment' }]),
  spec('macro', 'CN_CREDIT_TSFIN_FLOW', '中国人民银行 · 社融增量', '亿元（区分当月和累计）', 'monthly', '月份', [{ name: 'start_month' }, { name: 'end_month' }]),
  spec('macro', 'CN_CREDIT_TSFIN_STOCK', '中国人民银行 · 社融存量', '万亿元 / 同比%', 'monthly', '月份', [{ name: 'start_month' }, { name: 'end_month' }]),
  spec('macro', 'CN_FISCAL_EXPENDITURE', '财政部 · 全国一般公共预算支出', '亿元 / 同比%（年初至当月累计）', 'monthly', '月份', [{ name: 'start_month' }, { name: 'end_month' }]),
  spec('macro', 'CN_GOVERNMENT_BONDS', '公开国债发行口径（与地方债、净融资分开）', '亿元', 'monthly', '月份', [{ name: 'scope' }, { name: 'start_month' }, { name: 'end_month' }]),
  spec('notices', 'CN_CORPORATE_ANNOUNCEMENTS', '东方财富公告索引（原文另核验）', '公告条目', 'event', 'notice_date', [{ name: 'symbol' }, { name: 'date' }, ...windowParams]),
]
export function publicCnDataset(id: string) { return CN_PUBLIC_CATALOG.find(row => row.dataset === id) }
export function publicCnMetadata(): CnDatasetMeta[] { return CN_PUBLIC_CATALOG.map(({ group: _, ...meta }) => meta) }
