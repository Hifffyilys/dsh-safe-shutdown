# DSH Safe Shutdown & Self-Preserve

> A skill and DSH Go native plugin for safe, resumable shutdown on Samsung Android phones.
> Atomic task checkpoints, background engine-state snapshots, native controls, and owner-authorized scheduled/remote power-off.

`dsh-safe-shutdown` 讓 DeepSeek Harness（DSH）在 Samsung 手機上完成遠端或無人值守工作後，先保存可續作的狀態，再安全關機；它也包含一個在 DSH Go 引擎內運行的原生插件 `local-self-preserve`，會自動保護 DSH 的狀態資料。

**Repository:** <https://github.com/Hifffyilys/dsh-safe-shutdown>

本專案以 **MIT License** 開源，見 [`LICENSE`](LICENSE)。

## 這個專案包含什麼

| 元件 | 位置 | 功能 |
| --- | --- | --- |
| DSH 技能 | [`SKILL.md`](SKILL.md) | 教代理建立可續作的檢查點、操作 Samsung 電源選單、重啟後恢復 |
| 檢查點工具 | [`scripts/checkpoint.py`](scripts/checkpoint.py) | 原子寫入任務狀態、歷史、SHA-256 檔案指紋與手機儲存鏡像 |
| DSH Go 原生插件 | [`plugin/`](plugin/) | 背景守護、原生狀態條、面板、斜線命令與定時收尾 |
| 一鍵安裝 | [`install.sh`](install.sh) | 安裝技能並把插件連結進 DSH 的 web profile |
| 測試 | [`plugin/test/smoke.test.mjs`](plugin/test/smoke.test.mjs) | 快照原子性、指紋、保留策略與命令排程的 smoke test |

## 需求

- Android 手機上的 **DSH Go** App，已開啟手機操控且可操作通知欄／電源選單。
- DSH 引擎有 `schedule` 與 `commands` 服務（用於定時收尾與斜線命令）。
- 已在 Samsung Galaxy SM-S9260（Android 17 / SDK 37）、DSH 0.3.0-rc.1、DSH Go 1.9.2+ 上驗證。

「最小化／收起」只表示用 Home 鍵把 DSH Go 放到背景；目前沒有真正設備鎖屏／休眠的手機工具。關機流程需要在引擎運行、且通知欄／電源選單可操作時完成。

## 安裝

```sh
git clone https://github.com/Hifffyilys/dsh-safe-shutdown.git
cd dsh-safe-shutdown
```

### 技能

```sh
cp -R dsh-safe-shutdown "$DSH_HOME/skills/samsung-safe-shutdown"
```

DSH 會掃描 `$DSH_HOME/skills/` 並把它加入技能目錄。

### 技能＋原生插件

```sh
sh install.sh
```

`install.sh` 會安裝技能，把插件複製到 `$DSH_HOME/dsh-go/plugins/local-self-preserve/`，再用 `dsh plugin --profile web add` 連結。需要已安裝 `dsh` 指令；可用 `DSH_PLUGIN_PROFILE` 指定其他 profile，或以 `INSTALL_PLUGIN=0 sh install.sh` 只裝技能。

若 npm 鏡像不可用，手動安裝插件時可指定官方 registry：

```sh
P="$DSH_HOME/dsh-go/plugins/local-self-preserve"
mkdir -p "$(dirname "$P")"
cp -R plugin "$P"
dsh plugin --profile web add "$P" --registry=https://registry.npmjs.org
```

這是 **DSH Go 引擎內的原生插件**，不是 Harness 網頁版的 Cordis 插件。`lib/` 更新後需在 App 的「引擎」頁重啟引擎才會載入新版本。

## 背景守護（`local-self-preserve`）

- 引擎載入後開始守護，預設每 120 秒寫一次快照。
- 網路介面位址改變或消失、引擎收到 SIGTERM/SIGINT/SIGHUP、process exit、插件卸載時，會嘗試再寫一次快照。
- 快照位於 `$DSH_HOME/self-preserve/snapshots/snap-.../`，包含 `manifest.json`、`files/` 與每個檔案的 SHA-256。寫入流程為暫存目錄 → `fsync` → `rename`；中斷時只會留下完整舊快照，不會留下半個新快照。
- 預設保護 `$DSH_HOME` 的 `sessions`、`checkpoints`、`storages`、`dsh-memento` 與 `skills`；不自動複製整個工作區。需要時可在 `$DSH_HOME/self-preserve/config.json` 的 `extraPaths` 加入工作資料夾，或在 `include` 調整清單。
- 背景快照是原始狀態保底；交付前仍應用 `checkpoint.py` 寫摘要、todo 與 resume。

設定檔：`$DSH_HOME/self-preserve/config.json`。可用欄位包括 `intervalSeconds`、`keepSnapshots`、`maxFileBytes`、`maxTotalBytes`、`include`、`extraPaths`、`mirrorToSdcard`。`mirrorToSdcard` 預設關閉；快照可能含敏感會話內容，請自行決定是否鏡像到手機儲存。

## 主人命令與定時收尾

可任選一種：

