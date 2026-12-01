# CapyDraw Firebase RTDB 成本優化第二階段報告

調查與本機修改日期：2026-12-01（Asia/Taipei）
狀態：已完成本機修改與測試；**尚未部署、尚未 commit、尚未 push，正式 RTDB／Rules／Billing 均未修改**。

> 需求變更附註（2026-12-01）：後續需求已恢復喵餅原有聊天、人格、記憶、管理員私訊與 OpenAI 路由。本文的 scheduler／RTDB 成本調查與 marker 優化均維持有效；下方「停聊節省」只保留為歷史情境分析，不代表目前 working tree 的功能狀態。

## 結論摘要

本階段已把 `scheduleDispatcher` 每分鐘對 `guildDraw/main` 執行的整樹 transaction，改成先讀取一個 81 bytes 的持久化 `reserveSyncMarker`。只有跨日、舊資料沒有 marker、補位演算法／池版本升級，或上次同步未成功時，才回退到原本的整樹 transaction。

這不是「補位只需每天更新一次」的假設。網站的每一個正式補位輸入變更仍會立即執行 `ReservePlans.ensure()`；補位操作使用 transaction；手動 LINE 發送與 pending draw 在送出前仍強制完整同步。marker 只用來證明目前資料已由正式寫入路徑完成同步，且不依賴 process memory。

以 2026 年 11 月的 57.093 GiB RTDB 總下載量、43,219 次排程、NT$1,461.69 RTDB 費用為基準：

- **實測基準**：舊的每分鐘 main transaction 約占 46.03 GiB／月。
- **保守估算**：新補位同步路徑約 0.18～0.36 GiB／月，減少約 45.67～45.85 GiB（99.2%～99.6%）。
- **保守估算**：若其他 11 月流量完全不變，RTDB 總下載約由 57.093 GiB 降為 11.24～11.43 GiB／月。
- **費用推估**：考慮免費額度、GB/GiB 口徑與每日流量分布的不確定性，RTDB 月費粗估約 NT$40～110，相較 11 月可能少約 NT$1,350～1,420。

以上是模型推估，不是已實現的節省；必須部署後用 Cloud Monitoring 與下一期 Billing 對帳。

## 證據標示

- **實測**：上一階段由正式環境 Cloud Monitoring、Firebase Console 或當時 live snapshot 取得。
- **程式碼確認**：可由目前 repo 的控制流程直接證明。
- **推論**：時間與程式行為吻合，但缺少 path-level production trace。
- **估算**：以既有測量值乘上執行次數或協定開銷假設。

## 一、原始功能需求與歷史原因

### 1. `dcb44e6` 為何加入每分鐘補位同步

commit `dcb44e6`（Git commit time：2026-10-23 17:34:35 +08:00）建立今日／明日補位計畫，並在三條 server 路徑加入 `syncReservePlans()`：

1. `scheduleDispatcher` 每分鐘執行，確保網站沒有人開啟時，Asia/Taipei 00:00 仍會把明日名單升為今日，再建立下一個明日名單。
2. 手動 `sendDrawToLine` 在發布前同步，避免發出過期補位名單。
3. reply-first pending draw 在真正利用下一則群組訊息送出前同步並重新 render。

這項修改解決的是「跨日與 LINE 發送不能依賴瀏覽器在線」的正確性問題，不只是每日背景刷新。上一階段查到 production revision `00009` 約在 2026-10-23 17:35:59 上線；Git commit 時間與正式部署時間應分開看。

### 2. `f4679a4` cold-cache 修正解決什麼

commit `f4679a4`（Git commit time：2026-10-23 17:40:49 +08:00）修正 Admin SDK 新 instance 的 transaction callback 第一次收到 `null` 時，原程式過早結束的問題。新邏輯對 `current === null` 回傳 `null`，讓 Firebase 取得 server authoritative state 後重試 callback。

若沒有此修正，cold start 可能把「尚未拿到資料」誤認成「沒有資料，不需同步」，造成跨日補位漏更新。上一階段查到 production revision `00010` 約在 17:42:01 上線。

本階段保留完整 `syncReservePlans()` 與上述 cold-cache 行為；只在每分鐘入口前增加小型 marker gate。

### 3. 10/31 每日獨立補位名單修改

