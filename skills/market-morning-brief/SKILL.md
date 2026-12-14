---
name: market-morning-brief
description: 市场早报、行情速览、热点与行业专题。公开行情和新闻不依赖盈米；可选盈米观点增强；可导出本地 PDF。
---

# 市场早报

## 默认：公开数据可独立交付

1. 当日早报先调 `get_market_brief_data`，它返回北京时间的报告日、主要指数、沪深全日成交、涨跌分布、两侧板块排行、热搜与快讯。数据块独立失败，读 `missing`；不因某个数据源不可用而丢弃整份简报。若此工具未加载，使用 `get_global_market_snapshot`、`get_cn_dataset(CN_MARKET_TURNOVER)`、`get_market_breadth`、`get_sector_board`、`get_hot_rank`、`get_market_news` 分别取数。行情工具失败先 `probe_finance_sources`，不循环重试。
2. 每项保留来源与实际时间；报告日、抓取时间、交易日、统计期分开。盘中指数不能写成收盘；涨跌幅不能混同不同市场时点。两市成交额只比较同范围、同口径的完整交易日，盘中没有同一时段前值时不说放量缩量。板块成交额不能加成全市场额。
3. 输出「核心事实 / 市场与成交 / 热点与新闻 / 待验证 / 数据缺口」，精简模式只留相关板块。热搜是注意力，不是资金；新闻与涨跌同日不是因果；估值缺失不生成温度计。只引用可追溯链接，不为凑满新闻条数而补假条目。仅供研究，不构成投资建议。
4. 用户指定历史日期时不把当前热榜、快讯或报价倒填：取指定窗口行情/成交/历史公告和原文；查不到的栏目省略或标明无历史覆盖。默认不读取个人持仓，不自动创建早报任务。

## 可选：盈米内容增强

只有工具真实存在且 `yingmi_list` 成功时，才按需用 `yingmi_schema`/`yingmi_call`。配置或执行失败只说明一次，继续公共数据：不反复调用 `GetCurrentTime`、`GetLatestQuotations`、`SearchHotTopic`、`SearchFinancialNews`；`SearchManagerViewpoint`、`searchInvestAdvisorContent`、`searchRealtimeAiAnalysis` 的缺失不能靠其他新闻伪装成其产出。管理器会区分 CLI 找不到、认证缺失和可执行状态。不自动安装、写密钥或上传内容。

## 交付与本地 PDF

- 默认给简短可读文本；可复用复盘按要求落资料库。用户需要 PDF 或完整可分享件时，优先本地 PDF，不依赖 `RenderHtmlToPdf` 或在线地址。
- 加载 `office`、`office-docx` 与 `load_workspace_dependencies`；将本次成稿整理为 UTF-8 JSON：`{ "title": "市场早报", "date": "YYYY-MM-DD", "sections": [{ "heading": "…", "paragraphs": ["…"] }] }`。内容保留原来源、时间、缺口；不要把用户个人数据写进公共稿。
- 调用 [本地排版脚本](../../scripts/market_brief_docx.py)：用上一步返回的 Python 执行 `scripts/market_brief_docx.py --input <本次JSON> --output <新的.docx>`。随后 `office_convert(format="pdf")`，复制返回的临时 PDF 至本次交付位置；检查非空且 `%PDF-`，再用 `present` 交付。生成本地 PDF 不代表有公开 URL，不能捏造链接。DOCX/PDF 失败时如实说明原因，交付 Markdown，不阻塞早报内容。
- 仅当用户明确要求「且慢品牌外链」且已有可用渲染工具并授权使用时，才参考 [原视觉模板](../yingmi-skill/references/HTML视觉模板.md) 和 [版式范例](references/report-templates.md)。不要把公共源产物标为且慢或盈米出品。
