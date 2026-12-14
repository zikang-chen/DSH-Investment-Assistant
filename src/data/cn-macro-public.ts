/** Direct official releases/tables. No executable page content, private endpoints, or inferred figures. */
export const PBOC_MACRO_ARCHIVE = 'https://www.pbc.gov.cn/diaochatongjisi/116219/116319/index.html'
export const MOF_EXPENDITURE_ARCHIVE = 'https://gks.mof.gov.cn/tongjishuju/index.htm'
export const PBOC_TREASURY_ARCHIVE = 'https://www.pbc.gov.cn/jinrongshichangsi/147160/147173/index.html'

const PBOC = 'https://www.pbc.gov.cn'
const MOF = 'https://gks.mof.gov.cn'
const STATS_PATH = '/diaochatongjisi/116219/116319/'
const MARKET_PATH = '/jinrongshichangsi/147160/147173/'
const STATS_SECTION = /^\/diaochatongjisi\/116219\/116319\/[a-z0-9]+\/[a-z0-9]+\/index\.html$/i
const ATTACHMENT = /^\/diaochatongjisi\/attachDir\/\d{4}\/\d{2}\/\d{12,24}\.htm$/
const FISCAL_RELEASE = /^\/tongjishuju\/\d{6}\/t\d{8}_\d+\.htm$/
const MARKET_RELEASE = /^\/jinrongshichangsi\/147160\/147173\/[a-f\d]{7,32}\/index\.html$/i
const MARKET_PAGINATION = /^\/jinrongshichangsi\/147160\/147173\/\d+-\d+\.html$/
const MAX_BYTES = 1024 * 1024
const MAX_REQUESTS = 52
const MAX_YEARS = 6
const MAX_ARCHIVE_PAGES = 4
const DEFAULT_LIMIT = 24
const MAX_LIMIT = 120

type Row = Record<string, string | number | null | boolean>
type Result = { rows: Row[]; as_of: string | null; source: string; source_url: string; warnings: string[];
  period_field: string; unit: string; row_count: number; truncated: boolean; fetched_at: string }
type TableKind = 'flow' | 'stock' | 'government_total'
type Scope = 'national_gross' | 'government_total'
type Window = { start?: string; end?: string }
type Page = { html: string; url: string; fetchedAt: string; updatedAt: string | null }
type GetPage = (url: string) => Promise<Page>
type Candidate = { month: string; url: string }

function approved(u: URL): boolean {
  if (u.protocol !== 'https:' || u.username || u.password || u.port || u.search || u.hash) return false
  if (u.origin === PBOC) return u.pathname === `${STATS_PATH}index.html` || u.pathname === `${MARKET_PATH}index.html`
    || STATS_SECTION.test(u.pathname) || ATTACHMENT.test(u.pathname) || MARKET_RELEASE.test(u.pathname) || MARKET_PAGINATION.test(u.pathname)
  return u.origin === MOF && (FISCAL_RELEASE.test(u.pathname) || /^\/tongjishuju\/index(?:_[1-3])?\.htm$/.test(u.pathname))
}

function link(raw: string, base: string, origin: string, path: RegExp): string | null {
  try {
    const url = new URL(raw, base)
    return url.origin === origin && path.test(url.pathname) && approved(url) ? url.href : null
  } catch { return null }
}

function pageGetter(signal: AbortSignal): GetPage {
  let requests = 0
  return async (url) => {
    signal.throwIfAborted()
    if (++requests > MAX_REQUESTS) throw new Error('已达到中国宏观公开源单次请求上限')
    if (!approved(new URL(url))) throw new Error('拒绝非允许清单内的官方 HTTPS 链接')
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(7_000)])
    const response = await fetch(url, {
      signal: requestSignal,
      redirect: 'manual',
      headers: { accept: 'text/html,application/xhtml+xml' },
    })
    const length = Number(response.headers.get('content-length'))
    if (!response.ok || !/^\s*(?:text\/html|application\/xhtml\+xml)(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '') || length > MAX_BYTES || !response.body) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`官方页面响应不可用（HTTP ${response.status}、类型不符或超出体积限制）`)
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        requestSignal.throwIfAborted()
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > MAX_BYTES) {
          await reader.cancel().catch(() => undefined)
          throw new Error('官方页面超出体积限制')
        }
        chunks.push(value)
      }
    } finally { reader.releaseLock() }
    const bytes = Buffer.concat(chunks)
    const declared = `${response.headers.get('content-type')} ${bytes.subarray(0, 4096).toString('latin1')}`
    const enc = /charset\s*=\s*["']?\s*(?:gb2312|gbk|gb18030)\b/i.test(declared) ? 'gb18030' : 'utf8'
    const fetchedAt = new Date().toISOString()
    const t = Date.parse(response.headers.get('last-modified') ?? '')
    return { html: new TextDecoder(enc).decode(bytes), url, fetchedAt,
      updatedAt: Number.isFinite(t) && t <= Date.parse(fetchedAt) ? new Date(t).toISOString() : null }
  }
}

