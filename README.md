# CapyDraw 公會抽籤與 LINE Bot

這個專案維持單一 `index.html` 的 Vanilla HTML/CSS/JavaScript 架構。抽籤資料仍存放在 Firebase Realtime Database 的 `guildDraw/main`；LINE 憑證、群組 ID、玩家綁定與發送動作則只由 Firebase Cloud Functions 處理。

## Stable Member Identity

完成明確 migration 後，會員的永久 identity 是純數字字串 `memberId`，不是名單順序或可變動的遊戲名稱：

```text
guildDraw/main/members/{memberId} = {
  memberId: "1443678",
  gameName: "挖系小嗨",
  lineNameHint: "@Hank",
  active: true
}
```

`members` 是會員 master；`gameName` 與 `lineNameHint` 可以分別修改，`active=false` 代表 soft delete。停用不會刪除 history 或 LINE binding，重新啟用同一 `memberId` 後可恢復抽籤資格。正式 proposal 包含 45 位現役 canonical member，以及三位只為保留歷史 LINE identity 的 inactive member：`1474493`（璇璇很可愛）、`875114`（MingWong）、`3612290`（賓妹）。網站的會員設定頁允許新增 numeric ID、編輯遊戲 ID 與 LINE 名稱、從既有 binding 重新讀取 LINE Profile 名稱、停用與重新啟用，不提供 hard delete，也不會依 array index 推測誰改名。明確修正 LINE 名稱時，會依 Member ID 同步既有 history 的 LINE snapshot，但不改寫當次遊戲 ID、角色或抽籤人選。

`highWarMemberIds`、`captainPool`、`guardianPool`、`cabin4Pool`、`captainExcludedMembers`、`guardianExcludedMembers`、`cabin4ExcludedMembers` 與 `presidentMemberId` 都以 `memberId` 保存。UI 顯示 `gameName (#memberId)`；高戰名單的重新排序或替換不會改動任何舊 history 身份。

新 history 同時保留舊版角色文字欄位供既有後端相容，並新增 immutable identity snapshot：

```text
memberIdentity: {
  captain: { memberId, nameSnapshot, lineNameSnapshot },
  guardian: { memberId, nameSnapshot, lineNameSnapshot },
  cabin4: [{ memberId, nameSnapshot, lineNameSnapshot }]
}
```

畫面與 LINE 發布優先讀 `memberIdentity`；`memberId` 用於身份與 mention lookup，`nameSnapshot` 用於永久呈現當次抽籤時的遊戲 ID。遊戲 ID 改名只影響新抽籤；管理員明確修正 LINE 名稱時，可依 Member ID 更新舊 history 的 `lineNameSnapshot`，但不能改寫 `nameSnapshot`、角色或抽籤人選。

LINE binding 在新 schema 以 `memberId` 為 source of truth，同一 LINE user 可綁定多個 `memberId`（例如同一玩家的多個角色）。舊 binding 仍以完全相符的 canonical 名稱 fallback，因此部署相容程式碼不要求既有玩家重新綁定；會員停用也不會自動移除 binding。

### Migration safety

Production 尚未出現 `guildDraw/main/members` 時，網站維持 legacy read/write 相容模式，但會員 master CRUD 與新高戰設定會停用，避免瀏覽器隱式建立或猜測 identity。migration 必須先做唯讀 dry-run；任一未對應或多義的現役會員、LINE binding、high-war、pool 或 exclusion 都會使 proposal fail closed，程式不會 fuzzy match、依 index 配對或局部寫入。

舊 history 不再是 Member Master／LINE binding migration 的門檻，也不列入 migration patch。無法證明身份的舊 captain、guardian、cabin4、consumed 與 pool snapshot 永久保留原本文字，不猜測、不補 `memberIdentity`、不改寫；只有 migration 後產生的新 history 才保存 Member ID snapshot。identity-sensitive overwrite 若無法解析舊 consumed reference，仍會明確停止。

五筆人工確認的 legacy binding mapping 僅用於 LINE identity 相容：`竣棋 - 璇璇很可愛 → 1474493`、`德 - MingWong → 875114`、`貳零陸 - 九章伏藏 → 1493451`、`俊宏 - 趴地柒 → 2481528`、`saiyiu - 賓妹 → 3612290`。其中 `1493451` 與 `2481528` 是既有角色，現在名稱仍為「萬朔夜」與「仰泳的魚」，不會建立 duplicate member 或把名稱改回舊值。

先以 Firebase CLI 將唯讀資料輸出到本機暫存檔，再執行：

```powershell
node functions/scripts/memberIdentityDryRun.js <main.json> <lineBindings.json>
```

工具只產生 sanitized report 與記憶體內 migration proposal，不連線 Firebase、不寫 RTDB，也不輸出 raw LINE userId、完整 groupId、token 或 Secret。只有 dry-run 完全安全並人工處理所有 ambiguity 後，才可另行規劃 Production migration；本 repo 不會在啟動、部署或一般儲存時自動 migration。

## 抽籤角色排除

`guildDraw/main` 以三個互相獨立的欄位保存未來抽籤資格：`captainExcludedMembers`、`guardianExcludedMembers`、`cabin4ExcludedMembers`。identity schema 下各欄位保存 `memberId`；legacy schema 的名稱陣列仍可讀寫。缺少欄位等同空名單，既有 `cabin4ExcludedMembers` 與手動維護的 pool 狀態保持相容。實際候選為角色原始來源與該角色 pool 的交集，再排除角色 exclusion 及當日已取得其他角色的人；加入 exclusion 不會把會員從 pool 永久刪除，取消後不需手動加回。

船長與第四船艙的來源是 active member IDs，守護來源是 active `highWarMemberIds`；三個 pool、抽籤人數、消耗與 history semantics 不變。會員改名不需要也不允許重寫 exclusion；停用時只從目前可抽來源與 pool 移除，history 與 binding 保留。重置 pool 不會清除 exclusion，舊 history 也不會因設定變動而改寫。特別日固定守護或第四船艙若命中 exclusion，抽籤會明確停止並要求管理者調整，不會繞過排除設定。

### 週間角色限制

週間限制與永久角色排除是兩套獨立規則。`guildDraw/main/roleWeekdayRestrictions/{ruleId}` 每筆保存 `{ memberId, roles, blockedWeekdays }`；`roles` 僅支援 `captain`、`guardian`、`cabin4`，星期固定以 `1 = Monday` 至 `7 = Sunday` 保存。規則只綁 numeric `memberId`，因此改名不影響；會員 `active=false` 時規則保留，重新啟用後繼續生效。

抽籤以所選日期的 `Asia/Taipei` 星期判斷，候選人依序套用原有角色來源、永久排除、週間限制與當日角色衝突。週間限制只會額外移除資格，不能重新授權永久排除者，也不修改 pool、fairness、角色人數或 history。特別日固定守護／第四船艙若受當日限制會安全停止並顯示明確錯誤；若任何角色因此沒有足夠人選，也不會 fallback 到受限會員。

## 新增的後端

Functions v2 部署在 `asia-southeast1`（新加坡），與目前 Realtime Database 位於同一區域：

