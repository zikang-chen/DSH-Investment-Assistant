/**
 * CN free dataset adapter (AKShare / BaoStock via a small Python bridge).
 *
 * Design:
 *  - TypeScript keeps its shape; heavy Python libs stay in scripts/fin_cn_datasets.py.
 *  - Every dataset carries provenance (provider/source/url), unit and period.
 *  - Missing values stay null; this module never coerces NaN/None to 0.
 *  - `asOf` is the latest statistical period; `fetchedAt` is the fetch time.
 *  - Unavailable datasets return ok:false with a reason (no fake rows).
 */

import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { publicCnDataset, publicCnMetadata, type PublicDatasetReply } from './cn-public-catalog.js'

export interface CnDatasetMeta {
  dataset: string
  provider: string | null
  available: boolean
  source?: string
  sourceUrl?: string
  unit?: string
  frequency?: string
  periodField?: string
  params?: Array<{ name: string; default?: string }>
  reason?: string
}

export interface CnDatasetResult {
  ok: boolean
  dataset: string
  provider?: string | null
  source?: string
  sourceUrl?: string
  fetchedAt?: string
  asOf?: string | null
  unit?: string
  periodField?: string
  fields?: string[]
  rows?: Array<Record<string, string | number | boolean | null>>
  rowCount?: number
  truncated?: boolean
  warnings?: string[]
  revisionNote?: string
  error?: string
  cached?: boolean
}

type Runner = (args: string[], signal?: AbortSignal) => Promise<string>

const BRIDGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/fin_cn_datasets.py')
const PYTHON = process.env.DSH_PYTHON_BIN || process.env.PYTHON || 'python'
export const CN_DATASET_TIMEOUT_MS = Number(process.env.DSH_CN_DATASET_TIMEOUT_MS || 60_000)
const CACHE_TTL_MS = 10 * 60_000
const META_TTL_MS = 60 * 60_000

const cache = new Map<string, { at: number; value: CnDatasetResult }>()
let metaCache: { at: number; value: CnDatasetMeta[] } | undefined

export function defaultRunner(args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      PYTHON,
      [BRIDGE, ...args],
      {
        timeout: CN_DATASET_TIMEOUT_MS,
        signal,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          // The bridge deliberately exits 1 for ok:false. Preserve its reason
          // (not just "Command failed"), but never accept success after a crash.
          try {
            const payload = parseJsonLine(String(stdout ?? ''))
            if (payload && typeof payload === 'object' && (payload as Record<string, unknown>).ok === false) {
              resolve(String(stdout).trim())
              return
            }
          } catch { /* No valid rejection JSON: surface the process failure. */ }
          reject(new Error(`${error.message}${stderr ? ` | ${String(stderr).slice(0, 300)}` : ''}`))
          return
        }
        resolve(String(stdout ?? '').trim())
      },
    )
  })
}

function parseJsonLine(text: string): unknown {
  const line = text.split('\n').filter(l => l.trim().startsWith('{')).pop()
  if (!line) throw new Error(`Python 桥未返回 JSON：${text.slice(0, 200)}`)
  return JSON.parse(line)
}

function snakeToCamel(meta: Record<string, unknown>): CnDatasetMeta {
  return {
    dataset: String(meta.dataset),
    provider: (meta.provider as string | null) ?? null,
    available: meta.available !== false,
    source: meta.source as string | undefined,
    sourceUrl: meta.source_url as string | undefined,
    unit: meta.unit as string | undefined,
    frequency: meta.frequency as string | undefined,
    periodField: meta.period_field as string | undefined,
    params: (meta.params as Array<{ name: string; default?: string }> | undefined) ?? [],
    reason: meta.reason as string | undefined,
  }
}

/** Validate the bridge payload without inventing values. */
export function normalizeCnDataset(payload: unknown, fetchedAt = new Date().toISOString()): CnDatasetResult {
  if (!payload || typeof payload !== 'object') return { ok: false, dataset: '', error: '桥返回非对象' }
  const p = payload as Record<string, unknown>
  const dataset = String(p.dataset ?? '')
  if (p.ok === false) return { ok: false, dataset, provider: (p.provider as string | null) ?? null, error: String(p.error ?? '未知错误') }
  const rows = Array.isArray(p.rows) ? (p.rows as Array<Record<string, string | number | boolean | null>>) : []
  return {
    ok: true,
    dataset,
    provider: (p.provider as string | null) ?? null,
    source: p.source as string | undefined,
    sourceUrl: p.source_url as string | undefined,
    fetchedAt: (p.fetched_at as string) ?? fetchedAt,
    asOf: (p.as_of as string | null) ?? null,
    unit: p.unit as string | undefined,
    periodField: p.period_field as string | undefined,
    fields: Array.isArray(p.fields) ? (p.fields as string[]) : (rows[0] ? Object.keys(rows[0]) : []),
    rows,
    rowCount: typeof p.row_count === 'number' ? p.row_count : rows.length,
    truncated: p.truncated === true,
    warnings: Array.isArray(p.warnings) ? (p.warnings as string[]) : [],
    revisionNote: p.revision_note as string | undefined,
  }
}