function entities(text: string): string {
  return text.replace(/&(?:#(x[\da-f]+|\d+)|([a-z]+));/gi, (ref, num: string | undefined, named: string | undefined) => {
    if (num) {
      const cp = num[0].toLowerCase() === 'x' ? parseInt(num.slice(1), 16) : Number(num)
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : ref
    }
    const chars: Record<string, string> = { nbsp: ' ', ensp: ' ', emsp: ' ', amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', minus: '−', ndash: '–', mdash: '—' }
    return chars[named?.toLowerCase() ?? ''] ?? ref
  })
}

function markup(html: string): string {
  return html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
}
function text(html: string): string {
  return entities(html.replace(/<br\b[^>]*>/gi, ' ').replace(/<[^>]*>/g, '')).normalize('NFKC').replace(/\s+/g, ' ').trim()
}
function compact(s: string): string { return s.replace(/\s/g, '') }
function attr(attrs: string, key: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'<>]+))`, 'i').exec(attrs)
  return m ? entities(m[1] ?? m[2] ?? m[3]) : undefined
}
function anchors(html: string) {
  return [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)].map(m => ({ attrs: m[1], href: attr(m[1], 'href'), title: text(attr(m[1], 'title') || m[2]), label: text(m[2]) }))
}
function meta(html: string, key: string): string | undefined {
  for (const [, attrs] of html.matchAll(/<meta\b([^>]*)>/gi)) {
    if (attr(attrs, 'name')?.toLowerCase() === key.toLowerCase()) return attr(attrs, 'content')
  }
}
function month(year: string, m: string | number): string | null {
  const n = Number(m)
  return /^\d{4}$/.test(year) && Number.isInteger(n) && n >= 1 && n <= 12 ? `${year}-${String(n).padStart(2, '0')}` : null
}
function tableMonth(value: string): string | null {
  const m = /^(\d{4})[./-](\d{1,2})$/.exec(value)
  return m ? month(m[1], m[2]) : null
}
function day(s?: string): string | null {
  const date = /^(\d{4}-\d{2}-\d{2})(?:[ T]|$)/.exec(s?.trim() ?? '')?.[1]
  if (!date) return null
  const t = Date.parse(`${date}T00:00:00Z`)
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === date ? date : null
}
function finite(s?: string): number | null {
  const v = (s ?? '').trim().replace(/−/g, '-')
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(v)) return null
  const n = Number(v.replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}
function rowMeta(period: string, basis: string, page: Page, publishedAt: string | null = null): Row {
  return { '月份': period, period_basis: basis, published_at: publishedAt,
    source_updated_at: page.updatedAt, fetched_at: page.fetchedAt, source_url: page.url }
}
function inWindow(period: string, window: Window): boolean {
  return (!window.start || period >= window.start) && (!window.end || period <= window.end)
}
function publication(page: Page, period: string): string | null {
  const date = day(meta(page.html, 'PubDate'))
  const fetchedDayCn = new Date(Date.parse(page.fetchedAt) + 8 * 3600_000).toISOString().slice(0, 10)
  return date && date.slice(0, 7) > period && date <= fetchedDayCn ? date : null
}

