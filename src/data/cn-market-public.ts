import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { DEFAULT_UA, httpGetJson } from './http.js'

type Row = Record<string, string | number | null | boolean>
type JsonMap = Record<string, unknown>
export interface CnMarketPublicResult {
  rows: Row[]
  as_of: string | null
  source: string
  source_url: string
  warnings: string[]
  /** Exact where the upstream publishes a count or supplies a complete snapshot. */
  row_count?: number
  truncated?: boolean
}

const SH_PAGE = 'https://www.sse.com.cn/market/stockdata/overview/day/'
const SH_API = 'https://query.sse.com.cn/commonQuery.do'
const SZ_API = 'https://www.szse.cn/api/report/ShowReport/data'
const SZ_REF = 'https://www.szse.cn/'
const CSI_FILES = 'https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/cons/'
const CNI = 'https://www.cnindex.com.cn'
const LG = 'https://legulegu.com'
const SINA = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.'
const SINA_PAGE = 'https://vip.stock.finance.sina.com.cn/mkt/'
const UA = DEFAULT_UA
const DAY = 86_400_000

function object(value: unknown): JsonMap {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonMap : {}
}
function text(value: unknown): string { return typeof value === 'string' ? value.trim() : '' }
function num(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const s = value.trim()
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(s)) return null
  const n = Number(s.replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}
function iso(value: unknown): string | null {
  const s = text(value).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null
  const t = Date.parse(s)
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s ? s : null
}
function addDays(day: string, delta: number): string { return new Date(Date.parse(day) + delta * DAY).toISOString().slice(0, 10) }
function halfWeek(day: string): boolean { const d = new Date(day).getUTCDay(); return d === 0 || d === 6 }
function paramsDate(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined
  const date = iso(value)
  if (!date) throw new Error(`${label} 必须为有效的 YYYY-MM-DD 或 YYYYMMDD`)
  return date
}
function count(value: unknown): number | null {
  const n = num(value)
  return n !== null && Number.isSafeInteger(n) && n >= 0 ? n : null
}
function query(base: string, params: Record<string, string | number>): string {
  const u = new URL(base)
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v))
  return u.href
}
function get(base: string, params: Record<string, string | number>, referer: string, signal: AbortSignal, headers?: Record<string, string>): Promise<unknown> {
  return httpGetJson(base, params, { timeoutMs: 10_000, referer, signal, headers })
}

