/**
 * Collection pipeline:
 *   discover → fetch → immutable snapshot → hash → extract → dedupe/version → index
 *
 * Every step that can fail records why. Extraction/quality failures are returned
 * without inserting a document; PDFs keep an explicitly pending raw snapshot.
 * A retry is idempotent because dedupe is keyed on content, not on the run.
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Logger } from '../log.js'
import { bodyQuality } from './body-quality.js'
export { bodyQuality } from './body-quality.js'
import {
  fetchPolicyDocument,
  hostAllowed,
  sha256Hex,
  type FetchOptions,
} from './fetch.js'
import {
  cleanArticleParagraphs,
  decodeBody,
  detectPayloadKind,
  discoverLinks,
  extractHtmlMeta,
  htmlToText,
  isNavigationTitle,
  parseFeed,
  type DiscoveredLink,
} from './extract.js'
import { isAccessControlPage } from './browser-render.js'
import { parsePublicPolicyListing, publicListKind, publicPolicyArticle, validPolicyDay } from './public-lists.js'
import type { PolicyStore, UpsertAction } from './store.js'
import {
  isoDay,
  normalizeText,
  splitParagraphs,
  type PolicyDocument,
  type PolicyDocType,
  type PolicySource,
  type PolicySourceClass,
} from './types.js'

export interface CollectDeps {
  store: PolicyStore
  /** Union of allowed hosts for every fetch. */
  hosts: string[]
  timeoutMs: number
  maxBytes: number
  logger?: Logger
  robotsCache?: Map<string, string>
  signal?: AbortSignal
  /** 采集正文时是否检查 robots。默认 false（放行）；显式 true 才检查。 */
  respectRobots?: boolean
  /** Additional crawl boundary, also enforced before every redirect request. */
  validateUrl?: (url: string) => boolean
}

export interface CollectOneInput {
  url: string
  sourceId: string
  sourceClass: PolicySourceClass
  issuer: string
  docType: PolicyDocType
  titleHint?: string
  publishedHint?: string
}

export interface CollectOneResult {
  url: string
  ok: boolean
  action?: UpsertAction
  doc?: PolicyDocument
  reason?: string
  error?: string
  /** Extraction/quality rejection; no document was inserted. */
  parseStatus?: 'parse_failed'
}

export interface CollectRunResult {
  runAt: string
  added: number
  updated: number
  duplicate: number
  failed: number
  results: CollectOneResult[]
  discovery?: {
    status: 'found' | 'no_eligible_candidates' | 'empty' | 'manual_only' | 'discovery_failed'
    pages: string[]
    candidates: number
    known: number
    older: number
    eligible: number
    hasMorePages: boolean
    warnings: string[]
  }
}

function fetchOptions(deps: CollectDeps): FetchOptions {
  return {
    hosts: deps.hosts,
    timeoutMs: deps.timeoutMs,
    maxBytes: deps.maxBytes,
    respectRobots: deps.respectRobots === true,
    robotsCache: deps.robotsCache,
    signal: deps.signal,
    validateUrl: deps.validateUrl,
  }
}

function checkActive(deps: CollectDeps): void {
  deps.signal?.throwIfAborted()
}

