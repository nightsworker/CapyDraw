# CapyDraw 2026 年 10 月與 11 月費用調查

調查日期：2026-12-01（Asia/Taipei）

## 結論

11 月增加的費用，主要是 Firebase Realtime Database（RTDB）下載量，不是儲存量，也沒有證據顯示 Functions 執行費是主因。最可能、且證據很強的直接原因，是 2026-10-23 17:42 上線的補位 cold-cache 修正版：既有的每分鐘 `scheduleDispatcher` 從該版開始，每個 tick 都對整棵 `guildDraw/main` 做 transaction。即使資料沒有變更，仍必須先下載整棵 `main` 才能判斷不寫入。

正式流量在同一天同步跳高：10/1～10/22 的平均下載量只有 0.137 GiB/日；10/23 部分上線日升至 0.470 GiB；第一個完整日 10/24 立即升至 1.671 GiB。11 月每天固定約 1,440 次排程，下載基線維持在 1.78～2.07 GiB/日。這是「基線突然墊高後緩慢增加」，不是單日尖峰。

以實測差額估算，這個 transaction 每 tick 約造成 568.7 KiB payload、1,116.8 KiB 帳單口徑下載。10 月只有約 11,898 個 tick 使用新路徑，11 月有 43,219 個；兩月執行天數差可解釋約 33.36 GiB，而實際月增量是 40.06 GiB，解釋力約 83.3%。11 月排程本身估計約 46.03 GiB，幾乎等於 Firebase Console 顯示的 46.2 GB 付費層下載量。

## 資料口徑與限制

