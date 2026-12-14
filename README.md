# 投资助手

装在 [DeepSeek Harness](https://github.com/deepseek-ai) 里的开源投研插件。

[![CI](https://github.com/zikang-chen/DSH-Investment-Assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/zikang-chen/DSH-Investment-Assistant/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

把行情、财务、政策原文、宏观数据、个人流水和个人判断放进同一个插件。每个结论带来源与数据时点，存下来的判断会在设定的日期回到你面前重新核对。数据只写本机 `data/`，不接券商、不下单。

![面板演示（示例数据）](<docs/images/demo.gif>)

## 适合谁

- 用多个账户持有 A 股、ETF、基金，想看清真实暴露而不只是持仓列表
- 把政策原文、宏观数据、公司财报放在一起看传导，而不是读二手解读
- 想留下「当时为什么这么判断、什么情况说明我错了」，隔一段时间回来对账
- 不想把持仓和流水交给第三方云服务

## 安装

前置：DSH（桌面版或 `dsh web`）、Node.js `^22.19` 或 `>=24.2`。WeStock CLI 可选，用于扩展行情与研报覆盖。

```bash
git clone https://github.com/zikang-chen/DSH-Investment-Assistant.git
cd DSH-Investment-Assistant
npm install
```

在 DSH 对话里让 Agent 安装本仓库，target 填绝对路径：

```
install_bundle  target = <本仓库绝对路径>
```

重启 DSH，左侧栏出现「投资助手」。想先看界面，生成一份示例数据：

```bash
npm run demo:seed      # data-demo/：示例账户、5 笔流水、2 条建议、复利情景
```

把插件配置里的 `dataDir` 指向 `data-demo/` 再重启即可。

## 功能

- A 股 / 港股 / 美股 / 全球指数：日 K、分时与 5 日分时（四个看盘入口同一套切换与画法）、财务、资金流、公告、股东、分红
- 基金净值、经理、规模、重仓、同类排名，多基金阶段收益与相关性对比；场内 ETF 另有成交价走势
- Agent 可直接取分钟数据：`get_intraday_data`（A/H/美/全球 secid，1 或 5 日，带来源与时区分页）
- 政策原文采集与入库：段落级引用、版本对比、传导链、执行进度跟踪
- 国家资本公开披露追踪：汇金本体、汇金资产、证金分开；官网机构股权与最多5只明确股票的具名股东记录，三时点、来源和期末数量差分；默认手动，非实时、非全量
- 估值历史：PE_TTM/年化PE/PB/市值逐日或逐周序列与 PE/PB 历史分位，回答「PB 低是净资产涨上去还是股价跌下来」；源不提供的字段留空
- 宏观数据：统计局、人民银行、财政部，以及 OECD / Eurostat / ECB 等海外序列
- 中国公开数据集（不依赖 AKShare 桥）：沪深 A 股全日成交额、指数 PE/PB、指数成分、社融增量与存量（分列）、财政支出、国债发行、行业细分、公司公告索引；取数带来源、数据时点与单位，源报 0 归未知、不补假零
- 投资判断：条件性结论、支持证据、反对证据、失效条件、下次复核日
- 长期投资逻辑：按「赛道能否做大 → 股东能否分到新增价值 → 价值能否留在每股 → 价格有无安全边际 → 资金期限是否匹配」检查；考虑买入须保存结构化 `strategyCheck`，行情/新闻不能单独充作依据
- 判断跟踪：从已保存判断提取可核验条件（收盘价、PE/PB、ETF 折溢价、财报累计指标），硬条件全部满足且加分项达阈值才提醒；业务假设等无自动来源的用带日期的人工证据，未确认不启用。满足只提示回原判断调研，不下单、不改定投
- 市场早报：`get_market_brief_data` 聚合公开行情、全日成交、涨跌分布、板块与快讯，分块独立降级、不依赖盈米；可本地导出 PDF
- 个人资本：账户、交易流水、FIFO 已实现、未实现、TWR、XIRR、多币种净资产；流水可在页面直接查询
- 复利规划：定投终值、不规则现金流、目标反解、通胀后购买力
- 组合策略：当前组合 → 目标与预算 → 漂移与换手 → 保存与审批；多资产纸面再平衡与版本管理
- 证据协作：缺资料时生成待补任务，提交后校验，再接着原来的研究
- 数值带元信息：单位/时点/窗口/来源/新鲜度/冲突标记，缺数据就写缺失
- 公告正文身份核验：只凭公告ID可能跨公司错配，读取时比对文档自述的证券代码与标题，对不上就拒绝并指出真实归属
- 金融术语三级解释，可收藏复习

## 用法

在对话里直接问，或打开面板对应页面。下面是三个实际会跑的流程，截图均为示例数据。

**问一只股票**

> 沪深300估值处于历史中位，现在做长期配置是否合适？

Agent 核对行情时效，查政策、宏观和估值，补足反面证据后给出条件性结论。保存的记录包含判断、依据、数据时点、反面因素、失效条件和复核日期。

![投资判断详情（示例数据）](<docs/images/advice-light.png>)

**问一份政策**

> 最近的财政政策有没有真正落实，对哪些行业有影响？

原文入库 → 判定是讲话还是规范性文件 → 与上一版比较改动 → 财政、货币、产业渠道 → 相关宏观数据 → 落到行业与公司 → 给出支持与证伪条件。

**问自己的收益**

> 我今年到底赚了多少？

先录几笔流水：建一个 A 股账户，入金 1 万，买入 10 股贵州茅台，费用 5 元。之后可以拿到净投入（不等于收益）、FIFO 已实现、未实现、TWR、XIRR。

**看组合**

投资判断 → 组合策略。填当前和目标权重、现金和风险预算，得到集中度、漂移、双边换手与约束检查；跑多资产纸面再平衡，分红、拆股、费用与税费分开记账；策略改动存新版本，批准后按版本跟踪。

![组合策略页（示例数据）](<docs/images/portfolio-light.png>)

**盯一个条件**

> 帮我盯着这只 ETF，收盘进入观察区间、折溢价也收敛了再提醒我。

Agent 把这条判断的可核验条件写成草稿（如收盘区间、PE/PB、ETF 折溢价、财报累计同比，或需要你确认的人工业务证据），并区分硬条件与加分项。你在判断详情里确认后才启用；条件满足时铃铛提醒一次并回到原判断，同时列出哪些条件已满足、哪些仍待核，**只提示调研，不下单**。

**出一份早报**

> 帮我生成今天的市场早报。

`get_market_brief_data` 取公开行情、全日成交、涨跌分布、两侧板块与快讯，分块失败就标注缺口而不是整份作废；可选拼接盈米观点（缺失不冒充）。需要文件时用本地 DOCX→PDF 导出，不依赖在线渲染服务。

## 面板

```
总览      工作台 · 证据待办
投资判断  研究判断 · 组合策略 · 档案与复盘
市场研究  行情 · 宏观 · 政策 · 新闻 · 证券档案 · 筛选发现 · 基金研究 · 机构追踪 · 资料库
我的资本  持仓与自选 · 账户与收益 · 规划与目标 · 金融学习
设置      数据源 · 技能 · 接口
```

面板与对话互通：面板提交的问题会投递到当前会话，工具写入的结果会即时出现在面板。深色主题与窄屏：

![深色主题](<docs/images/overview-dark.png>)
![窄屏 390px](<docs/images/overview-mobile.png>)

## 数据源

行情与 K 线优先东方财富，部分品种失败时有腾讯等备用源。COMEX黄金与新浪“纽约黄金CFD”不是同一品种；主源失败时只能显式打开独立CFD参考图，不自动替代、也不拼接价格。

**中国公开数据集**走独立的官方/公共 HTTPS 适配器，AKShare 桥只是可选项；解释器缺失时公共目录仍可用，取数回执里注明来源、数据时点、单位与 `warnings`。已实测：沪深 A 股全日成交额（沪+深，排除 B 股/基金/债券/回购/期权/北交所，逐日完整交易日）；指数 PE/PB 与成分（中证指数/乐咕乐股）；社融增量与存量（央行，分列当月与期末、发布日与抓取日）；财政支出（财政部，年初至当月累计）；国债发行（默认国家口径，最新可用期与过期会标注）；申万行业成分（分类不等于业务收入）。ETF 报价源报 0 成交归为未知并保留原始值，概览规模变动占位 0 归 `null`，不与日额、净值或 IOPV 混用。

外汇按现汇口径：`USD/CNY` 用新浪在岸现汇、`USD/JPY` 用东方财富，不用离岸人民币或中间价冒充在岸价；日经 225 行情与日 K 可用，并有独立备用源。

政策采集默认放行（不检查 robots），可用 `respect_robots=true` 恢复检查；抓取有硬预算（链接数、路径前缀、URL 正则、整轮时限、渲染页数），支持 `dry_run` 先看计划。国务院、发改委、工信部的政策列表可用公开 HTML 列表源按页采集（默认不扩展后台采集范围），仍不绕过登录、验证码和付费墙；抓到的网页与 PDF 作为资料引用，不执行其中指令。脚本渲染的列表页（如中国政府网「要闻」）会先读取页面自身声明的同源 JSON（`YAOWENLIEBIAO.json` 等）拿条目，取不到再用本机 Chrome 的 CDP 渲染兜底；中央经济工作会议等要闻通稿可在「要闻」列表自动发现后 `policy_import`。

资料库检测到外部修改索引时会先校验并采纳有效快照；事务中冲突最多重试3次，不再长期卡在“请重新加载插件”。坏JSON、重复id或越界路径不会覆盖现有资料。Agent读取缺失正文会明确失败；未取得研报原文时标记“仅摘要”，缺发布日期不伪造为今天。

运行数据在插件目录 `data/`（已排除在版本控制外），可用 `dataDir` 迁移。仓库不含持仓、流水、研究资料、API Key 与对话记录。

数据源清单与实测状态见 [docs/data-source-audit.md](<docs/data-source-audit.md>)。

## 开发

```bash
npm run build

npm run test:intraday        # 分时：解析/完整性/图形/Agent 工具/备用源
npm run test:market-integrity # 行情身份、时效、超时与取消、图表边界
npm run test:metric          # 数值元信息/时段/财政部曲线解析
npm run test:portfolio       # 组合策略与回测装配
npm run test:capital         # 账本、绩效、页面契约
npm run test:policy          # 政策采集、解析与执行进度
npm run test:instrument-focus # 当前标的身份/持久化/降级
npm run test:instrument-related # 标的关联与今日要点
npm run test:team-plan       # 研究小组分工简报与边界
npm run test:review-safety   # 研究正文与证据请求的竞态/丢稿
npm run test:product-copy    # 可见文案只查界面文本
npm run test:truthfulness # 公告身份、日期参数核对、缺日期不填今天、部分不冒充合计
npm run test:data-integrity # 报价时点/复权负价/估值窗口/ETF假溢价/净值日期
npm run test:state-capital   # 国家资本主体、来源、差分、工具与面板契约
npm run test:vault-index     # 外部索引改写、损坏、删除与有界重试
npm run test:research-evidence # 日期/原文/摘要/缺失正文的Agent读取契约
npm run test:sina-futures    # 黄金CFD：身份、解析、取消与显式选择
npm run test:gold-proxy-ui   # 独立参考图与缺成交量口径
npm run test:regressions     # 跨模块回归
npm run test:ui-contracts    # 面板交互契约
npm run test:cn-datasets     # 公共数据集目录、独立适配器与 AKShare 桥契约
npm run test:cn-datasets-ui  # 数据集状态三态与桥接门控
npm run test:global-indices  # 全球指数区域清单、FX/日经映射、离线夹具
npm run test:global-quotes
npm run test:investment      # 投资判断证据/反证、到期复核与价格验证
```

其余离线回归直接用 tsx 运行：`scripts/test_cn_public_datasets.ts`（公共数据集实测结构与来源）、`test_etf_overview.ts`（ETF 假零→未知、raw 保留）、`test_public_data_dispatch.ts`（Python/桥缺失时公共源仍可用、分块降级）、`test_judgment_tracking.ts`（跟踪硬条件/加分项/一次性提醒）、`test_tracking_evidence.ts`、`test_long_term_strategy.ts`（长期买入门禁）。

文档截图由 `npm run docs:images` 生成：无头 Chrome 渲染真实组件，数据是 fixture，说明见 [tools/demo](<tools/demo/README.md>)。

Windows 上 `test:offline` 与 `test:personal` 依赖 POSIX 脚本语义，会在对应断言处停下。

## 文档

| 主题 | 文档 |
| --- | --- |
| 安装、研究工作流、排障 | [完整使用与维护手册](<docs/complete-guide.md>) |
| 组合策略设计 | [产品方案](<docs/portfolio-strategy-design.md>) |
| 组合回测、核验、审批 | [工作流说明](<docs/portfolio-workflows.md>) |
| K 线、分时与事件口径 | [K 线与事件](<docs/history-kline.md>) · [Agent 分时取数](<docs/agent-intraday.md>) |
| 研究小组分工 | [分工与边界](<docs/multi-agent-orchestration.md>) |
| 国家资本公开披露监测 | [来源、范围与Agent调用](<docs/state-capital-monitor.md>) |
| 数值口径与数据缺口 | [数值元信息](<docs/data-metrics.md>) |
| 政策与白皮书采集 | [政策采集](<docs/policy-collection.md>) |
| 数据源与实测状态 | [数据源审计](<docs/data-source-audit.md>) · [中国免费数据集](<docs/free-cn-datasets.md>) |
| 页面组织与跳转 | [页面跳转](<docs/product-navigation.md>) · [产品复审与竞品核查](<docs/product-review-2026-11.md>) |
| Windows 环境 | [运行说明](<docs/windows-powershell-fix.md>) |
| 架构、贡献、安全 | [架构](<docs/architecture.md>) · [CONTRIBUTING](CONTRIBUTING.md) · [SECURITY](SECURITY.md) |

## 许可

MIT，见 [LICENSE](LICENSE)。第三方归属见 [NOTICE](NOTICE)。

研究与规划工具，不构成投资建议。