const scope = '沪深两市全部A股板块（沪主板A+科创板；深主板A+创业板A）；不含B股、基金、债券、回购、期权及北交所'
const shParams = (date: string) => ({ sqlId: 'COMMON_SSE_SJ_GPSJ_CJGK_MRGK_C', type: 'inParams', PRODUCT_CODE: '01,03', SEARCH_DATE: date })
const szParams = (date: string) => ({ SHOWTYPE: 'JSON', CATALOGID: '1803_sczm', TABKEY: 'tab1', txtQueryDate: date })
function exactSourceAmount(rows: JsonMap[], key: string, wanted: string, amount: string, exchange: string): number {
  const matches = rows.filter(r => text(r[key]).replace(/(?:&nbsp;|\s)/gi, '') === wanted)
  const n = matches.length === 1 ? num(matches[0]?.[amount]) : null
  if (n === null || n < 0) throw new Error(`${exchange} ${wanted} 成交金额缺失、重复或无效；拒绝以零填补`)
  return n
}
function shTurn(payload: unknown, date: string): number | null {
  const x = object(payload)
  if (!Array.isArray(x.result) || (Array.isArray(x.actionErrors) && x.actionErrors.length)) throw new Error('上交所每日股票情况响应格式异常')
  const rows = x.result.map(object)
  if (!rows.length) return null
  if (rows.some(r => iso(r.TRADE_DATE) !== date)) throw new Error(`上交所成交额不属于请求交易日 ${date}`)
  const sum = exactSourceAmount(rows, 'PRODUCT_CODE', '01', 'TRADE_AMT', '沪市主板A股') + exactSourceAmount(rows, 'PRODUCT_CODE', '03', 'TRADE_AMT', '科创板')
  if (sum <= 0) throw new Error('上交所 A 股合计成交金额非正数，不能确认完整交易日')
  return Math.round(sum * 100) / 100
}
function szTurn(payload: unknown, date: string): number | null {
  if (!Array.isArray(payload)) throw new Error('深交所证券类别统计响应格式异常')
  const tabs = payload.map(object).filter(x => object(x.metadata).catalogid === '1803_sczm' && object(x.metadata).tabkey === 'tab1')
  const tab = tabs[0]
  if (tabs.length !== 1 || !tab || tab.error || !Array.isArray(tab.data)) throw new Error('深交所证券类别统计缺少有效 tab1')
  const rows = tab.data.map(object)
  if (!rows.length) return null
  if (iso(object(tab.metadata).subname) !== date || !text(object(object(tab.metadata).cols).cjje).includes('亿元')) throw new Error(`深交所成交额日期不属于 ${date} 或单位未经核实`)
  const sum = exactSourceAmount(rows, 'lbmc', '主板A股', 'cjje', '深交所') + exactSourceAmount(rows, 'lbmc', '创业板A股', 'cjje', '深交所')
  if (sum <= 0) throw new Error('深交所 A 股合计成交金额非正数，不能确认完整交易日')
  return Math.round(sum * 100) / 100
}
async function oneTurn(day: string, signal: AbortSignal): Promise<Row | null> {
  const sp = shParams(day), zp = szParams(day)
  const [left, right] = await Promise.all([get(SH_API, sp, SH_PAGE, signal), get(SZ_API, zp, SZ_REF, signal)])
  const sh = shTurn(left, day), sz = szTurn(right, day)
  if (sh === null && sz === null) return null
  if (sh === null || sz === null) throw new Error(`${day} 仅一所交易所发布完整成交额；不能合计或用旧值替代`)
  return { 日期: day, 沪市A股成交额: sh, 深市A股成交额: sz, 沪深A股成交额: Math.round((sh + sz) * 100) / 100, 单位: '亿元', 统计范围: scope, 完整交易日: true, 上交所来源: query(SH_API, sp), 深交所来源: query(SZ_API, zp) }
}
async function turnover(params: Record<string, string>, limit: number, today: string, signal: AbortSignal): Promise<CnMarketPublicResult> {
  const explicit = paramsDate(params.date, 'date')
  if (explicit && explicit >= today) throw new Error('仅支持北京时间今天之前的完整交易日；不接受当日盘中或收盘估算')
  const want = explicit ? 1 : Math.min(limit, 20)
  const candidates = explicit ? [explicit] : Array.from({ length: want * 2 + 14 }, (_, i) => addDays(today, -i - 1)).filter(d => !halfWeek(d))
  const rows: Row[] = []
  const warnings = [`只提供北京时间今天之前的完整交易日；${scope}。未作盘中和全天比较。`]
  for (let i = 0; i < candidates.length && rows.length < want; i += 3) {
    const results = await Promise.allSettled(candidates.slice(i, i + Math.min(3, want - rows.length)).map(d => oneTurn(d, signal)))
    // Consume in date order and never skip a one-sided/malformed data day to present an older row as latest.
    for (const r of results) {
      if (r.status === 'rejected') throw r.reason
      if (r.value) rows.push(r.value)
    }
    // Avoid jumping over dates if fewer than three were requested.
    i -= 3 - results.length
  }
  if (!rows.length) throw new Error(explicit ? `${explicit} 未取得沪深两市同日完整 A 股成交额（可能非交易日或源尚无数据）` : '在有限回溯窗口内未取得沪深两市同日完整 A 股成交额')
  if (!explicit && rows.length < want) warnings.push(`回溯窗口内仅有 ${rows.length} 个两所均有数据的交易日；未补齐。`)
  if (!explicit && limit > want) warnings.push('单次最多返回 20 个完整交易日。')
  const asOf = rows[0]?.日期 as string
  return { rows: rows.reverse(), as_of: asOf, source: '上海证券交易所每日股票情况 + 深圳证券交易所证券类别统计', source_url: SH_PAGE, warnings, truncated: !explicit && (limit > want || rows.length < want) }
}

