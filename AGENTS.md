<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Pickleball 揪團系統 — 開發規範

本專案為 Next.js (App Router) + Firebase Firestore + Tailwind CSS 開發的 Pickleball 揪團系統（部署於 Vercel）。修改或新增功能時，請嚴格遵守以下規範：

## 0. 名詞定義
* **球場** = 球場名稱（`venue`）；**場地** = 球場內的 1、2、3…（`court`）。UI 文字與變數命名都照此為準。

## 1. 核心檔案與資料庫結構
* **主要檔案**：
  * `app/calendar/page.tsx`：主揪開團、球友報名、管理員代管、日曆檢視、價目表總覽、提醒訊息複製。
  * `app/admin/page.tsx`：場地管理（新增/編輯/刪除場地與 24 小時費率群組）。
* **Firestore Collections**：
  * `users`：管理員以欄位 `isAdmin: true` 判斷（目前為星花與威廷，需在 Firestore 手動設定），不再依頭像判斷。
  * `venues`：
    * 備註拆分為 `parkingNote`（停車備註）與 `bookingNote`（一般預約備註），不再使用舊的單一 `note` 欄位。
    * `venueType?: 'rental' | 'dropIn'`：球場類型（包場／臨打團），沒有此欄位視為包場（`getVenueType`）。
    * `dropInSessions?: { id, days, start, end, price, note }[]`：臨打球場的每週固定球敘時段。`days` 同 `Date.getDay()`（0＝週日），`start`／`end` 為 `"HH:mm"`（30 分鐘間隔，午夜結束 `"24:00"`），`price: null` 代表免費，`note` 為自由填寫的多行文字（含各場地用途，**不可寫死在程式裡**）。共用邏輯在 `app/lib/dropIn.ts`，時段表元件為 `app/lib/DropInSchedule.tsx`。
    * 預設費率保留球場層級的 `weekdayPricing`、`saturdayPricing`、`sundayPricing`。
    * 場地獨立費率使用可選欄位 `courtPricing`（以場地名稱為 key，存放該場地的平日、週六、週日 24 小時費率）；未設專屬費率時自動退回使用球場預設費率，向下相容舊資料。
  * `walletTransactions`（金卡儲值）：一筆交易一份文件。欄位 `userId`、`date`（`YYYY-MM-DD`）、`amount`（非零整數，正＝加值、負＝扣款）、`category`（`'topup'` 加值儲值金／`'venue'` 球場／`'meal'` 餐費／`'other'` 其他；加值＋可選 topup（預設）／餐費／其他，扣款－可選 venue／meal（預設）／other，球場只有扣款才有）、`note`、`eventDate?`（自動扣款／退回才有，對應 events Document ID）、`createdBy`、`createdAt`（毫秒數）。餘額＝該使用者所有 `amount` 加總（`getWalletBalance`，不存快取），允許負數。球友只監聽自己的（`where('userId','==',自己)`），管理員監聽全部。
    * 場次扣款交易另存 `eventId`（舊交易沒有，退回讀 `eventId || eventDate`）。交易 ID：第 1 次 `${eventId}_${userId}`，同團再次扣款為 `${eventId}_${userId}_${n}`；退回交易 ID 為 `${walletTxId}_refund`（重複送出不會多筆）。交易與 `events` 一律用 `writeBatch` 一起寫入（`commitEvent`）。
  * `events`：
    * 一天可有多個團。每個團（`isBooked: true`）一份文件，新團用隨機 Document ID；另有一個公開的「報名池」（`isBooked` 不為 true，新文件 ID 為 `pool_YYYY-MM-DD`）。
    * 日期欄位 `date`（`YYYY-MM-DD`）。舊文件 ID 就是日期、沒有 `date`：**一律用 `getEventDate(id, data)`，不可把 ID 當日期**。
    * `isPrivate?: boolean`：沒有此欄位視為公開。
    * 報名、取消、編輯、刪除、付款一律以團 ID 操作。更新團用 `update`（`commitEvent`），避免對已刪除的團寫出殘缺文件。
    * 共用邏輯在 `app/lib/events.ts`（`getTeams`、`getPool`、`canSeeEvent`、`planRelease`、`buildRefund`），解散團用 `app/lib/releaseTeam.ts`，不要另寫一份。
    * `eventType?: 'rental' | 'dropIn'`：沒有此欄位（或為 null）的舊資料一律視為包場（`getEventType(event)`）。
    * 臨打團欄位：`dropInPrice?: number`（每人單價）、`dropInStart?: string`、`dropInEnd?: string`（`"HH:mm"`，30 分鐘間隔；新資料結束午夜存 `"24:00"`，舊／其他寫法 `"00:00"` 顯示時也視為 24:00）。臨打團不寫 `hostCourtsInfo`（為 `[]`）、`timeInfo`、`hourCosts`，`totalPrice` 為 0，仍寫入 `venue` 快照（球場不是臨打團專屬）。
    * 包含 `players`、`hostCourtsInfo`、`venue`、`hostNote`（本團專屬備註，如教練課）、`totalPrice`、`hourCosts` 等欄位。
    * `hourCosts?: Record<number, number>`：開團／編輯開團時寫入的「逐小時總場地費」快照（key 為正規化小時，跨夜時可 ≥ 24，例如 22 點場 → 22、23，凌晨 0 點 → 24）。舊資料可能沒有此欄位。
    * `players` 陣列中的每位球友可包含 `playRange?: { start: number; end: number } | null`（整點小時，`end` 為不含的結束時間，跨夜時 `end` 可 ≥ 24；`null` 或 `undefined` 代表打全程）。
    * `players` 每位球友另有付款欄位：`hasPaid`、`payMethod?: 'wallet' | 'other'`、`walletTxId?`、`paidAmount?`（儲值扣款當下金額快照）。沒有 `payMethod` 的舊資料視為「已付，未指定方式」。重新報名／改人數／代報名一律用 `keepPlayerFields(prev)` 保留 `hasPaid`、`payMethod`、`walletTxId`、`paidAmount`、`playHours`、`playRange`；切回未付用 `stripPayment(p)` 清除四個付款欄位。
    * `playHours?: number | null` 為舊欄位，僅供向下相容：無 `playRange` 時視為「從最早租場時間起算 N 小時」；寫入新 `playRange` 時會將 `playHours` 設為 `null`。
    * 結束時間 24 的存法：新資料的場地 `end` 直接存 `24`（午夜），舊資料的 `end: 0` 仍可用，兩種並存；所有計算一律先經 `normCourtRange`。timeInfo 為所有場地的最早開始／最晚結束（跨夜時 end 為隔天小時數）。

