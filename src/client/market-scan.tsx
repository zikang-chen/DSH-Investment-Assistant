import { useEffect, useState } from 'react'
import type { SectorBoardSide } from '../data/market-sector-board.js'

export type ScanGet = <T>(path: string, signal?: AbortSignal) => Promise<T>
export type ScanState<T> = { path: string; pending: boolean; data?: T; error?: string }
export function scanForPath<T>(state: ScanState<T>, path: string): ScanState<T> {
  return state.path === path ? state : { path, pending: true }
}
export function useMarketRead<T>(get: ScanGet, path: string, revision: number, parse: (value: unknown) => T) {
  const [local, retry] = useState(0)
  const [state, setState] = useState<ScanState<T>>({ path: '', pending: true })
  useEffect(() => {
    const controller = new AbortController()
    let active = true
    const timer = setTimeout(() => {
      controller.abort()
      if (active) { active = false; setState(old => ({ ...scanForPath(old, path), pending: false, error: '请求超时' })) }
    }, 20_000)
    setState(old => ({ ...scanForPath(old, path), pending: true, error: undefined }))
    void get<unknown>(path, controller.signal).then(parse).then(data => {
      if (active) setState({ path, pending: false, data })
    }).catch(error => {
      if (active) setState(old => ({ ...scanForPath(old, path), pending: false, error: error instanceof Error ? error.message : String(error) }))
    }).finally(() => clearTimeout(timer))
    return () => { active = false; clearTimeout(timer); controller.abort() }
  }, [get, path, revision, local, parse])
  return { ...scanForPath(state, path), retry: () => retry(x => x + 1) }
}

export function safeMarketNewsUrl(raw: unknown) {
  if (typeof raw !== 'string') return undefined
  try { const url = new URL(raw); if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url.href } catch { /* plain text */ }
  return undefined
}
export function sourceClock(raw: unknown) {
  if (typeof raw !== 'string' || !raw.trim()) return '时点未知'
  if (/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/i.test(raw) && Number.isFinite(Date.parse(raw))) {
    return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(raw)) + ' 北京时间'
  }
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw} 源日期` : `${raw}（源时间，时区未核）`
}
function parseSide(value: unknown): SectorBoardSide {
  const side = value as SectorBoardSide
  if (!side?.ok || !Array.isArray(side.rows)) throw new Error(side?.error || '板块响应不可用')
  return side
}
export function parseMarketNews(value: unknown) {
  const reply = value as { ok?: boolean; error?: string; news?: Array<{ title?: unknown; time?: unknown; url?: unknown }> }
  if (reply?.ok !== true || !Array.isArray(reply.news)) throw new Error(reply?.error || '快讯响应不可用')
  return reply.news.flatMap(item => typeof item?.title === 'string' && item.title.trim() ? [{ title: item.title.trim(), time: sourceClock(item.time), url: safeMarketNewsUrl(item.url) }] : []).slice(0, 4)
}
export function MarketReadStatus(props: { pending: boolean; error?: string; hasData: boolean; retry: () => void }) {
  return <>{props.pending && <small role="status">{props.hasData ? '刷新中 · 上次结果' : '加载中…'}</small>}
    {props.error && <div className="fia-scan-status" role="status"><small>{props.hasData ? '更新失败，显示上次结果' : '读取失败'}</small><button type="button" className="fia-scan-button" onClick={props.retry}>重试</button></div>}</>
}
function SectorSide({ get, revision, order }: { get: ScanGet; revision: number; order: 'asc' | 'desc' }) {
  const state = useMarketRead(get, `/market/sectors?order=${order}`, revision, parseSide)
  const title = order === 'desc' ? '领涨' : '领跌'
  const list = (rows: SectorBoardSide['rows'], start: number, end?: number) => <ul>{rows.slice(start, end).map(row => <li key={row.code}><span>{row.name}</span><span className="fia-scan-number" data-direction={order === 'desc' ? 'up' : 'down'}>{row.changePct > 0 ? '+' : ''}{row.changePct.toFixed(2)}%</span></li>)}</ul>
  return <div role="group" aria-label={title}><strong>{title}</strong><MarketReadStatus {...state} hasData={!!state.data} />
    {state.data?.rows.length ? <>{list(state.data.rows, 0, 3)}{state.data.rows.length > 3 && <details><summary>更多</summary>{list(state.data.rows, 3)}</details>}</>
      : state.data && <small>样本内无{order === 'desc' ? '上涨' : '下跌'}项</small>}
    {state.data?.excluded ? <small>部分数据缺失</small> : null}
  </div>
}
export function MarketSectorBoard({ get, revision }: { get: ScanGet; revision: number }) {
  return <section className="fia-scan-card" aria-label="A股板块"><h3>A 股板块</h3><div className="fia-scan-sides"><SectorSide get={get} revision={revision} order="desc" /><SectorSide get={get} revision={revision} order="asc" /></div></section>
}
export const marketScanCss = `
.fia-scan{container-type:inline-size;min-width:0;display:grid;gap:var(--fia-space-3)}
.fia-scan-header,.fia-scan-card header,.fia-scan-status{display:flex;align-items:center;justify-content:space-between;gap:var(--fia-space-2);flex-wrap:wrap}
.fia-scan h2,.fia-scan h3{margin:0;color:var(--fia-text)}
.fia-scan h2{font-size:var(--fia-font-base)}.fia-scan h3{font-size:var(--fia-font-sm)}
.fia-scan-sides{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--fia-space-3);margin-top:var(--fia-space-2)}
@container (min-width:300px){.fia-scan-sides{grid-template-columns:repeat(2,minmax(0,1fr))}}
.fia-scan-card{min-width:0;padding:var(--fia-space-3);background:var(--fia-surface);border:1px solid var(--fia-border);border-radius:var(--fia-radius-md);font-size:var(--fia-font-sm);overflow-wrap:anywhere}
.fia-scan-card strong{font-size:var(--fia-font-xs)}
.fia-scan-card ul{padding:0;margin:var(--fia-space-1) 0 0;list-style:none}
.fia-scan-card li{display:flex;justify-content:space-between;gap:var(--fia-space-1);padding:var(--fia-space-1) 0;border-bottom:1px solid var(--fia-border)}
.fia-scan-card li:last-child{border-bottom:0}.fia-scan-card small{display:block;color:var(--fia-muted)}
.fia-scan-card a{color:inherit;text-decoration:underline;text-underline-offset:2px}
.fia-scan-number{white-space:nowrap;font-variant-numeric:tabular-nums}
.fia-scan-number[data-direction=up]{color:var(--fia-up,var(--fia-text))}.fia-scan-number[data-direction=down]{color:var(--fia-down,var(--fia-text))}
.fia-scan-button{font:inherit;min-height:28px;padding:0 var(--fia-space-2);border:1px solid var(--fia-border);border-radius:var(--fia-radius-sm);background:var(--fia-surface);color:var(--fia-text);cursor:pointer}
.fia-scan-button:focus-visible,.fia-scan a:focus-visible{outline:2px solid var(--fia-accent,var(--fia-text));outline-offset:2px}
`