/** 标题清洗：去标签/实体/多余空白，过长截断。标题里残留标签会直接暴露在列表里。 */
function cleanTitle(raw: string | undefined, fallback: string): string {
  const text = String(raw ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return fallback
  return text.length > 120 ? `${text.slice(0, 118)}…` : text
}

export interface CollectOneRuntime {
  /** 注入抓取函数（离线测试用）；默认走真实网络。 */
  fetch?: typeof fetchPolicyDocument
}

export async function collectOne(deps: CollectDeps, input: CollectOneInput, runtime: CollectOneRuntime = {}): Promise<CollectOneResult> {
  const log = deps.logger?.child('policy.collect')
  try {
    const fetchDocument = runtime.fetch ?? fetchPolicyDocument
    checkActive(deps)
    const res = await fetchDocument(input.url, fetchOptions(deps))
    checkActive(deps)
    const kind = detectPayloadKind(res.contentType, res.buffer)
    const rawHash = sha256Hex(res.buffer)

    let text = ''
    let paragraphs: string[] = []
    let title = input.titleHint ?? ''
    let publishedAt = isoDay(input.publishedHint)
    let documentNumber = ''
    let issuer = input.issuer
    let parseStatus: PolicyDocument['parseStatus'] = 'ok'
    let parseError = ''

    if (kind === 'pdf') {
      parseStatus = 'pdf-pending'
      parseError = 'PDF 未做文本抽取（中文字体子集无法可靠解码）；原文已保存，可用 policy_import 补充正文'
      title = title || path.basename(new URL(res.url).pathname, '.pdf')
    } else if (kind === 'html') {
      const html = decodeBody(res.buffer, res.contentType)
      if (isAccessControlPage(html)) return { url: input.url, ok: false, parseStatus: 'parse_failed', error: '访问受限：未读取或保存正文' }
      const meta = extractHtmlMeta(html, input.titleHint ?? '')
      const cleaned = cleanArticleParagraphs(splitParagraphs(htmlToText(html)))
      paragraphs = cleaned.paragraphs
      // Keep `text` and `paragraphs` in sync; the untouched page lives in the snapshot.
      text = paragraphs.join('\n\n')
      title = cleanTitle(meta.title || title, new URL(res.url).pathname)
      const knownSite = publicPolicyArticle(res.url)
      const visibleDate = knownSite ? /(?:发布时间|发布日期)[：:]\s*(\d{4}[-/年]\d{1,2}[-/月]\d{1,2})/.exec(html)?.[1] : undefined
      // The MIIT <meta name="PubDate"> can report a later CMS rebuild date.
      publishedAt = knownSite ? validPolicyDay(visibleDate ?? '') || publishedAt || validPolicyDay(meta.publishedAt)
        : isoDay(meta.publishedAt) || publishedAt
      documentNumber = meta.documentNumber
      issuer = issuer || meta.issuer
    } else if (kind === 'text') {
      text = normalizeText(decodeBody(res.buffer, res.contentType))
      paragraphs = splitParagraphs(text)
      title = cleanTitle(title, new URL(res.url).pathname)
    } else {
      parseStatus = 'failed'
      parseError = `无法识别的响应类型：${res.contentType || '未知'}`
    }

    if (parseStatus === 'failed') return { url: input.url, ok: false, parseStatus: 'parse_failed', error: parseError }
    if (parseStatus === 'ok') {
      const quality = bodyQuality(text)
      const reason = !quality.ok ? quality.reason
        : isNavigationTitle(title) ? '栏目/导航页面不是政策正文' : undefined
      if (reason) {
        log?.warn('body rejected', { url: res.url, chars: quality.chars, markers: quality.markers, reason })
        return { url: input.url, ok: false, parseStatus: 'parse_failed', error: `正文质量不达标：${reason}` }
      }
    }

    checkActive(deps)
    const original = await deps.store.saveOriginal(res.buffer, res.contentType, rawHash)
    checkActive(deps)
    const result = await deps.store.upsert({
      title: title || '未命名政策文件',
      canonicalUrl: res.url,
      sourceUrls: [input.url],
      issuer,
      documentNumber,
      docType: input.docType,
      sourceClass: input.sourceClass,
      sourceId: input.sourceId,
      publishedAt,
      text,
      paragraphs: paragraphs.length > 0 ? paragraphs : splitParagraphs(text),
      contentHash: parseStatus === 'pdf-pending' ? rawHash : sha256Hex(`${normalizeText(text)}|${documentNumber}`),
      originalPath: original.path,
      originalBytes: res.bytes,
      originalContentType: res.contentType,
      parseStatus,
      parseError,
    })
    log?.info('collected', { url: res.url, action: result.action, id: result.doc.id })
    return { url: input.url, ok: true, action: result.action, doc: result.doc, reason: result.reason }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log?.warn('collect failed', { url: input.url, error: message })
    return { url: input.url, ok: false, error: message }
  }
}

async function discoverPage(deps: CollectDeps, source: PolicySource, url: string, runtime: CollectOneRuntime) {
  // Scope redirects and discovered links to this particular source, not the
  // union of all unrelated allowlisted hosts.
  const hosts = deps.hosts.filter((host) => source.hosts.includes(host))
  if (!hostAllowed(url, hosts) || deps.validateUrl?.(url) === false) throw new Error(`列表链接不在来源范围内：${url}`)
  const res = await (runtime.fetch ?? fetchPolicyDocument)(url, { ...fetchOptions(deps), hosts })
  if (!hostAllowed(res.url, hosts) || deps.validateUrl?.(res.url) === false) throw new Error(`列表重定向不在来源范围内：${res.url}`)
  const body = decodeBody(res.buffer, res.contentType)
  if (isAccessControlPage(body)) throw new Error('列表访问受限（登录、验证码或拒绝页面），未尝试绕过')
  const kind = source.kind === 'list' ? publicListKind(res.url) : undefined
  const picked = kind ? parsePublicPolicyListing(body, res.url, kind) : undefined
  let links: DiscoveredLink[]
  if (picked) links = picked.links
  else if (source.kind === 'rss') {
    const feed = body.replace(/<!--[\s\S]*?-->/g, '').trim().replace(/^<\?xml[^>]*\?>\s*/i, '')
    if (!/^<(?:rss|feed)\b/i.test(feed) || !/<\/(?:rss|feed)>\s*$/i.test(feed)) throw new Error('响应不是可核验的 RSS/Atom 文档')
    links = parseFeed(feed)
    if (!links.length && /<(?:item|entry)\b/i.test(feed)) throw new Error('RSS/Atom 有条目但未解析出标题和链接，无法判定是否为空')
  } else links = discoverLinks(body, res.url, source.linkPattern)
  const matches = source.linkPattern && kind ? new RegExp(source.linkPattern, 'i') : undefined
  const accepted: DiscoveredLink[] = []
  for (const link of links) {
    if (!hostAllowed(link.url, hosts) || deps.validateUrl?.(link.url) === false || isNavigationTitle(link.title) || (matches && !matches.test(link.url))) continue
    accepted.push(link)
  }
  if (!accepted.length && (links.length > 0 || (picked?.expectsLinks && !picked.next) || (!picked && source.kind === 'list'))) {
    throw new Error('列表未解析出可采集的同站政策链接：可能为脚本壳、栏目结构变化或链接超出范围，不等同于零条新政策')
  }
  return { url: res.url, links: accepted, next: picked?.next }
}

/** Discover candidate documents on one index page / feed without storage writes. */
export async function discoverFromSource(deps: CollectDeps, source: PolicySource, runtime: CollectOneRuntime = {}): Promise<DiscoveredLink[]> {
  if (!source.url || source.kind === 'manual') return []
  return (await discoverPage(deps, source, source.url, runtime)).links
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const abort = (): void => { clearTimeout(timer); reject(signal?.reason) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, Math.max(0, ms))
    signal?.addEventListener('abort', abort, { once: true })
  })
}

