# PoE 2 Steam macOS 繁中補丁助手 (`poe2-steam-macos-zh-helper`)

> **風險聲明**：本工具僅修改本機 Steam 版《Path of Exile 2》的資源索引（`Bundles2/_.index.bin`）、新增單一疊加資源檔並切換遊戲語言設定，不修改任何可執行檔或原版 `.bundle.bin`，亦不繞過反作弊或 Steam 檔案完整性檢查。任何對本機遊戲資源的修改仍可能受限於 Grinding Gear Games 使用條款，請自行評估風險並自負後果。本倉庫僅含工具原始碼、腳本與測試，**不包含任何遊戲資源、譯文或專有編碼庫**。

## 原理

Steam macOS 國際版《Path of Exile 2》的 `Bundles2/` 已內建完整的官方繁體中文譯文（`.datcl64` 文字表、UI 貼圖、`.csd` 詞綴段落）以及繁中 UI 字體設定（`Metadata/UI/UISettings.Traditional Chinese.xml`，使用遊戲內建的 `Noto Sans CJK TC`）。

參考獨立端助手 [`ppp753951555/poe2-mac-zh-hant`](https://github.com/ppp753951555/poe2-mac-zh-hant) 的語系槽位映射思路，針對 Steam 版的散裝 `Bundles2` 結構實作：

1. **零修改原版 `.bundle.bin`**：
   - 在 `Bundles2/_.index.bin` 中將 `Japanese` 槽位的 `.datcl64` 文字表（經行列結構與關鍵欄位校驗）、成對 `.dds` / `.dds.header` 圖片與 `Metadata/UI/UISettings.Japanese.xml` 直接重導至遊戲內建的 `Traditional Chinese` 資源。
   - 將 `Data/StatDescriptions/*.csd` 中的 `lang "Traditional Chinese"` 段落寫入 `lang "Japanese"`，並將異動後的 `.csd` 打包進單一獨立疊加封包 `Bundles2/_poe2_zh_hant/patch.bundle.bin`（以無壓縮 raw Oodle 區塊寫入，經 `ooz-wasm` 讀回校驗，無需專有編碼器）。
2. **切換語言設定**：將 `Preferences/poe2_production_Config.ini` 切換為 `language=ja-JP`（保留原檔案 BOM 與換行風格），使直接從 Steam 啟動即可載入繁體中文。
3. **可完整還原與 Steam 更新保護**：
   - 首次套用前備份原版 `Bundles2/_.index.bin` 與原始語言設定至 `.poe2-steam-zh-backup/`。
   - 執行 `restore` 會逐字節還原原版 `_.index.bin`、刪除 `_poe2_zh_hant/` 疊加封包並恢復原語言設定。
   - 若 Steam 已更新或重新驗證過 `_.index.bin`，`restore` 會保留較新的 Steam 原版索引而不誤覆蓋舊備份。

## 環境需求

- macOS（Steam 版《Path of Exile 2》已安裝完成）
- Node.js `>= 20`

## 安裝與使用

```bash
npm install
```

### 指令列用法

```bash
# 只讀檢查目前狀態與配對預檢
npm run check

# 套用繁中補丁（執行前請先關閉遊戲）
npm run apply

# 套用繁中補丁並透過 Steam 啟動遊戲
node src/cli.mjs apply --launch

# 還原回原版英文（執行前請先關閉遊戲）
npm run restore

# 還原並透過 Steam 啟動遊戲
node src/cli.mjs restore --launch

# 指定非預設 Steam 遊戲目錄
node src/cli.mjs check --game-dir "/path/to/Path of Exile 2"
```

### Finder 雙擊入口

安裝依賴（`npm install`）後，也可直接雙擊倉庫根目錄的：

- `繁中套用並啟動.command`
- `還原英文並啟動.command`

若透過瀏覽器下載 ZIP，首次雙擊若被 macOS 擋下，請到「系統設定 → 隱私權與安全性」按「強制打開」一次；任一啟動腳本成功執行後會順手解除兩個 `.command` 腳本的 `com.apple.quarantine` 標記，另一支不需再次核准。

## 遊戲更新後怎麼辦

Steam 更新《Path of Exile 2》後會自動覆蓋 `Bundles2/_.index.bin`。等待更新完成並關閉遊戲後，重新執行一次 `npm run apply`（或雙擊 `繁中套用並啟動.command`）即可基於新版索引重新套用，同時保留首次套用前的原始語言設定；若想回到純淨狀態，執行 `npm run restore` 或在 Steam 使用「驗證遊戲檔案完整性」。

## 已實測版本（Steam macOS 國際版）

| 日期 | 客戶端版本 (`CFBundleVersion`) | Steam `buildid` | 配對結果 | 備註 |
|---|---|---|---|---|
| 2026-12-13 | `333749` | `27347227` | 文字表 237、圖片 116、UI 字體設定 1、`.csd` 792/849（21538 段繁中，0 略過） | 首次實機驗收繁中套用與英文還原 |
| 2026-12-16 | `334252` | `27404403` | 文字表 237、圖片 116、UI 字體設定 1、`.csd` 793/849（21549 段繁中，0 略過） | 實機驗證自 `333749` 經 Steam 更新後重打並保留原始語言快照 |
| 2026-12-17 | `334416` | `27434897` | 文字表 237、圖片 116、UI 字體設定 1、`.csd` 793/849（21546 段繁中，0 略過） | 實機驗證自 `334252` 經 Steam 更新後重打並保留原始語言快照 |

## 測試

```bash
npm test
```

## 授權與致謝

- 本專案採用 **GPL-3.0-or-later** 授權（見 [`LICENSE`](LICENSE)）。
- Oodle 解壓縮依賴 [`ooz-wasm`](https://github.com/SnosMe/ooz-wasm)（GPL-3.0-or-later）。
- 語系槽位映射與 `.csd` 段落注入設計參考自 [`ppp753951555/poe2-mac-zh-hant`](https://github.com/ppp753951555/poe2-mac-zh-hant)；Steam `Bundles2` 獨立疊加 bundle 思路參考自 [`unicon221/POE_patch_CHT`](https://github.com/unicon221/POE_patch_CHT) / `LibGGPK3`。
