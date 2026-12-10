export interface SectorBoardRow { code: string; name: string; changePct: number }
export interface SectorBoardSide { ok: boolean; rows: SectorBoardRow[]; source?: string; error?: string; excluded?: number; sampleSize?: number }
type Result = { ok: boolean; data?: unknown; provider?: string; error?: string }

/** Rank each source sample independently. Never synthesize the opposite side. */
export function sectorBoardSide(result: Result, order: 'desc' | 'asc'): SectorBoardSide {
  if (!result.ok || !Array.isArray(result.data)) return { ok: false, rows: [], source: result.provider, error: result.error || '行业板块响应不可用' }
  const rows = new Map<string, SectorBoardRow>()
  let excluded = 0
  for (const item of result.data) {
    const row = (item ?? {}) as Record<string, unknown>
    const value = row.changePct ?? row.changePercent ?? row.zdf
    const changePct = typeof value === 'number' ? value : typeof value === 'string' && /^[+-]?\d+(?:\.\d+)?%?$/.test(value.trim()) ? Number(value.trim().replace(/%$/, '')) : NaN
    if (typeof row.code !== 'string' || !row.code.trim() || typeof row.name !== 'string' || !row.name.trim() || !Number.isFinite(changePct)) { excluded++; continue }
    if ((order === 'desc' ? changePct > 0 : changePct < 0) && !rows.has(row.code)) rows.set(row.code, { code: row.code, name: row.name, changePct })
  }
  if (excluded > 0 && excluded === result.data.length) return { ok: false, rows: [], source: result.provider, error: '行业样本缺少有效涨跌幅或标的', excluded, sampleSize: result.data.length }
  return { ok: true, rows: [...rows.values()].sort((a,b) => order === 'desc' ? b.changePct - a.changePct : a.changePct - b.changePct).slice(0, 10), source: result.provider, excluded, sampleSize: result.data.length }
}

export async function readSectorSide(read: (order: 'asc' | 'desc') => Promise<Result>, order: 'asc' | 'desc'): Promise<SectorBoardSide> {
  try { return sectorBoardSide(await read(order), order) }
  catch (error) { return { ok: false, rows: [], error: error instanceof Error ? error.message : String(error) } }
}