function officialTable(rows: string[][], kind: TableKind, page: Page, year: string): Row[] {
  if (kind === 'flow') {
    if (!rows.some(r => compact(r[0] ?? '') === '社会融资规模增量统计表') ||
        !rows.some(r => /^(?:单位:亿元(?:人民币)?|Unit:100millionYuan)$/i.test(compact(r[0] ?? '')))) throw new Error('未核验社融增量表标题或单位（亿元）')
    const header = rows.findIndex(r => r.some(c => c === 'AFRE(flow)' || c === '社会融资规模增量'))
    if (header < 0) throw new Error('未核验社融增量列')
    const cols = rows[header]
    const totalCol = cols.findIndex(c => /^(?:AFRE\(flow\)|社会融资规模增量)$/.test(c)) + 1
    // This Office export merges the month cell vertically; the header row starts in column B.
    if (totalCol !== 1) throw new Error('未核验社融增量表列结构')
    const components = [
      ['人民币贷款', /^人民币贷款$|^RMB loans$/i], ['外币贷款（折合人民币）', /^外币贷款|^Foreign currency-denominated loans/i],
      ['委托贷款', /^委托贷款$|^Entrusted loans$/i], ['信托贷款', /^信托贷款$|^Trust loans$/i],
      ['未贴现银行承兑汇票', /^未贴现银行承兑汇票$|^Undiscounted bankers/i], ['企业债券净融资', /^企业债券$|^Net financing of corporate bonds$/i],
      ['政府债券净融资', /^政府债券$|^Government\s+bonds$/i], ['非金融企业境内股票融资', /^非金融企业境内股票|^Equity financing/i],
      ['存款类金融机构资产支持证券', /^存款类金融机构资产支持证券$|^Asset-backed securities of depository/i],
      ['贷款核销', /^贷款核销$|^Loans written off$/i],
    ] as const
    return rows.slice(header + 1).flatMap(r => {
      const period = tableMonth(r[0]); const total = finite(r[totalCol])
      if (!period?.startsWith(`${year}-`) || total === null) return []
      return [{ ...rowMeta(period, 'monthly_flow', page), '社会融资规模增量': total,
        ...Object.fromEntries(components.map(([name, pattern]) => {
          const i = cols.findIndex(c => pattern.test(c))
          return [name, i < 0 ? null : finite(r[i + 1])]
        })) }]
    })
  }
  if (kind === 'stock') {
    if (!rows.some(r => compact(r[0] ?? '') === '社会融资规模存量统计表') ||
        !rows.some(r => /^(?:单位:万亿元(?:人民币)?|Unit:TrillionYuan)$/i.test(compact(r[0] ?? '')))) throw new Error('未核验社融存量表标题或单位（万亿元）')
    const dates = rows.find(r => (r[0] === '' && r.slice(1).some(c => tableMonth(c)?.startsWith(`${year}-`))))
    const total = rows.find(r => /^社会融资规模存量(?:\s*AFRE\(stock\))?$|^AFRE\(stock\)$/i.test(r[0] ?? ''))
    const fields = rows.find(r => r[1] === 'Stock' && r[2] === 'Growth Rate(%)') ?? rows.find(r => r[1] === '存量' && r[2] === '增速(%)')
    if (!dates || !total || !fields) throw new Error('未核验社融存量表列结构')
    const components = [
      ['人民币贷款存量', /^人民币贷款\b|^人民币贷款(?:\s|$)/], ['企业债券存量', /^企业债券(?:\s|$)/], ['政府债券存量', /^政府债券(?:\s|$)/],
    ] as const
    return dates.slice(1).flatMap((value, i) => {
      const period = tableMonth(value); const col = 2 * i + 1; const stock = finite(total[col])
      if (!period?.startsWith(`${year}-`) || stock === null || stock < 0) return []
      if (!/^(?:Stock|存量)$/.test(fields[col]) || !/^(?:Growth Rate\(%\)|增速\(%\))$/.test(fields[col + 1])) throw new Error('社融存量与增速列未对齐')
      return [{ ...rowMeta(period, 'month_end_stock', page), '社会融资规模存量': stock, '同比增速(%)': finite(total[col + 1]),
        ...Object.fromEntries(components.map(([name, pattern]) => [name, finite(rows.find(r => pattern.test(r[0] ?? ''))?.[col])])) }]
    })
  }
  if (!rows.some(r => compact(r[0] ?? '') === '国内各类债券统计表') ||
      !rows.some(r => /^(?:单位:亿元|Unit:100MillionYuan)$/i.test(compact(r[0] ?? '')))) throw new Error('未核验国内各类债券表标题或单位（亿元）')
  const category = rows.findIndex(r => r[0] === 'Government Securities' || (r[0] === '' && r[1] === '政府债券'))
  const issue = rows.findIndex((r, i) => i > category && (r[0] === 'Issue' || r[0] === '发行') && (r[1] === 'Outstanding' || r[1] === '余额'))
  if (category < 0 || issue < 0) throw new Error('未核验政府债券合计的发行、余额列')
  return rows.slice(issue + 1).flatMap(r => {
    const period = tableMonth(r[0]); const issued = finite(r[1]); const balance = finite(r[2])
    if (!period?.startsWith(`${year}-`) || issued === null || issued < 0) return []
    return [{ ...rowMeta(period, 'monthly_gross_issuance', page), scope: 'government_total',
      '政府债券合计发行额': issued, '政府债券合计月末余额': balance !== null && balance >= 0 ? balance : null }]
  })
}

