# 旅圖 TripNote — 100% 免費公開版上線指南（免綁信用卡）

本專案是從你原本的 `2026-japan-app` 全面重構升級而來的**公開多用戶版**，與原本的 GitHub 專案及舊 Firebase 資料庫完全獨立，不會動到任何舊程式或行程資料。

---

## 免費額度總覽（全程免綁信用卡）

| 服務 | 方案 | 免費額度 |
| :--- | :--- | :--- |
| **GitHub Pages**（新建獨立 Repo） | 免費公開網站 | 永久免費、自動 HTTPS、支援手機 PWA 加入主畫面 |
| **Firebase Authentication** | Spark 免費方案 | 免費支援 Google 帳號登入（50,000 月活躍用戶） |
| **Firebase Realtime Database** | Spark 免費方案 | 1 GB 儲存空間 + 10 GB/月流量（純 JSON 架構，1 趟行程僅約 15–30 KB） |
| **照片與發票儲存** | 壓縮存入獨立 DB 節點 | 免費免開 Blaze Storage，每張自動壓縮約 40–70 KB，每趟預設上限 25 張（可在 `firebase-config.js` 調整） |

---

## 步驟一：建立「全新」的免費 Firebase 專案（約 3 分鐘）

> ⚠️ **請務必建立全新專案**，不要與原本私人用的 `keihan-2026` 混用。

1. 前往 [Firebase Console](https://console.firebase.google.com/)，點擊 **「建立專案 (Create a project)」**（例如命名 `tripnote-public`），確認使用 **Spark 免費方案**（不需要升級 Blaze，也不要綁信用卡）。
2. **開啟 Google 登入**：
   - 左側選單點 **Build → Authentication** → **Get started**。
   - 在 Sign-in method 中點選 **Google** → 開啟開關 → 選擇專案支援信箱 → 按 **Save**。
3. **開啟 Realtime Database**：
   - 左側選單點 **Build → Realtime Database** → **Create Database**。
   - 地區選 **Singapore (`asia-southeast1`)**（台灣連線最快），先選擇 **Start in locked mode**。
   - 建立完成後，點上方分頁 **「規則 (Rules)」**，把本專案內 [`database.rules.json`](./database.rules.json) 的全部內容複製貼上覆蓋，點擊 **「發佈 (Publish)」**。
   > ✅ 這組規則已做好嚴格隔離：每人只能存取自己的行程與被邀請協作的行程、限制單張照片大小防濫用、且唯讀分享連結僅能看指定快照。
4. **取得網頁設定檔 (`firebaseConfig`)**：
   - 點左上角齒輪 → **專案設定 (Project settings)** → 下方 **您的應用程式** 點 **「</> 網頁」** 註冊一個 Web App。
   - 複製產生的 `firebaseConfig` 物件，打開本專案的 [`firebase-config.js`](./firebase-config.js)，取代裡面的 `YOUR_API_KEY` 等範例值。

---

## 步驟二：推到「全新」的 GitHub Repo 並啟用 GitHub Pages（約 2 分鐘）

> ⚠️ 請開一個**全新的 Repository**（例如 `tripnote-public`），絕對不要推到原本的 `2026-japan-app`。

1. 到 GitHub 建立一個新的 Public Repository（例如 `tripnote-public`）。
2. 把本資料夾所有檔案上傳或 `git push` 到新 Repo 的 `main` 分支：
   ```bash
   git init
   git add .
   git commit -m "Initial public TripNote PWA"
   git branch -M main
   git remote add origin https://github.com/<你的帳號>/tripnote-public.git
   git push -u origin main
   ```
3. 到新 Repo 的 **Settings → Pages**：
   - Source 選 **Deploy from a branch** → Branch 選 `main` / `/ (root)` → 按 **Save**。
   - 約 1 分鐘後即可取得公開網址：`https://<你的帳號>.github.io/tripnote-public/`

---

## 步驟三：將 GitHub Pages 網域加入 Firebase 授權清單（必做！）

1. 回到 Firebase Console → **Authentication → Settings → Authorized domains（已授權網域）**。
2. 點 **Add domain**，填入：`<你的帳號>.github.io`（例如 `jarvis-96617.github.io`）。
3. 完成！現在任何人打開你的公開網址，點 **「使用 Google 帳號登入」** 即可建立、管理與協作自己的旅遊行程！

---

## 附錄：把舊版 `2026-japan-app` 的行程匯入新版

如果你想把原本的「2026 古京阪」行程複製一份進公開版（不影響原版）：
1. 在原版 APP 點「更多選項 → 下載」取得 `.json` 備份檔。
2. 登入公開版後，在「我的行程大廳」右上角點 **上傳圖示（匯入備份檔）** 選擇該 `.json` 檔，系統會自動把舊版 HTML 備份無痛轉成新版安全 JSON 行程！