- `lineWebhook`：驗證 LINE 原始 request body 的 HMAC-SHA256 簽章；join event 會登記 Bot 已知群組並回覆自我介紹，一般群組事件只更新該群的 `lastSeenAt`，再依優先順序處理 `!` 指令與喵餅人格互動。
- `sendDrawToLine`：驗證 Firebase ID Token 及 `ADMIN_UID`，依 `recordId` 從 RTDB 重讀抽籤紀錄，再用 LINE `textV2` 發送真正 mention。
- `backfillDrawLinePublished`：供 `ADMIN_UID` 管理者為 migration 前已確實發布到 LINE 的單筆舊抽籤補登 publication metadata；不會重新發送 LINE。
- `getLineBindings`：供管理者讀取遮罩後的綁定狀態。
- `refreshMemberLineName`：供管理者依 Member ID 的正式群組 binding 重新讀取 LINE Profile 名稱，原子更新會員主檔的 `lineNameHint`，以及既有抽籤中可確認為同一 Member ID 的 `lineNameSnapshot`。
- `removeLineBinding`：供管理者解除指定綁定；前端不會直接寫入 `lineBindings`。
- `getLineGroups`：供 `ADMIN_UID` 管理者讀取 Bot 已知群組，只回傳 opaque group key 與遮罩後的 groupId。
- `setDefaultLineGroup`：供 `ADMIN_UID` 管理者從網站明確更換正式 LINE 群組，並安全嘗試搬移可在新群驗證的既有 binding。
- `setLineBotAdmin`：供 `ADMIN_UID` 管理者在網站「LINE 設定」頁，以既有 binding 明確授予或移除 LINE Bot 管理權限。

LINE 私有資料位於：

- `guildDraw/lineSettings`
- `guildDraw/lineBindings`
- `guildDraw/lineObservedMembers`
- `guildDraw/lineGroups`
- `guildDraw/linePersonality`

## 安裝工具與依賴

需要 Node.js 22、Firebase CLI，以及已啟用計費的 Firebase 專案（Functions v2、Secret Manager 與對外網路呼叫通常需要 Blaze 方案）。

```bash
npm install -g firebase-tools
firebase login
firebase use capydraw-7f7de
npm --prefix functions install
npm --prefix functions test
npm --prefix functions run lint
```

## Firebase Authentication

1. Firebase Console → Authentication → Sign-in method。
2. 啟用 **Google** provider。
3. Authentication → Settings → Authorized domains，加入實際網站網域，例如 `your-name.github.io`。
4. 用網站上方的「使用 Google 登入 LINE 管理」登入一次。
5. 到 Authentication → Users 複製該帳號的 UID，作為 `ADMIN_UID`。只有清單內的 UID 能發 LINE、查看或移除綁定。

原有 `AUTH_PASSWORD` 只保留為舊 UI 操作鎖；LINE 後端不信任它。

## Functions Secret 與非敏感參數

不要把 Channel Access Token 或 Channel Secret 寫入 repo。請在專案根目錄執行：

```bash
firebase functions:secrets:set LINE_CHANNEL_ACCESS_TOKEN
firebase functions:secrets:set LINE_CHANNEL_SECRET
```

CLI 會安全地提示輸入值，畫面不需要也不應把值貼進 `index.html`。

`ALLOWED_ORIGIN` 與 `ADMIN_UID` 使用 `defineString()`，不是 Secret。第一次部署時 Firebase CLI 會提示輸入並建立已被 `.gitignore` 排除的 `functions/.env.capydraw-7f7de`：

```dotenv
ALLOWED_ORIGIN=https://你的正式網站網域
ADMIN_UID=UID_A,UID_B
```

`ADMIN_UID` 支援以逗號分隔多個 Firebase Authentication UID，例如
`ADMIN_UID=UID_A,UID_B`。只有列在 `ADMIN_UID` allowlist 裡的 Google/Firebase 使用者可以執行 LINE 管理功能；只設定單一 UID 時的行為與原本相同。

注意：

- `ALLOWED_ORIGIN` 必須是瀏覽器實際送出的 Origin，只含 scheme、host、port，不含路徑與結尾 `/`。GitHub Pages 專案頁通常是 `https://帳號.github.io`，不是完整 repo 路徑。
- 多個 Origin 或管理 UID 可用逗號分隔。
- 不要設定 `*`。用 `file://` 直接開頁面時 Origin 不合法，LINE 管理操作會被後端拒絕；請從正式站或本機 HTTP server 測試，並將該 origin 加入設定。
- 修改 Secret 後，必須重新部署有引用該 Secret 的 Functions。

## 部署

先部署 Functions 與保護 LINE 私有節點的 RTDB rules：

```bash
firebase deploy --only functions
firebase deploy --only database
```

也可一起部署：

```bash
firebase deploy --only functions,database
```

`database.rules.json` 為了相容既有網站，保留 `guildDraw/main` 的公開讀寫行為；`lineBindings`、`lineSettings`、`lineObservedMembers`、`lineGroups` 與 `linePersonality` 對 browser SDK 完全拒絕，只有 Admin SDK 可存取。部署 rules 前仍建議先在 Firebase Console 的 Rules Playground 檢查。

Functions 部署後可確認：

```bash
firebase functions:list
```

## LINE Developers Console

1. 建立或選擇 Messaging API channel。
2. 在 Messaging API 頁籤發行 Channel access token，使用前述 Secret 指令存入 Firebase。
3. 將 Basic settings 中的 Channel secret 以 Secret 指令存入 Firebase。
4. Webhook URL 填入：

   `https://asia-southeast1-capydraw-7f7de.cloudfunctions.net/lineWebhook`

5. 按 Verify，確認回應成功，再啟用 **Use webhook**。
6. 啟用「Allow bot to join group chats」，把官方帳號加入公會群組。
7. 建議關閉 LINE Official Account Manager 的自動回應訊息，避免和綁定回覆同時出現。

`lineWebhook` 不使用 browser CORS。Bot 收到 group join event 時會呼叫 LINE group summary API，將 `groupId`、`groupName`、`pictureUrl`、`joinedAt`、`lastSeenAt` 寫入 server-side `guildDraw/lineGroups/{hashedGroupKey}`；summary 失敗時使用「LINE 群組」作為安全名稱並繼續自我介紹。join 絕不修改 `defaultGroupId`。一般群組 webhook 只更新該群的 `lastSeenAt`，不會每則訊息重新呼叫 summary API。

一般群組文字不會設定或覆蓋 `defaultGroupId`。只有在完全尚未設定正式群組時，第一次實際可建立 binding 的 `!綁定` 指令仍可用 RTDB transaction claim 該群組；正式換群則應使用網站「LINE 設定 → LINE 群組管理」。正式群組建立後，其他群組的 binding/admin 指令都會被拒絕，但既有人格仍維持每群獨立運作。

### 管理員明確更換正式群組

先將 Bot 邀請進候選群組。join webhook 登記成功後，以 `ADMIN_UID` allowlist 中的 Google/Firebase 帳號登入網站，開啟「LINE 設定 → LINE 群組管理」，按「設為正式公會群」。前端只將 `getLineGroups` 回傳的 opaque `groupKey` 傳給既有 `setDefaultLineGroup`，不要求管理員複製或輸入 raw groupId。