export async function listCnDatasets(options: { runner?: Runner; force?: boolean } = {}): Promise<CnDatasetMeta[]> {
  if (!options.runner && !options.force && metaCache && Date.now() - metaCache.at < META_TTL_MS) return metaCache.value
  const native = publicCnMetadata()
  try {
    const parsed = parseJsonLine(await (options.runner ?? defaultRunner)(['--list'])) as { datasets?: Record<string, unknown>[] }
    if (!Array.isArray(parsed.datasets)) throw new Error('旧数据集注册表无法解析')
    const byId = new Map(parsed.datasets.map(snakeToCamel).map(meta => [meta.dataset, meta]))
    for (const meta of native) byId.set(meta.dataset, meta)
    const list = [...byId.values()]
    if (!options.runner) metaCache = { at: Date.now(), value: list }
    return list
  } catch {
    // Python 解释器/依赖故障不能隐藏独立的公共 HTTPS 适配器；bridge 单独报告故障。
    return native
  }
}

export interface FetchCnOptions {
  params?: Record<string, string | number>
  limit?: number
  runner?: Runner
  cache?: boolean
  now?: () => number
  signal?: AbortSignal
  /** Test seam for independent public adapters. */
  publicReader?: typeof readPublicDataset
}

type NativeSpec = NonNullable<ReturnType<typeof publicCnDataset>>
async function readPublicDataset(meta: NativeSpec, params: Record<string, string>, limit: number, signal: AbortSignal): Promise<PublicDatasetReply> {
  if (meta.group === 'macro') return (await import('./cn-macro-public.js')).fetchCnMacroPublic(meta.dataset, params, limit, signal)
  if (meta.group === 'market') return (await import('./cn-market-public.js')).fetchCnMarketPublic(meta.dataset, params, limit, signal)
  return (await import('./cn-notices.js')).fetchCnNotices(params, limit, signal)
}

function indexDay(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const text = String(value).trim().replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null
  const time = Date.parse(`${text}T00:00:00Z`)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === text ? text : null
}

/** Defence in depth: an old/broken bridge must not cache out-of-window index rows. */
function checkIndexWindow(result: CnDatasetResult, start: string | null, end: string | null): CnDatasetResult {
  if (!result.ok) return result
  const fail = (error: string): CnDatasetResult => ({ ok: false, dataset: result.dataset, provider: result.provider, error })
  const period = result.periodField || '日期'
  const todayCn = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  const days: string[] = []
  for (const row of result.rows ?? []) {
    const day = indexDay(row?.[period])
    if (!day) return fail('指数日线缺少有效日期，无法核验请求范围')
    if (day > todayCn || (start && day < start) || (end && day > end)) {
      return fail(`指数日线 ${day} 超出请求范围或属于未来日期；拒绝窗口不匹配的成功响应`)
    }
    days.push(day)
  }
  const latest = days.sort().at(-1) ?? null
  if ((result.asOf === null ? null : indexDay(result.asOf)) !== latest || (result.asOf !== null && !indexDay(result.asOf))) {
    return fail('指数日线 asOf 与返回行的最新统计日期不一致；不能用抓取时间或窗口外日期替代')
  }
  return result
}

