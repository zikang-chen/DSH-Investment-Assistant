/**
 * ETF 净值表只能当「源披露值」，不能把收盘价或占位净值当成已核 IOPV。
 * 已知风险：当日净值尚未更新时，源会重复上一交易日净值（navChange=0），
 * 此时同一行的隐含溢价 = 收盘价/陈旧净值 − 1，是假的，必须判为不可用。
 */
export interface EtfNavRow { date?: string; nav?: string; closePrice?: string; navChange?: string; navChangePct?: string }
export type EtfNavStatus = 'usable' | 'repeated-nav' | 'missing-nav' | 'date-mismatch'
export interface EtfNavAnnotated extends EtfNavRow {
  navValue: number | null
  closeValue: number | null
  /** 仅当净值不是重复值、且两边日期一致时才有值；这不是 IOPV，也不是套利判据。 */
  impliedPremiumPct: number | null
  navStatus: EtfNavStatus
  /** 净值与收盘价逐位相同：算术溢价为 0，但源可能用收盘价充当净值，需独立核净值。 */
  navEqualsClose: boolean
}
const num = (raw: unknown): number | null => {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : null
}
const day = (raw: unknown): string | null => typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null

export function annotateEtfNav(rows: unknown): { rows: EtfNavAnnotated[]; warnings: string[]; navAsOf: string | null; priceAsOf: string | null } {
  const source = Array.isArray(rows) ? (rows as EtfNavRow[]) : []
  const out: EtfNavAnnotated[] = []
  let previousNav: number | null = null
  for (const row of source) {
    const navValue = num(row.nav), closeValue = num(row.closePrice)
    const date = day(row.date)
    let navStatus: EtfNavStatus = 'usable'
    if (navValue === null) navStatus = 'missing-nav'
    else if (previousNav !== null && navValue === previousNav) navStatus = 'repeated-nav'
    else if (!date) navStatus = 'date-mismatch'
    previousNav = navValue
    out.push({
      ...row, navValue, closeValue,
      impliedPremiumPct: navStatus === 'usable' && navValue !== null && closeValue !== null
        ? Math.round((closeValue / navValue - 1) * 10000) / 100 : null,
      navStatus,
      navEqualsClose: navValue !== null && closeValue !== null && navValue === closeValue,
    })
  }
  const warnings: string[] = []
  const repeated = out.filter(row => row.navStatus === 'repeated-nav').map(row => row.date).filter(Boolean)
  if (repeated.length) warnings.push(`净值在 ${repeated.join('、')} 与前一日完全相同（源很可能尚未更新当日净值）：这些行的隐含溢价不可用，也不能据此说溢价收窄或扩大。`)
  const equals = out.filter(row => row.navEqualsClose).map(row => row.date).filter(Boolean)
  if (equals.length) warnings.push(`净值在 ${equals.join('、')} 与收盘价完全相同：算术溢价为 0，但源可能用收盘价充当净值；该日溢价不能算已独立核实。`)
  if (out.some(row => row.navStatus === 'missing-nav')) warnings.push('部分日期缺单位净值；缺失不是 0，也不拿收盘价顶替。')
  const usable = out.filter(row => row.navStatus === 'usable')
  return {
    rows: out, warnings,
    navAsOf: usable.at(-1)?.date ?? null,
    priceAsOf: out.at(-1)?.date ?? null,
  }
}