兩個 endpoint 都限制 `ALLOWED_ORIGIN`，並驗證 Firebase ID Token 與 `ADMIN_UID`。切換時保存前一個正式群、切換時間與 Firebase 管理員 UID，但不清除舊群資料、binding、observed members、personality state 或 `adminLineUserIds`。

系統會以舊群 binding 的真正 lineUserId 呼叫新群 member profile API。只有新群確實存在該 userId、displayName 與 canonical LINE 名稱完全相同、guild member 仍存在且新群沒有 conflict 時，才以 group-scoped key 新增新群 binding。系統不做 fuzzy、contains、case-insensitive 或移除 `@` 後猜測，也不覆蓋 conflict；舊 binding 永遠保留。

`lineObservedMembers` 與 `linePersonality` 不會從測試群複製。新群 observed members 重新累積；personality `enabled` 未設定時預設為 `true`，cooldown 也使用新群自己的 path。成功搬移 canonical binding 後，LINE Bot admin user-level 權限保持不變，OWNER／GUILD_LEADER 則由新群 binding 自動恢復。

## 玩家綁定測試

尚未 migration 的 `guildDraw/main/guildMembers` 名稱格式是：

```text
LINE 名稱 - 遊戲 ID
```

例如 `Rain - 流鬼` 表示 LINE 名稱是 `Rain`、遊戲 ID 是 `流鬼`。系統只切第一個 ` - `，因此 `台東小米那裡民宿 - 林秉亮 - 大象騎士` 的遊戲 ID 是完整的 `林秉亮 - 大象騎士`。沒有分隔符的舊資料則將整個名稱同時視為 LINE 名稱及遊戲 ID。

玩家可在正式公會群使用：

- `!綁定`：讀取本人 LINE group profile displayName，自動完全比對網站中的 LINE 名稱。
- `!綁定 Rain`：手動指定 LINE 名稱並完全比對。
- `!狀態`：顯示本人綁定的 LINE 名稱及所有遊戲 ID。
- `!清單`：由後端列出完整綁定摘要。
- `!未綁定`：由後端列出尚未綁定的 LINE 名稱與遊戲 ID。
- `!解除`：只解除本人在目前正式群組下的全部遊戲帳號 binding。
- `!同步`：由 LINE Bot 管理員同步目前正式群組的成員。
- `!說明`：顯示以上正式指令。

LINE Bot 管理員另外可使用：

- `!鎖定`：停止一般會員自行使用 `!綁定`、`!解除`。
- `!解除鎖定`：重新開放會員自行修改綁定。
- `!幫綁 @對方 <遊戲ID或LINE名稱>`：以真正 LINE mention 將指定帳號綁給該成員。
- `!幫解除 <LINE名稱>`：只解除指定 LINE 名稱在正式群組中的 binding。

`!` prefix 用來避免一般聊天誤觸 Bot。輸入前後可以有空白；只有以上述 `!` 開頭的正式指令才會進入 command handler。`綁定`、`bind Rain`、`綁定狀態`、`line list`、`解除綁定` 等舊版無 prefix 指令都只視為一般聊天，再依人格、彩蛋與 ambient 規則決定回覆或保持沉默。

綁定採安全的 exact match：LINE profile 的 `displayName` 必須和 `parseMemberName(row).lineName` 完全相同，保留大小寫及 `@`。系統不做 fuzzy、contains、startsWith、大小寫轉換或自動忽略 `@`；例如 `@Hank` 不會配對 `Hank`，`Rain` 也不會配對 `rain`。

假設名單中有 `Rain - 流鬼`，Rain 可直接輸入 `!綁定`，或輸入 `!綁定 Rain`。成功回覆：

```text
✅ LINE 綁定完成

LINE：Rain
遊戲 ID：
• 流鬼
```

同一 LINE 名稱可對應多個遊戲 ID，例如 `Chia - 嘻嘻不嘻嘻` 與 `Chia - CC x CC`。一次 `!綁定 Chia` 會用同一 LINE userId 建立兩個 canonical member binding。identity schema 下 binding key 與資料以各自的 `memberId` 為準，因此不會互相覆蓋；legacy mode 則仍使用完整 `playerName` key。

舊 binding 不需玩家重新綁定。後端會忽略舊 schema 中語意錯誤的 `alias/gameName`，從 canonical `playerName` 解析 `lineName/gameId`，並只在能完全、唯一對應 canonical master 時推導 `memberId`；無法確定時保留 legacy binding，絕不猜測或覆蓋。新綁定直接保存 `memberId`。

## 綁定鎖定與管理員代操作

鎖定狀態位於：

```text
guildDraw/lineSettings/bindingLocked
```

只有值嚴格為 `true` 時才視為鎖定；欄位不存在時預設為 `false`，與舊資料相容。鎖定時另外保存 server-side 的 `bindingLockedAt` 與 `bindingLockedBy`，但不會透過管理 API 或 Bot 回覆公開完整 LINE userId。

鎖定只限制一般會員的自助寫入操作。鎖定期間 `!綁定`、`!綁定 <LINE名稱>`、`!解除` 會被拒絕；`!狀態`、`!清單`、`!未綁定`、`!說明` 仍可使用。LINE Bot 管理員仍可執行 `!同步`、`!鎖定`、`!解除鎖定`、`!幫綁` 與 `!幫解除`。管理員自己的 `!綁定`、`!解除` 仍遵守相同鎖定規則，避免操作意圖不明。

所有管理員修改指令都必須在 `defaultGroupId` 執行，並沿用 `guildDraw/lineSettings/adminLineUserIds`，不會拿 Firebase `ADMIN_UID` 和 LINE userId 比較。`!清單` 會顯示目前是「已鎖定」或「開放中」；`!說明` 會依鎖定狀態顯示提示，且只有 LINE Bot 管理員會看到管理員指令區塊。

`!幫綁 @對方 <遊戲ID或LINE名稱>` 會從 webhook 的 true mention 取得對方 LINE userId。後面的選擇文字會先以大小寫敏感的完整遊戲 ID 精準選擇單一帳號；找不到遊戲 ID 時，才以會員主檔中的完整 LINE 名稱選擇該名稱下的所有帳號。兩者都不做 fuzzy、contains、case folding 或 typo 猜測；遊戲 ID 重複時會停止，不會猜測身份。

後端優先採用 `message.mention.mentionees` 中該成員的 userId，並從目前正式群組重新取得 profile，不依文字 displayName 猜 userId。綁定成功時，所選會員主檔的 LINE 名稱會一併更新為該 LINE Profile 當下的真實顯示名稱；自行綁定與 `!同步` 也遵守相同規則。binding 與會員主檔以同一筆 root update 寫入，避免只更新其中一邊。

為相容無 mention 的管理操作，`!幫綁 <LINE名稱> <遊戲ID或LINE名稱>` 仍會掃描 LINE 完整群組成員；若帳號權限無法取得完整清單，沿用 `lineObservedMembers` cache。來源名稱找不到或對應多個不同 userId 時一律拒絕，並要求管理員改用 true mention。若目標會員身份已綁到其他 userId，只回報 conflict，不會覆蓋。

`!幫解除 <LINE名稱>` 同樣採 exact match，只刪除目前正式群組中該 `lineName` 的實際 binding，不會解除其他名稱。一般及管理員的綁定、解除成功訊息都會列出 LINE 名稱、每個遊戲 ID 及實際處理數量。

