/** Parsers for published first-party indexes (no executing inline scripts or browser workarounds). */
import { discoverLinks, htmlToText, isNavigationTitle, type DiscoveredLink } from './extract.js'

export const GOV_POLICY_LIST = 'https://www.gov.cn/zhengce/'
const GOV_DECLARED_LIST = 'https://www.gov.cn/zhengce/zuixin/'
const GOV_DATA = `${GOV_DECLARED_LIST}ZUIXINZHENGCE.json`
export const NDRC_POLICY_LIST = 'https://www.ndrc.gov.cn/xxgk/zcfb/fzggwl/'
const NDRC_POLICY_ENTRY = 'https://www.ndrc.gov.cn/xxgk/zcfb/'
export const MIIT_POLICY_LIST = 'https://www.miit.gov.cn/zwgk/index.html'

type PublicList = 'gov-html' | 'gov-declared' | 'gov-data' | 'ndrc-entry' | 'ndrc-html' | 'miit-html'
export interface PublicListing { links: DiscoveredLink[]; next?: string; expectsLinks?: boolean }
export function publicListKind(raw: string): PublicList | undefined {
  const u = new URL(raw)
  if (u.protocol !== 'https:' || u.username || u.password || u.port || u.search) return undefined
  if (/^(?:www\.)?gov\.cn$/.test(u.hostname)) {
    if (/^\/zhengce\/(?:index\.htm)?$/.test(u.pathname)) return 'gov-html'
    if (/^\/zhengce\/zuixin\/(?:index\.htm)?$/.test(u.pathname)) return 'gov-declared'
    if (u.pathname === '/zhengce/zuixin/ZUIXINZHENGCE.json') return 'gov-data'
  }
  if (/^(?:www\.)?ndrc\.gov\.cn$/.test(u.hostname)) {
    if (/^\/xxgk\/zcfb\/(?:index\.html)?$/.test(u.pathname)) return 'ndrc-entry'
    if (/^\/xxgk\/zcfb\/(?:fzggwl|ghxwj|tz|gg)\/(?:index(?:_\d+)?\.html)?$/.test(u.pathname)) return 'ndrc-html'
  }
  if (/^(?:www\.)?miit\.gov\.cn$/.test(u.hostname) && /^\/zwgk\/(?:index\.html)?$/.test(u.pathname)) return 'miit-html'
}

export function validPolicyDay(raw: string): string {
  const m = /(?:^|\D)(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})(?!\d)/.exec(raw)
  if (!m) return ''
  const day = `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`
  const at = new Date(`${day}T00:00:00Z`)
  return Number.isFinite(at.getTime()) && at.toISOString().slice(0, 10) === day ? day : ''
}

const GOV_DOC = /^\/zhengce\/(?:content\/)?(?:\d{6}|\d{4}-\d{2}\/\d{2})\/content_\d+\.htm$/i
const MIIT_DOC = /^\/zwgk\/zcwj\/wjfb\/[a-z0-9]+\/art\/\d{4}\/art_[a-f0-9]{32}\.html$/i
const NDRC_DOC = /^\/xxgk\/zcfb\/(?:fzggwl|ghxwj|tz|gg)\/\d{6}\/t\d{8}_\d+\.html$/i

function scopedLink(value: string, site: URL, re: RegExp): string | undefined {
  try {
    const u = new URL(value, site)
    if (u.origin !== site.origin || u.username || u.password || u.search || !re.test(u.pathname)) return undefined
    u.hash = ''
    return u.toString()
  } catch { return undefined }
}

export function publicPolicyArticle(raw: string): 'gov' | 'ndrc' | 'miit' | undefined {
  const site = new URL(raw)
  if (/^(?:www\.)?gov\.cn$/.test(site.hostname) && GOV_DOC.test(site.pathname)) return 'gov'
  if (/^(?:www\.)?ndrc\.gov\.cn$/.test(site.hostname) && NDRC_DOC.test(site.pathname)) return 'ndrc'
  if (/^(?:www\.)?miit\.gov\.cn$/.test(site.hostname) && MIIT_DOC.test(site.pathname)) return 'miit'
}

function spanDay(html: string): string {
  for (const m of html.matchAll(/<span\b[^>]*>\s*(\d{4}[-/]\d{1,2}[-/]\d{1,2})(?=\s*<)/gi)) {
    const date = validPolicyDay(m[1]!)
    if (date) return date
  }
  return ''
}