function parseTable(page: Page, kind: TableKind, year: string): Row[] {
  const rows = [...markup(page.html).matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)]
    .map(m => [...m[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]\s*>/gi)].map(c => text(c[1])))
    .filter(r => r.some(Boolean))
  const parsed = officialTable(rows, kind, page, year)
  if (!parsed.length) throw new Error(`${year}年官方表没有可核验的已填报月度观察值`)
  const seen = new Set<string>()
  for (const row of parsed) {
    const period = String(row['月份'])
    if (seen.has(period)) throw new Error(`${year}年官方表存在重复月份，无法核验`)
    seen.add(period)
  }
  return parsed
}

async function statisticalTables(kind: TableKind, get: GetPage, window: Window, limit: number, warnings: string[], today: string): Promise<Row[]> {
  const root = await get(PBOC_MACRO_ARCHIVE)
  const links = anchors(markup(root.html))
  const sectors = links.flatMap(a => {
    const m = /^(\d{4})年统计数据$/.exec(a.label)
    if (!m || !a.href) return []
    try {
      const url = new URL(a.href, root.url)
      if (url.origin !== PBOC || !/^\/diaochatongjisi\/116219\/116319\/[a-z0-9]+\/index\.html$/i.test(url.pathname)) return []
      const prefix = url.pathname.slice(0, -'index.html'.length)
      const target = links.find(a => a.label === (kind === 'government_total' ? '金融市场统计' : '社会融资规模') && a.href?.startsWith(prefix))
      const chapter = target?.href && link(target.href, root.url, PBOC, STATS_SECTION)
      return chapter ? [{ year: m[1], chapter }] : []
    } catch { return [] }
  })
  if (!sectors.length) throw new Error('央行官方统计目录未找到对应年度子栏目')
  const years = [...new Map(sectors.map(s => [s.year, s])).values()].filter(({ year }) =>
    `${year}-01` <= (window.end ?? today) && `${year}-12` >= (window.start ?? '1900-01')).sort((a, b) => Number(b.year) - Number(a.year))
  const name = kind === 'flow' ? '社会融资规模增量统计表' : kind === 'stock' ? '社会融资规模存量统计表' : '国内各类债券统计表'
  const rows: Row[] = []
  const errors: string[] = []
  for (const { year, chapter } of years.slice(0, MAX_YEARS)) {
    try {
      const directory = await get(chapter)
      const exact = [...markup(directory.html).matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)]
        .filter(r => text(r[1]).startsWith(name))
      const attachments = [...new Set(exact.flatMap(r => anchors(r[1]).flatMap(a => {
        const target = a.href && link(a.href, chapter, PBOC, ATTACHMENT)
        return target ? [target] : []
      })))]
      if (attachments.length !== 1) throw new Error(`未唯一定位「${name}」正式 HTML 表`)
      const parsed = parseTable(await get(attachments[0]), kind, year)
      rows.push(...parsed.filter(r => inWindow(String(r['月份']), window) && String(r['月份']) <= today))
      if (rows.length > limit) break
    } catch (err) { errors.push(`${year}年：${err instanceof Error ? err.message : String(err)}`) }
  }
  if (errors.length && !rows.length) throw new Error(`央行统计表无可核验结果；${errors[0]}`)
  if (errors.length) warnings.push(`部分央行统计表缺口：${errors.join('；')}`)
  if (years.length > MAX_YEARS && rows.length <= limit) warnings.push(`单次最多抓取 ${MAX_YEARS} 个央行统计年度，可用月份窗口缩小历史区间。`)
  return rows
}

