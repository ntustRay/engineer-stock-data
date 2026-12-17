# engineer-stock-data

[工程師選股網](https://engineer-stock-web.vercel.app/)的官方資料 Pipeline。Bun + TypeScript + Zod + GitHub Actions；股票 JSON 發布在 `data` branch，會員資料獨立放在 Supabase。

## 執行

```sh
bun install --frozen-lockfile
bun run check
bun run typecheck
bun run test
bun run fixture
bun run schema
bun run build
bun run verify
```

`fixture` 只產生標記為測試的快照，禁止發布。`build` 實際抓官方資料但不 push。可用 `bun run build --target-date YYYY-MM-DD` 試補保留期內的交易日。`publish` 供 Actions 執行，讀取原 `data` SHA、驗證快照，最後以無 parent commit 與 `--force-with-lease` 原子替換。

## 自動更新

- 週一至週五台北 16:47、18:23 提早嘗試，保留 19:10、22:10 更新和隔天 00:35、04:35、07:35 補跑。GitHub 排程可能延遲數小時。每次更新及補跑都會按雙市場日曆檢查保留期內從首筆到最新收盤之間的交易日，略過休市日。
- 若晚間仍無當日行情，先對照 data 分支 manifest.json 的 latestTradingDate、正式站與兩市場日線。若來源快照落後且沒有執行中的發布，在 main 手動觸發 Publish data，指定交易日，保留 forceRefresh=false。診斷延遲時比對日誌 PUBLISH_CRON（UTC）與 run 的 created_at，再檢查 run_started_at，區分排程事件晚到與 runner 等待。
- 任一市場歷史日線涵蓋率低於 99% 時，按日期取回兩市場行情。只補缺列，保留既有日線、法人資料和較新的收盤。補檔不推算缺漏的籌碼或估值。若日期、欄位或涵蓋率不符，該日整批不寫入。一般更新仍可發布驗證通過的最新行情，並在 Actions 摘要列出待補日期。補跑或手動補舊日時仍有缺口會報錯，保留原快照。
- 每週日台北 10:10 驗證正式快照的 hashes、Schema、自然鍵、檔案索引與來源期間。
- 合併資料程式／設定至 main 也會觸發更新。可在 Actions 手動指定 `targetDate`；`forceRefresh` 控制相同內容是否重發。
- 排程按預計收盤日更新。手動指定日期時，兩市場行情必須與指定日期相符。手動未指定日期或合併程式時，採兩市場一致的最近行情，限台北當天或前一個已核實交易日。
- 每一市場的行情 OpenAPI 在初次請求及 3 次重試都逾時後，改讀同市場的官方 CSV。兩市場交易日不同時，每隔 30 秒重抓兩市場，最多重試 2 次。若只差一個近期交易日，也會查落後市場的 CSV。日期仍不一致時，前幾次自動更新在 Actions 摘要記錄 `deferred`，保留原快照。最後一次補跑仍缺當日行情或資料格式驗證失敗時，工作會報錯。
- CI 執行 Biome、TypeScript、unit tests、fixture dry-run 和 JSON Schema 檢查，無 E2E。
- 行情／名錄／日曆為必要來源。低頻或次要來源暫時失敗時保留前一有效資料、標記 stale；必要來源失敗不修改 data SHA。
- 可選的 HMAC cache 通知未設定時，網站最多每 15 分鐘重新解析 data SHA。

## 資料範圍

已接兩市場普通股行情、估值、公司名錄、月營收、一般業財報、集保股權分散、上櫃法人／融資券及上市股利。2026-10-30 的首次快照為 1,986 檔普通股；實際 counts 以 manifest 為準。排除 ETF、ETN、權證與 TDR。

行情保留 30 個日曆天、月營收 36 個完整月份、財報 12 季／5 年、集保 52 週、股利 5 年。首次上線只發布 API 實際提供的期間，不以保留上限冒充已回補的歷史。

累計損益明確存於 `cumulative`；單季前期、會計編制或公告時間未取得時不推算。EPS TTM、ROE、現金流與無合法資料來源的欄位保留 null。來源、授權與限制見 [DATA_SOURCES.md](DATA_SOURCES.md)，公開契約見 [SCHEMA.md](SCHEMA.md)。

`config/market-calendar.json` 保存經 TWSE 與 TPEx 年表核對的年度。TWSE OpenAPI 提早換年時，已核對的舊年度仍可使用。每年核對兩所的新年表後新增年度，保留前一年以供跨年查找上一個交易日。來源仍提供的年度若與設定不符，或交易日超出已核對範圍，發布會停止。

新股自官方掛牌日起進入名冊。首日還沒有行情時，價格留空，等交易所提供報價再更新。個股暫時從名冊消失時，保留原市場的歷史與最後報價日期，其他股票照常更新。後續發布會重查名冊及下市證據。確認終止上市或轉板後，舊市場的個股頁保留歷史，轉板後的報價歸入新市場。

Actions 日誌中的 `security-lifecycle` 會列出相關市場與股號。若單一市場的名冊一次大量縮水，或既有掛牌股票的有效行情覆蓋率低於 99%，發布會保留上一份完整快照。

正式 JSON 不進 main；data 只保留一個可達 root commit。GitHub 可能暫存不可達 objects，不保證立即回收實體儲存。