export function parsePublicPolicyListing(body: string, rawUrl: string, kind: PublicList): PublicListing {
  const site = new URL(rawUrl)
  if (kind === 'gov-declared') {
    // This literal GET URL is declared by the public 最 新 政 策 page itself.
    const next = /\burl\s*:\s*["']\.\/ZUIXINZHENGCE\.json["']/.test(body) ? new URL(GOV_DATA).pathname : undefined
    if (!next) throw new Error('中国政府网最新政策页未声明已核验的公开 JSON 地址')
    return { links: [], next: new URL(next, site).toString() }
  }
  if (kind === 'ndrc-entry') {
    if (!/window\.location\.href\s*=\s*["']\.\/fzggwl\/["']/.test(body)) throw new Error('发改委政策发布入口未声明已核验的文件列表地址')
    return { links: [], next: new URL(new URL(NDRC_POLICY_LIST).pathname, site).toString() }
  }
  if (kind === 'gov-data') {
    const values: unknown = JSON.parse(body)
    if (!Array.isArray(values)) throw new Error('中国政府网最新政策数据不是列表')
    const links = new Map<string, DiscoveredLink>()
    let recognized = 0
    for (const v of values) {
      if (!v || typeof v !== 'object' || typeof v.URL !== 'string' || typeof v.TITLE !== 'string' || typeof v.DOCRELPUBTIME !== 'string') continue
      const publishedAt = validPolicyDay(v.DOCRELPUBTIME)
      const title = htmlToText(v.TITLE)
      if (!publishedAt || !title) continue
      recognized++
      const url = scopedLink(v.URL, site, GOV_DOC)
      if (url && !isNavigationTitle(title)) links.set(url, { url, title, publishedAt })
    }
    if (values.length && !recognized) throw new Error('中国政府网最新政策数据结构变化，未解析出条目')
    return { links: [...links.values()], expectsLinks: values.length > 0 }
  }
  const input = kind === 'gov-html'
    ? /<!--\s*最新政策\s*-->([\s\S]*?)<!--\s*end\s*最新政策\s*-->/i.exec(body)?.[1] ?? ''
    : kind === 'miit-html'
      ? /<div\b[^>]*class=["'][^"']*\btabbox-bds5\b[^"']*["'][^>]*>[\s\S]*?(<ul\b[^>]*>[\s\S]*?<\/ul>)/i.exec(body)?.[1] ?? ''
      : body
  const clean = input.replace(/<!--[^]*?-->/g, '').replace(/<(script|style|template|noscript)\b[^>]*>[^]*?<\/\1>/gi, '')
  const pattern = kind === 'gov-html' ? GOV_DOC : kind === 'miit-html' ? MIIT_DOC : NDRC_DOC
  const links = new Map<string, DiscoveredLink>()
  const matches = Array.from(clean.matchAll(/<a\b[^>]*>[^]*?<\/a>/gi)).flatMap((entry) => {
    const link = discoverLinks(entry[0], site.toString())[0]
    const url = link && scopedLink(link.url, site, pattern)
    return link && url && !isNavigationTitle(link.title) ? [{ start: entry.index, end: entry.index + entry[0].length, url, title: link.title }] : []
  })
  for (const [i, cur] of matches.entries()) {
    // Gov: date span after anchor in the same <li>; MIIT gov-open list: span before its <p><a>.
    const before = clean.slice(clean.lastIndexOf('<li', cur.start), cur.start)
    const after = clean.slice(cur.end, matches[i + 1]?.start ?? clean.length)
    const publishedAt = kind === 'ndrc-html'
      ? /<span\b[^>]*>\s*(\d{4}\/\d{1,2}\/\d{1,2})\s*<\/span>\s*<\/li>/i.exec(after)?.[1]
      : spanDay(after.split('</li>', 1)[0] ?? '') || spanDay(before)
    const date = validPolicyDay(publishedAt ?? '')
    if (!links.has(cur.url) || (date && !links.get(cur.url)?.publishedAt)) links.set(cur.url, { url: cur.url, title: cur.title, publishedAt: date })
  }
  let next: string | undefined
  if (kind === 'gov-html') next = new URL(new URL(GOV_DECLARED_LIST).pathname, site).toString()
  if (kind === 'ndrc-html') {
    // NDRC's public /jslm/fenye/fenye.js renders index_<index+1>.html. Accept
    // only the exact published function signature and matching current index.
    const page = /\bcreatePageHTML\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*["']index["']\s*,\s*["']html["']\s*\)/.exec(body)
    const index = Number(/\/index_(\d+)\.html$/.exec(site.pathname)?.[1] ?? 0)
    if (page && Number(page[2]) === index && index + 1 < Number(page[1])) next = new URL(`index_${index + 1}.html`, site).toString()
  }
  return { links: [...links.values()], ...(next ? { next } : {}), expectsLinks: true }
}
