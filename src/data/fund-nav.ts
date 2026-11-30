/** pingzhongdata x is a China-calendar NAV date at UTC+08 midnight, not a UTC trading day. */
export function fundNavDay(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  const date = new Date(value + 8 * 3_600_000)
  return Number.isFinite(date.valueOf()) ? date.toISOString().slice(0,10) : undefined
}
export function parseUnitNavTrend(text: string): Array<{ date: string; nav: number }> {
  const match = text.match(/(?:var\s+)?Data_netWorthTrend\s*=\s*(\[[\s\S]*?\])\s*;/)
  if (!match) throw new Error('独立单位净值源缺少Data_netWorthTrend；不以市场价格代替')
  const rows = JSON.parse(match[1]!) as unknown
  if (!Array.isArray(rows)) throw new Error('单位净值序列格式变化')
  const points = rows.map(raw => {
    if (!raw || typeof raw !== 'object') throw new Error('单位净值行格式无效')
    const row = raw as { x?: unknown; y?: unknown }, date = fundNavDay(row.x)
    if (!date || typeof row.y !== 'number' || !Number.isFinite(row.y) || row.y <= 0) throw new Error('单位净值日期/数值无效，拒绝补造')
    return { date, nav: row.y }
  }).sort((a,b) => a.date.localeCompare(b.date))
  if (!points.length || new Set(points.map(row => row.date)).size !== points.length) throw new Error('单位净值为空或日期重复')
  return points
}