## 2. 防呆鐵則（避免 Runtime TypeError 與當機）
本系統允許「主揪先開場地，尚無人報名」，且舊資料可能缺少新欄位：
* **陣列操作必須防空**：存取 `players`、`hostCourtsInfo` 等陣列進行 `.map()`、`.reduce()`、`.filter()`、`.some()`、`.find()`、`.length` 前，必須加上 `(變數 || [])` 或可選串連 `?.`（例如 `(event.players || []).reduce(...)`）。
* **字串操作必須檢查型別**：執行 `.trim()` 或渲染文字前，需先確認型別（例如 `typeof val === 'string' ? val.trim() : ''`）。
* **費率陣列相容性**：處理 `weekdayPricing`、`saturdayPricing`、`sundayPricing` 與 `courtPricing` 時，需兼容 Firebase 將陣列轉成物件的情況（使用 `Array.isArray(x) ? x : Object.values(x)`），且每個時段需有 `{ isOpen: false, price: 0 }` 預設值。
* **React Hooks 規則**：
  * 嚴禁將 `useEffect` 或 `useState` 寫在條件判斷或 `.map()` 迴圈內。
  * `useEffect` 必須放在所有依賴的 `useState` 宣告之後。
  * 不可在元件主體直接呼叫 `setState`，事件綁定必須使用箭頭函式 `() => setState(...)`。