- `0dfb9d9`（2026-10-31 00:48:40 +08:00）改為每天獨立抽補位、前一天名單排除、實際補上／跳過才移入 `reserveUsedPool`、不足五人時整池回收；今日的使用行為不再改動已公布的明日名單。
- `aac0def`（2026-10-31 00:55:20 +08:00）把會長改為每格 20%，允許連續兩天出現，且會長不進一般補位池／已補過池。

這兩個 commit 改變了 planner 資料依賴與每日名單語意，但沒有改變「每分鐘整棵 main transaction」的成本型態。

## 二、目前補位重新計算的完整條件

`ReservePlans.ensure()` 不是單純日期函式。它會依下列資料重算、過濾、補滿或凍結計畫：

| 類別 | 資料依賴 | 可能效果 |
|---|---|---|
| 日期 | Asia/Taipei 今日、明日、昨日 | 00:00 升格 tomorrow、建立新的 tomorrow；多天未執行直接恢復到今天 |
| 會員母體 | `members` active 狀態或 legacy `guildMembers` | 新增可用者、移除／停用失效者、維持 Member ID |
| 會長 | `presidentMemberId`／`presidentName` | 每個缺額 20% 機率；不進一般池；可跨日重複 |
| 永久排除 | `cabin4ExcludedMembers` | 今日與明日補位均排除 |
| 星期限制 | `roleWeekdayRestrictions` 中 cabin4 規則 | 依各日期的 Asia/Taipei 星期排除 |
| 當日上船者 | history 的 captain、guardian、cabin4 與 `memberIdentity` snapshot | 不得與該日船長、守護、第四艙重複 |
| 前日名單 | history 或 stored original queue | 一般成員不得與昨天補位重複；會長例外 |
| 池狀態 | `reservePool`、`reserveUsedPool`、`reservePoolVersion` | 實際補上／跳過後暫停抽取；不足五人時整池回收 |
| 今日計畫 | `reservePlanDate`、queue、original queue | 保留 FIFO 與已用後缺額；不被排程自動補回 |
| 明日計畫 | date、queue、original queue、signature | 未發布時依上船／資格變動 reconcile；已發布後凍結 |
| 發布狀態 | `lineReserves`、`lineSentAt`、`lineSendCount` | 已公布明日名單不可再刷新 |
| 使用紀錄 | global 與 history `reserveUses` | migration、補上／跳過紀錄及 history snapshot |
| history snapshot | `reserves`、`reserveRemaining`、warnings、identity reserves | 保持抽籤紀錄與 LINE 顯示一致 |

### 觸發時機與寫入來源

| 來源 | 何時觸發 | 同步方式 | marker 安全性 |
|---|---|---|---|
| 每分鐘 scheduler | 每分鐘 | 新版先讀 marker；stale 才整樹 transaction | marker 在 transaction 完成前不會更新 |
| 網站一般設定／抽籤／會員／排除／池操作 | 使用者儲存 | `normalizeState` → `ReservePlans.ensure` → root `set` | 同一份 payload 內原子帶入 current marker |
| 補上／跳過／手動刷新補位 | 使用者操作 | main root transaction；先 ensure 再執行 action | transaction retry 會以最新 server state 重算 |
| 手動 LINE 發送 | 每次發送 | 保留強制 `syncReservePlans()` | 不依賴 marker 快路徑 |
| pending draw 真正送出 | 有 draw pending 且取得 reply token | 保留強制 sync，然後重讀 history／bindings render | 不依賴 marker 快路徑 |
| LINE 綁定／Profile 名稱更新 | 綁定或按更新名稱 | targeted child/root multi-location update | 只改 `lineNameHint` 與歷史 LINE snapshot，不影響補位資格或遊戲 ID |
| publication metadata | Push、Reply 或 backfill 成功 | targeted history update/transaction | 作用是凍結已公布名單，不需重抽；發送前已有強制 sync |
| 網站 root value listener | 初次連線、重連、遠端更新 | normalize + render | listener 本身不寫資料；缺 marker 時下一分鐘 fail-safe 同步 |

正式產品路徑全部符合 writer contract。唯一無法由應用程式保證的是：有人直接透過 Firebase Console／自製 Admin script 修改補位相依欄位，卻保留看似 current 的 marker。這不是現有正式功能；若未來允許這種維運寫入，必須同時刪除 marker，或改走共用 server mutation API。

## 三、修改前後架構

### 修改前

```text
每分鐘 scheduleDispatcher
  └─ guildDraw/main transaction
       ├─ cold cache 取得整棵 main
       ├─ transaction retry 可能再次取得整棵 main
       └─ ReservePlans.ensure（即使完全無變更）
  └─ 讀取既有 LINE 排程、run、binding、settings 節點
```