export interface CollectSourceOptions {
  /** Max documents to pull from this source in one run (default 8). */
  limit?: number
  /** Override the per-source request gap. */
  gapMs?: number
  /** Cap on total waiting inside one run (default 25s) so a tool call stays responsive. */
  maxWaitMs?: number
  /** Skip items older than this many days (default 45; 0 disables the filter). */
  maxAgeDays?: number
  /** Bounded listing pages for sources with verified pagination (default 3). */
  maxPages?: number
  /** Inspect the list without fetching bodies or touching the store beyond URL lookups. */
  dryRun?: boolean
}

/** Collect every new document listed by one source, newest first. */
export async function collectSource(deps: CollectDeps, source: PolicySource, opts: CollectSourceOptions = {}, runtime: CollectOneRuntime = {}): Promise<CollectRunResult> {
  const runAt = new Date().toISOString()
  const limit = Math.max(1, Math.min(30, Math.floor(opts.limit ?? 8)))
  const gapMs = Math.max(0, opts.gapMs ?? source.minIntervalSec * 1000)
  const maxWaitMs = Math.max(0, opts.maxWaitMs ?? 25_000)
  const maxPages = Math.max(1, Math.min(10, Math.floor(opts.maxPages ?? 3)))
  const maxAgeDays = opts.maxAgeDays ?? 45
  const results: CollectOneResult[] = []
  const discovery: NonNullable<CollectRunResult['discovery']> = {
    status: 'empty', pages: [], candidates: 0, known: 0, older: 0, eligible: 0, hasMorePages: false, warnings: [],
  }
  const finish = (): CollectRunResult => ({ ...summarize(runAt, results), discovery })
  if (source.kind === 'manual') {
    discovery.status = 'manual_only'
    results.push({ url: source.url ?? source.id, ok: false, error: `该来源只支持手工导入具体正文链接；${source.note ?? '请使用 policy_import'}` })
    return finish()
  }
  if (!source.url) {
    discovery.status = 'discovery_failed'
    results.push({ url: source.id, ok: false, error: '该来源没有配置列表地址' })
    return finish()
  }
  const cutoff = maxAgeDays > 0 ? Date.now() - maxAgeDays * 86_400_000 : 0
  const fresh: DiscoveredLink[] = []
  const seen = new Set<string>()
  let next: string | undefined = source.url
  let waited = 0
  const pace = async (): Promise<boolean> => {
    if (waited + gapMs > maxWaitMs) return false
    waited += gapMs
    if (gapMs) await sleep(gapMs, deps.signal)
    return true
  }
  while (next && discovery.pages.length < maxPages && fresh.length < limit) {
    const url: string = next
    try {
      checkActive(deps)
      if (discovery.pages.length > 0 && !await pace()) break
      discovery.pages.push(url)
      const page = await discoverPage(deps, source, url, runtime)
      if (!discovery.pages.includes(page.url)) discovery.pages[discovery.pages.length - 1] = page.url
      next = page.next
      for (const link of page.links) {
        if (seen.has(link.url)) continue
        seen.add(link.url)
        if (deps.store.findByUrl(link.url)) discovery.known++
        else if (cutoff > 0 && link.publishedAt && Date.parse(link.publishedAt) < cutoff) discovery.older++
        else fresh.push(link)
      }
      if (next && discovery.pages.includes(next)) throw new Error('列表翻页循环，已停止继续采集')
    } catch (err) {
      results.push({ url, ok: false, error: err instanceof Error ? err.message : String(err) })
      discovery.status = 'discovery_failed'
      next = undefined
      break
    }
  }
  discovery.candidates = seen.size
  discovery.eligible = fresh.length
  discovery.hasMorePages = !!next
  if (next) discovery.warnings.push('未继续读取其余列表页；结果只代表已读取范围')
  if (discovery.status !== 'discovery_failed') {
    discovery.status = fresh.length ? 'found' : seen.size ? 'no_eligible_candidates' : next ? 'discovery_failed' : 'empty'
    if (discovery.status === 'discovery_failed') results.push({ url: next ?? source.url, ok: false, error: '未在本次预算内读到实际列表，无法判定是否为空' })
  }
  const articleHosts = deps.hosts.filter((host) => source.hosts.includes(host))
  for (const link of fresh.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)).slice(0, limit)) {
    if (opts.dryRun) {
      results.push({ url: link.url, ok: true, reason: `计划：${link.title}${link.publishedAt ? `（${link.publishedAt}）` : ''}` })
      continue
    }
    if (deps.signal?.aborted) break
    if (!await pace()) {
      discovery.warnings.push('达到请求间隔等待上限；未尝试抓取其余正文，已采集结果不是完整列表')
      break
    }
    results.push(await collectOne({ ...deps, hosts: articleHosts }, {
      url: link.url,
      sourceId: source.id,
      sourceClass: source.sourceClass,
      issuer: source.issuer,
      docType: source.id === 'gov-cn-policy' && new URL(link.url).pathname.startsWith('/zhengce/content/') ? 'state-council-doc' : source.docType ?? 'other',
      titleHint: link.title,
      publishedHint: link.publishedAt,
    }, runtime))
  }
  return finish()
}

