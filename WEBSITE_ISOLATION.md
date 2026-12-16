# STEP 3-B：網站寫入隔離（分支演練，未部署）

## 本機驗收

Windows PowerShell，在 feature/daily-sailing、已安裝 functions 相依套件的專案根目錄執行：

    node functions/scripts/previewWebsite.js

Node 22、Android Studio JBR 或 PATH 上的 Java，並需已有本機 Firebase Emulator 快取
`.cache/firebase/emulators/firebase-database-emulator-v4.11.2.jar`。請先確認 19347、8787 沒有其他 listener。
看到 DEMO 後開 http://127.0.0.1:8787/ ，按「使用 Google 登入管理」即為本機模擬身分。
Ctrl+C 關閉，重新啟動重建 demo namespace。可用 Chrome 裝置模式看手機版，不開放手機經 LAN 直連。

- 固定測試時鐘為啟動當日台灣 16:30。測試 ID 1001–1032，會長 1013，副會長測試可填 1012。今日已公告，選明日抽籤，再試補上、跳過。
- 新增 9999、編輯、停用、調整排除或週間限制後，於發船管理核對資格差異；私有輸入不同時，先雙確認同步再抽今日或明日。這是 demo 資料，不要輸入真實個資。
- 更新每日發船狀態，今日人工確認輸入「今日日期 15:00」、原因，雙確認後可手動結航。昨日模擬未結算，確認已送達可填「昨日日期 15:01:00.000」。不能以這些測試時間當正式送達證據。
- 附加 `--e2e` 使用 Chrome headless 在新設定檔自動驗收後關閉。測試用 HTTP 轉接器只在本機記憶體置換設定，使用相同授權 helper、website service、sailingAdmin 與真實 RTDB Emulator。不是 Functions / Auth Emulator；不測正式 Google、CORS、LINE、排程、AI、CDN Excel。測試腳本不打包進 Functions；不可在 Pages 加測試登入。
- Rules 驗收：另外啟動只聽 127.0.0.1 的空 RTDB Emulator，設定 FIREBASE_DATABASE_EMULATOR_HOST 為其 loopback host:port，執行 `node functions/scripts/checkWebsiteRules.js`。只允許 demo namespace。含匿名、一般使用者、Google 會員及管理員的模擬 JWT、條件式 PUT、後端 Admin SDK 真實 transaction。另見 checkDrawSettlement、checkSailingEmulator 和 HISTORICAL_REPAIR.md；只允許隔離演練。

## 寫入盤點與相容性

| 入口 | 原行為及新版邊界 |
|---|---|
| 啟動、同步、瀏覽、匯出 | 舊空資料自動 set 已移除。只保留 main 的 on/once；無自動儲存、REST PUT/PATCH 或失敗回寫。空庫及未啟用 Member ID 的舊庫須另案初始化或遷移。 |
| 會員、名單 | 舊 saveCloud 全量 set/大範圍 update 改 manageWebsite 的 add/edit/active/settings/importMembers。只新增最多 100 筆新 ID，不接受全庫 JSON、任意路徑、wipe 或改 ID。會員停用保留 binding、歷史及週間設定。 |
| 池子與限制 | pool、exclusion、weekday、deleteWeekday 只改指定池或條件；resetPools 限非私有模式。私有資格透過 manageSailing/inputs 核對指紋，未同步不可抽近日名單。 |
| 抽籤與歷史 | draw 只交日期及明確 replaceId；伺服器使用當前主檔、池與條件，crypto.randomInt 和原抽法。deleteHistory 依唯一 ID，每批最多 100，沿用不回補。已發布、在途、已有 claim/收據、航次或補位紀錄等均保守拒絕替換及刪除。抽籤不提供可驗證隨機證明；有權管理員仍可明確重抽未發布日期或調池。 |
| 補位 | 原 browser transaction 改 reserve（refresh/filled/skipped），核對日期、目前順位、busy、確認狀態。私有模式只從 live 規劃，與 LINE 共用 planner 及重疊 RTDB transaction；網站投影及 history 使用紀錄同筆提交。main 的 legacy reserve 欄位不是私有模式權威；匿名畫面不讀私有狀態。manageSailing/sync 不再接受 client record。 |
| LINE | 原有 Google 驗證 API：解除綁定、Bot 管理員、正式群切換、Profile、手動發送、補登、排程 CRUD、明日公告設定；保留既有專用寫入。Webhook 綁定、幫綁、同步仍可用 Admin SDK 同步 lineNameHint，與網站版本不同步，Profile 可能再次改名。 |
| 自動化與工具 | Scheduler 的 marker、reserveRuntime、claim、pending、run、公告結算、sailingDays、補位鎖、對話/AI 狀態均為伺服器寫入；無新增 scheduler 或 Push。歷史 audit 唯讀；repairDrawSettlement 用授權 Admin SDK CAS，check 系列只在 demo 寫入。根目錄 UI helper 無 SDK 寫入；陣列 push、Map.set 不是 RTDB。 |

所有管理操作沿用 Firebase 驗證與 ADMIN_UID，要求 Google provider。網站密碼和 LINE Bot Admin 都不是網站授權。manageWebsite schema=1，嚴格核對 action、參數、version 和 requestId；前端等同步回執，衝突、逾時或結果不明請重新整理後核對。失效 session 重新登入。不要連按或直接換 requestId 重送。

