# DSH Samsung Safe Shutdown & Checkpoint

一個 DSH 技能，讓代理在 Samsung 手機上完成遠端工作後：

1. 以原子寫入保存可續作的任務檢查點（JSON + Markdown，含歷史與手機儲存鏡像）。
2. 從通知欄／快速設定的電源控制進入系統電源選單，經兩段確認後關機。
3. 重開機後讀取最後檢查點，核對檔案指紋並恢復工作。

本倉庫只包含方法和本地工具；不會自行在背景啟動、破解系統權限或代替使用者同意。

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

## 安全限制

- 僅在使用者要求關機，或已明確授權在遠端／無人值守任務完成後關機時執行。
- 檢查點未寫入或未驗證成功前，不得關機。
- 不得用本技能繞過系統設定、權限、支付、密碼或驗證碼的確認。
- 不會聲稱能從「背景自動關機」；要由正在操作的 DSH 會話按可見的系統 UI 流程關閉電源。
- 不保存密碼、驗證碼、金鑰或完整敏感文件內容。

## 開源

本專案以 **MIT License** 發佈，見 [`LICENSE`](LICENSE)。本地版本已包含完整源碼；若要公開到 GitHub，需要的只是目標帳號／倉庫與推送憑證。
