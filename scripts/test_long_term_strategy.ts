import assert from 'node:assert/strict'
import { checkLongTermAdvice } from '../src/invest/strategy-check.js'
import { investmentDecisionDiscipline } from '../src/invest/decision-discipline.js'
import type { AdviceInput } from '../src/invest/schema.js'
const input: AdviceInput = { userPrompt:'fixture', assets:['600900'], market:'cn', horizon:'years', recommendation:'CONSIDER_BUY', valuationSummary:'税后现金流压力情景与现价比较', riskConstraints:['流动性'], dataFreshness:{status:'fresh',asOf:'2025-10-01'}, supporting:[{kind:'fundamental',asOf:'2025-10-01',claim:'报告期证据', source:'公司报告' }] }
const gates = ['industry','capture','perShare','price','fit'].map(step => ({ step, status:'pass', note:'可定位的样例判断', refs:[0] }))
assert.ok(checkLongTermAdvice(input, undefined).errors.length)
assert.ok(checkLongTermAdvice(input, {branch:'stock',gates:gates.slice(1)}).errors.length)
assert.ok(checkLongTermAdvice(input, {branch:'stock',gates: gates.map(g => g.step === 'capture' ? {...g,status:'unknown',refs:[]} : g)}).errors.some(msg => msg.includes('尚未通过')))
assert.ok(checkLongTermAdvice({ ...input, supporting:[{...input.supporting![0]!,kind:'market'}] }, {branch:'stock',gates}).errors.some(msg => msg.includes('不能仅用行情')))
assert.ok(checkLongTermAdvice(input, {branch:'stock',gates:gates.map(g=>({...g,refs:[-1]}))}).errors.length)
assert.equal(checkLongTermAdvice(input, {branch:'stock', gates}).check?.version, 'long-term-v3')
assert.ok(checkLongTermAdvice({...input, market:'fund'}, {branch:'stock',gates}).errors.length)
assert.deepEqual(checkLongTermAdvice({...input,recommendation:'WATCH'},undefined).errors, [])
assert.deepEqual(checkLongTermAdvice({...input,recommendation:'INSUFFICIENT_DATA'},undefined).errors, [])
assert.match(investmentDecisionDiscipline, /不能用行业增速或政策热度代替股东回报/)
assert.match(investmentDecisionDiscipline, /不把定投当作摊薄坏生意/)
assert.match(investmentDecisionDiscipline, /不下单，不改变定投/)
console.log('PASS long-term strategy: preserves watch/unknown, rejects unproven buy gates and hot-market-only evidence')
