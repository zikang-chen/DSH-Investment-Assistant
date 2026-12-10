import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ReminderStore } from '../reminders.js'
import type { TrackingStore } from './tracking-store.js'
const errorOf = (err: unknown) => err instanceof Error ? err.message : String(err)

export async function trackingAction(store: TrackingStore, body: Record<string, unknown>, panel: boolean) {
  try {
    const { action, id, revision } = body
    const adviceId = typeof body.adviceId === 'string' && body.adviceId ? body.adviceId : undefined
    if (action === 'list') return { ok: true, items: await store.list(adviceId) }
    if (action === 'propose' && adviceId) return { ok: true, item: await store.propose(adviceId, body.plan), note: '草稿未启用，请在原判断详情确认条件' }
    if (action === 'scan') return { ok: true, triggered: (await store.scan()).length, note: '仅检查已启用规则，重复检查有十分钟间隔' }
    if (typeof id !== 'string' || typeof revision !== 'number' || !Number.isSafeInteger(revision)) throw new Error('请提供跟踪 ID 和当前版本')
    if (action === 'pause') return { ok: true, item: await store.pause(id, revision) }
    if (!panel) throw new Error('启用、证据确认和删除仅可在面板操作')
    if (action === 'activate') return { ok: true, item: await store.activate(id, revision) }
    if (action === 'evidence' && Number.isSafeInteger(body.index)) return { ok: true, item: await store.recordEvidence(id, revision, body.index as number, body.evidence) }
    if (action === 'remove') { await store.remove(id, revision); return { ok: true } }
    throw new Error('不支持的跟踪操作')
  } catch (err) { return { ok: false, error: errorOf(err) } }
}

export async function combinedReminders(base: ReminderStore, tracking?: TrackingStore, limit = 50) {
  await base.load()
  const external = await tracking?.reminders().catch(() => undefined)
  return { items: [...base.list(limit), ...(external ?? [])].sort((a, b) => Number(a.read) - Number(b.read) || b.at.localeCompare(a.at)).slice(0, limit),
    unread: base.unread() + (external?.filter(r => !r.read).length ?? 0), ...(tracking && !external ? { trackingUnavailable: true } : {}) }
}
export async function markCombinedRead(base: ReminderStore, tracking?: TrackingStore, ids?: string[]) {
  const all = !ids?.length, oldIds = ids?.filter(id => !id.startsWith('jt-')), trackIds = ids?.filter(id => id.startsWith('jt-'))
  const trackingCount = tracking && (all || trackIds?.length) ? await tracking.markRead(all ? undefined : trackIds) : 0
  const oldCount = all || oldIds?.length ? await base.markRead(all ? undefined : oldIds) : 0
  return oldCount + trackingCount
}
export function registerTrackingTool(ctx: Context, store: TrackingStore) {
  ctx.tools.register(defineTool({
    name: 'judgment_tracking',
    description: '个股或场内 ETF 判断跟踪：列出、保存待确认草稿、暂停或检查已启用规则。仅用户在判断详情可启用和确认人工证据。不下单。只从原判断有依据的阈值提取；未量化业务、ETF 底层估值或暂不能自动核验的财报条件可用 manual。',
    parameters: {
      action: { type: 'string', required: true, enum: ['list','propose','pause','scan'] },
      adviceId: { type: 'string', description: '原判断 ID；propose 必填，list 传入可看该判断草稿' },
      plan: { type: 'object', additionalProperties: true, description: 'asset:{market:"cn",code,type:"stock"|"etf"}；conditions:[{metric:"close"|"peTtm"|"pb"|"premiumPct"|"revenueYoYPct"|"profitYoYPct"|"roePct"|"debtRatioPct", op:"lte"|"gte"|"between",value,high?,required} 或 {metric:"manual",label,required}]；minOptional 为至少满足的加分项数；expiresOn YYYY-MM-DD。% 用百分数，估值倍数填原值。' },
      id: { type: 'string' }, revision: { type: 'number' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    async execute(args) { return JSON.parse(JSON.stringify(await trackingAction(store, args, false))) as JsonValue },
  }))
}