/** Collect explicit URLs (must still pass the allowlist). */
export async function collectUrls(deps: CollectDeps, urls: string[], opts: {
  sourceId: string
  sourceClass: PolicySourceClass
  issuer: string
  docType: PolicyDocType
}): Promise<CollectRunResult> {
  const runAt = new Date().toISOString()
  const results: CollectOneResult[] = []
  for (const url of urls) {
    results.push(await collectOne(deps, {
      url,
      sourceId: opts.sourceId,
      sourceClass: opts.sourceClass,
      issuer: opts.issuer,
      docType: opts.docType,
    }))
  }
  return summarize(runAt, results)
}

/** Import operator-supplied text (manual upload path for PDFs and paywalled pages). */
export async function importText(deps: CollectDeps, input: {
  title: string
  text: string
  sourceUrl?: string
  issuer?: string
  docType?: PolicyDocType
  publishedAt?: string
  documentNumber?: string
  sourceId?: string
  sourceClass?: PolicySourceClass
  originalBuffer?: Buffer
  originalContentType?: string
  parseStatus?: PolicyDocument['parseStatus']
  parseError?: string
}): Promise<CollectOneResult> {
  checkActive(deps)
  const text = normalizeText(input.text)
  const parseStatus = input.parseStatus ?? 'ok'
  if (parseStatus !== 'pdf-pending') {
    const quality = bodyQuality(text)
    const reason = parseStatus !== 'ok' ? input.parseError || '正文解析失败'
      : !quality.ok ? quality.reason : isNavigationTitle(input.title) ? '栏目/导航页面不是政策正文' : undefined
    if (reason) return { url: input.sourceUrl ?? 'manual:', ok: false, parseStatus: 'parse_failed', error: `正文质量不达标：${reason}` }
  }
  const buffer = input.originalBuffer ?? Buffer.from(text, 'utf8')
  const rawHash = sha256Hex(buffer)
  const original = await deps.store.saveOriginal(buffer, input.originalContentType ?? 'text/plain; charset=utf-8', rawHash)
  checkActive(deps)
  const result = await deps.store.upsert({
    title: input.title,
    canonicalUrl: input.sourceUrl ?? `manual:${rawHash.slice(0, 16)}`,
    sourceUrls: input.sourceUrl ? [input.sourceUrl] : [],
    issuer: input.issuer ?? '手工导入',
    documentNumber: input.documentNumber ?? '',
    docType: input.docType ?? 'other',
    sourceClass: input.sourceClass ?? 'intermediary',
    sourceId: input.sourceId ?? 'manual',
    publishedAt: input.publishedAt ?? '',
    text,
    paragraphs: splitParagraphs(text),
    contentHash: parseStatus === 'pdf-pending' ? rawHash : sha256Hex(`${text}|${input.documentNumber ?? ''}`),
    originalPath: original.path,
    originalBytes: original.bytes,
    originalContentType: input.originalContentType ?? 'text/plain; charset=utf-8',
    parseStatus: input.parseStatus ?? 'ok',
    parseError: input.parseError ?? '',
    humanReviewStatus: 'unreviewed',
  })
  return { url: input.sourceUrl ?? result.doc.canonicalUrl, ok: true, action: result.action, doc: result.doc, reason: result.reason }
}

