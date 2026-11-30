/**
 * 真实性回归：宁可返回"无法确认"，也不把未知写成已知。
 * 覆盖：公告身份错配、源忽略日期参数、价格/汇率日期造假、披露日造假、复盘与证据日期造假、
 * 部分口径冒充合计、分页列表冒充完整历史。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  normalizeAnnouncementTitle, announcementCodesInBody, parseAnnouncementContent,
  verifyAnnouncementIdentity, buildAnnouncementContentUrl,
} from '../src/data/em-market-detail.js'
import { dateScopeCheck } from '../src/tools/westock.js'
import { parseFx, parsePrices } from '../src/capital/tools.js'

let passed = 0
async function check(name: string, run: () => unknown) { await run(); passed++; console.log('PASS', name) }

const ann = (over: Record<string, unknown> = {}) => ({
  success: 1,
  data: {
    art_code: 'AN202610281831119095',
    notice_title: '华域汽车:华域汽车2026年第三季度报告',
    short_name: '华域汽车',
    notice_date: '2026-10-29 00:00:00',
    security: [{ stock_code: '600741' }],
    notice_content: '\n证券代码：600741    证券简称：华域汽车\n    华域汽车系统股份有限公司\n\n    2026 年第三季度报告\n',
    page_size: 5000,
    attach_url: 'https://pdf.dfcfw.com/pdf/x.pdf',
    ...over,
  },
})
const content = (over: Record<string, unknown> = {}) =>
  parseAnnouncementContent(ann(over), { artCode: 'AN202610281831119095' })

await check('公告身份：代码与标题都对上才算核验通过', () => {
  const c = content()
  assert.equal(c.identity.selfDeclared, true)
  assert.deepEqual(c.identity.codes, ['600741'])
  assert.equal(c.identity.shortName, '华域汽车')
  assert.equal(c.identity.noticeDate, '2026-10-29')
  assert.equal(verifyAnnouncementIdentity(c, { code: '600741' }).ok, true)
  assert.equal(verifyAnnouncementIdentity(c, { code: '600741', title: '华域汽车:华域汽车2026年第三季度报告' }).ok, true)
  // 空白与全半角冒号差异不算不一致
  assert.equal(verifyAnnouncementIdentity(c, { code: '600741', title: '华域汽车：华域汽车 2026年第三季度报告' }).ok, true)
})

await check('公告身份：art_code 跨公司错配会被拒绝并指出真实归属', () => {
  // 用 600741 的 art_code 请求，但文档其实是另一家公司的季报
  const other = content({ security: [{ stock_code: '000333' }], short_name: '美的集团', notice_title: '美的集团:2026年第三季度报告',
    notice_content: '\n证券代码：000333    证券简称：美的集团\n' })
  const v = verifyAnnouncementIdentity(other, { code: '600741', title: '华域汽车:华域汽车2026年第三季度报告' })
  assert.equal(v.ok, false)
  assert.match(v.problems.join('；'), /美的集团（000333）/)
  assert.match(v.problems.join('；'), /不是请求的 600741/)
  assert.match(v.problems.join('；'), /标题不一致/)
})

await check('公告身份：文档没写代码就不认，不自称归属', () => {
  const vague = content({ security: [], notice_content: '本次董事会决议公告\n无证券代码抬头' })
  assert.equal(vague.identity.selfDeclared, false)
  assert.equal(verifyAnnouncementIdentity(vague, { code: '600741' }).ok, false)
  assert.match(verifyAnnouncementIdentity(vague, { code: '600741' }).problems.join(''), /未写明证券代码/)
  // 未声明代码时也不接受
  assert.equal(verifyAnnouncementIdentity(vague, { code: '' }).ok, false)
  assert.ok(vague.warnings.some(w => w.includes('无法据此断言')))
})

await check('公告身份：art_code 本身不一致直接失败，不返回内容', () => {
  assert.throws(() => parseAnnouncementContent(ann({ art_code: 'ANother' }), { artCode: 'AN202610281831119095' }), /art_code 不一致/)
  assert.throws(() => parseAnnouncementContent({ success: 0, message: 'boom' }, { artCode: 'AN1' }), /boom/)
  assert.throws(() => buildAnnouncementContentUrl('../../etc/passwd'), /形态非法/)
  assert.match(buildAnnouncementContentUrl('AN202610281831119095', 2), /page_index=2/)
})

await check('公告身份：只从正文抬头取代码，正文引用的其他代码不算归属', () => {
  const body = '\n证券代码：600741    证券简称：华域汽车\n本公司持有 000333 美的集团股份若干。\n' + 'x'.repeat(400)
  assert.deepEqual(announcementCodesInBody(body), ['600741'])
  assert.equal(normalizeAnnouncementTitle('A：B  2026'), 'a:b2026')
})

await check('公告正文只陈述实测字符数，不杜撰未核准的分页口径', () => {
  const c = parseAnnouncementContent(ann({ page_size: 5 }), { artCode: 'AN202610281831119095' })
  assert.equal(c.partial, true)
  assert.equal(c.contentChars, c.body.length)
  assert.ok(c.warnings.some(w => w.includes(`${c.body.length} 字符`)))
  assert.ok(c.warnings.some(w => w.includes('PDF')))
  // 未核准的 page_size 不能变成"每页多少字符"的断言
  assert.ok(!c.warnings.some(w => /按 \d+ 字符分页/.test(w)))
  assert.equal('truncated' in c, false)
})

await check('源忽略日期参数时明确失败，不把最新一期贴成请求日期', () => {
  const rows = [{ date: '2026-11-28', up: 10 }, { date: '2026-11-27', up: 20 }]
  assert.equal(dateScopeCheck(rows, { date: '2026-11-28' }).ok, true)
  const stale = dateScopeCheck(rows, { date: '2026-11-03' })
  assert.equal(stale.ok, false)
  assert.match(stale.problems.join(''), /请求日期 2026-11-03/)
  assert.match(stale.problems.join(''), /2026-11-28/)
  // 返回里完全没有日期字段 → 不能断定时点
  assert.equal(dateScopeCheck([{ up: 10 }], { date: '2026-11-03' }).ok, false)
  assert.match(dateScopeCheck([{ up: 10 }], { date: '2026-11-03' }).problems.join(''), /无法确认时点/)
  // 区间外的行也算口径不一致
  assert.equal(dateScopeCheck(rows, { start: '2026-11-01', end: '2026-11-20' }).ok, false)
  assert.equal(dateScopeCheck(rows, { start: '2026-11-01', end: '2026-11-30' }).ok, true)
  // 没写范围就不做多余判断
  assert.equal(dateScopeCheck([{ up: 10 }], {}).ok, true)
})

await check('价格/汇率没给日期就留空并标 stale，绝不填今天', () => {
  const today = new Date().toISOString().slice(0, 10)
  const noDate = parsePrices('600519:1450.2:CNY')
  assert.equal(noDate[0]!.asOf, '')
  assert.equal(noDate[0]!.stale, true)
  assert.notEqual(noDate[0]!.asOf, today)
  const badDate = parsePrices([{ assetId: '600519', price: 1450, asOf: '2026-02-30' }])
  assert.equal(badDate[0]!.asOf, '')
  assert.equal(badDate[0]!.stale, true)
  const good = parsePrices('600519:1450.2:CNY:2026-11-16')
  assert.equal(good[0]!.asOf, '2026-11-16'); assert.equal(good[0]!.stale, false)
  const fx = parseFx('USD>CNY:7.12')
  assert.equal(fx.get('USD->CNY')!.asOf, '')
  assert.equal(parseFx('USD>CNY:7.12:2026-11-16').get('USD->CNY')!.asOf, '2026-11-16')
})

await check('静态接线：披露日/复盘日/证据日/合计/分页都不许拿默认值顶替', () => {
  const follow = readFileSync('src/tools/follow-tools.ts', 'utf8')
  assert.doesNotMatch(follow, /filedAt: trades\[0\]\?\.disclosureDate \?\? today\(\)/)
  assert.doesNotMatch(follow, /entrySnap\?\.filedAt \?\? today\(\)/)
  const invest = readFileSync('src/invest/tools.ts', 'utf8')
  assert.doesNotMatch(invest, /dataAsOf: args\.dataAsOf \? String\(args\.dataAsOf\) : new Date\(\)/)
  assert.match(invest, /dataAsOf 必填且须为有效/)
  const exec = readFileSync('src/policy/execution.ts', 'utf8')
  assert.doesNotMatch(exec, /\|\| new Date\(\)\.toISOString\(\)\.slice\(0, 10\)/)
  assert.match(exec, /不能用记录当天顶替/)
  const em = readFileSync('src/data/em-market-detail.ts', 'utf8')
  assert.doesNotMatch(em, /\(forecast\.total \?\? 0\) \+ \(express\.total \?\? 0\)/)
  const providers = readFileSync('src/data/providers.ts', 'utf8')
  assert.match(providers, /不是完整列表，缺失项不能推断为不存在/)
  const register = readFileSync('src/tools/register.ts', 'utf8')
  // 财务指标必须声明累计/单季口径，避免把三季报当 Q3 单季
  assert.match(register, /periodBasis: '按报告期的年初至今累计口径/)
  assert.match(register, /报告期数值不等于单季数值/)
})
console.log(`[truthfulness] ${passed} groups passed (offline fixtures; no live source or browser acceptance)`)
