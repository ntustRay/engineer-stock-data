# Engineer Stock Data 專案架構

調整行情欄位時，先比對 [SCHEMA.md](../../SCHEMA.md)、[資料來源說明](../../DATA_SOURCES.md) 與 [contracts.ts](../../src/contracts.ts)。本專案的交付物是帶交易日期與來源的公開快照。

1. [CLI](../../src/cli.ts) 在正式流程中讀取[來源登錄表](../../config/sources.yml)、[交易日曆](../../config/market-calendar.json) 及上一份已發布快照，再決定目標交易日。[collectProduction](../../src/production.ts) 向各個 [providers](../../src/providers/) 蒐集及正規化官方資料。
2. [assembleQuoteSnapshot](../../src/assemble.ts) 核對輸入批次的交易日與證券範圍。[missingSessions 與 fillSession](../../src/history.ts) 按交易日檢查歷史行情，以兩市場同日的官方資料補上缺列。[createSnapshot](../../src/snapshot.ts) 產生快照檔案，[verifySnapshot](../../src/verify.ts) 驗證檔案彼此一致。必要資料不齊時，既有發布流程可延後當日更新。
3. 本機用 `bun run fixture` 從[固定測試資料](../../tests/fixtures/snapshot.json) 產生 `staging/snapshot/`，再用 `bun run verify` 對該資料夾驗證。修改 schema 時另跑 `bun run schema` 並檢閱 `schemas/` 的差異。
4. [Publish data](../../.github/workflows/publish-data.yml) 處理正式發布，[publish.ts](../../src/publish.ts) 負責快照的 Git 發布。日常測試使用 fixture；跑完整測試可用 `bun run test`。