history 約占 main 98.19%，所以即使 planner 只需要少量會員、池、兩日 history，transaction 仍把約 571.7 KiB 的整棵 main 拉進每次 invocation。

### 修改後

```text
每分鐘 scheduleDispatcher
  └─ GET guildDraw/main/reserveSyncMarker
       ├─ 日期 + 版本皆 current → 不碰 main transaction
       └─ 缺少／跨日／版本不符 → 原 syncReservePlans(main)
              ├─ cold-cache retry 保留
              ├─ transaction retry／多 instance 保留
              └─ ensure 全部成功後，最後寫 current marker
  └─ 原有 LINE 排程、run、binding、settings 流程完全保留

正式資料變更
  ├─ 前端 root save：ensure → set(state + marker)
  ├─ 補位 action：transaction(latest → ensure → action)
  └─ LINE 發送：強制 full sync → render/send
```

marker 範例：

```json
{"version":1,"planDate":"2026-12-01","tomorrowDate":"2026-12-02","poolVersion":2}
```

序列化後為 81 bytes。`SYNC_MARKER_VERSION` 用於 planner 語意升級；未來改動補位演算法、且需要當天立即重算時，必須提高版本。`POOL_VERSION` 則處理池資料 migration。

### 為什麼本階段未改成 event-driven

事件驅動可再降低跨日檢查，但目前補位依賴 main 內多個欄位、history 與前端 root set。直接新增多個 child trigger 會引入重複觸發、觸發順序與 root set fan-out，且仍需要可靠性排程。marker gate 能保留原本每分鐘可靠性保護、無資料搬移、無 Rules 修改，修改面最小。

## 四、修改檔案與關鍵行

行號以本報告完成時的 working tree 為準：

| 檔案 | 行號 | 修改 |
|---|---:|---|
| `functions/lib/reservePlans.js` | 9～37 | 新增 marker key/version、Asia/Taipei 日期內容與 current 驗證 |
| `functions/lib/reservePlans.js` | 205～241 | `ensure()` 全部 reconcile/snapshot 成功後才寫 marker |
| `functions/lib/reserveRuntime.js` | 6～16 | 保留原 full transaction 與 cold-cache retry |
| `functions/lib/reserveRuntime.js` | 18～35 | 新增 `syncReservePlansIfNeeded()`；每次只先讀 child marker |
| `functions/index.js` | 17～24 | 匯入 gated sync |
| `functions/index.js` | 1375～1436 | 原有指令、人格、記憶、選擇性 AI 與管理員私訊路由完整保留 |
| `functions/index.js` | 1450～1469 | 聊天／指令回覆後仍在外層處理 pending；draw pending 保留 full sync |
| `functions/index.js` | 1524～1558 | 手動 LINE 發送保留 full sync |
| `functions/index.js` | 2126～2149 | dispatcher 改走 marker gate，非 current 狀態留下安全 log，原六個排程讀取保留 |
| `index.html` | 666～692 | default state 加入 marker，支援舊資料 |
| `index.html` | 820～869 | normalize 以 `...parsed` 保留未知／新欄位 |
| `index.html` | 1042～1048 | root `set()` 前固定先 ensure |
| `index.html` | 1304 起 | 補位操作使用 root transaction 且先 ensure |
| `index.html` | 3106～3123 | root value listener 行為維持不變 |
| `functions/test/reserve-runtime-sync.test.js` | 全檔 | 14 組 marker、跨日、cold-cache、併發與相容性測試 |
| `functions/test/line-schedule-integration.test.js` | 40 起 | 鎖定 dispatcher gated sync，手動與 pending 強制 sync |
| `functions/test/line-chat-enabled.test.js` | 全檔 | 聊天恢復回歸測試；驗證私訊、記憶、人格、AI、pending 與 secret 綁定 |
| `README.md` | Miaobing AI／scheduler 章節 | 記錄原有聊天行為與 marker writer contract |

## 五、每分鐘實際讀取範圍

無資料變更的正常分鐘：

1. 新增的小型讀取只有 `guildDraw/main/reserveSyncMarker`，payload 81 bytes。
2. 原 dispatcher 既有的六個讀取不變：
   - `guildDraw/lineSchedules/tomorrowDraw`
   - `guildDraw/lineSchedules/tomorrowRuns`
   - `guildDraw/lineSchedules/items`
   - `guildDraw/lineSchedules/runs`
   - `guildDraw/lineBindings`
   - `guildDraw/lineSettings`