// Documented distinct index identities. Never route an ETF to its benchmark automatically.
const lgCodes = new Set(['000016.SH', '000300.SH', '000009.SH', '399673.SZ', '000905.SH', '000010.SH', '399324.SZ', '399330.SZ', '000852.SH', '000015.SH', '000903.SH', '000906.SH'])
const cniNames: Record<string, string> = { '399001': '深证成指', '399006': '创业板指' }
function indexIdentity(params: Record<string, string>): { code: string; market: 'SH' | 'SZ' } {
  const raw = (params.symbol ?? '000300').trim().toUpperCase()
  const m = /^(?:(SH|SZ))?([0-9A-Z]\d{5})(?:\.(SH|SZ))?$/.exec(raw)
  if (!m?.[2] || (m[1] && m[3])) throw new Error('symbol 必须为准确指数代码，如 000300、sh000300 或 399001.SZ')
  const code = m[2], market = code.startsWith('399') ? 'SZ' : 'SH'
  const tagged = m[1] ?? m[3]
  if (tagged && tagged !== market) throw new Error('symbol 的交易所标签与支持的指数身份不匹配')
  return { code, market }
}
async function valuation(params: Record<string, string>, limit: number, today: string, signal: AbortSignal): Promise<CnMarketPublicResult> {
  const { code, market } = indexIdentity(params)
  const indexCode = `${code}.${market}`
  const start = paramsDate(params.start_date, 'start_date')
  const end = paramsDate(params.end_date, 'end_date')
  if (start && end && start > end) throw new Error('start_date 晚于 end_date')
  if (start && start > today || end && end > today) throw new Error('估值日期不能晚于北京时间今天')
  if (!lgCodes.has(indexCode)) throw new Error(`乐咕乐股未核实支持 ${indexCode} 的指数 PE/PB；不替换为ETF、个股或相似指数`)
  const landing = `${LG}/stockdata/hs300-ttm-lyr`
  // Anonymous chart flow: the site supplies a CSRF token and its public chart script uses a date hash.
  const response = await fetch(landing, { redirect: 'error', headers: { 'User-Agent': UA }, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) })
  if (!response.ok) { await response.body?.cancel(); throw new Error(`乐咕乐股估值页 HTTP ${response.status}`) }
  const html = await response.text()
  const csrf = /<meta\s+name="_csrf"\s+content="([0-9a-f-]+)"/i.exec(html)?.[1]
  const cookie = response.headers.getSetCookie().map(s => s.split(';', 1)[0]).filter(Boolean).join('; ')
  if (!csrf || !cookie) throw new Error('乐咕乐股公开图表会话契约未匹配；不报告估值')
  const p = { indexCode, token: createHash('md5').update(today).digest('hex') }
  const headers = { Cookie: cookie, 'X-CSRF-TOKEN': csrf, 'X-Requested-With': 'XMLHttpRequest' }
  const [pe, pb] = await Promise.all(['pe', 'pb'].map(k => get(`${LG}/api/stockdata/index-basic-${k}`, p, landing, signal, headers)))
  function points(payload: unknown, fields: string[]): Map<string, JsonMap> {
    const x = object(payload)
    if (!Array.isArray(x.data) || !x.data.length) throw new Error(`乐咕乐股未返回 ${indexCode} 的有效指数估值序列`)
    const m = new Map<string, JsonMap>()
    for (const raw of x.data) {
      const v = object(raw), d = iso(v.date)
      if (!d || d > today || m.has(d) || fields.some(key => !(key in v)) || (v.indexCode != null && v.indexCode !== indexCode)) throw new Error('乐咕乐股指数估值响应日期、标的或字段契约异常')
      m.set(d, v)
    }
    return m
  }
  const a = points(pe, ['addTtmPe', 'addLyrPe', 'close']), b = points(pb, ['addPb', 'close'])
  const warnings = ['乐咕乐股为公开第三方指数估值：整体法滚动/静态市盈率与整体法市净率（倍），口径可与其他来源不同；不是个股或ETF估值。按源公开观察日期返回，不保证逐交易日覆盖。']
  const data: Row[] = []
  let unmatched = 0
  for (const d of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    if (start && d < start || end && d > end) continue
    const v = a.get(d), w = b.get(d)
    if (!v || !w) { unmatched++; continue }
    const close = num(v.close)
    if (close === null || close <= 0 || close !== num(w.close)) throw new Error(`${indexCode} ${d} 两条估值序列的指数收盘值不一致`)
    const peTtm = num(v.addTtmPe), pbValue = num(w.addPb)
    if (peTtm === null && pbValue === null) { unmatched++; continue }
    data.push({ 日期: d, 指数代码: indexCode, 市盈率TTM: peTtm, 静态市盈率: num(v.addLyrPe), 市净率: pbValue, 指数收盘点位: close })
  }
  if (unmatched) warnings.push(`${unmatched} 个日期缺同日可核验的 PE/PB 记录，已排除；单字段空值保持 null。`)
  if (!data.length) throw new Error(`请求范围内没有 ${indexCode} 的同日指数估值数据`)
  if (data.length > limit) warnings.push(`源窗口内有 ${data.length} 个观察日期，仅返回最近 ${limit} 个。`)
  return { rows: data.slice(-limit), as_of: data.at(-1)?.日期 as string, source: '乐咕乐股公开指数估值', source_url: query(`${LG}/stockdata/index-basic`, { indexCode }), warnings, row_count: data.length, truncated: data.length > limit }
}

