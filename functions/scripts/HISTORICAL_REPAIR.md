# 2026 年抽籤發布補登（一次性離線管理工具）

不部署、不接 webhook、不發 LINE。只處理本次 26 筆單次送達、原 claim 為 sending 的案件。
備份及核准指紋留在受保護的本機位置；不可把資料放進 repo。
先核對正式 instance、管理員 ADC 專案及權限。指紋是防誤用的內容比對，不是身分驗證或核准本身。

## 準備與預覽

使用即時唯讀匯出的 guildDraw.json、database.rules.json、manifest.json、delivery-evidence.json
（成功日誌每個 pending 一筆 {id,time}），以 manifestFor(snapshot, logs, baseline, report)
比對原始備份和原始 dry-run Markdown。用 UTF-8 保存 repair-manifest.json，
將上述五檔逐一以「SHA256、小寫 hex、兩個空格、檔名」列入 SHA256SUMS.txt。
更新快照、候選或證據必須重新審查，不能沿用舊批准。即使只有 Run 被自然清理，
正式操作遇到 manifest 不符也必須停止。已部分執行時保留原 bundle 作為原始狀態，
不得用已修復資料代替它。

### 證據保留與重新審查

Tomorrow Runs 只保留最近 20 筆。原始備份、原始核對報告、送達日誌摘要和每版已核准
bundle 均需分目錄唯讀保存，先核對各自 SHA256SUMS 與獨立保存的 manifest 指紋。
判定不能只依日期、Claim 嘗試次數或新快照缺少 Run。若曾存在的 Run 消失，
原 manifest 必須停用；建立新草案時僅接受依現有 pruneRunHistory 可精確重算的淘汰，
且仍須逐筆核對同一正式群、唯一成功日誌、Pending、時間、名單及原 Claim。
完整 history 超過 512 筆時，工具讀到第 513 筆就拒絕，不得只核對截斷結果。

重新審查時另建受限目錄、取得最新唯讀快照，保留可驗證的原始成功日誌證據。
對照原始基線產生新草案後，逐筆比較前後 ID、時間與雜湊差異。若缺證、衝突、
名單或群組改變，停止並人工查明；不得自行補造紀錄或降低門檻。重跑 checksum、
dry-run、隔離演練並獨立核准新指紋後才可考慮執行。已部分執行時不得重建基線。
歷史重建收據不能用 manageSailing 的 recoverPublication 恢復或啟動航次。

唯讀預覽（從 repo root，需 ADC，不能指定 Emulator）：

    node functions/scripts/repairDrawSettlement.js --project capydraw-7f7de --bundle <本機備份目錄>

隔離演練使用獨立的空白 loopback RTDB Emulator，不連 Functions Emulator。
FIREBASE_DATABASE_EMULATOR_HOST 必須是 127.0.0.1:port。執行
node functions/scripts/checkHistoricalRepair.js <本機備份目錄> 後關閉 Emulator，不匯出資料。

## 另行核准後的順序

1. 建議先完成舊版 main.set 寫入隔離；關閉瀏覽器不是技術保證。另備份當下資料並核對 dry-run。
2. 只使用核准清單中 12/16 的 --record <Record ID>；寫入還需 --apply 及
   --approval <經獨立核准的 repair-manifest.json 原始位元組 SHA256>。不以日期選取。
3. 重讀 history、claim、receipt、Pending；核對原時間與 count=1、名單、非候選和關聯節點。
   先再跑單筆預覽，應回 already-settled。確認沒有舊網站回寫後才另行核准 --batch。
   批次要求 pilot 已完成、其餘逐筆預檢；任何衝突即停止，已完成筆數不會自動回退。
4. 逐筆及批次後重跑唯讀核對，並於下一次正常網站儲存後覆核。若只剩部分結算或舊網站
   抹除發布欄位，確認原始證據和指紋仍符後，另行核准相同單筆重試。不同節點不是跨路徑
   原子交易；中間狀態 publication-pending 保留重建收據及送達證據，不得重送。
5. 若需回退，先隔離寫入及相關送達路徑，保存當前單筆快照。以原 ID 重新定位，不用舊索引。
   只在 record、claim 都吻合 states() 的精確修復後狀態，且無後續發布或名單異動時，
   另行核准逐節點 CAS：先還原該筆五個公開發布欄位，再還原備份中的原單筆 claim，
   中途保留私有送達證據。兩步前後重讀；任一差異立即停止人工核對。回退會重新產生歷史
   sending 異常，並撤銷 AI 可查詢性。禁止整庫或整棵 main 還原。工具不提供自動回退。