## 3. 業務邏輯與 UI/UX 規格
* **登入**：一律要登入（`/calendar` 未登入導回首頁）。點頭像即登入；管理員另需 PIN（`ADMIN_PIN`），通過後記在 `localStorage`（`ADMIN_PIN_KEY`），`/admin` 只給通過 PIN 的管理員。
* **一天多團**：
  * 月曆每一團一個圓框（時段／球場／人數，依開始時間，全部顯示，格子高度自動拉長），只有 1 團也相同。
  * 點月曆格裡的某個圓框直接開啟那一團；點格子其他地方開預設團。
  * 當日面板上方為團的切換列＋「💬 報名池」＋「＋ 再開一團」。
  * 當天第一個公開團開團時接收報名池的人；之後的團與私人團從零開始。
  * 連續報名：當天 1 團就加入、0 團進報名池、多團略過並提示。
  * 取消訂場：公開團的人退回報名池；私人團直接刪除。兩者儲值扣款都退回。
* **🔒 私人團**：
  * 只有管理員、開團人、報名者看得到；畫面上的月曆、人數、對帳單一律用 `visibleEvents`（`canSeeEvent`）計算。
  * 只有開團人與管理員可切換鎖頭。開團人在自己的私人團可加人、移除人。
  * **這只是畫面上的隱藏**：本專案沒有 Firebase Auth 與安全規則（使用者決定，球友都是熟人），不可宣稱有後端權限保護。
* **管理員（Admin）代管權限**：管理員判斷為 `currentFullUser.isAdmin === true`（星花與威廷權限完全相同，含 ⚙️ 後台入口）。只要登入者具備管理員權限，即便不是該場次的主揪（`host`），仍可執行代報名（含選擇報名人數 `count`）、代取消任何球友報名、代切換任何球友的付款狀態（`hasPaid`）以及調整球友打球時段（`playRange`）。主揪（該場次 `host`）同樣可調整球友打球時段；一般球友看不到時段選單。
* **後台場地與費率設定（`app/admin/page.tsx`）**：
  * 先選球場類型（預設包場）。包場顯示費率群組卡片，至少要有一個場地；臨打團改顯示「固定球敘時段」清單（可複製／刪除），不需要場地編號，每個時段至少勾一天。切換類型不清除另一邊已填的資料。
  * 採用「場地名稱＋24 小時費率」綁定的群組卡片（`pricingGroups`），可透過「＋」按鈕新增多組不同價格的場地。
  * 儲存時自動合併場地至 `courts`、第 1 組寫入預設費率、各場地對應寫入 `courtPricing`；載入編輯時自動還原分組。
* **開團計價與支援跨夜訂場（`app/calendar/page.tsx`）**：
  * 開始時間 `<select>` 為 0~23；結束時間 `<select>` 為 1~24（24 排最後），僅禁止選擇 `t === court.start`，允許比開始小的數字代表跨夜（如 22 到 2）。開始 = 結束時自動把結束設為開始 + 1（開始 23 → 24）。
  * 開團總金額（`hostPrice`）須逐一計算 `hostCourtsInfo` 各場地費用再加總（優先讀取 `courtPricing[courtName]`，無則退回球場預設費率）。
  * 逐小時場地費由共用函式 `computeHourCosts(venue, dateStr, courts)` 計算（開團試算與寫入 `hourCosts` 皆使用它，不要另寫一份）；場地時段以 `normCourtRange` 正規化（結束 ≤ 開始視為隔天，+24）。