// Only decoding the official BIFF .xls file uses Python/xlrd, not an AKShare or market-data bridge.
const decodeSheet = `import json, sys\ntry:\n import xlrd\nexcept ImportError:\n sys.exit('中证指数 .xls 解码需要 Python xlrd')\ns=xlrd.open_workbook(file_contents=sys.stdin.buffer.read(), logfile=sys.stderr).sheet_by_index(0)\nif s.nrows>15000 or s.ncols>30: sys.exit('中证成分表尺寸超过边界')\nprint(json.dumps([s.row_values(r) for r in range(s.nrows)], ensure_ascii=False, allow_nan=False))`
function readBiff(buffer: Buffer, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const py = process.env.DSH_PYTHON_BIN || process.env.PYTHON || 'python'
    const p = execFile(py, ['-c', decodeSheet], { timeout: 8_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }, windowsHide: true, signal }, (error, out, stderr) => {
      if (error) { reject(new Error(`中证指数成分表解码失败：${stderr.trim().slice(0, 240) || error.message}`)); return }
      try { resolve(JSON.parse(out)) } catch { reject(new Error('中证指数成分表解码输出异常')) }
    })
    p.stdin?.on('error', () => { /* Process failure is reported by execFile's callback. */ })
    p.stdin?.end(buffer)
  })
}
async function downloadSheet(url: string, signal: AbortSignal): Promise<Buffer> {
  const r = await fetch(url, { redirect: 'error', headers: { 'User-Agent': UA, Referer: 'https://www.csindex.com.cn/' }, signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]) })
  const max = 5 * 1024 * 1024
  if (!r.ok || !r.body || Number(r.headers.get('content-length')) > max) { await r.body?.cancel(); throw new Error(`中证指数官方成分文件不可用（HTTP ${r.status} 或大小异常）`) }
  const reader = r.body.getReader()
  const chunks: Buffer[] = []
  let len = 0
  for (;;) {
    const b = await reader.read()
    if (b.done) break
    len += b.value.byteLength
    if (len > max) { await reader.cancel(); throw new Error('中证指数成分文件超出大小上限') }
    chunks.push(Buffer.from(b.value))
  }
  const all = Buffer.concat(chunks, len)
  if (all.subarray(0, 8).toString('hex') !== 'd0cf11e0a1b11ae1') throw new Error('中证指数成分文件不是预期的 BIFF .xls')
  return all
}
function sheetCode(value: unknown): string {
  return Number.isInteger(value) && Number(value) >= 0 && Number(value) < 1e6 ? String(value).padStart(6, '0') : text(value)
}
async function csiComponents(code: string, limit: number, today: string, signal: AbortSignal): Promise<CnMarketPublicResult> {
  const endpoint = `${CSI_FILES}${code}cons.xls`
  const site = 'https://www.csindex.com.cn'
  const identity = object(await get(`${site}/csindex-home/indexInfo/index-basic-info/${code}`, {}, site, signal))
  const detail = object(identity.data)
  if (identity.code !== '200' || detail.indexCode !== code || detail.indexType !== 'stock') throw new Error(`中证指数官网未验证 ${code} 为支持的股票指数；不替换标的`)
  const decoded = await readBiff(await downloadSheet(endpoint, signal), signal)
  if (!Array.isArray(decoded) || !Array.isArray(decoded[0])) throw new Error('中证指数成分文件缺少预期表格')
  const header = decoded[0].map(text)
  const hasColumns = ['日期', '指数代码', '指数名称', '指数英文名称', '成份券代码', '成份券名称', '成份券英文名称', '交易所'].every((p, i) => header[i]?.startsWith(p))
  if (!hasColumns) throw new Error('中证指数官方成分表表头契约变化')
  let asOf: string | null = null
  const data: Row[] = [], seen = new Set<string>()
  for (const raw of decoded.slice(1)) {
    if (!Array.isArray(raw)) throw new Error('成分表行格式异常')
    if (raw.every(v => v === '')) continue
    const d = iso(String(raw[0])), security = sheetCode(raw[4]), exchange = text(raw[7]), name = text(raw[5])
    if (!d || d > today || (asOf && asOf !== d) || sheetCode(raw[1]) !== code || !/^[0-9A-Z]{5,12}$/.test(security) || !exchange || !name || seen.has(`${exchange}:${security}`)) throw new Error('中证指数成分明细的标的、日期或唯一性无法核实')
    seen.add(`${exchange}:${security}`)
    asOf = d
    data.push({ 日期: d, 指数代码: code, 指数名称: text(raw[2]) || text(detail.indexShortNameCn), 成分代码: security, 成分名称: name, 交易所: exchange, 权重: null })
  }
  if (!data.length || !asOf) throw new Error(`中证指数 ${code} 无有效成分明细`)
  const warnings = ['日期取中证指数官方成分表的统计日；成分文件未附同日权重，不借用不同日期的权重表。']
  return componentResult(data, data.length, limit, asOf, '中证指数有限公司官方成份券列表', endpoint, warnings)
}
function componentResult(data: Row[], total: number, limit: number, asOf: string, source: string, sourceUrl: string, warnings: string[]): CnMarketPublicResult {
  const rows = data.slice(0, limit)
  const truncated = rows.length < total
  warnings.push(truncated ? `来源快照 ${total} 只成分；仅返回 ${rows.length} 只，非完整覆盖。` : `返回来源快照全部 ${total} 只成分。`)
  for (const r of rows) { r.来源成分数 = total; r.返回成分数 = rows.length; r.是否截断 = truncated }
  return { rows, row_count: total, truncated, as_of: asOf, source, source_url: sourceUrl, warnings }
}
async function cniComponents(code: string, limit: number, today: string, signal: AbortSignal): Promise<CnMarketPublicResult> {
  const endpoint = `${CNI}/sample-detail/detail`
  const p = { indexcode: code, dateStr: '', pageNum: 1, rows: Math.min(limit, 500) }
  const got = object(await get(endpoint, p, CNI, signal)), data = object(got.data)
  const total = count(got.total)
  if (got.code !== 200 || total === null || total === 0 || !Array.isArray(data.rows) || data.rows.length !== Math.min(p.rows, total)) throw new Error(`国证指数 ${code} 成分快照或来源总数无法核验`)
  let dt: string | null = null
  const seen = new Set<string>()
  const rows: Row[] = []
  for (const raw of data.rows) {
    const v = object(raw), d = iso(v.dateStr), s = text(v.seccode), name = text(v.secname)
    if (!d || d > today || (dt && dt !== d) || !/^\d{6}$/.test(s) || !name || seen.has(s) || (v.indexcode != null && v.indexcode !== code)) throw new Error('国证指数成分日期、指数身份或证券代码无法核实')
    seen.add(s)
    dt = d
    const w = num(v.weight)
    if (w !== null && (w < 0 || w > 100)) throw new Error('国证指数成分权重超出 0–100%')
    rows.push({ 日期: d, 指数代码: code, 指数名称: cniNames[code] ?? null, 成分代码: s, 成分名称: name, 成分行业: text(v.trade) || null, 权重: w })
  }
  if (!dt) throw new Error('国证指数缺少来源快照日期')
  return componentResult(rows, total, limit, dt, '国证指数（深圳证券信息有限公司）官方样本股', query(endpoint, p), ['日期为国证指数样本股明细日期；来源权重为百分数，未披露权重保留 null，不对已知权重重新归一化。'])
}
async function components(params: Record<string, string>, limit: number, today: string, signal: AbortSignal): Promise<CnMarketPublicResult> {
  const { code, market } = indexIdentity(params)
  if (params.date !== undefined || params.start_date !== undefined || params.end_date !== undefined) throw new Error('指数成分接口仅提供来源最新快照，不支持按日期请求或回填历史')
  if (market === 'SZ') {
    if (!Object.hasOwn(cniNames, code)) throw new Error(`未核验国证指数 ${code} 的成分快照接口；支持 399001、399006`)
    return cniComponents(code, limit, today, signal)
  }
  return csiComponents(code, limit, today, signal)
}