3. 只有 marker stale 時才讀／transaction `guildDraw/main`。
4. 只有明日公告到期檢查需要 draw 時才另外讀 `guildDraw/main/history`；這是原公告功能，未移到高頻無條件路徑。

因此本次修正沒有把整樹讀取轉移到 webhook、前端或另一個每分鐘節點。

## 六、下載量與費用估算

### 基準（實測）

| 項目 | 2026-11 基準 |
|---|---:|
| RTDB 總下載 | 57.093 GiB |
| scheduleDispatcher requests | 43,219 |
| RTDB 費用 | NT$1,461.69 |
| Firebase Console 付費下載 | 約 46.2 GB |
| 每 tick 舊 main sync sent bytes | 約 1,116.8 KiB |
| 舊 main sync 月量 | 約 46.03 GiB |
| 當時 main JSON | 約 571.7 KiB |
| history 占 main | 98.19% |

### 新路徑 payload

- marker JSON：81 bytes。
- 43,219 次 × 81 bytes = 3,500,739 bytes，約 **3.34 MiB／月（0.0033 GiB）**。
- 每天 1,440 次約 113.9 KiB payload。
- 跨日完整同步若以舊實測每次 1,116.8 KiB 保守估算，30 次約 **0.032 GiB／月**。

### Protocol／encryption overhead

RTDB 計費下載包含 protocol 與 encryption overhead。marker 很小，不能只用 81 bytes 宣稱最終帳單量：

- **較合理的增量判斷**：scheduler 後面本來就會讀六個 RTDB 節點，連線／TLS 通常可共用；marker 額外成本主要是 RTDB frame 與少量 key/value metadata。
- **本報告保守上限**：仍把每 tick 3.5～8 KiB 的連線／加密開銷全部歸給 marker。43,219 次約 0.14～0.33 GiB，再加 marker payload 與每日一次 full sync，得到 **0.18～0.36 GiB／月**。

這個上限刻意高估 marker 的獨立成本；實際值很可能更低。

### 修改後模型

| 項目 | 保守估算 |
|---|---:|
| 補位同步路徑／日 | 6.1～12.5 MiB |
| 補位同步路徑／月 | 0.18～0.36 GiB |
| 相較舊 46.03 GiB | 減少 45.67～45.85 GiB |
| RTDB 全專案／月 | 11.24～11.43 GiB |
| RTDB 月費 | 約 NT$40～110 |
| 相較 11 月可能少 | 約 NT$1,350～1,420 |

費用範圍不能直接用 GiB 乘單價定案，因 Firebase Console 使用 GB、免費量約 10.5 GB，且免費額度與每日流量分布會影響付費量。上一階段 Cost Table 的 RTDB NT$1,484.96 與 Firebase 顯示 NT$1,461.69 仍相差 NT$23.27，須待同一 invoice/usage-date 口徑明細再對帳。

## 七、正確性與相容性防護

| 風險 | 防護 |
|---|---|
| Cold start | full sync 保留 `current === null → null`，等 server authoritative state 重試 |
| 多 instance 同時看到 stale | 各自進 transaction；後到者在最新 state 上 no-op，辨識為 `current-after-race` |
| transaction retry | callback 每次 clone 最新 current 再 ensure，不重用 process cache |
| 同步失敗 | marker 不會更新；exception 使 invocation 失敗，下分鐘再試 |
| reconcile 沒 commit 但別的 instance 已完成 | 從 transaction snapshot 驗證 marker，安全判為 `current-after-race` |
| 多天沒執行 | ensure 直接以當前 Taipei 日期恢復今日／明日，不逐日盲目 replay |
| 舊資料無 marker | 第一次排程自動走原 full transaction 並建立 marker，不需資料 migration |
| 前端 root set 覆蓋 marker | `normalizeState` 保留欄位，`saveCloud` 在 set 前重新 ensure；舊前端若丟失 marker，下分鐘仍 fail-safe full sync |
| 已發布明日名單 | `isPublished()` 分支繼續凍結，不因 marker 優化重抽 |
| 未來 planner 改版 | 必須 bump `SYNC_MARKER_VERSION`；README 與程式註解已記錄 |
| 異常 future `reservePlanDate` | ensure 不會倒退日期，也不會誤寫 current marker；會持續 fail-safe full sync並留下 incomplete log |

