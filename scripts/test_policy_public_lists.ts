/** Offline contracts for gov.cn declared list-JSON discovery and footer stripping. */
import assert from 'node:assert/strict'
import { extractDeclaredJsonUrl, parseDeclaredListJson } from '../src/policy/official-collect.js'
import { cleanArticleParagraphs } from '../src/policy/extract.js'
import { bodyQuality } from '../src/policy/body-quality.js'

// 1) Finds the same-origin JSON a script-rendered list page declares inline.
const html = `<html><script>$.ajax({ type:"GET", url:"./ZUIXINZHENGCE.json", success:function(r){} })</script></html>`
assert.equal(extractDeclaredJsonUrl(html, 'https://www.gov.cn/zhengce/zuixin/'), 'https://www.gov.cn/zhengce/zuixin/ZUIXINZHENGCE.json')
assert.equal(extractDeclaredJsonUrl('<html>no json here</html>', 'https://www.gov.cn/'), undefined)

// 2) Parses gov-style rows, keeps same-origin docs, drops cross-host/attachments.
const json = JSON.stringify([
  { TITLE: '中央经济工作会议在北京举行 习近平发表重要讲话', URL: 'https://www.gov.cn/yaowen/liebiao/202612/content_7088335.htm', DOCRELPUBTIME: '2026-12-10' },
  { TITLE: '央视视频', URL: 'https://tv.cctv.com/2026/12/10/x.shtml', DOCRELPUBTIME: '2026-12-10' },
  { TITLE: '附件PDF', URL: 'https://www.gov.cn/yaowen/file.pdf', DOCRELPUBTIME: '2026-12-10' },
  { TITLE: '', URL: 'https://www.gov.cn/yaowen/blank.htm' },
])
const anchors = parseDeclaredListJson(json, 'https://www.gov.cn/yaowen/liebiao/')
assert.equal(anchors.length, 1, 'only same-origin html documents survive')
assert.equal(anchors[0]!.label, '中央经济工作会议在北京举行 习近平发表重要讲话')
assert.equal(anchors[0]!.date, '2026-12-10')
assert.deepEqual(parseDeclaredListJson('not json', 'https://www.gov.cn/'), [])

// 3) Footer/boilerplate paragraphs are stripped so a real communiqué is not rejected as a footer page.
const raw = [
  '中央经济工作会议在北京举行 习近平发表重要讲话',
  '新华社北京12月10日电 中央经济工作会议12月9日至10日在北京举行。'.repeat(3),
  '会议指出，' + '坚持稳中求进工作总基调。'.repeat(20),
  '主办单位：国务院办公厅 运行维护单位：中国政府网运行中心',
  '版权所有：中国政府网 中文域名：中国政府网.政务',
  '网站标识码bm01000001',
  '京ICP备05070218号 京公网安备11010202000001号',
]
const clean = cleanArticleParagraphs(raw)
assert.ok(!clean.paragraphs.some((p) => /ICP备|网站标识码|版权所有|主办单位/.test(p)), 'footer lines must be removed')
const joined = clean.paragraphs.join('')
assert.equal(bodyQuality(joined).ok, true, 'clean communiqué must pass the body-quality gate')
assert.ok(bodyQuality(joined).chars >= 300)
console.log('PASS policy public lists: declared JSON discovery, same-origin filtering and footer stripping')
