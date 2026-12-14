# DSH Samsung Safe Shutdown & Checkpoint

一個 DSH 技能，讓代理在 Samsung 手機上完成遠端工作後：

1. 以原子寫入保存可續作的任務檢查點（JSON + Markdown，含歷史與手機儲存鏡像）。
2. 從通知欄／快速設定的電源控制進入系統電源選單，經兩段確認後關機。
3. 重開機後讀取最後檢查點，核對檔案指紋並恢復工作。

本倉庫包含 DSH 技能、可執行的 DSH Go 原生插件 `local-self-preserve`，以及手機儲存鏡像。插件不破解系統權限、不繞過使用者同意，背景快照只寫入使用者有權存取的本機資料夾。

## 為什麼有檢查點

DSH 的會話日誌會保存對話，但長時間工具操作的「下一步要做什麼、做到哪裡」仍可能散落在上下文裡。`scripts/checkpoint.py` 用以下方式降低斷電／應用退出的損失：

- 相同目錄的暫存檔 → `fsync` → `os.replace` → 再次 `fsync` 目錄。
- 寫入後回讀比對內容；失敗不以新檔覆蓋舊 `latest`。
- 保留 `latest.json`、`latest.md` 與有數量上限的 `history/`。
- 另外鏡像到 `/sdcard/Download/DSH-Go/checkpoints/<slug>/`，方便從手機儲存取回。
- 用 SHA-256 指紋記錄重要檔案。

位置：

- 主要：`$DSH_HOME/checkpoints/<slug>/`
- 鏡像：`/sdcard/Download/DSH-Go/checkpoints/<slug>/`

## 安裝

此技能已放在本機 `$DSH_HOME/skills/samsung-safe-shutdown/`，DSH 會掃描 `$DSH_HOME/skills/` 並把它加入技能目錄。手動安裝到其他 DSH 主機：

```sh
cp -R dsh-safe-shutdown "$DSH_HOME/skills/samsung-safe-shutdown"
```

或從倉庫根目錄執行一鍵安裝（技能＋原生插件；需要 `dsh` 指令）：

```sh
sh install.sh
```

### 安裝插件

插件原始碼在本倉庫的 [`plugin/`](plugin/)。本機已把它複製到 `$DSH_HOME/dsh-go/plugins/local-self-preserve/` 並用 pnpm 連結進 `web` profile。其他 DSH Go 主機：

```sh
P="$DSH_HOME/dsh-go/plugins/local-self-preserve"
mkdir -p "$(dirname "$P")"
cp -R plugin "$P"
dsh plugin --profile web add "$P"
```

若套件鏡像檔不可用，可明確指定官方 registry：

```sh
dsh plugin --profile web add "$P" --registry=https://registry.npmjs.org
```

插件掛載在 DSH 引擎裡，**不是**會出現在 Harness 網頁版的 Cordis 插件。安裝後輸入框上方會出現「安全守護」狀態條與兩個動作：「安全存檔」「完成後關機」；「安全守護」面板會再顯示「10分鐘後關機」。`lib/` 更新後需在 App 的「引擎」頁重啟引擎才會載入新版本。

## 插件功能（`local-self-preserve`）

### 1. 背景自我保護

- 引擎啟動後自動開始守護；預設每 120 秒寫一次快照。
- 網路介面位址改變或消失、引擎收到 SIGTERM/SIGINT/SIGHUP、process exit、插件卸載時，都會再嘗試寫一次快照。
- 每個快照寫入 `$DSH_HOME/self-preserve/snapshots/snap-.../`，內含 `manifest.json`、`files/` 與每個檔案的 SHA-256。它使用暫存目錄 → `fsync` → `rename`；中斷時只會留下完整舊快照，不會留下半個新快照。
- 預設保護 `$DSH_HOME` 的 `sessions`、`checkpoints`、`storages`、`dsh-memento` 與 `skills`；不複製整個工作區。可在 `$DSH_HOME/self-preserve/config.json` 的 `extraPaths` 加入自己的工作資料夾，或在 `include` 調整清單。
- 設定檔路徑：`$DSH_HOME/self-preserve/config.json`，欄位包含 `intervalSeconds`、`keepSnapshots`、`maxFileBytes`、`maxTotalBytes`、`include`、`extraPaths`、`mirrorToSdcard`。背景快照是原始狀態保底；交付前仍需用上面的 `checkpoint.py` 寫摘要／todo／resume。

### 2. 主人命令與定時收尾

可任選一種：

- 直接對話：「完成目前工作後，先存檔、最小化 DSH，再關機。」
- 輸入框上方按「完成後關機」，把收尾指令插入輸入框，確認後送出。
- 斜線命令（在支援自訂斜線命令的 DSH 客戶端可用，包含本機 DSH Go、DSH Web 與遠端連線）：
  - `/safe-save`：立即存檔一次。
  - `/safe-exit 10m`：10 分鐘後由 agent 完成收尾、寫檢查點、按 Home 最小化，不關機。
  - `/safe-shutdown 10m`：10 分鐘後由 agent 完成收尾、寫檢查點、最小化，再用 Samsung 通知欄的電源控制關機。
  - `/safe-shutdown daily 23:30`：每天該時間觸發一次收尾（以 Host 的本地時區為準）。
  - `/safe-status`：查看守護狀態與已排程的安全收尾。