### 已知 writer contract 限制

直接在 Firebase Console 修改 eligibility、history 上船者、queue 或 pool，卻不清除 marker，會繞過正式同步協定。建議後續若要支援人工維運：提供 authenticated server mutation endpoint，由 endpoint transaction 內執行 ensure；不要把 Console 直接編輯當成正式流程。

## 八、其他 Firebase 成本問題

### 1. 前端 `guildDraw/main` root value listener

**程式碼確認**：網站連線後對 root 使用 `on("value")`。初次載入與重連需要整棵 main；callback 會收到完整 local snapshot。

**重要區分**：子節點變更時，callback 看起來仍是完整 snapshot，不代表網路每次都重新下載完整 main；Web SDK 可用本機 cache 合併 server delta。但 root `set()`、cache miss 與重連仍可能傳送大 payload。

**建議**：中期拆出 `history`，主畫面只監聽 active state，歷史頁按需分頁。這需要資料 migration、雙讀／雙寫與 rollback 設計，本階段未執行。風險高，潛在節省高。

### 2. `refreshFromCloud()`

**程式碼確認**：多數管理操作先 `once("value")` 讀 main root，再 root set。若 active listener cache 可用，實際網路量可能小於完整 root；但不能保證所有重連／cold client 都命中 cache。

**建議**：把高頻管理 mutation 逐步改成 server-side 或 child transaction，以最新 server state驗證並只回傳必要結果。不可直接移除 refresh，否則會增加 stale overwrite 風險。本階段不改。

### 3. `saveCloud()` root `set()`

**程式碼確認**：每個設定、抽籤與會員變更會把 main（含 history）整棵寫回。Firebase 主要按下載計費，但 root set 會讓所有在線 root listeners 接收更新，且 upload／database load 也增加。

**建議**：先把操作改成 targeted multi-location update／transaction，再拆 history；需逐項證明 pool snapshot、undo、Member ID 與抽籤原子性。風險中高，本階段不改。

### 4. `linePendingAnnouncements` 完整群組佇列讀取

**程式碼確認**：每個符合 carrier 條件的正式群組訊息都會在 `claimPendingBatch()` 先執行 `groupRef.get()`，讀取該群的 `items` 與 `events` 全部資料，然後才知道是否沒有 pending。當時 live subtree 約 289 KiB，sent/cancelled item 仍保留。

以 11 月 6,606 次 webhook 全部都是同一正式群組 carrier 作極端上限：289 KiB × 6,606 約 1.82 GiB payload，尚未含 protocol overhead。實際值會因非 message／非 default group 與資料大小不同而較低。

**建議設計**：新增 server-only `active` 小型索引或 head/count，enqueue 與 settle 用同一個 multi-location update／transaction 維護；consumer 先讀 head，再只 transaction 目標 item。需要 legacy backfill、stale index repair 與併發測試，且不能只加未建立 `.indexOn` 的 query。本階段未直接改，以免公告漏送。

### 5. 其他整棵 main 讀取

`getLineBindings`、更新 LINE Profile、切換正式群組等管理 endpoint 會讀 main root。它們是人為、低頻操作，優先度低於 scheduler、pending queue 與前端 root 架構。可先改為只讀 `main/members`，更新名稱另以 targeted history traversal 或索引處理。

### 6. 歷史情境：若停用喵餅聊天可省下的讀取

上一階段曾評估停用普通群聊、喵餅前綴、@mention、非 `!` 控制與管理員非 `!` 私訊；在那個已撤回的方案下，可避免為閒聊讀取：

- `guildDraw/aiMemory/items`
- `guildDraw/aiConversation/...`
- `guildDraw/linePersonality/...`
- `guildDraw/aiStyle/...`
- 聊天用 published history retrieval 與 OpenAI rate-limit／usage transaction
- 聊天用 OpenAI request

目前需求已恢復上述聊天行為，所以這些讀取與 API 呼叫會再次發生。因缺少 10～11 月各類訊息觸發分布，仍無法可靠估計聊天的 RTDB／OpenAI 月成本；已確認它明顯小於原本每分鐘 main transaction，但不是零。

## 九、測試與驗證

### 新增／擴充測試