export async function fetchCnDataset(dataset: string, options: FetchCnOptions = {}): Promise<CnDatasetResult> {
  const params = options.params ?? {}
  if (!params || typeof params !== 'object' || Array.isArray(params) || Object.entries(params).some(([k, v]) => !/^[a-z][a-z0-9_]{0,40}$/i.test(k) || (typeof v !== 'string' && (typeof v !== 'number' || !Number.isFinite(v))) || String(v).length > 300)) {
    return { ok: false, dataset, error: 'params 必须是字段值为短字符串或有限数字的 JSON 对象' }
  }
  if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 1000)) return { ok: false, dataset, error: 'limit 必须为 1–1000 的整数' }
  let start: string | null = null
  let end: string | null = null
  if (dataset === 'CN_INDEX_DAILY') {
    for (const name of ['start_date', 'end_date'] as const) {
      if (options.params?.[name] === undefined) continue
      const day = indexDay(options.params[name])
      if (!day) return { ok: false, dataset, error: `请求日期范围无效：${name} 必须是有效的 YYYY-MM-DD 或 YYYYMMDD` }
      if (name === 'start_date') start = day
      else end = day
    }
    if (start && end && start > end) return { ok: false, dataset, error: '请求日期范围无效：start_date 晚于 end_date' }
  }
  const key = `${dataset}|${JSON.stringify(Object.entries(params).sort(([a], [b]) => a.localeCompare(b)))}|${options.limit ?? 0}`
  const now = options.now ?? Date.now
  if (options.cache !== false) {
    const hit = cache.get(key)
    if (hit && now() - hit.at < CACHE_TTL_MS) return { ...hit.value, cached: true }
  }
  const runner = options.runner ?? defaultRunner
  const args = ['--dataset', dataset]
  if (options.params && Object.keys(options.params).length) args.push('--params', JSON.stringify(options.params))
  if (options.limit) args.push('--limit', String(options.limit))
  let result: CnDatasetResult
  const meta = publicCnDataset(dataset)
  try {
    if (meta) {
      const stringParams = Object.fromEntries(Object.entries(params).map(([k,v]) => [k, String(v)]))
      const deadline = AbortSignal.timeout(30_000)
      const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
      const data = await (options.publicReader ?? readPublicDataset)(meta, stringParams, options.limit ?? 10, signal)
      if (!Array.isArray(data.rows) || !data.source || !data.source_url || (data.as_of !== null && typeof data.as_of !== 'string')) throw new Error('公共数据缺少来源或统计期')
      result = normalizeCnDataset({ ...data, ok: true, dataset, provider: meta.provider, unit: data.unit ?? meta.unit, period_field: data.period_field ?? meta.periodField }, new Date(now()).toISOString())
    } else {
      const out = await runner(args, options.signal)
      result = normalizeCnDataset(parseJsonLine(out))
      if (dataset === 'CN_INDEX_DAILY') result = checkIndexWindow(result, start, end)
    }
  } catch (err) {
    result = { ok: false, dataset, error: err instanceof Error ? err.message : String(err) }
  }
  if (result.ok) cache.set(key, { at: now(), value: result })
  return result
}

/** Health check: a tiny CPI request. Returns ok + latency, never fabricates health. */
export async function checkCnBridge(options: { runner?: Runner } = {}): Promise<{ ok: boolean; latencyMs: number; asOf?: string | null; error?: string }> {
  const started = Date.now()
  try {
    const result = await fetchCnDataset('CN_MACRO_CPI', { limit: 1, cache: false, ...(options.runner ? { runner: options.runner } : {}) })
    return { ok: result.ok, latencyMs: Date.now() - started, asOf: result.asOf ?? null, ...(result.ok ? {} : { error: result.error }) }
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - started, error: err instanceof Error ? err.message : String(err) }
  }
}

export function clearCnDatasetCache(): void { cache.clear(); metaCache = undefined }

export interface ConflictEntry {
  period: string
  field: string
  values: Array<{ provider: string; value: number | null }>
  difference: number | null
  status: 'match' | 'mismatch' | 'missing'
}

/**
 * Compare the same metric from two providers for the same periods and flag
 * mismatches. Never averages them away: differences are surfaced for review.
 * tolerance is absolute (default 0.05 in the metric's own unit).
 */
export function compareCnSeries(
  left: { provider: string; rows: Array<Record<string, unknown>>; periodField: string; valueField: string },
  right: { provider: string; rows: Array<Record<string, unknown>>; periodField: string; valueField: string },
  tolerance = 0.05,
): ConflictEntry[] {
  const key = (row: Record<string, unknown>, pf: string): string => String(row[pf] ?? '').trim()
  const toNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const rightMap = new Map<string, number | null>()
  for (const row of right.rows) rightMap.set(key(row, right.periodField), toNum(row[right.valueField]))
  const out: ConflictEntry[] = []
  for (const row of left.rows) {
    const period = key(row, left.periodField)
    if (!period) continue
    const a = toNum(row[left.valueField])
    const b = rightMap.has(period) ? rightMap.get(period)! : null
    const difference = a === null || b === null ? null : Number((a - b).toFixed(6))
    const status: ConflictEntry['status'] = difference === null ? 'missing' : Math.abs(difference) <= tolerance ? 'match' : 'mismatch'
    out.push({
      period,
      field: left.valueField,
      values: [{ provider: left.provider, value: a }, { provider: right.provider, value: b }],
      difference,
      status,
    })
  }
  return out
}