/** Import a local file (PDF/HTML/Markdown/txt) — text files are parsed, PDFs snapshotted only. */
export async function importFile(deps: CollectDeps, filePath: string, meta: {
  title?: string
  issuer?: string
  docType?: PolicyDocType
  publishedAt?: string
}): Promise<CollectOneResult> {
  const buffer = await readFile(filePath)
  const ext = path.extname(filePath).toLowerCase()
  const contentType = ext === '.pdf' ? 'application/pdf' : ext === '.html' || ext === '.htm' ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8'
  const kind = detectPayloadKind(contentType, buffer)
  if (kind === 'pdf') {
    const title = meta.title ?? path.basename(filePath)
    return importText(deps, {
      title,
      text: '',
      sourceUrl: `file:${path.basename(filePath)}`,
      issuer: meta.issuer,
      docType: meta.docType,
      publishedAt: meta.publishedAt,
      originalBuffer: buffer,
      originalContentType: contentType,
      parseStatus: 'pdf-pending',
      parseError: 'PDF 已保存原文，但未抽取正文；请用 policy_import 提交纯文本正文后再检索',
    })
  }
  const body = kind === 'html' ? htmlToText(decodeBody(buffer, contentType)) : decodeBody(buffer, contentType)
  return importText(deps, {
    title: meta.title ?? path.basename(filePath),
    text: body,
    sourceUrl: `file:${path.basename(filePath)}`,
    issuer: meta.issuer,
    docType: meta.docType,
    publishedAt: meta.publishedAt,
    originalBuffer: buffer,
    originalContentType: contentType,
  })
}

function summarize(runAt: string, results: CollectOneResult[]): CollectRunResult {
  return {
    runAt,
    added: results.filter((r) => r.action === 'added').length,
    updated: results.filter((r) => r.action === 'updated').length,
    duplicate: results.filter((r) => r.action === 'duplicate').length,
    failed: results.filter((r) => !r.ok).length,
    results,
  }
}