- 無資料變更的 minute tick 只讀 marker，不 transaction main。
- Asia/Taipei 跨日與多天未執行後恢復。
- cabin4 永久排除與星期限制修改。
- 成員新增、刪除／停用與資格異動。
- 手動 queue 編輯、補上、跳過與刷新。
- cold Admin SDK cache。
- transaction retry 讀取最新併發會員資料。
- 多 instance 同時看到 stale marker。
- 同步失敗後下一分鐘重試。
- 舊資料沒有 marker。
- 前端 root set 的 ensure-before-set contract。
- dispatcher 使用 gated sync；手動 LINE 與 pending draw 保留 forced sync。
- 喵餅聊天恢復、正式指令權限，以及聊天後仍繼續處理 pending 公告。

### 執行結果

| 檢查 | 結果 |
|---|---:|
| 全部 Node tests | 566 passed，0 failed |
| marker／排程／聊天路由重點測試 | 31 passed，0 failed |
| ESLint | passed |
| `git diff --check` | passed |
| Firebase Emulator | 未執行；repo 未配置本機 RTDB emulator 測試資料，改以可觀察讀取範圍與 transaction retry 的 mock 驗證 |

既有 AI、人格、記憶與安全限制單元測試仍保留並通過；production webhook routing 測試確認這些功能已恢復，且不影響正式指令與 pending 公告。

## 十、部署、驗證與回滾方案

### 建議部署順序

1. 保存目前 production revision 與 hosting release ID。
2. 先部署 Functions；第一次 minute tick 因沒有 marker，會執行一次舊式 full sync並建立 marker。
3. 再部署 Hosting，使前端 default state、normalize 與 writer contract 版本一致。
4. 不需資料 migration，不需刪 history，不需修改 Rules。
5. 觀察至少 48 小時，跨過一次 Asia/Taipei 00:00。

Functions／Hosting 的先後不會破壞資料：舊前端若暫時丟失 marker，下一分鐘只會退回 full sync；舊 scheduler 遇到新 marker 也只會忽略它並維持原行為。

### Cloud Monitoring 驗證

以部署時間畫垂直線，對比前後同星期、同時段：

1. `firebasedatabase.googleapis.com/network/sent_bytes_count`：日量應由 11 月約 1.9 GiB/day 級別，降到其他流量基線加約 6～13 MiB/day 的補位同步增量；若其他使用型態相同，模型約 0.38 GiB/day。
2. `firebasedatabase.googleapis.com/network/sent_payload_count`：應看到約 571 KiB/min 的階梯消失。
3. `scheduleDispatcher` request count：仍應約 1,440/day，證明不是靠停掉排程省費。
4. Functions logs：平常不記錄 `current`；跨日或初次部署應看到一次 `Reserve plan synchronization: synced`。若反覆出現 `incomplete`，立即調查 future date、缺會員或 transaction 問題。
5. 00:00 後人工唯讀確認 `reserveSyncMarker.planDate`、今日／明日日期與名單；再確認 16:00 公告、pending Reply、手動發送均正常。
6. 7 天後用相同 Asia/Taipei 日界重算 daily bytes；下一張帳單以同一 usage-date／invoice-month 口徑對帳。

建議告警：部署 48 小時後若 sent bytes 持續高於約 0.6 GiB/day，或 schedule request 正常但 payload 仍呈每分鐘約 571 KiB 階梯，視為 marker gate 未生效。

### 回滾

1. 回滾 Functions 到前一個 production revision：舊版會恢復每分鐘 full transaction；資料中的 marker 是未知欄位，不影響舊 planner。
2. 視需要回滾 Hosting；不需刪除 marker，也不得刪 history。
3. 若只發現前端 writer contract 問題，可先回滾 Hosting；Functions 在 marker 遺失時會 fail-safe full sync。
4. 回滾後用同一 Monitoring chart 確認流量回到既有基線，並保留異常 logs 供修正。

## 十一、後續優先順序

1. **高優先、中風險**：pending queue active index，避免每則正式群訊讀完整歷史佇列。
2. **高效益、高風險**：把 history 從 main active state 拆出，提供分頁／按日期讀取與雙寫 migration。
3. **中優先、中高風險**：把前端 root set 改為 targeted server transaction／multi-location update。
4. **中低優先、低中風險**：管理 endpoints 改只讀 `main/members`，避免為會員頁讀 history。
5. **可觀測性**：部署後記錄 gated sync 狀態計數與 bytes dashboard；若要 path-level 精確歸因，再設計短期、無敏感資料的 production profiler 流程。

本階段刻意不做破壞性資料搬移、不改 Rules、不刪任何歷史紀錄，也沒有把原本的高頻整樹讀取轉移到其他路徑。