* **球友個人費用（逐小時分攤，`getFeeInfo`）**：
  * 以整點小時為單位（不支援半小時、不提供 0h 免費選項）。
  * 每位球友金額 = 其涵蓋的每個小時「該小時場地費 ÷ 該小時實際人數（`count` 加總）」之總和 × `count`，**僅在最後整筆 `Math.ceil` 一次**，不要逐小時進位。
  * `totalPrice` 一律為準（主揪可手動改價，如國定假日）：`event.hourCosts` 只當各小時的比例，等比例縮放到總和 = `totalPrice`；舊資料無此欄位（或全為 0）時，依各小時同時租用的場地數量比例拆分。
  * 開團表單的手動價格存在 `manualPrice`（`null` 代表用試算值 `hostPrice`），編輯開團時必須保留，不可被試算覆蓋。
  * 若某小時沒有任何人打（例如主揪縮短自己的時段），該小時費用平均分給所有人，避免除以 0。
  * 「全程每人」顯示值為 `fullFee`；所有結算／收款統計（已收、尚缺、核銷金額、催款訊息）必須使用 `getFeeInfo(event).getPlayerFee(p)`，不可再用單一均分金額。
* **時間顯示（24 取代 0）**：只改顯示不改計算。`fmtHour`：開始為 0 顯示 0，其餘 24 的倍數顯示 24（`h === 0 ? 0 : (h % 24 === 0 ? 24 : h % 24)`）。場地時段顯示、月曆格、提醒訊息整體時間一律走 `normCourtRange`／`getOverallRange`，不可直接用原始 `start`/`end` 取 min/max；判斷時間是否存在用 `!= null`，不可用 `||` 或 truthy（會把 0 誤判）。
* **臨打團（`eventType === 'dropIn'`）**：
  * 入口（包場球場）：開團選完球場後，場地選項多一個「🏓 臨打團」，開團時手填每人單價與 30 分鐘間隔的開始／結束時間（`<select>` 需 iOS 樣式）。
  * 入口（臨打球場）：不顯示場地勾選，只列出所選球場在該星期幾的固定時段與備註；只有一場自動帶入，兩場以上由主揪點選，當天沒有時段可手填。帶入後仍可改。
  * 固定時段只用來帶入開團表單，**不自動在月曆上開團**。
  * 月曆下方「場地資訊」展開時，臨打球場顯示整週時段表，不顯示價目表。
  * 球友自行付款給場館、不對帳：`getFeeInfo`、已收／尚缺、核銷、`getPaymentMsg`（討債鈕）、`hostPrice`／`computeHourCosts`、付款切換、`$金額`、時段選單、主揪收款資訊一律不顯示／不計算；個人儀表板的對帳單只列包場。名單只顯示人數；管理員／主揪代報名、代取消仍有效。
  * `getReminderMsg`：時間用臨打團開始／結束，地點行寫「臨打團」（不寫場地號碼），並多一行 `💵 每人 $XXX（現場自付）`，本團備註之後固定加一行 `📝 備註：臨打團請自行點連結報名`（置於地點行之後、停車備註之前）。
* **月曆顏色與框線**：🔵 藍點＝有報名但尚無球場；🟠 橘＝已開團、使用者未報名（包場與臨打團皆是）；🟢 綠＝有報名且已開團。框線畫在每團的圓框上（不在整格）：包場為實線框；臨打團為虛線框（綠＝已報名、橘＝未報名）。圖例的虛線框標示為「臨打」，詳情面板標示「🏓 臨打團」。
* **球友時段 UI**：
  * 已報名名單中，只有該場次主揪與管理員可見「開始 － 結束」兩個 `<select>`（須加 iOS 樣式），選項僅限有租場的整點；時間以純數字顯示（`19`、`20`，不加 `:00`，跨夜結束顯示 `24`）。
  * 選回全程範圍時存為 `playRange: null`；名單旁顯示 `$金額`，非全程再加 ` · 20-21`。
  * 球友自己調整報名人數（`handleSignup`）時，必須保留原有的 `hasPaid`、`playHours`、`playRange`。
