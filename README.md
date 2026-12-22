# Usage Dashboard（Antigravity 用量儀表板外掛）

將 **Google Antigravity** 的模型配額、重設倒數、消耗速率預測、歷史趨勢曲線與本機活動統計，直接整合進 Antigravity 桌面版 App 的 **「外掛（Plugins）」選單**（支援左側邊欄全寬頁面與右側邊面板分頁）。

## 功能特色

- **原生外掛選單入口（MCP Apps）**
  - **左側邊欄 → 外掛（Plugins）→ 用量儀表板**（`global` 全寬視圖）
  - **右側概覽（Overview）→ 外掛（Plugins）→ 用量儀表板** 或側邊面板 `+`（`aux_pane` 分頁，可釘選）
  - 支援對話中輸入 `/usage-dashboard` 快速開啟或查詢
- **即時配額與重設倒數**
  - 透過本機官方 `agy` CLI（`agy usage --json`，舊版自動相容 `agy -p /usage --output-format json`）查詢各模型群組（如 Gemini Models、Claude & GPT Models）的 5 小時上限與每週上限
  - 內建防遞迴保護（`AGY_USAGE_DASHBOARD_IN_PROBE=1`）、關閉背景自更新（`AGY_CLI_DISABLE_AUTO_UPDATE=true`）與跨程序鎖定，避免與進行中的工作階段衝突
- **歷史曲線與消耗速率預測**
  - 所有配額快照持久化保存於外掛資料目錄（`${PLUGIN_DATA}/quota_samples.jsonl`，預設保留 90 天）
  - 自動偵測重設邊界、計算目前週期內的消耗速率（`%/hr`）並預估是否會於重設前耗盡
  - 支援切換 `5h` / `24h` / `7d` / `30d` / `全部` 時間範圍、互動式游標提示與 CSV/JSON 匯出
- **本機活動與模型統計（Lifecycle Hooks）**
  - 透過 `hooks.json` 自動統計對話數、模型呼叫次數、工具使用排行與成功率
  - 僅記錄匿名雜湊後的短對話 ID、模型名稱與工具名稱，**不儲存任何提示詞、檔案內容或憑證**
- **零外部相依**
  - 純 Node.js ESM 與單檔自包含 HTML/SVG，免執行 `npm install`，相容 Antigravity 內建 Node.js 執行環境與嚴格預設 CSP

---

## 安裝需求

1. **Antigravity 桌面版 App `v2.34.0` 以上**（支援 MCP Apps 互動式 `ui://` 介面）
2. **Antigravity CLI（`agy`）`v1.5.22` 以上**（建議），並已完成登入：
   ```bash
   agy --version
   agy login
   agy usage --json   # 確認可正常輸出配額（Gemini API Key 登入模式不支援）
   ```

---

## 安裝方式（在本機電腦終端機執行）

### 方法一：從 GitHub 一行直接安裝（最推薦）

```bash
agy plugin install https://github.com/leockchiu/usage-dashboard
agy plugin list
```

### 方法二：從本機資料夾驗證並安裝

若你是先下載或 clone 下來，請先排除 `.git/` 後再安裝，或直接使用以下指令：

```bash
# 1. 驗證外掛結構與設定檔
agy plugin validate --strict ./usage-dashboard

# 2. 安裝至全域外掛目錄 (~/.gemini/config/plugins/usage-dashboard)
agy plugin install ./usage-dashboard

# 3. 確認外掛已啟用
agy plugin list
```

安裝完成後重新整理或重啟 Antigravity App，即可在以下位置開啟：
- **左側邊欄 → 外掛（Plugins）→ 用量儀表板**（全寬檢視）
- **對話右上角 概覽（Overview）→ 外掛（Plugins）→ 用量儀表板**（側邊面板分頁）

> 也可以將 `usage-dashboard` 資料夾直接複製到某個專案的 `.agents/plugins/usage-dashboard/` 以專案層級啟用。

---

## 選用：啟用每 10 分鐘背景自動取樣（建立連續歷史曲線）

本外掛隨附 `sidecars/quota-sampler/sidecar.json`。開啟後即使沒有開著儀表板頁面，背景也會每 10 分鐘自動取樣一次配額並寫入歷史紀錄。

編輯 `~/.gemini/config/config.json`，加入以下片段後重啟 Antigravity App：

```json
{
  "sidecars": {
    "usage-dashboard/quota-sampler": {
      "enabled": true
    }
  }
}
```

也可以手動執行一次取樣測試：

```bash
node ~/.gemini/config/plugins/usage-dashboard/scripts/sample-quota.mjs
```

---

## 執行自動化測試

```bash
node ./usage-dashboard/test/run-tests.mjs
```

## 常見問題

- **找不到 `agy` 執行檔**：外掛會依序搜尋 `AGY_PATH`、`PATH`、`~/.local/bin/agy`、`~/.antigravity/bin/agy`、`/opt/homebrew/bin/agy`（Windows 則檢查 `%LOCALAPPDATA%\agy\bin\agy.exe`）。若安裝於其他路徑，可在系統環境變數設定 `AGY_PATH`。
- **更新外掛 HTML 後未生效**：`global` 與 `aux_pane` 頁面會在每次重新開啟時重新讀取 `ui/dashboard.html`。若修改了 `scripts/*.mjs`，請至 **外掛（Customizations）> 已安裝（Installed）> Usage Dashboard > MCP > ⋮ > Restart** 重啟伺服器。
- **使用自備 Gemini API Key 登入**：官方 `agy usage` 不支援 API Key 模式，請至 Google AI Studio 檢視用量；本外掛的「活動與模型統計」分頁仍可正常累計 Hook 呼叫紀錄。