- RTDB 流量來自 Cloud Monitoring 的 `firebasedatabase.googleapis.com/network/sent_bytes_count`，區間按 Asia/Taipei 月份切分；此指標含 payload、protocol 與加密 overhead，是最接近 RTDB 帳單的監控指標。Firebase 官方也說明 Firebase Console Usage 與 Billing report 可能略有差異，最終帳務以 Billing report 為準：[監控用量](https://firebase.google.com/docs/database/usage/monitor-usage)、[RTDB 計費](https://firebase.google.com/docs/database/usage/billing)。
- Firebase Console 已知 11 月數字由需求提供：專案 NT$1,624.81、RTDB NT$1,461.69、下載約 56.7 GB，其中 46.2 GB 付費、10.5 GB 免費。
- Cost Table 曾顯示 11 月 RTDB NT$1,484.96，比 Firebase 畫面多 NT$23.27。兩者分別保留，不混成同一口徑；Cost Table 依 invoice month，可含跨月回報、稅／調整與 rounding，Firebase Usage 則是產品用量畫面。
- Cloud Billing account 綁定已確認正確，但目前可見的三個專案都沒有 BigQuery Billing export dataset；Cloud Billing 公開 REST API也不提供實際成本明細。因此無法用 API 補出 10 月專案總成本、10 月精確 RTDB 費用或兩月 Functions 精確費用。Google 官方建議以 Billing Reports／Cost Table 或預先啟用的 BigQuery export 取得成本資料：[Billing reports](https://cloud.google.com/billing/docs/how-to/reports)、[Billing export](https://cloud.google.com/billing/docs/how-to/export-data-bigquery)。
- Cloud Monitoring 的 11 月 57.093 GiB 與 Firebase Console 約 56.7 GB 很接近但不完全相同，差異可能來自顯示單位、資料延遲與 dashboard 計算方式。本報告的日趨勢和歸因統一使用 Monitoring bytes；付費層使用需求提供的 Firebase Console 數字。

## 10 月 vs 11 月

| 項目 | 2026-10 | 2026-11 | 11 月比 10 月 |
|---|---:|---:|---:|
| 專案總成本 | 無 Billing 明細 | NT$1,624.81（Firebase Console） | 無法精確計算 |
| RTDB 費用 | 約 NT$207（估算，非帳單） | NT$1,461.69（Firebase Console） | 約 +NT$1,255（估算） |
| RTDB Cost Table | 無明細 | NT$1,484.96 | 與 Firebase 畫面差 NT$23.27 |
| Functions 費用 | 無 Billing 分項 | 無 Billing 分項 | 無法精確計算；不是主要差額 |
| 非 RTDB 成本上限 | 無法計算 | NT$163.12 | 這是專案總額減 RTDB，不等同 Functions |
| RTDB 總下載 | 17.029 GiB | 57.093 GiB | +40.065 GiB（+235.3%） |
| RTDB 付費下載 | 約 6.5～7.0 GiB（依免費額度口徑估算） | 46.2 GB（Firebase Console） | 約 +39～40 GB |
| 日均下載 | 0.549 GiB/日 | 1.903 GiB/日 | +1.354 GiB/日 |
| 會執行整樹 transaction 的 tick | 約 11,898 | 43,219（Monitoring 實測） | +31,321 |

10 月 RTDB 費用估算使用 17.029 GiB 總下載、約 10～10.5 GB 免費額度，以及 11 月已知 `NT$1,461.69 / 46.2 GB ≈ NT$31.64/GB` 的隱含單價。它只用來呈現量級，不能取代 10 月 Cost Table。Firebase 公開定價為每月約 10 GB 免費、超出後 US$1/GB：[Firebase pricing](https://firebase.google.com/pricing)。

Functions 方面，11 月目前已量到 `scheduleDispatcher` 43,219 次、`lineWebhook` 6,606 次，兩者合計約 49,825 次，遠低於每月 200 萬次免費 requests；但沒有各函式完整 duration／CPU 與帳單 SKU，不能宣稱精確為零。Cloud Run functions 的免費額度另含 compute allocation：[Cloud Run functions](https://cloud.google.com/functions)。Cloud Scheduler 是按 job 而非 execution 計價，且每個 billing account 前三個 jobs 免費，因此每分鐘頻率本身不會按 43,000 次另收 Scheduler 費：[Cloud Scheduler pricing](https://cloud.google.com/scheduler/pricing)。

## 流量與部署時間表

| 日期（台北） | 正式部署或變更 | RTDB 下載量變化 | 證據 | 可信度 |
|---|---|---:|---|---|
| 10/1～10/22 | `scheduleDispatcher` 已存在並每分鐘執行，但尚未呼叫補位整樹同步 | 平均 0.137 GiB/日 | Git 顯示排程 8 月即存在；Monitoring 基線穩定 | 高 |
| 10/23 17:34 | commit `dcb44e6` 把 `syncReservePlans(db.ref("guildDraw/main"))` 加到每分鐘 dispatcher | 當日 0.470 GiB，開始上升 | [commit dcb44e6](https://github.com/nightsworker/CapyDraw/commit/dcb44e6eeb895c0a0802faa90fe690d7de4fdfd4)；Cloud Run revision `00009` 建立於 17:35:59 | 高 |
| 10/23 17:40 | commit `f4679a4` 在 cold cache 為 `null` 時回傳 `null`，讓 transaction 等 server authoritative data 後重跑 callback | 同一時段繼續抬高 | [commit f4679a4](https://github.com/nightsworker/CapyDraw/commit/f4679a4fea29b0b00f6020c5b68c7bebd70d6081)；revision `00010` 建立於 17:42:01 | 高 |
| 10/24 | 第一個完整 24 小時 | 1.671 GiB/日，為舊基線 12.2 倍 | Monitoring `sent_bytes_count` | 高 |
| 10/31 00:48～00:55 | 每日獨立補位名單與會長機率調整，revision `00011/00012` 約 00:51/00:56 上線 | 1.760 GiB/日；流量在此前已高 | commits `0dfb9d9`、`aac0def` 與 Cloud Run revisions | 高；不是起因 |
| 11/1～11/30 | 每日約 1,439～1,443 次，部署日偶有額外請求 | 1.780 → 2.067 GiB/日，穩定高基線並緩升 | Monitoring request count 與每日 bytes | 高 |
| 11/18 22:24 | LINE 名單換行版重新部署 dispatcher | 11/17 1.945、11/18 1.912、11/19 1.977 GiB，沒有新的階梯跳升 | revision `00013` 與 Monitoring | 高；不是起因 |

Git commit 日期和正式 revision 日期已分開列出。最關鍵兩次 commit 與 production revision 只差約 1～2 分鐘，且流量在同一天開始跳高。

## 每分鐘排程能解釋多少

上線前 10/1～10/22 平均：

- 帳單口徑 sent bytes：147,452,593 bytes/日（0.1373 GiB）
- payload：124,579,113 bytes/日（0.1160 GiB）

第一個完整日 10/24：

- 帳單口徑 sent bytes：1,794,169,816 bytes（1.6710 GiB）
- payload：963,203,290 bytes（0.8971 GiB）

以 `（10/24 - 舊日均）/ 1,440` 估算每 tick：

- sent bytes 約 1,143,554 bytes（1,116.8 KiB）
- payload 約 582,378 bytes（568.7 KiB）

2026-12-01 的 live `guildDraw/main` 實測是 585,434 bytes（571.71 KiB），其中 `history` 574,823 bytes（561.35 KiB，98.19%）。每 tick 的 payload 568.7 KiB 與整棵 `main` 571.71 KiB 幾乎相同，這是「每分鐘讀整棵」最直接的量化證據。sent bytes 約為 payload 的兩倍，符合短連線／protocol／加密 overhead 也會計入 RTDB 帳單的官方定義。

使用 10/23 17:42 到月底約 11,898 ticks，以及 11 月實測 43,219 requests：

| 月份 | ticks × 每 tick sent bytes | 估計排程下載 |
|---|---:|---:|
| 10 月 | 11,898 × 1,143,554 bytes | 12.67 GiB |
| 11 月 | 43,219 × 1,143,554 bytes | 46.03 GiB |
| 執行天數差 | 31,321 × 1,143,554 bytes | +33.36 GiB |

實際月增量是 +40.06 GiB，因此單是「10 月只跑約 8.3 天、11 月跑滿 30 天」可解釋 83.3%。剩餘約 6.71 GiB 包含正常前端使用、LINE webhook/pending queue、protocol 變化、部署額外 invocation，以及資料／佇列大小或使用量緩慢增加。

## 程式路徑判讀

### 每分鐘 `scheduleDispatcher`

- [`functions/index.js`](../functions/index.js#L2099) 設為 `every 1 minutes`，第 2108 行在其他排程讀取前先對 `guildDraw/main` 呼叫 `syncReservePlans()`。
- [`functions/lib/reserveRuntime.js`](../functions/lib/reserveRuntime.js#L6) 對 `mainRef` 整棵 transaction。cold cache 初始 `null` 時回傳 `null` 以等待 server retry；取得整棵資料後 clone、執行 `plans.ensure()`，再用整棵 JSON 比較。無變更時回傳 `undefined`，所以「不會寫入」，但下載已經發生。
- 每 tick 另外讀 `tomorrowDraw`、`tomorrowRuns`、`items`、`runs`、`lineBindings`、`lineSettings`。這些節點較小；實測 per-tick payload 已足以由 `main` 大小單獨解釋。
- concurrent root write 可能使 transaction retry，增加傳輸；但目前 payload 約等於一次整樹大小，不需要假設大量 retry 就能解釋主要費用。

### 網站前端

- [`index.html`](../index.html#L3108) 自 5 月起就在 `guildDraw/main` 掛 root `value` listener。首次載入與重連要下載完整 snapshot；後續子節點更新時 callback 會拿到本機合併後的完整 snapshot，但不代表網路一定重傳整棵。
- [`refreshFromCloud()`](../index.html#L1049) 每次 `once("value")` 都是完整 root read，且多個操作前會主動呼叫。
- [`saveCloud()`](../index.html#L1041) 使用 root `set(normalized)`，會上傳並替換整棵 `main`，也可能讓其他在線 listener 收到大量 broadcast。
- 這套整樹 listener／refresh／set 早在 5 月就存在；10/23 只加入本地 `ReservePlans.ensure()`，因此它是既有成本與後續優化點，但時間上不能解釋 10/23 的突升。

### 歷史資料成長

- 現況只有 2026-12-01 live 大小，沒有 10 月與 11 月 dated backup，不能直接證明兩月 `history` 各是多少。
- 10/24 由流量反推的每 tick payload 約 568.7 KiB，與現在 571.71 KiB 很接近，表示 10→11 的主要差異不是「同樣讀一次但資料突然大很多」，而是 11 月整月都每分鐘讀。
- 11 月每日 sent bytes 從約 1.78 GiB 緩升至 2.07 GiB，可能包含 history／pending queue 成長、前端使用或 webhook 量；沒有 dated snapshot 時不能把這段全部歸因給 history。

### LINE webhook 與 pending 公告

修改前的一般群組文字即使最後不回覆，仍會先維護 `lineGroups`／`lineObservedMembers`，接著讀 `aiMemory`、`linePersonality` 與完整 `lineBindings`，最後外層再檢查 pending。AI 或固定記憶命中時才會額外碰 `aiConversation`、`aiUsage`、`aiStyle`，詢問公開抽籤時還會讀 `main/history`。

2026-12-01 live 大小：`lineBindings` 26.34 KiB、`aiMemory` 0.68 KiB、`aiConversation` 1.97 KiB、`linePersonality` 0.80 KiB、`aiStyle` 0.45 KiB。這些日常聊天讀取遠小於每分鐘 571.71 KiB 的 `main` transaction，因此不是 11 月主要增量。

值得另外注意：`linePendingAnnouncements` 現在約 289.25 KiB，而 [`claimPendingBatch()`](../functions/lib/linePendingAnnouncements.js#L192) 對每個合格正式群 message 先做 `groupRef.get()`；即使沒有 pending candidate，也會讀整個群組佇列。11 月 `lineWebhook` 共 6,606 requests，若全部都是 carrier event，payload 理論上限約 1.87 GiB，外加 protocol／加密。這是次要但具體的後續優化點。

## 已證實、推論與仍缺資料

### 已證實

- 11 月主要費用服務是 RTDB：NT$1,461.69，占已知專案成本約 90%。
- RTDB 儲存只有約 1.1 MB 且在免費層；成本來自下載而非 storage。
- 10/23 production revision 把整棵 `guildDraw/main` transaction 放進每分鐘排程。
- 流量在該 revision 同日開始上升，首個完整日形成約 12 倍日基線。
- 每 tick 實測 payload 幾乎等於 live `main` 大小，且 `history` 占 `main` 的 98.19%。
- 11 月 dispatcher 實際執行 43,219 次；並非只在午夜或有變更時讀。

### 強推論

- 每分鐘整樹 transaction 是 11 月 RTDB 付費下載的主因，證據強度高；時間、大小與次數三者都吻合。
- 11 月相對 10 月多出的 RTDB 費用約 NT$1,255，主要是新路徑多跑約 31,321 ticks 並跨過免費下載額度。
- Functions 執行費不是主要差額；已知 request count 遠低於免費 request quota，但缺 duration/SKU，不能給精確 NT$0。

### 仍缺

- 10 月 Cost Table CSV 或 Billing report：用來補專案總成本、RTDB 精確費用、Functions／Cloud Run／Artifact Registry 等服務分項。
- 11 月 Cost Table 明細：用來對帳 RTDB NT$1,484.96 與 Firebase NT$1,461.69 的 NT$23.27，判斷是 invoice-month、稅、credit、rounding 還是 usage-date 差異。
- 10 月、11 月 dated RTDB backup：用來直接比較 `main/history` 大小，而不是由 per-tick payload 反推。
- 各聊天 trigger 的 production safe counter：目前 logs 沒有足夠聚合欄位可精確估算停用聊天後的月降幅。

## 後續效能建議（本次未實作）

1. 最高優先：不要每分鐘 transaction 整棵 `guildDraw/main`。先讀一個很小的日期／版本 marker，只有跨日或狀態過期才同步；更理想是把補位 plan 狀態拆到不含 history 的小節點，午夜用獨立每日 job 更新。
2. 把 `history` 從網站頻繁讀寫的 root state 拆開，前端改用 targeted child reads/updates，避免 `set()` 整棵 main。
3. pending queue 只保留 active items；sent/cancelled 記錄限量歸檔或刪除，carrier event 不要 `get()` 289 KiB 的完整歷史佇列。
4. 為排程記錄安全的 bytes／changed／retry 指標，讓之後能直接分出 no-op 與 rollover。
5. 現在啟用 Cloud Billing BigQuery export，未來可按 service/SKU/usage date 精確對帳；既有月份是否能回填依 dataset location 與啟用時間而定。
