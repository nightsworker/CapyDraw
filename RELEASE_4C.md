# 4-C 本機候選，尚未發布

## Pages
以 Node 22 執行 `node tools/pages.js`，輸出 build-pages/<時間>/site 及外層 manifest.json、SHA256SUMS.txt。只上傳 site。Firebase compat、Excel bundle 為既有 CDN 依賴，LINE 群圖為動態 URL。候選工作流程只接受 main 的完整 SHA 手動派送。正式前設定 github-pages environment 僅 main、必要覆核人、禁止自行覆核。先在 Settings → Pages 將 Source 改為 GitHub Actions、確認舊的 branch build 已停止且無排隊工作，再整合 main，絕不可反過來。公開 Git repo 不因 Pages 白名單變私有。切換後以首頁與五個 JS 的實際回應及 manifest 核對，確認後端、測試、環境檔均不可下載。rollback 僅使用安全白名單版本。

## 切換
先於旗標 OFF 時更新 scheduleDispatcher、manageSailing、manageWebsite、lineWebhook、sendDrawToLine，逐批驗證。refreshMemberLineName 需要 version、requestId，留到切換窗口；不要部署 getReserveMode。確認兩位管理員都能 Google 登入。網站與 Rules 於同一維護窗口切換；公開舊寫入直到收緊 Rules 前都不能技術性排除。若需零舊寫入窗口，先準備安全唯讀頁，在核准的短暫停寫期間先關 main 客戶端寫入，再放行新版管理操作。失敗時保持唯讀，不重開匿名寫入。未完成新版自然公告結算驗收不進歷史修復或遷移。

## 4-F 強制前置條件
所有寫入端必須已含 publicReserve 版本。確認 main 只能由後端寫入。停寫、備份、核對指紋及 migration 後，在鎖定寫入窗口內逐日比對 live.publicVersion、main/publicReserve.sourceVersion、日期、名單、池、使用及結航狀態。缺失或不一致不得切換。僅經另案核准才能由授權操作員用單次 guildDraw 多路徑更新，同時設定 lineSettings/privateReserve 和 main/publicReserveRequired 為 true。禁止單獨切其中一個。此標記供已開啟網頁接收模式切換，並非權限依據。切換前後核對兩路徑及兩種瀏覽身分。切換後一旦有新交易，不能直接關閉旗標，需停寫並逐筆對帳。不得整庫回復。

公開投影只作顯示，來源為私有 live 和航次截止狀態。既有 main/history 的 lineReplyReceipts 含結算用 pending 鍵與時間，websiteStamp.key 是冪等摘要；main 下舊池和紀錄仍公開，不得放入任何私有資料。後續調整既有欄位前須另案處理 settlement 相容性。

## 本機
node functions/scripts/previewWebsite.js → http://127.0.0.1:8798/CapyDraw/ 。兩個視窗分別登入測試管理員、保持匿名；情境 H，會長依序發 !補位 +2、!補上 2、!跳過 1、前進到 +10h。只在本機 shim 使用輪詢、虛擬時間和 API 替身。自動驗收加 --e2e，使用 8797。
