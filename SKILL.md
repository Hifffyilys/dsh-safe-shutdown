---
name: samsung-safe-shutdown
description: "在 Samsung 手機上完成遠端工作後，先建立可復原的原子檢查點，再透過通知欄／快速設定的電源控制安全關機；同時涵蓋斷電、應用退出或意外中斷後的恢復。"
whenToUse: "當使用者要求在任務完成後自動退出應用並關閉 Samsung 手機，或需要在關機、斷電、應用意外退出前保存並恢復工作狀態時使用。"
---

# Samsung 安全存檔與關機

這個技能把「先保存、再關機」變成可重複的流程。只學習或安裝技能時，不要真的關機；只有使用者明確要求現在關機，或已明確授權「遠端／無人值守任務完成後自動關機」時，才執行關機步驟。

本機驗證（2026-12-15，Samsung SM-S9260 / Android SDK 37）：從系統電源選單的 `Power off` 連按兩次可以關閉手機；重開後 DSH 引擎重新啟動，`/proc/uptime` 重置。這也代表一旦真正關機，本輪操作會立刻中斷。

## 先決條件

- 工作必須真的完成，且沒有等待使用者確認的步驟、未完成的寫入或必須保持連線的背景工作。不確定就不要關機，留下電源並回報。
- 關機前必須先寫入檢查點並看到成功輸出；檢查點失敗就不關機。
- 使用 `mcp__phone__*` 讀取每一屏並依實際畫面操作。不要依賴固定座標或模仿記憶中的按鈕位置。
- 不需要逐個退出其他 App：系統關機會結束所有 App。**不要先退出 DSH Go**，否則會失去繼續操作電源選單的能力。
- 不要碰銀行／支付 App、系統設定頁、密碼或驗證碼欄位。

## 檔案與工具

技能目錄：`$DSH_HOME/skills/samsung-safe-shutdown/`（預設 `$DSH_HOME` 是 `~/.dsh`）。

檢查點工具：

```sh
python3 "$DSH_HOME/skills/samsung-safe-shutdown/scripts/checkpoint.py"
```

主要檢查點（跨關機保留）：

- `$DSH_HOME/checkpoints/<slug>/latest.json`
- `$DSH_HOME/checkpoints/<slug>/latest.md`
- `$DSH_HOME/checkpoints/<slug>/history/`

手機儲存鏡像：

- `/sdcard/Download/DSH-Go/checkpoints/<slug>/latest.json`
- `/sdcard/Download/DSH-Go/checkpoints/<slug>/latest.md`

開源源碼副本在工作區 `/root/workspace/dsh-safe-shutdown/`。

## 安全守護插件（`local-self-preserve`）

此手機已安裝 DSH Go 原生插件 `local-self-preserve`（原始碼在開源倉庫的 `plugin/`）。它提供：

- 輸入框上方的 **安全守護** 狀態條（例：`守護中 · 05:24`），點開是「安全守護」面板。
- 面板裡的「立即存檔」與「10分鐘後關機」。
- 輸入框上方的 **安全存檔** 與 **完成後關機** 動作。後者只會把收尾指令放進輸入框，仍需你確認送出。
- 背景守護：預設每 120 秒把 `$DSH_HOME` 的 `sessions`、`checkpoints`、`storages`、`dsh-memento`、`skills` 以原子方式快照到 `$DSH_HOME/self-preserve/snapshots/`；遇到網路位址改變或消失、引擎退出／訊號中斷、外掛卸載時也會嘗試即時快照。可用 `$DSH_HOME/self-preserve/config.json` 調整間隔、保留數與 `extraPaths`。
- 背景快照是原始狀態保底；**任務交付前仍要用上面的 `checkpoint.py` 寫一份語義檢查點**（summary、todo、resume）。

### 主人命令與定時

在對話可直接說「完成目前工作後存檔並關機」。也註冊了以下斜線命令（任何連上此 Host 的 DSH 客戶端都可用，包含遠端）：

- `/safe-save`：立即建立一次守護快照。
- `/safe-exit 10m`：延遲後由 agent 完成收尾、寫檢查點，然後按 Home 最小化 DSH Go，不關機。
- `/safe-shutdown 10m`：延遲後由 agent 完成收尾、寫檢查點、最小化，再從 Samsung 通知欄電源選單關機。
- `/safe-shutdown daily 23:30`：每天該時間觸發一次關機流程（使用 DSH 的持久排程）。
- `/safe-status`：查看守護與已排程的安全收尾。

延遲可用 `30s`、`10m`、`1h`、`600`（秒）等格式。命令成功只代表排程已建立；真正執行前仍會先建立並驗證檢查點。若 DSH Go 引擎沒有在運行，或 Android 停止背景服務，排程不會觸發；若畫面被鎖住而無法操作電源選單，agent 應留下電源並回報。

真正設備休眠／鎖屏目前不在既有手機工具的能力範圍內；「收起」是將 DSH Go 最小化到背景，不是關閉螢幕或關機。

## 一、保存可恢復的檢查點

在下列時機執行：