* **管理員互免與「已付」判斷（`isPlayerPaid`）**：
  * 是否為管理員一律用 `isUserAdmin(allUsers, id)`（讀 `users.isAdmin`），不可讀 `players` 內的 `isAdmin` 快照。
  * 互免（`isMutualExempt`）：主揪是管理員時，另一位管理員視為已付（顯示層判斷，不寫入 `hasPaid`）；費用仍計入總額與分攤，但不顯示付款按鈕、不計入尚缺、不出現在 `getPaymentMsg` 繳費名單。主揪是一般球友時，管理員照常付款。
  * 所有「是否已付」一律走 `isPlayerPaid(event, p, allUsers)`（`p.hasPaid === true` 或互免），不可直接讀 `p.hasPaid`：已收／尚缺、`isCompleted`、名單邊框與按鈕、對帳單核銷清單、催款名單。
* **金卡（儲值）付款**：
  * 只有「包場、主揪是管理員、該球友不是互免」才可「儲值扣除」；主揪非管理員時按鈕灰色，點擊提示「主揪非管理員，無法使用儲值」，只能「另付」。臨打團完全不顯示付款與金卡按鈕。
  * 儲值扣除（`handleWalletPay`）先跳確認（本次扣款／目前餘額／扣款後餘額），餘額不足仍可扣；寫入 `payMethod: 'wallet'`、`hasPaid: true`。「另付」與對帳單「核銷」只寫 `payMethod: 'other'`，不碰金卡。
  * 切回未付（`handleTogglePayment`）若原為 `wallet`，自動新增正數退回交易（不刪原交易）。解散團（`releaseTeam`：取消訂場、公開團最後一位取消、後台清理）、`handleCancel`、`handleAdminRemovePlayer` 都必須先對儲值付款的球友退款（`commitEvent`）。
  * 扣款後應繳金額改變，只顯示「⚠️ 金額已變動（已扣 $X）」，不自動補扣／補退。
  * 權限：球友只能對自己新增交易；管理員可對任何人新增。管理員可編輯任何交易；球友只能編輯／刪除自己手動新增（`createdBy` 為自己且無 `eventDate`）的交易；有 `eventDate` 的自動交易任何人都不能手動刪（靠切回未付退回）。金額由「加值／扣儲值金」按鈕決定正負，輸入須為大於 0 的整數。
  * 個人儀表板預設開「💳 金卡」分頁（`profileTab` 為 `'wallet' | 'settings' | 'ledger'`）：餘額、加值／扣儲值金表單、交易紀錄（日期／金額／類別／備註）。球友自己看：加值綠、扣款紅；管理員檢視**其他球友**時顏色相反（加值紅、扣款綠）。管理員另有球友選擇器與全體餘額列表（負數排前面）。
* **催款訊息格式（`getPaymentMsg`）**：「繳費名單」依時段分組，第一組為 `全程：…`，其後依時段 `20-21：…`；每位球友格式為 `姓名(+人數) $金額`；總覽列為「全程每人應繳」。
* **場地價目表總覽（`app/calendar/page.tsx`）**：
  * 費率完全相同的場地自動合併為同一組；若只有 1 組費率維持單一簡潔表格。
  * 若有 2 組以上費率，於表格上方標示組別對照（如 `1.2.3 / B1.B2`），並在同一張表格內合併顯示：同價顯示單一金額（如 `$480`），不同價以 `/` 並列（如 `$200/$400`，未開放顯示 `-`）。
* **即時讀取最新場地資料**：產生提醒訊息（`getReminderMsg`）時，必須從全域 `venues` 陣列中比對 `event.venue?.id` 取得最新場地資訊（`liveVenue`），不可只讀取 `event.venue` 的舊快照。
* **iOS Safari 下拉選單修正**：所有 `<select>` 元素必須加上 `text-gray-900 bg-white opacity-100`，避免在 iPhone 上文字過淡。
* **Messenger 提醒訊息格式（`getReminderMsg`）**：
  * 維持純文字格式與完整 `https://` 網址（不可使用 Markdown 隱藏超連結）。
  * 固定排序：日期與整體時間 ➔ 名單（含總人數）➔ 地點名稱 + 場地 ➔ 停車備註（若有）➔ 本團備註（若有）➔ Google Maps 地圖導航 ➔ 系統連結（`https://pickleball-4295.vercel.app/calendar`）。