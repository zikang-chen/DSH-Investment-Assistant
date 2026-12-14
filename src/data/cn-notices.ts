/** A-share announcement index via Eastmoney's public HTTPS feed. No Python bridge or state writes. */
import { buildAnnouncementUrl, EM_MARKET_DETAIL_ENDPOINTS, EM_MARKET_DETAIL_PAGES, normalizeAShareCode } from './em-market-detail.js'

export const CN_NOTICES_SOURCE = '东方财富公司公告（公开聚合索引）'
export const CN_NOTICES_URL = EM_MARKET_DETAIL_ENDPOINTS.announcements
export const CN_NOTICES_PERIOD_FIELD = 'notice_date'

type Row = Record<string, string | number | null | boolean>
interface NoticeResult { rows: Row[]; as_of: string | null; source: string; source_url: string; warnings: string[] }
type Obj = Record<string, unknown>
const obj = (value: unknown): Obj | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : undefined
const str = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const pageSizeMax = 100
const pageCap = 10

function day(value: string): string {
  const normalized = value.trim().replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) return ''
  const at = new Date(`${normalized}T00:00:00Z`)
  return Number.isFinite(at.getTime()) && at.toISOString().slice(0, 10) === normalized ? normalized : ''
}

function paramDay(params: Record<string, string>, name: string): string {
  const value = params[name]
  if (!value) return ''
  const parsed = day(value)
  if (!parsed) throw new Error(`公告 ${name} 必须为有效的 YYYY-MM-DD 或 YYYYMMDD`)
  return parsed
}

// `notice_date` is the upstream filing day. `display_time` can be on a different
// day (and may be absent); preserve it verbatim, including the :SSS suffix.
function displayTime(value: unknown): string | null {
  const raw = str(value)
  const m = /^(\d{4}-\d{2}-\d{2}) [0-2]\d:[0-5]\d:[0-5]\d(?::\d{3})?$/.exec(raw)
  return m && day(m[1]!) && Number(raw.slice(11, 13)) < 24 ? raw : null
}

function pageUrl(page: number, size: number, code: string | null, start: string, end: string): string {
  const url = new URL(buildAnnouncementUrl(code ?? '600519', page, size))
  if (!code) url.searchParams.delete('stock_list')
  if (start) url.searchParams.set('begin_time', start)
  if (end) url.searchParams.set('end_time', end)
  return url.toString()
}

/** Reject malformed responses rather than treating upstream failures as no disclosures. */
export async function fetchCnNotices(params: Record<string, string>, limit: number, signal?: AbortSignal): Promise<NoticeResult> {
  const rawSymbol = (params.symbol ?? params.code ?? '').trim()
  const code = rawSymbol ? normalizeAShareCode(rawSymbol) : null
  if (rawSymbol && !code) throw new Error('公告 symbol 必须是单个 6 位 A 股代码')
  const date = paramDay(params, 'date')
  let start = paramDay(params, 'start_date')
  let end = paramDay(params, 'end_date')
  if (date && (start || end)) throw new Error('公告 date 不可与 start_date/end_date 同时传入')
  if (date) start = end = date
  if (start && end && start > end) throw new Error('公告 start_date 不可晚于 end_date')
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > pageSizeMax * pageCap) throw new Error('公告 limit 必须为 1–1000 的整数')

  const size = Math.min(limit, pageSizeMax)
  const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000)
  const rows: Row[] = []
  const warnings: string[] = []
  const seen = new Set<string>()
  let rejected = 0
  let duplicates = 0
  let total = 0
  let scanned = 0
  for (let page = 1; page <= pageCap; page++) {
    requestSignal.throwIfAborted()
    const response = await fetch(pageUrl(page, size, code, start, end), {
      redirect: 'error', credentials: 'omit', signal: requestSignal,
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) throw new Error(`东方财富公司公告 HTTP ${response.status}`)
    const root = obj(await response.json())
    const data = obj(root?.data)
    const list = data?.list
    const hits = data?.total_hits
    if ((root?.success !== 1 && root?.success !== true) || !Array.isArray(list)
      || typeof hits !== 'number' || !Number.isSafeInteger(hits) || hits < 0
      || data?.page_index !== page || data?.page_size !== size || list.length > size
      || (page === 1 && (hits === 0) !== (list.length === 0))) {
      throw new Error('东方财富公司公告返回错误或分页结构异常，无法判定公告数')
    }
    total = hits
    if (!list.length && scanned < total) throw new Error('东方财富公司公告提前返回空页，无法确认完整性')
    scanned += list.length
    for (const item of list) {
      const one = obj(item)
      const id = str(one?.art_code)
      const title = str(one?.title) || str(one?.title_ch)
      const rawDate = str(one?.notice_date)
      const noticeDate = /^\d{4}-\d{2}-\d{2}(?:$|[ T])/.test(rawDate) ? day(rawDate.slice(0, 10)) : ''
      const codes = (Array.isArray(one?.codes) ? one.codes : []).map(obj)
        .filter((entry): entry is Obj => !!entry && /^(?:\d{6}|[A-Z]\d{5})$/.test(str(entry.stock_code)))
      // A filtered result must declare the requested issuer; never backfill from query parameters.
      const issuer = code ? codes.find(entry => entry.stock_code === code) : codes[0]
      if (!/^AN\d{10,32}$/.test(id) || !title || !noticeDate || !issuer
        || (start && noticeDate < start) || (end && noticeDate > end)) {
        rejected++
        continue
      }
      if (seen.has(id)) { duplicates++; continue }
      seen.add(id)
      const stockCode = str(issuer.stock_code)
      const categories = (Array.isArray(one?.columns) ? one.columns : []).map(entry => str(obj(entry)?.column_name)).filter(Boolean)
      rows.push({
        stock_code: stockCode, stock_name: str(issuer.short_name) || null, title, art_code: id,
        notice_date: noticeDate, display_time: displayTime(one?.display_time),
        categories: categories.length ? [...new Set(categories)].join('、') : null,
        stock_codes: [...new Set(codes.map(entry => str(entry.stock_code)))].join(','),
        url: /^\d{6}$/.test(stockCode) ? EM_MARKET_DETAIL_PAGES.announcement(stockCode, id)
          : `https://np-info.eastmoney.com/wap/notice/?infocode=${id}`,
      })
    }
    if (rows.length >= limit || scanned >= total || !list.length) break
  }
  if (scanned > 0 && rows.length === 0) throw new Error('东方财富返回了公告记录，但均未通过证券代码、公告日期或标识核验；不等同于零条公告')
  if (rejected) warnings.push(`跳过 ${rejected} 条身份、日期或标识核验未通过的公告`)
  if (duplicates) warnings.push(`已合并 ${duplicates} 条重复公告标识`)
  if (scanned < total || rows.length > limit) warnings.push(`结果受条数或分页上限限制（上游报告 ${total} 条，读取 ${scanned} 条记录），不代表完整公告库`)
  if (!scanned) warnings.push('东财公告索引明确返回零条；未查询交易所全量公告')
  rows.sort((a, b) => String(b.notice_date).localeCompare(String(a.notice_date)))
  return { rows: rows.slice(0, limit), as_of: rows[0]?.notice_date as string | undefined ?? null,
    source: CN_NOTICES_SOURCE, source_url: pageUrl(1, size, code, start, end), warnings }
}
