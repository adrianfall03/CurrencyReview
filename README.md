# FX Converter / 外貨換算 / 外汇换算

[English](#english) | [日本語](#日本語) | [中文](#中文)

---

## English

### Overview
FX Converter is a web-based foreign exchange calculator deployed on Vercel.  
It supports four data sources and performs cross-rate conversion via JPY pivot.

**Live demo**: deploy to Vercel with one click.

### Data Sources
| Source | Coverage | Rate types |
|---|---|---|
| Mizuho Bank | 2002-04-01 to present | TTM only |
| ECB (Frankfurter) | 1999-01-04 to present | Mid rate |
| Mitsubishi MURC | 2014-01-01 to present | TTM / TTS / TTB |
| Sumitomo Mitsui SMBC | 2026-11-02 to present (accumulating); TTM for USD/EUR/GBP/CHF from 2021-02 with gaps | TTM / TTS / TTB |

### Features
- Day or month date selection
- Cross-rate calculation via JPY pivot
- Half-up / ceiling / floor rounding with configurable decimal places
- Explicit Convert button (or Enter key) — no accidental mid-typing saves
- Searchable currency dropdown with country flag icons
- Recent conversion history (up to 8 entries, stored in localStorage)
- Light/Dark theme, English/Japanese UI

### Architecture
- **Next.js 15** App Router, TypeScript, deployed on **Vercel**
- All rate fetching is server-side (API routes)
- **Mizuho**: GitHub Actions runs Playwright daily to download the CSV (bypassing Akamai WAF) and uploads it to **Vercel Blob**. The app reads from Blob.
- **ECB**: fetched live from `api.frankfurter.app`
- **MURC**: HTML scraping via `cheerio`
- **SMBC**: SMBC only keeps its daily quotation PDFs online for the current and previous month. GitHub Actions (`fetch-smbc.yml`, weekdays) parses the PDFs (TTS / TTB; TTM = their midpoint, matching SMBC's published 仲値), merges new days into the history, uploads it to **Vercel Blob**, and commits a backup to `data/smbc-rates.json`. The app falls back to that file when Blob is unavailable. Some currencies (KRW, TWD, PHP, IDR, INR, HUF) have no TTB, so only TTS works for them. Days SMBC posted as scanned images (e.g. 2026-11-13) are skipped and fall back to the previous business day.
  - **Older history**: SMBC's monthly PDFs (~13 months online, plus older ones archived by the Wayback Machine) list the daily 第一次公表仲値 of USD / EUR / GBP / CHF. The workflow parses the online ones; `scripts/backfill-smbc-wayback.mjs` (run locally, then commit) loads the archived ones from 2021-02. These days carry TTM only for those four currencies; other currencies and TTS / TTB start on the first daily PDF. Months missing from the archive (2022-03 – 2023-11 and 2024-01) have no data.
  - SMBC lookups never reach back more than 7 days, so a gap in the history gives an error instead of a stale rate.

### Project Structure
| Path | Description |
|---|---|
| `app/` | Next.js App Router pages and API routes |
| `app/api/currencies/` | Currency list endpoint |
| `app/api/convert/` | Conversion endpoint |
| `components/FXConverter.tsx` | Main React client component |
| `components/CurrencySelect.tsx` | Searchable dropdown with flag images |
| `lib/flags.ts` | Currency → country code map and flag URL helper |
| `lib/mizuho.ts` | Mizuho CSV parser + Blob reader |
| `lib/frankfurter.ts` | ECB/Frankfurter API client |
| `lib/murc.ts` | MURC HTML scraper |
| `lib/smbc.ts` | SMBC history reader (Blob, with repo snapshot fallback) |
| `lib/rates.ts` | Conversion engine (JPY pivot) |
| `lib/types.ts` | Shared TypeScript types |
| `scripts/sync-mizuho.mjs` | GitHub Actions script: download CSV → upload to Blob |
| `.github/workflows/fetch-mizuho.yml` | Daily cron (weekdays 03:00 UTC) |
| `scripts/sync-smbc.mjs` | GitHub Actions script: parse SMBC PDFs → merge history → upload to Blob |
| `scripts/backfill-smbc-wayback.mjs` | One-off: load archived SMBC monthly PDFs into `data/smbc-rates.json` |
| `.github/workflows/fetch-smbc.yml` | Daily cron (weekdays 03:30 / 09:00 UTC) |
| `data/smbc-rates.json` | Committed copy of the accumulated SMBC history |

### Deployment
1. Push to GitHub, connect repo to Vercel.
2. Create a **Vercel Blob** store (Storage tab) with **Public** access and connect it to the project.
3. Copy `BLOB_READ_WRITE_TOKEN` and add it as a **GitHub Actions secret** in the repo settings.
4. Trigger **Fetch Mizuho CSV** workflow manually once (Actions tab → Run workflow).
5. Redeploy on Vercel — all three sources will be available.

### Local Development
```bash
npm install
npm run dev
```
Set `BLOB_READ_WRITE_TOKEN` in `.env.local` to use the Mizuho source locally.

---

## 日本語

### 概要
FX Converter は Vercel にデプロイする Web ベースの外貨換算ツールです。  
4 つのデータソースに対応し、JPY を介したクロスレート計算を行います。

### データソース
| ソース | 対応期間 | レート種別 |
|---|---|---|
| みずほ銀行 | 2002-04-01〜現在 | TTM のみ |
| ECB（Frankfurter） | 1999-01-04〜現在 | 仲値 |
| 三菱 MURC | 2014-01-01〜現在 | TTM / TTS / TTB |
| 三井住友銀行 SMBC | 2026-11-02〜現在（蓄積中）。USD/EUR/GBP/CHF の TTM は 2021-02〜（欠落月あり） | TTM / TTS / TTB |

### 主な機能
- 日付・月次の選択
- JPY を介したクロスレート計算
- 四捨五入・切上げ・切捨て、小数桁数設定
- 換算ボタンまたは Enter キーで明示的に換算（入力途中の誤保存なし）
- 国旗アイコン付き検索可能な通貨ドロップダウン
- 直近の換算履歴（最大 8 件、localStorage に保存）
- ライト／ダークテーマ、日英 UI 切替

### アーキテクチャ
- **Next.js 15** App Router + TypeScript、**Vercel** にデプロイ
- レート取得はすべてサーバーサイド（API ルート）
- **みずほ**: GitHub Actions が Playwright を使って毎日 CSV をダウンロード（Akamai WAF 回避）し、**Vercel Blob** にアップロード。アプリは Blob から読み込む
- **ECB**: `api.frankfurter.app` からライム取得
- **MURC**: `cheerio` で HTML スクレイピング
- **SMBC**: 三井住友銀行は日次の公示相場 PDF を当月・前月分しか公開していないため、GitHub Actions（`fetch-smbc.yml`、平日）が PDF を解析（TTS / TTB、TTM はその中値＝SMBC の仲値と一致）し、履歴に追記して **Vercel Blob** にアップロード、`data/smbc-rates.json` にもバックアップをコミットします。KRW・TWD・PHP・IDR・INR・HUF は TTB がないため TTS のみ使えます。画像のみの PDF の日（例: 2026-11-13）はスキップされ、前営業日のレートが使われます。
  - **過去分**: SMBC の月次 PDF（公開中の約 13 か月分と、Wayback Machine に保存された過去分）には USD / EUR / GBP / CHF の第一次公表仲値が日次で載っています。公開中の分はワークフローが、2021-02 以降の保存分は `scripts/backfill-smbc-wayback.mjs`（ローカルで実行してコミット）が取り込みます。これらの日は 4 通貨の TTM のみで、その他の通貨と TTS / TTB は日次 PDF の初日から使えます。アーカイブにない月（2022-03〜2023-11、2024-01）はデータがありません。
  - SMBC では 7 日を超えてさかのぼらないため、履歴の欠落時は古いレートではなくエラーになります。

### デプロイ手順
1. GitHub にプッシュし、Vercel にリポジトリを接続。
2. Vercel の Storage タブで **Blob** ストアを **Public** で作成しプロジェクトに接続。
3. `BLOB_READ_WRITE_TOKEN` を GitHub Actions シークレットに追加。
4. Actions タブから **Fetch Mizuho CSV** を手動で一度実行。
5. Vercel で再デプロイ — 3 つのソースすべてが利用可能になります。

### ローカル開発
```bash
npm install
npm run dev
```
みずほソースをローカルで使う場合は `.env.local` に `BLOB_READ_WRITE_TOKEN` を設定してください。

---

## 中文

### 概述
FX Converter 是一个部署在 Vercel 上的网页版外汇换算工具。  
支持四种数据来源，通过 JPY 枢轴计算交叉汇率。

### 数据来源
| 来源 | 覆盖时段 | 汇率类型 |
|---|---|---|
| 瑞穗银行 | 2002-04-01 至今 | TTM |
| ECB（Frankfurter） | 1999-01-04 至今 | 中间价 |
| 三菱 MURC | 2014-01-01 至今 | TTM / TTS / TTB |
| 三井住友银行 SMBC | 2026-11-02 至今（持续累积）；USD/EUR/GBP/CHF 的 TTM 从 2021-02 起（有缺月） | TTM / TTS / TTB |

### 主要功能
- 支持按日期或月份换算
- 通过 JPY 枢轴计算交叉汇率
- 四舍五入 / 向上取整 / 向下取整，可配置小数位数
- 点击换算按钮或按 Enter 触发换算（不再自动保存中间输入状态）
- 带国旗图标的可搜索货币下拉框
- 最近换算记录（最多 8 条，存储于 localStorage）
- 亮/暗主题，日英界面切换

### 架构说明
- **Next.js 15** App Router + TypeScript，部署在 **Vercel**
- 所有汇率获取均在服务端（API 路由）
- **瑞穗**: GitHub Actions 每日用 Playwright 下载 CSV（绕过 Akamai WAF），上传到 **Vercel Blob**，应用从 Blob 读取
- **ECB**: 从 `api.frankfurter.app` 实时获取
- **MURC**: 通过 `cheerio` 抓取 HTML
- **SMBC**: 三井住友银行的每日公示汇率 PDF 只保留当月和上月。GitHub Actions（`fetch-smbc.yml`，工作日）解析 PDF（TTS / TTB，TTM 取中间值，与 SMBC 公布的仲值一致），把新的日期追加到历史数据中，上传到 **Vercel Blob**，并把备份提交到 `data/smbc-rates.json`。KRW、TWD、PHP、IDR、INR、HUF 没有 TTB，只能用 TTS。只有扫描图片的日期（如 2026-11-13）会被跳过，改用前一营业日汇率。
  - **更早的历史**：SMBC 的月度 PDF（官网保留约 13 个月，更早的由 Wayback Machine 存档）列有 USD / EUR / GBP / CHF 每天的第一次公表仲值。官网上的由工作流解析；2021-02 以后的存档由 `scripts/backfill-smbc-wayback.mjs`（本地运行后提交）导入。这些日期只有这 4 种货币的 TTM；其他货币和 TTS / TTB 从第一份每日 PDF 开始。存档里没有的月份（2022-03 – 2023-11、2024-01）没有数据。
  - SMBC 最多往前回溯 7 天，所以历史有缺口时会报错，而不是悄悄用旧汇率。

### 部署步骤
1. 推送到 GitHub，将仓库连接到 Vercel。
2. 在 Vercel Storage 标签页创建 **Public** 访问的 Blob Store，连接到项目。
3. 将 `BLOB_READ_WRITE_TOKEN` 添加为 GitHub Actions Secret。
4. 在 Actions 标签页手动触发一次 **Fetch Mizuho CSV**。
5. 在 Vercel 重新部署——三个数据来源均可正常使用。

### 本地开发
```bash
npm install
npm run dev
```
本地使用瑞穗来源需在 `.env.local` 中设置 `BLOB_READ_WRITE_TOKEN`。