const segmentSets = {
  CN_INDUSTRY_ELECTRONICS: [ ['sw2_270100', '半导体'], ['sw2_270200', '元件'], ['sw2_270300', '光学光电子'], ['sw2_270400', '其他电子Ⅱ'], ['sw2_270500', '消费电子'], ['sw2_270600', '电子化学品Ⅱ'] ],
  CN_INDUSTRY_AUTO: [ ['sw2_280500', '乘用车'], ['sw2_280600', '商用车'], ['sw2_280200', '汽车零部件'], ['sw2_280300', '汽车服务'], ['sw2_280400', '摩托车及其他'] ],
  CN_INDUSTRY_SOFTWARE: [ ['sw3_710401', '垂直应用软件'], ['sw3_710402', '横向通用软件'] ],
} as const
async function industry(dataset: keyof typeof segmentSets, params: Record<string, string>, limit: number, signal: AbortSignal): Promise<CnMarketPublicResult> {
  const supported = segmentSets[dataset]
  const segment = params.segment?.trim()
  const target = segment ? supported.filter(([key, label]) => segment === key || segment === label || segment === key.slice(4)) : [...supported]
  if (!target.length) throw new Error(`未核验行业细分 ${segment}；可选 ${supported.map(([k, v]) => `${v}(${k})`).join('、')}`)
  const source = '新浪财经行情中心（新浪供应的申万行业分类）'
  const available = await Promise.all(target.map(async ([node, name]) => {
    const size = count(await get(`${SINA}getHQNodeStockCount`, { node }, SINA_PAGE, signal))
    if (!size || size > 6000) throw new Error(`${name} 行业来源未给出可用成分总数`)
    return { node, name, size, n: 0, rows: [] as Row[] }
  }))
  const total = available.reduce((s, p) => s + p.size, 0)
  // Round-robin to cover segments instead of silently letting the first consume the limit.
  let remaining = Math.min(limit, total)
  while (remaining) for (const s of available) if (remaining && s.n < s.size) { s.n++; remaining-- }
  await Promise.all(available.map(async s => {
    const seen = new Set<string>()
    const numPage = Math.min(100, s.n)
    for (let page = 1; numPage && s.rows.length < s.n; page++) {
      const payload = await get(`${SINA}getHQNodeData`, { node: s.node, page, num: numPage, sort: 'symbol', asc: 1 }, SINA_PAGE, signal)
      if (!Array.isArray(payload) || payload.length !== Math.min(numPage, s.size - (page - 1) * numPage)) throw new Error(`${s.name} 成分页长度与来源计数不符；不能声明覆盖完整`)
      for (const raw of payload) {
        const v = object(raw), code = text(v.code), symbol = text(v.symbol), name = text(v.name)
        if (!/^\d{6}$/.test(code) || !/^(sh|sz|bj)\d{6}$/.test(symbol) || symbol.slice(2) !== code || !name || seen.has(symbol)) throw new Error(`${s.name} 成分身份缺失或分页重复`)
        seen.add(symbol)
        if (s.rows.length < s.n) s.rows.push({ 日期: null, 分类: s.node.startsWith('sw3_') ? '申万三级' : '申万二级', 细分板块: s.name, 板块代码: s.node, 成分代码: code, 交易所: symbol.slice(0, 2).toUpperCase(), 成分名称: name, 板块成分数: s.size, 板块返回数: s.n, 板块是否截断: s.n < s.size })
      }
    }
  }))
  const rows = available.flatMap(s => s.rows)
  const truncated = rows.length < total
  const warnings = ['申万行业分类仅是按证券业务归类的近似样本，不代表营业收入、利润、供应链或基金财务暴露；软件仅覆盖软件开发的两项三级分类，不含 IT 服务。来源不披露分类生效日期，as_of 为 null。覆盖以新浪所报各分类样本数为准，不等同全市场或申万官方完整库。', `各细分覆盖（返回/来源）：${available.map(s => `${s.name} ${s.n}/${s.size}`).join('，')}。${truncated ? '结果已按上限截断。' : ''}`]
  return { rows, row_count: total, truncated, as_of: null, source, source_url: `${SINA}getHQNodes`, warnings }
}

/** Direct public dataset readers; unsupported identities, invalid scope and bad upstream data throw. */
export async function fetchCnMarketPublic(dataset: string, params: Record<string, string>, limit: number, signal?: AbortSignal): Promise<CnMarketPublicResult> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5000) throw new Error('limit 必须为 1–5000 的整数')
  const bounded = AbortSignal.timeout(45_000)
  const cancel = signal ? AbortSignal.any([signal, bounded]) : bounded
  cancel.throwIfAborted()
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  switch (dataset) {
    case 'CN_MARKET_TURNOVER': return turnover(params, limit, today, cancel)
    case 'CN_A_SHARE_VALUATION': return valuation(params, limit, today, cancel)
    case 'CN_INDEX_COMPONENTS': return components(params, limit, today, cancel)
    case 'CN_INDUSTRY_ELECTRONICS': case 'CN_INDUSTRY_AUTO': case 'CN_INDUSTRY_SOFTWARE': return industry(dataset, params, limit, cancel)
    default: throw new Error(`未知的中国公开市场数据集：${dataset}`)
  }
}
