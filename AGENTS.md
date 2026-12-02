<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Pickleball 揪團系統 — 開發規範

本專案為 Next.js (App Router) + Firebase Firestore + Tailwind CSS 開發的 Pickleball 揪團系統（部署於 Vercel）。修改或新增功能時，請嚴格遵守以下規範：

## 1. 核心檔案與資料庫結構
* **主要檔案**：
  * `app/calendar/page.tsx`：主揪開團、球友報名、管理員代管、日曆檢視、價目表總覽、提醒訊息複製。
  * `app/admin/page.tsx`：場地管理（新增/編輯/刪除場地與 24 小時費率群組）。
* **Firestore Collections**：
  * `venues`：
    * 備註拆分為 `parkingNote`（停車備註）與 `bookingNote`（一般預約備註），不再使用舊的單一 `note` 欄位。
    * 預設費率保留球場層級的 `weekdayPricing`、`saturdayPricing`、`sundayPricing`。
    * 場地獨立費率使用可選欄位 `courtPricing`（以場地名稱為 key，存放該場地的平日、週六、週日 24 小時費率）；未設專屬費率時自動退回使用球場預設費率，向下相容舊資料。
  * `events`：
    * Document ID 為日期字串（`YYYY-MM-DD`）。
    * 包含 `players`、`hostCourtsInfo`、`venue`、`hostNote`（本團專屬備註，如教練課）、`totalPrice`、`hourCosts` 等欄位。
    * `hourCosts?: Record<number, number>`：開團／編輯開團時寫入的「逐小時總場地費」快照（key 為正規化小時，跨夜時可 ≥ 24，例如 22 點場 → 22、23，凌晨 0 點 → 24）。舊資料可能沒有此欄位。
    * `players` 陣列中的每位球友可包含 `playRange?: { start: number; end: number } | null`（整點小時，`end` 為不含的結束時間，跨夜時 `end` 可 ≥ 24；`null` 或 `undefined` 代表打全程）。
    * `playHours?: number | null` 為舊欄位，僅供向下相容：無 `playRange` 時視為「從最早租場時間起算 N 小時」；寫入新 `playRange` 時會將 `playHours` 設為 `null`。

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
* **管理員（Admin）代管權限**：只要登入者具備管理員權限，即便不是該場次的主揪（`host`），仍可執行代報名（含選擇報名人數 `count`）、代取消任何球友報名、代切換任何球友的付款狀態（`hasPaid`）以及調整球友打球時段（`playRange`）。主揪（該場次 `host`）同樣可調整球友打球時段；一般球友看不到時段選單。
* **後台場地與費率設定（`app/admin/page.tsx`）**：
  * 採用「場地名稱＋24 小時費率」綁定的群組卡片（`pricingGroups`），可透過「＋」按鈕新增多組不同價格的場地。
  * 儲存時自動合併場地至 `courts`、第 1 組寫入預設費率、各場地對應寫入 `courtPricing`；載入編輯時自動還原分組。
* **開團計價與支援跨夜訂場（`app/calendar/page.tsx`）**：
  * 結束時間的 `<select>` 僅禁止選擇 `t === court.start`，允許跨夜時段（如 22:00 - 00:00）。
  * 開團總金額（`hostPrice`）須逐一計算 `hostCourtsInfo` 各場地費用再加總（優先讀取 `courtPricing[courtName]`，無則退回球場預設費率）。
  * 逐小時場地費由共用函式 `computeHourCosts(venue, dateStr, courts)` 計算（開團試算與寫入 `hourCosts` 皆使用它，不要另寫一份）；場地時段以 `normCourtRange` 正規化（結束 ≤ 開始視為隔天，+24）。
* **球友個人費用（逐小時分攤，`getFeeInfo`）**：
  * 以整點小時為單位（不支援半小時、不提供 0h 免費選項）。
  * 每位球友金額 = 其涵蓋的每個小時「該小時場地費 ÷ 該小時實際人數（`count` 加總）」之總和 × `count`，**僅在最後整筆 `Math.ceil` 一次**，不要逐小時進位。
  * 該小時場地費優先讀 `event.hourCosts`；舊資料無此欄位時，依各小時同時租用的場地數量比例拆分 `totalPrice`。
  * 若某小時沒有任何人打（例如主揪縮短自己的時段），該小時費用平均分給所有人，避免除以 0。
  * 「全程每人」顯示值為 `fullFee`；所有結算／收款統計（已收、尚缺、核銷金額、催款訊息）必須使用 `getFeeInfo(event).getPlayerFee(p)`，不可再用單一均分金額。
* **球友時段 UI**：
  * 已報名名單中，只有該場次主揪與管理員可見「開始 － 結束」兩個 `<select>`（須加 iOS 樣式），選項僅限有租場的整點；時間以純數字顯示（`19`、`20`，不加 `:00`，跨夜結束顯示 `0`）。
  * 選回全程範圍時存為 `playRange: null`；名單旁顯示 `$金額`，非全程再加 ` · 20-21`。
  * 球友自己調整報名人數（`handleSignup`）時，必須保留原有的 `hasPaid`、`playHours`、`playRange`。
* **催款訊息格式（`getPaymentMsg`）**：「繳費名單」依時段分組，第一組為 `全程：…`，其後依時段 `20-21：…`；每位球友格式為 `姓名(+人數) $金額`；總覽列為「全程每人應繳」。
* **場地價目表總覽（`app/calendar/page.tsx`）**：
  * 費率完全相同的場地自動合併為同一組；若只有 1 組費率維持單一簡潔表格。
  * 若有 2 組以上費率，於表格上方標示組別對照（如 `1.2.3 / B1.B2`），並在同一張表格內合併顯示：同價顯示單一金額（如 `$480`），不同價以 `/` 並列（如 `$200/$400`，未開放顯示 `-`）。
* **即時讀取最新場地資料**：產生提醒訊息（`getReminderMsg`）時，必須從全域 `venues` 陣列中比對 `event.venue?.id` 取得最新場地資訊（`liveVenue`），不可只讀取 `event.venue` 的舊快照。
* **iOS Safari 下拉選單修正**：所有 `<select>` 元素必須加上 `text-gray-900 bg-white opacity-100`，避免在 iPhone 上文字過淡。
* **Messenger 提醒訊息格式（`getReminderMsg`）**：
  * 維持純文字格式與完整 `https://` 網址（不可使用 Markdown 隱藏超連結）。
  * 固定排序：日期與整體時間 ➔ 名單（含總人數）➔ 地點名稱 + 場地 ➔ 停車備註（若有）➔ 本團備註（若有）➔ Google Maps 地圖導航 ➔ 系統連結（`https://pickleball-4295.vercel.app/calendar`）。