- 直接對助手說：「完成目前工作後，先存檔、最小化 DSH，再關機。」
- 按輸入框上方的「完成後關機」，把收尾指令插入輸入框，確認後送出。
- 使用斜線命令（在支援自訂斜線命令的 DSH 客戶端可用，包含本機 DSH Go、DSH Web 與遠端連線）：
  - `/safe-save`：立即建立一次守護快照。
  - `/safe-exit 10m`：10 分鐘後由代理完成收尾、寫檢查點、按 Home 最小化，不關機。
  - `/safe-shutdown 10m`：10 分鐘後由代理完成收尾、寫檢查點、最小化，再用 Samsung 通知欄的電源控制關機。
  - `/safe-shutdown daily 23:30`：每天該時間觸發一次收尾（以 Host 的本地時區為準）。
  - `/safe-status`：查看守護狀態與已排程的安全收尾。
- 也可用 DSH 內建排程工具設定其他週期。時間到時，DSH 會把提示送給代理；代理依 [`SKILL.md`](SKILL.md) 先確認檢查點，再操作可見的系統電源選單。

延遲格式：`30s`、`10m`、`1h`、`600`（秒）；最短 5 秒，最長 30 天。命令回報成功只代表排程已建立，真正收尾前仍會檢查資料。

## 介面

安裝後 DSH Go 會出現：

- 輸入框上方的「安全守護」狀態條（例：`守護中 · 05:24`），點開是原生面板。
- 「安全守護」面板：最後存檔、保留份數、快照位置、「立即存檔」與「10分鐘後關機」。
- 輸入框上方的「安全存檔」「完成後關機」動作。

## 關機、最小化與限制

- 「最小化／收起」是請代理用 `mcp__phone__key` 按 Home，把 DSH Go 放到背景；不是關閉螢幕或讓 Android 休眠。
- 「關機」是排程喚起代理後，依技能從 Samsung 通知欄／快速設定的電源控制進入電源選單，連按兩次 `Power off`；系統關機會結束所有 App。
- 若 DSH Go 引擎未執行、Android 停止背景服務、畫面或通知欄被鎖住，或引擎被強制停止，排程不會觸發或關機不會完成。背景快照仍可能因程序突然被殺而只到上一個完整快照；插件無法保證對抗 SIGKILL 或硬斷電，只能靠原子寫入與頻繁快照降低損失。
- 插件不會先退出 DSH 再關機，因為那會失去操作電源選單的能力。
- 僅在使用者要求關機，或已明確授權在遠端／無人值守任務完成後關機時執行。檢查點未寫入或未驗證成功前，不得關機。

## 使用檢查點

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

檢查點主要位置：`$DSH_HOME/checkpoints/<slug>/`；手機儲存鏡像：`/sdcard/Download/DSH-Go/checkpoints/<slug>/`。

## 從守護快照恢復

1. 先在 App 的引擎頁停止引擎，避免覆蓋正在使用的檔案。
2. 選擇最新的 `$DSH_HOME/self-preserve/snapshots/snap-.../`，讀取 `manifest.json`；用 `files` 陣列中的 SHA-256 驗證檔案。
3. 把 `files/` 內的對應路徑複製回 `$DSH_HOME`（保留原 `config.json` 與正在使用的設定；不要直接還原整個 `profiles` 目錄）。
4. 重新啟動引擎後讀取 `$DSH_HOME/checkpoints/<slug>/latest.json` 與上次會話繼續；若快照只到某一刻，依 `resume`／`todo` 核對缺少的步驟，不重做結果不明的手機或系統操作。

## 已驗證

- Samsung Galaxy（SM-S9260, Android 17 / SDK 37）的系統電源選單可被 `mcp__phone__*` 操作。
- 在 `Power off menu` 中對 `Power off` 連續點兩次，手機確實關機。
- 關機後 `/proc/uptime` 重置，DSH 引擎重新啟動；對話可從 DSH 會話紀錄接續。
- 此方法不依賴物理電源鍵；對應的電源控制位於 Samsung 的通知欄／快速設定。
- DSH Go 原生插件檢查器可載入 `local-self-preserve`；背景守護已在本機實際寫入並通過回讀／SHA-256 驗證。
- 單元測試涵蓋暫存快照寫入、檔案指紋、原子歷史保留、`/safe-save` 與 `/safe-shutdown 10m` 的排程建立和目標會話。

## 測試

```sh
node --test plugin/test/smoke.test.mjs
```

若本機有 `dsh-go-plugin` 技能，也可跑原生插件檢查器：

```sh
node "$DSH_HOME/skills/dsh-go-plugin/kit/bin/check.mjs" plugin --load
```

## 設計原則

- **先保存，再離開。** 檢查點與背景快照以原子寫入保存可續作狀態。
- **不脫離使用者控制。** 本專案保存狀態與執行已授權的關機流程，不嘗試繞過權限、驗證、密碼或手機系統設定。
- **只操作可見的系統流程。** 關機透過 Samsung 通知欄／電源選單完成，不使用隱藏權限或 root。
- **預設本機、明確 opt-in。** 背景快照只寫入 DSH 目錄；手機儲存鏡像預設關閉。

## 授權

[MIT](LICENSE) © 2026 contributors.

English summary: This repository provides a DSH skill and a DSH Go native plugin for Samsung Android devices. It writes atomic task checkpoints, continuously snapshots DSH engine state, and lets the owner trigger a scheduled or remote safe power-off that verifies state before shutting down. The plugin runs inside the DSH engine and uses the visible Samsung power UI; it does not bypass Android permissions or claim to survive hard power loss.