1. 每個重大里程碑完成後。
2. 開始長耗時、會改檔或中斷風險高的操作前。
3. 使用者要求關機或退出 App 前。
4. 覺得進度可能因網路、模型或電源中斷而遺失時。

寫入命令（可按需要重複 `--done`、`--todo`、`--file`）：

```sh
python3 "$DSH_HOME/skills/samsung-safe-shutdown/scripts/checkpoint.py" \
  --slug "task-slug" \
  --title "任務名稱" \
  --status in_progress \
  --summary "目前完成了什麼、還差什麼、現在卡在哪裡。" \
  --done "已完成的步驟" \
  --todo "下一步" \
  --file "/root/workspace/important-file.txt" \
  --resume "恢復時先做的下一個命令或讀哪個檔案"
```

`--status` 用 `in_progress`、`done` 或 `blocked`。任務完成且已驗證時用 `done`。關機前最後一次寫入用 `done`（已完成）或 `blocked`（需要人接手但保存目前狀態）並在 `--resume` 寫清楚恢復方法。

成功輸出的 JSON 必須包含 `"ok": true` 與 `"verified": true`。若 `"mirror_ok": false`，主要檢查點仍成功，但要記下鏡像失敗原因；若腳本以非零退出或 primary 檢查點失敗，就停止關機流程。

檢查最新內容：

```sh
python3 "$DSH_HOME/skills/samsung-safe-shutdown/scripts/checkpoint.py" --slug "task-slug" --read
```

必須遵守：

- 不要把密碼、驗證碼、API key、私鑰或完整敏感資料寫進檢查點；只寫恢復所需的狀態、路徑、摘要與檔案指紋。
- 不要用 `>` 或編輯器直接覆寫 `latest.json`／`latest.md`；一律走腳本。腳本以「同目錄暫存檔 → fsync → rename → 驗證回讀」原子替換，電源中斷最多留下舊版本，不會留下半個新檔。
- 檢查點不是完整備份。真正的交付檔案仍要儲存到工作區或使用者指定的位置；檢查點記錄路徑與 sha256，方便確認檔案是否被改動。
- DSH 的會話日誌會自動保存在 `$DSH_HOME/sessions`，但它不是任務狀態的替代品；恢復時先讀檢查點，再視需要查 `session_search` 或會話日誌。

### 意外中斷後的恢復

1. 先讀最新檢查點，不要憑記憶重做。
2. 確認 `saved_at`、`status`、`summary`、`resume`、`todo` 是否與目前工作區一致。
3. 用 `read` 或 `git status` 核對 `files` 裡的路徑；若有 sha256，先比對再依賴那份內容。
4. 如果中斷時正在執行修改，先確認該操作是否已完成或失敗；**結果不明就不要自動重試**。
5. 狀態一致就從 `todo`／`resume` 繼續；不一致就回報差異，並更新檢查點。

## 二、在 Samsung 上關機

只在第一節的檢查點已成功寫入並回讀後，才做以下步驟。

1. 確認目前畫面是正常解鎖狀態；鍵盤或系統對話框若擋住畫面，先關閉。
2. 打開通知欄：

   ```json
   mcp__phone__key {"key":"notifications"}
   ```

3. 用 `mcp__phone__screen` 讀屏並找「Power」／「電源」控制；Samsung 的通知欄／快速設定有電源鍵。必要時在通知欄的空白處向下滑動展開快速設定。**不要點 DSH 自己的通知卡片**；若滑動被「這是 DSH 自己的通知或回覆框」擋下，換從通知欄空白區域滑，或重新打開通知欄再讀屏，不要盲點。
4. 點按 Power 電源鍵，直到看到系統頁面標題 `Power off menu`（文字可能因語系而不同）。此頁應有 `Power off`、`Restart` 等選項。
5. 點按 `Power off`。系統會顯示類似 `Tap again to turn off your phone` 的第二段確認；再次點按 `Power off`。
6. 第二次確認後手機會開始關機。畫面變得無法讀取、App 中斷都是預期結果；**不要再發出任何工具呼叫，也不要重試**。

### 找不到電源控制時

停止並回報，不要為了完成關機而打開系統設定、改權限、安裝 App 或猜測電源鍵位。`mcp__phone__android_shell` 在這台裝置上是選用功能，且需要使用者另行開啟；沒有開啟就不要嘗試用它繞路。

## 三、開機後

手機重新開機後：

1. 先讀最後一個檢查點，核對時間與檔案指紋。
2. 查看 DSH 是否已自動恢復上一段會話；若沒有，查 `$DSH_HOME/sessions` 或使用 `session_search`。
3. 從 `resume`／`todo` 續作；完成後再次寫入 `status: done` 的檢查點。

## 何時算完成

- 只是學習／安裝技能：技能檔與檢查點工具已安裝，並成功寫入一個測試檢查點；不執行關機。
- 真正關機：檢查點成功且回讀一致，Samsung 電源選單已按兩次 `Power off` 並開始關機。開機後能從檢查點恢復，才算完整閉環。