function fiscalMonth(title: string): string | null {
  const m = /^(\d{4})年(.*?)财政收支情况$/.exec(compact(title))
  if (!m) return null
  const period = m[2]
  const known: Record<string, number> = { '': 12, 全年: 12, 一季度: 3, 第一季度: 3, 上半年: 6, 前三季度: 9 }
  const numeric = /^(?:1[-—–－至到])?(\d{1,2})月$/.exec(period)
  return month(m[1], known[period] ?? numeric?.[1] ?? 0)
}

function fiscalRelease(page: Page, expected: string): Row | null {
  const end = fiscalMonth(meta(page.html, 'ArticleTitle') ?? '')
  if (end !== expected) return null
  const [y, mm] = end.split('-'); const m = Number(mm)
  const number = '(\\d+(?:,\\d{3})*(?:\\.\\d+)?)'
  const total = new RegExp(`^([^，,。;；]*?)[，,]全国一般公共预算支出(?:为)?${number}亿元(.*)$`)
  for (const [, fragment] of markup(page.html).matchAll(/<p\b[^>]*>([\s\S]*?)<\/p\s*>/gi)) {
    const amount = total.exec(compact(text(fragment)))
    if (!amount) continue
    const prefix = amount[1].replace(new RegExp(`^${y}年(?=.)`), '')
    const range = new RegExp(`^1[-—–至到]${m}月$`).test(prefix)
      || (m === 3 && /^(?:第?一季度|前3个月)$/.test(prefix)) || (m === 6 && prefix === '上半年')
      || (m === 9 && prefix === '前三季度') || (m === 12 && (prefix === `${y}年` || prefix === '全年'))
      || (m === 1 && prefix === '1月')
    const value = finite(amount[2])
    if (!range || value === null) continue
    const tail = amount[3].split(/[。；;]/, 1)[0]
    const change = /(?:同比|比上年(?:同期)?)(?:增长|上升|增加|下降|降低|减少|下滑)([+-]?[\d.]+)%/.exec(tail)
    const parsed = finite(change?.[1]);
    const yoy = parsed !== null && change && /下降|降低|减少|下滑/.test(change[0]) ? -Math.abs(parsed) : parsed
    return { ...rowMeta(end, 'year_to_date', page, publication(page, end)), period_start: `${y}-01`,
      '全国一般公共预算支出': value, '同比增速(%)': yoy ?? (/(?:同比|比上年(?:同期)?)持平/.test(tail) ? 0 : null) }
  }
  return null
}