## 並行與恢復

- guildDraw/siteWriter 私有交易鎖序列化網站表單。不同會員同時修改也可能收到 409，重載後重新確認。簡單設定在鎖內讀最新指定節點，精確 update 與 main/websiteStamp 原子提交。LINE 事件不持此鎖。舊頁仍能寫的過渡期不能提供版本保證。
- draw、reserve、deleteHistory、resetPools 在 guildDraw 共祖做單一 Admin SDK transaction，重驗鎖、版本、ID、補位、公告；冷快取 null 參與 CAS，不直接 abort。交易重試可能重算未提交的亂數，只有一次提交可見。讀取 history 前置上限 513，超過 512 筆拒絕，需事先另案封存。沒有分頁的既有公開 main listener 保留。
- 同 UID 原請求原樣重送，最近一次提交回原 stamp，再早的版本拒絕。用 recordId、版本、池子、reserveUses、confirmed、claim、receipt 核對；已提交只重新讀取，不再抽籤、消耗、重發或直接改 history。程序死亡可能留下 siteWriter；鎖不自動到期。停寫、確認舊 invocation 已終止且無在途寫入，備份並核對 nonce、at、stamp；另行批准後由授權操作員用 Admin SDK transaction 僅當 nonce 仍相同才清該鎖，否則停下。不可清除 LINE busy、flight、claim。重新載入確認。

## 成本與分階段切換

指定離線備份 JSON 大小：guildDraw 約 1,110 KB、main 約 627 KB、history 約 615 KB、members 約 6.4 KB。以下估算不含 SDK 封包、壓縮、listener 廣播及 CAS 重試，並非帳單或上限。

| 操作 | 舊 | 新 |
|---|---|---|
| 匿名瀏覽 | 一個 main listener，初始 627 KB | 相同；沒有自動寫入，無新增 invocation |
| 編輯會員 | 常有一次 main 讀、一次接近 627 KB 寫 | 1 次 Function；stamp、會員兩筆小讀，精確一次 update 加兩次小鎖交易，約數百 bytes |
| 新增、停用、排除、週間、設定 | 同上 | 1 次 Function；stamp 加 12 個指定子讀約 8–12 KB，精確一次 update 約數百 bytes 至數 KB，加兩次小鎖交易。資格變動使舊模式下一次 dispatcher 重新核對一次 main；不在編輯流程讀 history |
| 抽籤、刪除、重置、補位確認 | main 讀寫，補位用 main transaction | 1 次 Function、stamp、一次限量 history 讀、一次 guildDraw CAS、兩次小鎖交易；約 1.73 MB 讀、1.11 MB 寫，冷快取/競爭另計。私有抽籤及補位後另 1 次 sync 查 live。與 webhook 等共祖，競爭較高 |
| 航次管理查詢 | getSailingDays | 1 次 Function，settings、版本、指定日或三日航次、各日 calls/必要時 archive 與 pending，私有另一次查 live；通常數 KB 至數十 KB，無寫入 |
| 一次性遷移 | 不屬於常態 | 另核准後才讀 legacy 補位、history 等，預覽與確認各一次，建立 live/archive；本次不做 |

沒有每分鐘新增整樹作業或一般聊天 history 掃描。既有 marker / 跨日同步、到期明日抽籤查詢與發送仍有原成本。共祖 CAS 讀寫整棵包含私有資料，部署前需接受衝突和資料成長風險，接近 SDK 寫入大小或歷史上限前須另案拆分/封存。

1. 盤點舊密碼操作人員，由本人以 Google 登入，在 Firebase Authentication 對照 UID、已驗證信箱，經既有負責人以第二管道核身並確認是否應取得**全部** LINE 與網站管理權。舊密碼不證明資格。經另案批准後保留原名單、將核准 UID 以逗號附加到 ADMIN_UID，更新引用此參數的 Functions，至少兩名獨立可信管理員實測。若只可操作抽籤、不可管理 LINE，先停下決定最小權限方案。
2. 備份、雙旗標 OFF。先準備 manageWebsite、getLineBindings、getSailingDays、manageSailing。refreshMemberLineName 新版要求版本，若舊站仍需使用先保留舊端點，切換窗口暫停 Profile 更新；避免部署前後混用。統一 Google 驗證需更新所有 withAdminRequest 使用者；補位凍結共用模組需另審 lineWebhook、sendDrawToLine、scheduleDispatcher。未經版本核對不可整批部署。
3. 在維護窗口更新 Pages 與版本化靜態腳本、refreshMemberLineName，確認 API schema 及登入，清快取、關舊分頁，檢查公開瀏覽、會員、抽籤、補位、既有 LINE、排程及歷史功能。舊寫入仍可能發生，禁止同時正式遷移/補登。驗收全部管理員資格，未通過就停在此階段。
4. 再備份核對差異，另核准收緊 main Rules；根與父層無 write grant，私有節點預設拒絕。確認舊 SDK、REST、登入者全拒絕，授權 API 正常。回退優先恢復相容 API/UI，必要時僅瀏覽，不能重開公開寫入。待後續核准再考慮歷史修復或私有遷移。