## 群組成員同步與 observed cache

`!同步` 只能由目前 `defaultGroupId` 群組中的 LINE Bot 管理員執行。後端先呼叫 LINE 官方的 [`GET /v2/bot/group/{groupId}/members/ids`](https://developers.line.biz/en/reference/messaging-api/#get-group-member-user-ids)，依 response 的 `next` token 持續傳入 `start`，因此不會假設群組最多 100 人。取得 userId 後，再逐一以 group member profile API 取得最新 `displayName` 並做 exact match。非公會成員會略過，不視為錯誤。

完整群組 member IDs API 只開放 verified 或 premium LINE Official Account。若此 API 回 403，後端只在此情況改用：

```text
guildDraw/lineObservedMembers/{groupId}/{lineUserId}
```

verified webhook 只要帶有 groupId 與 userId，Bot 就會嘗試取得 profile，保存 `lineUserId`、`displayName`、`groupId`、可選的 `pictureUrl`、`firstSeenAt` 與 `lastSeenAt`。不保存訊息本文，也不建立聊天紀錄。fallback 只能同步 Bot 加入後曾產生 webhook、且 profile 仍可取得的成員，所以回覆會明確提示名單可能不完整。404 會回報群組不存在或 Bot 不在群組；429 會要求稍後重試；5xx 或網路錯誤不會誤用 fallback。

同步只會新增 exact match binding，或更新同一 LINE identity 的 metadata。它不會刪除 binding、清空 `lineBindings`，也不會覆蓋已綁到其他 lineUserId 的玩家；這些情況會列入 conflicts 供人工處理。

### 設定 LINE Bot 管理員

Firebase `ADMIN_UID` 與 LINE userId 是不同身份，不能互相比較。先讓目標 LINE 使用者在正式群組完成綁定，再以 `ADMIN_UID` allowlist 中的 Google/Firebase 帳號登入網站，開啟「LINE 設定」。已綁定列會顯示「Bot 管理員」狀態，可直接按「設為管理員」或「解除管理員」；操作前會再次確認，完成後重新讀取整份綁定狀態。同一 LINE userId 對應多個遊戲 ID 時，所有列會顯示相同管理員狀態。未綁定成員不會出現管理員操作按鈕。

前端只把 `getLineBindings` 回傳的 `bindingId` 與目標 `enabled` 狀態傳給既有 `setLineBotAdmin`。後端仍驗證 Firebase ID Token 與 `ADMIN_UID` allowlist，再從 binding 取得 lineUserId，並只在 server-side 更新 `guildDraw/lineSettings/adminLineUserIds/{lineUserId}`；browser 不能直接寫 RTDB。`getLineBindings` 只回傳 `isLineBotAdmin` 與遮罩後的 userId，不會公開完整 lineUserId。不要把完整 lineUserId、Channel Access Token、Channel Secret 或 Authorization header 寫入 repo、前端或 log。

## Miaobing AI

`lineWebhook` 使用官方 `openai` npm package 與 OpenAI Responses API，預設模型為 `gpt-5-mini`。只有群組文字以「喵餅」明確開頭，或 LINE webhook 提供可靠的 Bot true mention metadata 時才會呼叫 AI；一般群聊、圖片、貼圖與既有 `!` command 都不會產生 OpenAI request。正式 command 永遠優先，人格睡覺／喚醒控制也維持既有 routing。

### Admin Private AI Test Mode

列在既有 `guildDraw/lineSettings/adminLineUserIds` 的 LINE Bot Admin，可以直接私訊官方帳號測試正式 Miaobing AI；私訊文字不需要加「喵餅」前綴，並完整沿用正式模型、persona、canon、fallback 與 AI rate limits（包含每日 150 次上限）。Private mode 是 read-only，不會進入 command、binding 或公會 mutation routing，也不會讀寫 `defaultGroupId`；非 admin 私訊與所有非文字私訊都會安靜忽略。

API key 必須使用 Firebase Functions v2 Secret `OPENAI_API_KEY`，只綁定到需要 AI 的 `lineWebhook`。不要把 key 寫入 source、`.env`、README、瀏覽器或 log。Responses request 使用 `store: false` 與 output token 上限，不使用 web search 或 tools；每次 request 只包含有界限的近期對話、目前問題，以及既有安全層挑選出的 Canon、Published Draw 與 Admin Memory context。

成本保護由 server-side `guildDraw/aiUsage` 管理，browser rules 明確禁止讀寫。系統以雜湊後的 LINE user key 執行每人 10 秒 cooldown、每 60 秒最多 5 次，並用同一個 RTDB transaction 原子保留全 Bot 每個 Asia/Taipei 日最多 150 次的額度。限流、缺少 Secret 或 OpenAI timeout／429／5xx 等錯誤都只回固定安全短訊息，不會把問題全文、API key、Authorization header 或完整 OpenAI error 寫入 usage storage 或 log。

### Emoji / Sticker Expression Director

AI 與一般喵餅對話的文字完成後，會交由 `functions/lib/miaobingExpression.js` 做本地 presentation selection，不會增加 OpenAI request。Director 沿用既有 mood，依語意選擇 cute、playful、annoyed、work、sleepy、food、warm、surprised 或 neutral emoji pool；一般回覆的目標分布為 55% 無 emoji、40% 一個、5% 兩個，最多兩個。模型原文若自然產生 emoji，最終渲染結果仍會進 anti-repeat state；上一則與最近三則用過的裝飾 emoji 會被阻擋，重複的句尾 emoji 可安全移除，最近 pair signature 也不會連續重複。候選不足時寧可不使用 emoji。

極小型 anti-repeat state 存在 `guildDraw/aiStyle/expressionState`：最多保留 10 個 `recentEmoji`、最近三則 reply emoji、8 個 `recentEmojiSignatures`、6 個 `recentStickerIds`、上一則 emoji 與上一張 sticker，不保存聊天文字。每次成功回覆只使用一次 RTDB transaction 同時輪替 expression state。Personality OFF、command、error／fallback 不會被此層繞過；Published Draw 與重要 Canon 回覆保留必要文字，不允許 sticker-only。LINE `textV2` mention message 會保留 substitution，只可能安全附加 allowlisted sticker。

### Conversation Personality V2

AI persona 的核心是「嘴硬但心軟的公會會貓」；回覆優先順序是討人喜歡、有個性、傲嬌、最後才是吐槽。日常聊天預設 1～2 句、約 20～70 個中文字；只有詳細說明、規則、Published Draw 多人名單、需要釐清、複雜問題或深入聊天時才允許 3～5 句。疲累、難過、受傷、焦慮或嚴肅擔心會提高溫柔與簡短支持，降低反諷。模型不需要主動使用 emoji，也不應把「本喵」或特定 emoji 當每句固定 signature。

明確髒話與粗俗辱罵同時受 prompt policy 與 `functions/lib/miaobingStyle.js` 的本地 final guard 約束；安全替換不會增加第二次 OpenAI request，輕微玩笑如「笨蛋」「很煩」「白痴喔」則不會被無差別移除。

短期對話獨立存放於 server-only `guildDraw/aiConversation/{scopeKey}`。群組以雜湊後的 LINE groupId 分區、TTL 30 分鐘；Admin private 以雜湊後的 LINE userId 分區、TTL 60 分鐘。每個 scope 最多 6 組來回／12 messages，每則最多 500 字元，送入模型的近期 history 最多 3600 字元，current user question 永遠置於最後。只保存真正進入 AI pipeline 的安全 user/assistant turn，不保存一般群聊、webhook、token、profile、unpublished draw context，也不寫入 `guildDraw/aiMemory`。

Conversation turn 只有在 LINE reply 成功後才以單一 RTDB transaction 同時 commit user + assistant；AI、Published Draw retrieval 或 LINE reply 失敗都不會留下 user-only history。讀取時只接受相鄰的完整 user/assistant pairs，legacy dangling 或 corrupted segment 會被忽略；concurrent turn 依 LINE event timestamp 排序。RTDB context 讀寫失敗只記安全 warning 並 fail-open，不會重送 LINE reply。AI generation 另有低於 30 秒 webhook deadline 的 application timeout，逾時 execution 只回安全 fallback，完成得太晚的舊 promise 不會再使用舊 replyToken 發送答案。

資訊優先級維持：System/Security、Hard Canon、Published Draw、Admin Long-Term Memory、Current Conversation Context、Soft Canon、一般生成。對話 context 只協助指代、追問、主題與語氣連續；Published Draw follow-up 每次仍重新執行 publication check，群組及 Admin private 都不能從 context 取得未發布結果。

Sticker catalog 位於 `functions/lib/lineStickerCatalog.js`，資料來源只採用 [LINE Developers Messaging API Sticker List](https://developers.line.biz/en/docs/messaging-api/sticker-list/)，並記錄驗證日期。第一版只收錄官方 Sticker definitions 中 package `6362`、`6632`、`8525`、`11537` 直接列出的 20 組 package/sticker pair。適合的簡短 conversation 以 12% 機率考慮 sticker，其中少數可 sticker-only；factual、command、admin operation 與 error 永遠保留文字或維持 text-only。

### Admin Private Long-Term Memory

長期記憶獨立存放於 server-only RTDB path `guildDraw/aiMemory/items`。只有列在既有 `guildDraw/lineSettings/adminLineUserIds` 的 LINE Bot Admin，透過 `source.type === "user"` 私訊並明確使用「記住／更正／忘掉／以後聽到…就…」等教學語句時，才能建立、修訂或停用記憶；管理員在群組裡、非管理員私訊，以及管理員普通聊天都沒有寫入入口。這套授權不使用 Firebase Web `ADMIN_UID`，也不建立第二份管理員名單。

V1 支援 `fact`、`exact_reply` 與 `instruction`。每筆只保存必要欄位、時間、revision、來源及教學者 LINE userId，不保存完整私訊或 token。更正會停用舊 revision 並建立新版；忘記只將唯一命中的記憶設為 inactive，多筆命中則要求說清楚。查詢一次最多列 10 筆，正常 AI 最多只挑 6 筆相關 active memory；一般對話不增加額外 OpenAI call，固定回答命中時也不需要 OpenAI。

記憶優先級固定低於 system security、HARD_CANON 與 Published Draw data。第四船艙三張船票、OWNER／GUILD_LEADER、發船規則或 Published Draw policy 的衝突教學會被拒絕；instruction 只能影響人格、措辭、笑話與反應，不能修改資料庫、權限、LINE 群組、binding 或抽籤。Memory module 不讀 `guildDraw/main/history`，且 `database.rules.json` 的 root default deny 使 browser 無法讀寫 `aiMemory`。Memory operation 回覆可沿用 emoji presentation，但一律保留明確文字、不使用 sticker-only。

### Published Draw Knowledge

Miaobing AI 可以唯讀回答已正式發布的抽籤結果。只有 `sendDrawToLine` 成功後留下有效 `lineSentAt` 且 `lineSendCount > 0` 的 history record，才會由 server-side retrieval 選出；history 中存在但尚未發布、無法證明曾成功發送的 legacy record，以及 pool snapshot、consumed、候選池和其他內部欄位都不會進入 OpenAI context。`record.date` 只表示抽籤所屬日期，不是公開狀態；未來日期只要已發布即可查詢，過去或今天的紀錄若未發布仍不可見。查詢支援 Asia/Taipei 的今天、昨天、明天、`MM/DD`、`YYYY-MM-DD` 與最近一次已發布結果。

正式群與 Admin Private AI Test Mode 使用相同的 published-only policy；LINE Bot Admin 也不能透過私訊取得未發布結果。沒有可公開結果時只會提供「沒有可公開結果」的安全 context，不會透露 hidden record 是否存在，也不會預測未來抽籤。AI 對抽籤資料只有 read-only access，不能抽籤、修改 history、操作池子或自行發布。

### Legacy Published Draw Backfill

`backfillDrawLinePublished` 僅用於 migration 前已經實際發送到正式 LINE 群組、但尚無 publication metadata 的歷史抽籤。呼叫者必須提供 Firebase ID Token，且 UID 必須列在既有 `ADMIN_UID` allowlist；request body 必須包含 `recordId`，可選擇提供嚴格 ISO datetime 格式的 `publishedAt`。若知道實際歷史發布時間，應提供該時間；省略時才使用 server current timestamp。

Endpoint 會以 `record.id === recordId` 在 array 或 object history 中尋找單筆紀錄，只補上 `lineSentAt`、將 `lineSendCount` 保持在至少 1，並把 `lastLineSendStatus` 設為 `sent`。它不會重新發 LINE，也不修改 captain、guardian、cabin4、specialDay、pool、consumed 或其他抽籤內容；已具有可信 publication metadata 的紀錄會原樣保留。抽籤日期可以是未來，但 `publishedAt` 代表實際發布時間，因此不合理的未來 timestamp 仍會被拒絕；系統也不會自動 backfill 其他歷史資料。

這項操作只應用於管理員已人工確認真正公開過的紀錄，不得用於尚未發布的結果。Miaobing AI 的 fail-closed publication policy 維持不變：只有補登後具有有效 `lineSentAt` 且 `lineSendCount > 0` 的紀錄才可能進入 sanitized AI context。

網站「歷史紀錄」會顯示每筆資料的 LINE 發布狀態。通過既有 Firebase Admin endpoint 驗證的 Google/Firebase 管理員，才會在缺少 metadata 的紀錄看到「✅ 我確認已發布到 LINE」；確認後前端只呼叫 `backfillDrawLinePublished` 並傳送 `record.id`，不會直接寫 RTDB 或呼叫 `sendDrawToLine`。

人格 instructions、可注入測試的 mood pool 與 canonical 公會梗分別位於 `functions/lib/miaobingPersona.js` 和 `functions/lib/miaobingJokes.js`。梗可改語氣，但 immutable meaning 不可改；模型不知道的公會事實必須承認不知道，不可捏造成員、規則、歷史或數值。

## 喵餅人格系統

喵餅是住在公會船上的「公會會貓」：嘴上嫌麻煩，實際會把名冊、綁定與管理工作處理好；核心台詞是「會長管人，本喵管會長」。人格內容集中在 `functions/lib/miaobing-personality.js`，`lineWebhook` 只負責依優先順序 routing，不會把 response pools 散落在 webhook。

訊息處理順序固定為：正式 `!command`、人格控制句、`enabled` 檢查、真正 @喵餅、主人／會長 identity、文字包含「喵餅」、strong easter egg、contextual ambient、保持安靜。Command 永遠只進既有 command handler，不會同時觸發聊天回覆；image、sticker、video、audio 與 file 都不做人格回覆。未知 `!` 指令仍由 command handler 回覆並提示 `!說明`。

真正 mention 優先依 LINE webhook 的 `message.mention.mentionees[].isSelf === true` 判斷；若 payload 只有舊式 mention metadata，才以 webhook `destination` 與 mentionee userId 相符作 fallback，不硬編碼 Bot userId。非 true mention 的文字只要包含「喵餅」也視為直接對話。直接互動必定產生候選回覆，但同一使用者有 4 秒防洗版 cooldown，不受 ambient cooldown 影響。

世界觀集中在 `MIAOBING_LORE`：主人為 `Chia - 嘻嘻不嘻嘻 / CC x CC`，現任會長為 `@Hank - 挖系小嗨`，盤子彩蛋目標為 `貳零陸 - 九章伏藏`。特殊人物一律從目前群組的 canonical `lineBindings` 解析，不依 displayName 猜測，也不硬編 LINE userId；同一人物若解析到衝突的多個 userId，就不建立 mention。主人／會長／盤子的身份回答在 binding 可唯一解析時使用 LINE `textV2` true mention，否則只用安全文字或不 mention。

每則已啟用的人格文字都會由 binding 判定 `OWNER`、`GUILD_LEADER` 或 `MEMBER` sender role。主人與會長有各自的 direct、部分 easter egg 與 command flavor pool，缺少特殊 variant 時 fallback 到一般 pool。這只是人格分層，不是授權：`OWNER` 與 `GUILD_LEADER` 不會自動取得 `!同步`、`!鎖定`、`!幫綁` 等權限，管理功能仍只看 `adminLineUserIds`。唯一額外能力是已驗證的主人可和 LINE Bot admin 一樣控制人格總開關。

Ambient 不會對所有聊天隨機插嘴。`罐罐`、`肉泥`、`汪`、`狗狗比較可愛` 等 strong trigger 的候選機率為 100%；疲累、上班、情緒低落、會長、船票、船長與短句中的「貓」為 contextual trigger，候選機率為 20%。主人 alias 短訊息為 30%、長訊息為 10%，`挖系小嗨` 為 28%，含至少兩個平假名／片假名且不超過 50 字的 Japanese candidate 為 8%。Contextual 訊息超過 40 個字元時不觸發。一般 strong/contextual 與上述 ambient 都共用每群 3 分鐘 cooldown。

`盤子`／`小盤子` 合理短句會解析 `貳零陸 - 九章伏藏` 並以真正 textV2 mention 通知；同群真正通知另有 60 秒 cooldown，binding 不存在時只回安全提示且不建立假 mention。`CC` 使用 standalone Unicode token boundary，URL、email、程式宣告與 `ACCC`／`CCCCC` 不會命中。

人格總開關位於 `guildDraw/linePersonality/{groupId}/enabled`，欄位不存在時預設 `true`。只有現有 LINE Bot admin 或 binding 驗證為 Chia 的主人能以「喵餅真的閉嘴」關閉，或以「喵餅我想你了／妳了」喚醒；中間空白與常用標點可忽略。關閉後不執行一般 intent、RNG 或 ambient cooldown 寫入，所有聊天與彩蛋沉默，但正式 command 及其 command flavor 保持可用。未授權者不能改 state；人格已關閉時，未授權喚醒句也不回覆。

Cooldown 只保存 server-side metadata：

```text
guildDraw/linePersonality/{groupId}/lastAmbientReplyAt
guildDraw/linePersonality/{groupId}/lastMentionReplyAt/{hashedUserKey}
guildDraw/linePersonality/{groupId}/lastPlateMentionAt
guildDraw/linePersonality/{groupId}/enabled
```

前三個 cooldown 欄位只存 timestamp；使用者 scope 是 LINE userId 的 SHA-256 截短 key，不保存原始 userId。系統不保存訊息全文、聊天記錄或觸發文字，production log 也只記錄 `kind`、`intent` 或 control 類型，不記錄 message、groupId 或 userId。`database.rules.json` 禁止 browser 讀寫整個 `linePersonality` path。

第一版完全使用 ordered keyword rules、集中 response pools 與可注入 RNG，沒有串接 AI／LLM、沒有外部模型 dependency，也沒有新增 Secret。Intent 判定會先處理情緒低落、狗比貓可愛、被嫌吵等高優先規則，避免被較一般的「謝謝」或「可愛」誤判。Asia/Taipei 01:00–05:59 只有在原本已決定回覆後，才有 30% 機率採用夜間台詞，不會因時間到主動發訊息。

Command 的原始結構化結果不變，再以 80% 機率加入簡短 opening，少數綁定成功訊息另有 closing。成功時先依 binding-based sender role 選主人／會長 command pool，再 fallback 一般 pool；錯誤仍使用原本的 failure/not-found/locked pool。人格 role 不參與 command authorization。測試可以注入固定 RNG，因此不依賴 `Math.random()` 的結果。

要擴充人格時，在 `MIAOBING_RESPONSES` 增加集中管理的 phrase pool，並在 ordered `INTENT_RULES` 加入 intent/keyword；需要 ambient 的 intent 再加入 `STRONG_INTENTS` 或 `CONTEXTUAL_INTENTS`。Contextual 機率由 `AMBIENT_CONTEXTUAL_PROBABILITY` 調整，cooldown 由 `AMBIENT_COOLDOWN_MS` 與 `DIRECT_MENTION_COOLDOWN_MS` 調整。未來若改接 AI，可以保留 routing 與 cooldown，只替換 `generateDirectMentionReply(context)`。

## LINE 自動公告中心（Reply-first）

網站的「自動公告」頁只對通過既有 Firebase `ADMIN_UID` allowlist 驗證的 Google 使用者顯示。前端沿用 `callLineAdminFunction` 取得 ID token，所有建立、修改、暫停、刪除都經過 `withAdminRequest`；browser 不直接讀寫排程 RTDB。資料放在 server-only `guildDraw/lineSchedules/items`、`runs`、`tomorrowDraw`、`tomorrowRuns`、`drawClaims` 與 `guildDraw/linePendingAnnouncements`，上述路徑均由 RTDB rules 明確或 root default deny 保持 private。Schedule 不保存 LINE token、OpenAI key、完整 groupId 或 LINE userId；pending queue 以不可逆 group hash 分區，成員 token 只保存 binding reference，執行當下才從正式群 binding 重新解析。

`scheduleDispatcher` 是唯一的 Firebase Functions v2 `onSchedule` dispatcher，每分鐘以 `Asia/Taipei` 執行一次。它不綁定 LINE Channel Access Token，也不呼叫 LINE Push API；occurrence 到期時只在正式 `lineSettings/defaultGroupId` 對應的 private queue 建立 pending announcement。群組下一個具有 reply token 的 message event 會 claim 最舊的 pending，與該事件本身的 command／AI／人格回覆合併成單一 LINE Reply request。自動流程不會因等待過久改用 Push，因此不消耗主動訊息額度，實際送達時間可能晚於設定時間。

每分鐘補位維護先只讀 `guildDraw/main/reserveSyncMarker`。標記包含 Asia/Taipei 的今日、明日、補位池版本及同步格式版本；標記符合時不會對 `guildDraw/main` 執行 transaction。跨日、舊資料缺少標記或版本升級時才回退到原本的整樹 transaction。所有正式前端 root 寫入都必須在 `set()` 前執行 `ReservePlans.ensure()`，補位 transaction 也必須先 ensure；手動 LINE 發送及 pending draw 渲染則保留強制完整同步。未來若修改 planner 語意，需同步提高 `SYNC_MARKER_VERSION`，不得以 process memory 取代持久化標記。

明日抽籤設定在 `guildDraw/lineSchedules/tomorrowDraw`。每天設定時間只找隔天日期；沒有紀錄時將 occurrence 設為 `waiting-for-draw` 並以 `nextCheckAt` 每 5 分鐘重查，23:59 最後檢查仍不存在才標為 `expired-no-draw`，隔天使用全新的 runKey。同日期多筆仍 fail closed 為 `ambiguous-draw-records`。找到單筆 unpublished draw 後建立 canonical draw pending，並以 `📅 明日抽籤（M/D 星期X）` 明確標示結果日期與星期，再標成 `queued-for-reply`；已成功建立的 pending 不受 23:59 限制，可跨午夜等待。Reply 前會再次讀取 history：若管理員已手動 Push 或 backfill，pending 會取消而不重送。只有 LINE Reply 成功後才寫入有效 `lineSentAt`、增加 `lineSendCount`、設 `lastLineSendStatus = sent` 與 `lastLineSendMode = reply`，使既有 `isDrawPublishedToLine()` 成立；Reply 失敗則釋放 claim，抽籤仍保持 unpublished。

固定公告與明日抽籤的 occurrence identity 都以「排程／類型 + Asia/Taipei 日期」為準，設定時間只決定當天何時到期。管理員在同一天修改時間不會建立第二個 run 或 pending，也不會重新發送已排隊或已送出的公告；既有包含時間的 legacy run 仍會依 occurrence date 被沿用，避免改版當天重複。

Pending 以 deterministic occurrence id 去重，並用 RTDB transaction 由 webhook event claim；短 lease 到期後可由下一個 event 恢復。同一 `webhookEventId` 會留下有限的 backend event ledger，redelivery 不會再次消費。Reply 失敗會明確 release，manual Push 與 pending draw 另共用 record-level draw claim，避免同一 draw 同時送兩次。一次 Reply 最多 5 個 message objects：一般使用者要求的回覆優先，若有 pending 至少保留 1 個 slot 給最舊公告，其餘 pending 繼續排隊。每筆 schedule 只保留最近 20 筆 sanitized run history，並分開記錄排定時間、`sent-via-reply` 實際時間與 reply delay。

固定公告的新 recurrence schema 僅支援 `daily` 與 `every_n_weeks`。每 X 週可設定 1～52 的整數 `weekInterval` 並多選 `weekdays`；`startDate` 所在 Asia/Taipei 週一至週日的 calendar week 是 week 0，只有 calendar week difference 可整除 `weekInterval` 時才執行，不使用固定毫秒數推算週期。`startDate`、`endDate` 都 inclusive，省略 endDate 代表永久；week 0 中早於 `startDate` 的 weekday 不執行。Backend 是 `nextRunAt` 的唯一計算來源，dispatcher 即使晚一分鐘仍會處理尚未 claim 的 due occurrence。

舊資料相容：`weekly` 讀取時正規化為 `every_n_weeks` + `weekInterval: 1`，`biweekly` 正規化為 `weekInterval: 2`，不會自動寫回 RTDB；管理員日後從 UI 編輯儲存時才改用新 schema。舊版 `monthly` 不會錯誤換算成每 4 週，UI 會顯示「舊版每月排程，請重新設定循環」，而新建與更新 API 不再接受 monthly。

核心訊息以結構化 token 保存：plain text、member `bindingId`、`@ALL`、以及 occurrence date X 的整數 offset 與 `M/D`／`YYYY/MM/DD` format。Member 與 `@ALL` 執行時建立 LINE `textV2` substitution；失效或已搬群的 binding 只降級成原 display plain text 並留下 warning，絕不 mention 到其他人。日期以 occurrence 的 Taipei calendar date 為 X，不使用稍晚執行時的 server UTC 日期。

固定公告在排程到期、pending 建立前完成 core 解析與最多一次既有 `gpt-5-mini` wrapper 呼叫；webhook fast path 不等待 OpenAI。Mention substitution、日期、數字與 core 永遠由程式原樣組裝，不讓模型改寫；日期 token 的 X 固定是 scheduled occurrence 的 Taipei 日期，不會因等待 Reply 跨日而改變。OpenAI timeout、empty output、rate limit、daily cap 或 API failure 時使用 deterministic 短 wrapper，核心仍會排入 queue。V1 不送 sticker-only，也不額外替 canonical draw message 加 AI wrapper。

網站的 `sendDrawToLine` 仍是管理員明確操作的立即 Push，按鈕與確認視窗會警告「會消耗 LINE 主動訊息額度」。這是唯一保留的排程相關 Push 路徑；自動公告沒有 Push fallback。

Admin endpoints：`getLineSchedules`、`createLineSchedule`、`updateLineSchedule`、`deleteLineSchedule`、`setLineScheduleEnabled`、`getAutomationSettings`、`updateTomorrowDrawAutomation`。所有 endpoint 都使用目前的 CORS、Firebase ID token 與 `ADMIN_UID` allowlist，沒有第二套權限系統。

## 發送與真正 @mention 測試

1. 至少讓本次船長、守護天使及船艙 4 的玩家都完成綁定，而且綁定與推送使用同一 LINE 群組。
2. 網站輸入原本管理密碼解鎖，並使用列在 `ADMIN_UID` 的 Google 帳號登入。
3. 照原流程抽籤，或從歷史紀錄按「查看」。
4. 按「發送到 LINE」。前端只傳 `recordId`；後端會重讀真正的 history record。
5. 在 LINE 中點擊被標記的名字，應出現該群組成員的 profile，這才是 `textV2` substitution mention，不是普通 `@名字`。

船長、守護天使與第四船艙會顯示「遊戲 ID + 真正 mention」；第四船艙與補位採編號且每位各占一行，補位只顯示遊戲名稱。未綁定的船長、守護天使與第四船艙成員會以「遊戲 ID + 普通 `@LINE名稱`」顯示，但不會阻止整則訊息發送；網站同時列出 `unboundMembers`。成功後 record 會新增 `lineSentAt`、`lineSendCount` 與 `lastLineSendStatus`。再次發送同一筆紀錄時，前端會先要求確認，但允許補發。

LINE 的真正 mention 要求官方帳號、接收者與所有被 mention 的使用者都在同一群組；單一訊息最多 20 個 mention。

## 每日發船（預設關閉，Asia/Taipei）

以下路徑相對於 guildDraw。兩個開關分離，預設均關。私有 reserveAuthority、sailingDays 與公開 main 同層，依本庫 Rules 預設拒絕客戶端存取。不可在 main 下假設子規則能抵銷父層授權。

### 上線與回退

1. 另行批准後先備份，核對實際 Rules。保持 lineSettings/privateReserve 和 lineSettings/sailing/enabled 關閉，先更新 getReserveMode、getLineBindings、getSailingDays、manageSailing、lineWebhook、sendDrawToLine、scheduleDispatcher，確認流量和啟動後才更新網站。getReserveMode 僅回傳模式布林值；異動仍需既有 Google 管理員權限，LINE 補位沿用 Bot 管理權限。
2. 停止舊版寫入及所有抽籤、補位、發布作業，避開跨日，排清在途請求。不是只重整網站：切換窗口需另外批准暫停 main 客戶端寫入；Admin SDK 不受 Rules 約束也要停寫。公開 writer 仍可破壞公開會員、抽籤和 history；永久停用舊 writer 需另案將新網站寫入移到受控 API 或收緊客戶端授權，不能直接禁止 main 後照用現有網站。
3. Google 管理員在今日補位 → 補位遷移／資格差異預覽。manageSailing 的 migrate 不帶 fingerprint 僅預覽，核對當日、明日、會員、已發名單、池與使用次數、busy、補上／跳過和備份，再雙確認。重讀比對指紋後只允許首次建立，已有資料不覆寫；非跨節點原子快照，期間不能有其他 writer。逐項比對 archive/legacy、archive/records、live 的池、已用池、名單、近期確認及 frozen，確認 version=1、來源未變才由專案管理員切 privateReserve=true；不重寫 history。若有差異停止切換，既有快照不得盲目重建。
4. 私有模式：網站確認和 LINE 呼叫以 live 父交易和 reserveCalls/日期 子鎖協調。會員、會長、排除與週間設定變更需另按資格差異預覽，核對後才採納。使用原 reservePlans。發布準備時先凍結順位，失敗也不自行重抽。舊頁仍可顯示或寫入錯誤的公開副本，不能當成成功；以新版管理頁和私有資料為準。網站抽籤寫公開 history 與私有規劃非同一交易，錯誤時需比對日期、record ID 和角色再發布。
5. 核對會長／設定副會長：輸入實際副會長 Member ID（逗號分隔，1–19 位），確認角色、啟用、正式群綁定及重複警告。設定 lineSettings/sailing/startDate 為下一個未公告日期，驗收私有模式後才於前一日公告前開 enabled。明日抽籤排程需另設 16:00。若需已公布的明日航次，核對私有凍結名單後可設 sailing/seed={date,recordId,index}，每五分鐘僅檢查對應單筆，成功後移除。
6. 回退先關 sailing/enabled，核對 flight、repair、busy 和 pending，勿讓舊 webhook 消費新公告。保留 privateReserve；切換後如有新交易，必須停寫、匯出並逐項對帳逆向轉換後才可恢復舊版，不提供自動回寫。尚未切換時可維持舊流程。

### 航次與異常

* 正式群公布成功後，船長可用 !發船時間 9:30（也接受 ！發船時間）。當日可用立刻、馬上、現在。14:00 整分鐘有效；不接受過去時間。通知送出前可修改，處理中或不確定時拒絕。
* 未指定：08:00 提醒船長，12:30 移交守護天使，14:01 僅通知會長人工處理。已指定者不移交。已過日未通知不自動發船。指令與排程共用 daily transaction；舊 revision 在 Reply 前失效。
* 發船 Reply 成功建立 T0。當日未指定且已進入人工介入，管理員可雙確認 14:01 後實際時間、原因及預覽，不重送、不改船長。+8h 提醒，+9h 開放，不追發過時提醒。Bot 管理員用 !補位 1 至 5，同時兩航次須指定，例如 !補位 2 2026-12-17。
* 補位開放日隔天 00:00 自動結航，也可手動結航。未用不扣，已呼叫不代表補上。按順位人工補上或跳過，跨日使用前日按鈕。更早紀錄按日期查閱，不自動變更或逆改已公布名單；超出確認窗口須另行人工對帳。
* 抽籤 Reply 成功後，先保存私有收據、結算 history 與 draw claim，再建立航次。若出現 publication-failed 或 sailing-initialization-failed，Google 管理員核對後可透過既有 manageSailing POST 提交 `{"action":"recoverPublication","recordId":"原抽籤 ID","date":"YYYY-MM-DD"}`。限已啟用的今日／明日、相符的正式群組與私有收據；舊收據缺少群組雜湊時須有同群同時間的 sent Pending。只重試資料庫步驟，已結算時只補建缺少的航次，不覆寫既有航次、不發 LINE，不作歷史補登。
* 待核對：預設查昨日至明日，可指定單日。無法證實時保持鎖定。至少等 120 秒且 claim 租約結束後，核對原日期、key、revision、LINE 及成功時間。確認已送達填原時間與證據；確定未送達才釋放原公告重試，補位重試只用原成員。預覽後雙確認，sailingDays/日期/audit 記錄 UID、原因、時間及前後狀態。跨節點未完成使用「完成原結算同步」，不直接 Push。無收據時靠人工查證，不能保證外部 exactly-once。
* 無到期工作按分鐘讀版本、日期及最多三個 nextDueAt 純量，不掃歷史航次。30 天三個 13-byte 時間約 1.68 MB；另計設定增量、queue、綁定、網站管理查詢與交易。以每天 500 次 × 1.5 KB、10 次 × 40 KB、20 次網站操作 × 10–20 KB、每分鐘額外設定 100 B 估約 47–53 MB/月，未含協定、重試、首次遷移及既有流量。

## 今日與明日補位

- `reservePlanDate`、`reserveQueue` 是今日尚未處理的補位；`tomorrowReserveDate`、`tomorrowReserveQueue` 是明日預定名單。每天都重新抽一組，不延續今日剩餘順位。
- 明日一般補位會排除今日完整補位名單，也會排除明日船長、守護天使、第四船艙、永久排除及星期限制人員；一般成員不能連續兩天進入補位名單。
- 抽進每日名單不會消耗資格。只有今日 #1 按「補上」或「跳過」時，才從 `reservePool` 移入 `reserveUsedPool`，今日不立即補抽，且不修改已經產生的明日名單。
- `reservePool` 經過當日排除後不足以補滿 5 人時，`reserveUsedPool` 會一次全部回到可抽池，開始下一輪。
- 「補上」可選擇今日第四船艙替補對象或不指定；「跳過」代表未出現並放棄本次機會。兩者會在紀錄及 Excel 中分別標示。
- 台灣時間換日後，後端每分鐘排程先將明日名單升為今日，再重新抽出下一份明日名單，無須開啟網站；重試不會重複換日。
- 尚未 LINE 公布的明日名單會在抽出明日船艙後剔除衝突並補滿；LINE 公布後名單凍結，今日補位操作也不會再改動它。`lineReserves` 和 `lineReserveIdentity` 保存實際送出的版本。
- 提前抽後天或更晚的船艙不會改動今日與明日名單；該日期進入明日時才建立補位。
- 會長逐格有 20% 入選機率，可連續多日入選；不屬於 `reservePool` 或 `reserveUsedPool`，補上或跳過也不會進入已補過池，但仍受當日船艙角色排除限制。