function marketMonth(title: string): string | null {
  const m = /^(\d{4})年(\d{1,2})月份?金融市场运行情况$/.exec(compact(title))
  return m ? month(m[1], m[2]) : null
}
function nationalIssuance(page: Page, expected: string): Row | null {
  const end = marketMonth(meta(page.html, 'ArticleTitle') ?? '')
  if (end !== expected) return null
  const m = Number(end.slice(5))
  const contents = markup(page.html).match(/<div\b[^>]*\bid\s*=\s*["']zoom["'][^>]*>([\s\S]*)/i)?.[1]
  if (!contents) return null
  const paragraphs = [...contents.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p\s*>/gi)].map(x => compact(text(x[1])))
  const section = paragraphs.findIndex(p => /^(?:一[、.]?)?债券市场发行情况$/.test(p))
  if (section < 0) return null // New report layout may contain aggregate net financing, never substitute it.
  const firstBody = paragraphs.slice(section + 1).find(Boolean) ?? ''
  const startsInMonth = new RegExp(`^(?:${end.slice(0, 4)}年)?${m}月份?[,，]`).test(firstBody)
  if (!startsInMonth) return null
  const amt = '(\\d+(?:,\\d{3})*(?:\\.\\d+)?)'
  const issued = finite(firstBody.match(new RegExp(`(?:^|[。；;，,])国债发行${amt}亿元`))?.[1])
  if (issued === null) return null
  return { ...rowMeta(end, 'monthly_gross_issuance', page, publication(page, end)), scope: 'national_gross', '国债发行额': issued }
}

async function reportSeries(kind: 'fiscal' | 'national_gross', get: GetPage, window: Window, limit: number, warnings: string[], today: string): Promise<Row[]> {
  const fiscal = kind === 'fiscal'
  const id = fiscal ? fiscalMonth : marketMonth
  const parse = fiscal ? fiscalRelease : nationalIssuance
  let url: string | null = fiscal ? MOF_EXPENDITURE_ARCHIVE : PBOC_TREASURY_ARCHIVE
  const accepted = new Set<string>()
  const visited = new Set<string>()
  const rows: Row[] = []
  const errors: string[] = []
  const unmatched: string[] = []
  let recognized = false
  for (let pageNo = 0; url && pageNo < MAX_ARCHIVE_PAGES; pageNo++) {
    if (visited.has(url)) break
    visited.add(url)
    let page: Page
    try { page = await get(url) } catch (err) {
      errors.push(`目录第${pageNo + 1}页：${err instanceof Error ? err.message : String(err)}`)
      break
    }
    const links = anchors(markup(page.html))
    const candidates = [...new Map(links.flatMap(a => {
      const period = id(a.title)
      const target = a.href && link(a.href, page.url, fiscal ? MOF : PBOC, fiscal ? FISCAL_RELEASE : MARKET_RELEASE)
      if (!period || !target) return []
      recognized = true
      return inWindow(period, window) && period <= today && !accepted.has(period) ? [[target, { month: period, url: target }] as const] : []
    })).values()].sort((a, b) => b.month.localeCompare(a.month))
    for (let i = 0; i < candidates.length && rows.length <= limit; i += 3) {
      const batch: Candidate[] = candidates.slice(i, i + 3)
      const results = await Promise.all(batch.map(async candidate => {
        try { return { candidate, row: parse(await get(candidate.url), candidate.month) } }
        catch (err) { return { candidate, row: null, error: err instanceof Error ? err.message : String(err) } }
      }))
      for (const { candidate, row, error } of results) {
        if (error) errors.push(`${candidate.month}：${error}`)
        else if (!row) unmatched.push(candidate.month)
        else if (!accepted.has(candidate.month)) { rows.push(row); accepted.add(candidate.month) }
      }
      if (errors.length > 9 && rows.length === 0) break
    }
    if (rows.length > limit || (errors.length > 9 && rows.length === 0)) break
    const next = links.find(a => a.label === '下一页')
    const raw = next?.href ?? (next ? attr(next.attrs, 'tagname') : undefined)
    url = fiscal ? (pageNo + 1 < MAX_ARCHIVE_PAGES ? `${MOF}/tongjishuju/index_${pageNo + 1}.htm` : null)
      : (raw ? link(raw, page.url, PBOC, MARKET_PAGINATION) : null)
  }
  if (!recognized || (!rows.length && errors.length)) throw new Error(`官方报告无可核验结果${errors[0] ? `；${errors[0]}` : ''}`)
  if (errors.length) warnings.push(`部分官方页面请求未成功（${errors.length} 处）：${errors[0]}`)
  if (unmatched.length) warnings.push(fiscal
    ? `以下报告未能核验全国一般公共预算累计支出：${[...new Set(unmatched)].slice(0, 12).join('、')}。`
    : `以下月份的央行报告未提供可核验的单列国债发行额：${[...new Set(unmatched)].slice(0, 12).join('、')}。未替换为政府债券合计或净融资。`)
  if (visited.size === MAX_ARCHIVE_PAGES && rows.length <= limit) warnings.push(`官方报告只扫描最近 ${MAX_ARCHIVE_PAGES} 个目录页，不保证更早月份覆盖。`)
  return rows
}

/** Latest covered observation is `as_of`; blank months and absent reports are not imputed. */
export async function fetchCnMacroPublic(dataset: string, params: Record<string, string>, limit: number, signal?: AbortSignal): Promise<Result> {
  const isBond = dataset === 'CN_GOVERNMENT_BONDS'
  const isFiscal = dataset === 'CN_FISCAL_EXPENDITURE'
  const isFlow = dataset === 'CN_CREDIT_TSFIN_FLOW'
  const isStock = dataset === 'CN_CREDIT_TSFIN_STOCK'
  if (!isBond && !isFiscal && !isFlow && !isStock) throw new Error(`未知的中国官方宏观数据集：${dataset}`)
  const keys = Object.keys(params)
  if (keys.some(k => k !== 'start_month' && k !== 'end_month' && !(isBond && k === 'scope'))) throw new Error('中国官方宏观数据集请求含不支持的参数')
  const scope = (params.scope ?? 'national_gross') as Scope
  if (isBond && scope !== 'national_gross' && scope !== 'government_total') throw new Error('scope 必须是 national_gross 或 government_total')
  const start = params.start_month; const end = params.end_month
  for (const s of [start, end]) {
    if (s !== undefined && !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(s)) throw new Error('start_month/end_month 必须是 YYYY-MM')
  }
  if (start && end && start > end) throw new Error('start_month 晚于 end_month')
  const warnings: string[] = []
  const count = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, MAX_LIMIT) : DEFAULT_LIMIT
  if (limit > MAX_LIMIT) warnings.push(`返回行数上限为 ${MAX_LIMIT}。`)
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 7)
  // Do not accept a future period even if a template is pre-filled upstream.
  const window = { start, end: end && end < today ? end : today }
  const elapsed = AbortSignal.timeout(30_000)
  const combined = signal ? AbortSignal.any([elapsed, signal]) : elapsed
  const get = pageGetter(combined)
  const isTotal = isBond && scope === 'government_total'
  const source = isFiscal ? '财政部国库司—财政收支情况' : isFlow ? '中国人民银行调查统计司—社会融资规模增量统计表'
    : isStock ? '中国人民银行调查统计司—社会融资规模存量统计表' : isTotal ? '中国人民银行调查统计司—国内各类债券统计表（政府债券合计）'
      : '中国人民银行金融市场司—金融市场运行情况（单列国债）'
  const archive = isFiscal ? MOF_EXPENDITURE_ARCHIVE : isBond && !isTotal ? PBOC_TREASURY_ARCHIVE : PBOC_MACRO_ARCHIVE
  const unit = isStock ? '万亿元 / %' : isFiscal ? '亿元 / %' : '亿元'
  if (isFiscal) warnings.push('全国一般公共预算支出为年初至当期累计，不是当月或单季支出；1–2月合并，不拆分，也不含政府性基金预算支出。')
  if (isFlow) warnings.push('月度增量，不是年内累计或存量；分项“政府债券净融资”不是国债发行额。')
  if (isStock) warnings.push('月末存量（万亿元）及同比增速，不是当月新增融资；分项“政府债券”不是单列国债。')
  if (isBond) warnings.push(isTotal ? '政府债券合计包含国债与地方政府债券，不能当作单列国债；发行是毛发行，不是净融资。'
    : '仅取原文单列的国债毛发行，不含地方政府债券；部分期间不再单列，不能用政府债券合计、净融资或托管余额替代。')
  if (!isFiscal && (!isBond || isTotal)) warnings.push('年度统计表为当前可取版本，可能修订历史月值，不是首次披露版本；原表未载确切发布日期时 published_at 留空，source_updated_at 仅为 HTTP Last-Modified。')
  combined.throwIfAborted()
  const collected = window.start && window.start > window.end ? [] : isFiscal || (isBond && !isTotal)
    ? await reportSeries(isFiscal ? 'fiscal' : 'national_gross', get, window, count, warnings, today)
    : await statisticalTables(isFlow ? 'flow' : isStock ? 'stock' : 'government_total', get, window, count, warnings, today)
  signal?.throwIfAborted()
  if (elapsed.aborted) {
    if (!collected.length) elapsed.throwIfAborted()
    warnings.push('达到抓取时限，返回已验证的部分观察值。')
  }
  collected.sort((a, b) => String(a['月份']).localeCompare(String(b['月份'])))
  const rows = collected.slice(-count)
  const latest = rows.at(-1)
  if (!latest) warnings.push('有界的官方来源范围内未找到满足所选口径和月份窗口的观察值；不补 0。')
  if (latest && window.end > String(latest['月份'])) warnings.push(`返回的最新统计期为 ${latest['月份']}；没有为后续空缺月份填值。`)
  return { rows, as_of: latest ? String(latest['月份']) : null, source, source_url: latest ? String(latest.source_url) : archive, warnings,
    period_field: '月份', unit, row_count: rows.length, truncated: collected.length > rows.length, fetched_at: new Date().toISOString() }
}