- 也可直接請助手用 DSH 內建排程工具設定其他週期。時間到時，DSH 會把提示送給一個 agent；該 agent 依 `samsung-safe-shutdown` 技能先確認檢查點，再操作手機的系統電源選單。

延遲格式：`30s`、`10m`、`1h`、`600`（秒）；最短 5 秒，最長 30 天。命令回報成功只代表排程已建立，真正收尾前仍會檢查資料。

### 3. 最小化、關機與限制

- 「最小化／收起」是請 agent 用 `mcp__phone__key` 按 Home，把 DSH Go 放到背景；**不是**真正關閉螢幕或讓 Android 休眠。設備鎖屏／休眠目前不在既有手機工具的能力內。
- 「關機」是排程喚起 agent 後，依 `samsung-safe-shutdown` 技能從 Samsung 通知欄／快速設定的電源控制進入電源選單，連按兩次 `Power off`。它會中斷本輪 DSH。
- 若 DSH Go 引擎未執行、Android 停止背景服務、畫面／通知欄被鎖住，或引擎被強制停止，排程不會觸發或關機不會完成；背景快照仍可能因程序突然被殺而只到上一個完整快照。這是行動作業系統的限制，插件無法保證對抗 SIGKILL 或硬斷電，只能靠原子寫入與頻繁快照把損失降到最低。
- 插件不會先退出 DSH 再關機（那會失去操作電源選單的能力）；系統關機會結束所有 App。
- 快照可能包含敏感會話內容，只存放在本機 DSH 目錄；`mirrorToSdcard` 預設關閉。不要在本機以外隨意分享快照。

## 用法

```sh
python3 "$DSH_HOME/skills/samsung-safe-shutdown/scripts/checkpoint.py" \
  --slug demo-task \
  --title "Demo task" \
  --status done \
  --summary "Demo task finished and verified." \
  --done "Wrote result.txt" \
  --file "/root/workspace/result.txt" \
  --resume "No further action."

python3 "$DSH_HOME/skills/samsung-safe-shutdown/scripts/checkpoint.py" \
  --slug demo-task --read
```

關機步驟與完整安全邊界見 [`SKILL.md`](SKILL.md)。

## 已驗證

- Samsung Galaxy（SM-S9260, Android 17 / SDK 37）上的系統電源選單可被 `mcp__phone__*` 操作。
- 在 `Power off menu` 中對 `Power off` 連續點兩次，手機確實關機。
- 關機後 `/proc/uptime` 重置，DSH 引擎重新啟動；本次對話在重啟後仍可從 DSH 的會話紀錄接續。
- 此方法不依賴物理電源鍵；對應的電源控制位於 Samsung 的通知欄／快速設定。
- DSH Go 原生插件檢查器可載入 `local-self-preserve`；背景守護已在本機實際寫入並通過回讀／SHA-256 驗證。
- 單元測試涵蓋：暫存快照寫入、檔案指紋、原子歷史保留、`/safe-save`、`/safe-shutdown 10m` 的排程建立與目標會話。

## 從守護快照恢復

1. 先在 App 的引擎頁停止引擎（避免覆蓋正在使用的檔案）。
2. 選擇最新的 `$DSH_HOME/self-preserve/snapshots/snap-.../`，讀取 `manifest.json`；比對 `files` 陣列中的 SHA-256。
3. 把 `files/` 內的對應路徑複製回 `$DSH_HOME`（保留原 `config.json` 與正在使用的設定；不要直接還原整個 `profiles` 目錄）。
4. 重新啟動引擎後讀取 `$DSH_HOME/checkpoints/<slug>/latest.json` 與上次會話繼續；若快照只到某一刻，依 `resume`／`todo` 核對缺少的步驟，不重做結果不明的手機或系統操作。

## 安全限制

- 僅在使用者要求關機，或已明確授權在遠端／無人值守任務完成後關機時執行。
- 檢查點未寫入或未驗證成功前，不得關機。
- 不得用本技能繞過系統設定、權限、支付、密碼或驗證碼的確認。
- 不會聲稱能擊敗硬斷電或 Android 強制停止；已用原子寫入、頻繁快照與訊號事件盡量保存狀態。真正關機要由排程喚起的 agent 按可見的系統 UI 流程完成。
- 不保存密碼、驗證碼、金鑰或完整敏感文件內容。

## 開源

本專案以 **MIT License** 發佈，見 [`LICENSE`](LICENSE)。本地版本已包含完整源碼；若要公開到 GitHub，需要的只是目標帳號／倉庫與推送憑證。
