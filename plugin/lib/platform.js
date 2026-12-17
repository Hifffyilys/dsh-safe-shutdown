// Cross-platform OS, Samsung One UI, and Desktop environment detector & pre-flight checker.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function runQuiet(cmd, args, timeoutMs = 1500) {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return ''
  }
}

export function detectAgentHost() {
  if (process.env.DSH_SESSION_ID || process.env.DSH_HOME) return 'dsh'
  if (process.env.CODEX_SANDBOX || process.env.OPENAI_CODEX || process.env.CODEX_HOME) return 'codex'
  if (process.env.CLAUDE_CODE || process.env.CLAUDE_CONFIG_DIR || process.env.ANTHROPIC_CLAUDE_CODE) return 'claude-code'
  if (process.env.ANTIGRAVITY_SESSION || process.env.ANTIGRAVITY_HOME || process.env.IDX_CHANNEL) return 'antigravity'
  return 'standalone'
}

export function detectPlatform() {
  const platform = os.platform()
  const arch = os.arch()
  const release = os.release()
  const agentHost = detectAgentHost()

  const isTermuxOrAndroid =
    platform === 'android' ||
    Boolean(process.env.ANDROID_ROOT || process.env.TERMUX_VERSION) ||
    fs.existsSync('/system/build.prop')

  if (isTermuxOrAndroid) {
    const manufacturer = runQuiet('getprop', ['ro.product.manufacturer']) || 'Android'
    const brand = runQuiet('getprop', ['ro.product.brand']) || manufacturer
    const model = runQuiet('getprop', ['ro.product.model']) || 'Unknown'
    const sdk = Number(runQuiet('getprop', ['ro.build.version.sdk'])) || 0
    const oneUiRaw = runQuiet('getprop', ['ro.build.version.oneui'])
    const oneUiVersion = oneUiRaw ? Number(oneUiRaw) : null
    const isSamsung = /samsung/i.test(manufacturer) || /samsung/i.test(brand) || oneUiVersion !== null

    let oneUiLabel = 'Android'
    if (isSamsung) {
      if (oneUiVersion && oneUiVersion >= 50000) oneUiLabel = `Samsung One UI ${(oneUiVersion / 10000).toFixed(1)}`
      else if (sdk >= 35) oneUiLabel = 'Samsung One UI 7+'
      else if (sdk === 34) oneUiLabel = 'Samsung One UI 6'
      else if (sdk === 33) oneUiLabel = 'Samsung One UI 5'
      else oneUiLabel = 'Samsung One UI'
    }

    const characteristics = runQuiet('getprop', ['ro.build.characteristics'])
    const isTablet = characteristics.includes('tablet')
    const isFoldable = /SM-F9|SM-F7/i.test(model)

    return {
      kind: 'android',
      os: 'android',
      arch,
      release,
      agentHost,
      isSamsung,
      manufacturer,
      model,
      sdk,
      oneUiVersion,
      oneUiLabel,
      formFactor: isFoldable ? 'foldable' : isTablet ? 'tablet' : 'phone',
      supportsSleep: false,
      supportsMinimize: true,
      defaultMirrorRoot: '/sdcard/Download/DSH-Go/self-preserve',
      powerStrategy: isSamsung ? 'samsung-quick-settings-or-dex' : 'android-power-menu',
    }
  }

  if (platform === 'win32') {
    return {
      kind: 'desktop',
      os: 'windows',
      arch,
      release,
      agentHost,
      isSamsung: false,
      manufacturer: 'PC',
      model: os.hostname(),
      oneUiLabel: null,
      formFactor: 'desktop',
      supportsSleep: true,
      supportsMinimize: true,
      defaultMirrorRoot: path.join(os.homedir(), 'Documents', 'DSH-Go', 'self-preserve'),
      powerStrategy: 'windows-shutdown-cli',
    }
  }

  if (platform === 'darwin') {
    return {
      kind: 'desktop',
      os: 'macos',
      arch,
      release,
      agentHost,
      isSamsung: false,
      manufacturer: 'Apple',
      model: os.hostname(),
      oneUiLabel: null,
      formFactor: 'desktop',
      supportsSleep: true,
      supportsMinimize: true,
      defaultMirrorRoot: path.join(os.homedir(), 'Documents', 'DSH-Go', 'self-preserve'),
      powerStrategy: 'macos-osascript-or-pmset',
    }
  }

  const isWsl = /microsoft|wsl/i.test(release) || Boolean(process.env.WSL_DISTRO_NAME)
  return {
    kind: 'desktop',
    os: isWsl ? 'wsl' : 'linux',
    arch,
    release,
    agentHost,
    isSamsung: false,
    manufacturer: 'Linux',
    model: os.hostname(),
    oneUiLabel: null,
    formFactor: 'desktop',
    supportsSleep: !isWsl,
    supportsMinimize: true,
    defaultMirrorRoot: path.join(os.homedir(), 'DSH-Go', 'self-preserve'),
    powerStrategy: isWsl ? 'wsl-windows-interop' : 'linux-systemctl-logind',
  }
}

export function runPreflightChecks(dshHomeDir, platformInfo = detectPlatform()) {
  const warnings = []
  const blockers = []

  if (platformInfo.os !== 'windows') {
    const whoOut = runQuiet('who', [])
    if (whoOut) {
      const lines = whoOut.split('\n').filter(Boolean)
      const sshSessions = lines.filter((l) => /\(\d+\.\d+\.\d+\.\d+\)|pts\//.test(l))
      if (sshSessions.length > 1) {
        warnings.push(`偵測到 ${sshSessions.length} 個活躍終端/SSH 會話，關機將中斷所有遠端連線。`)
      }
    }
  }

  if (platformInfo.os !== 'windows') {
    const psOut = runQuiet('ps', ['-eo', 'comm='])
    if (psOut) {
      const procs = psOut.split('\n').map((s) => s.trim())
      const busyTools = ['rsync', 'dd', 'tar', '7z', 'zip', 'scp', 'aria2c', 'curl', 'wget']
      const found = [...new Set(procs.filter((p) => busyTools.includes(p)))]
      if (found.length > 0) {
        warnings.push(`背景仍有正在執行的傳輸/壓縮進程：${found.join(', ')}`)
      }
    }
  } else {
    const taskOut = runQuiet('tasklist', ['/NH', '/FO', 'CSV'])
    if (taskOut) {
      const busyWin = ['robocopy.exe', '7z.exe', 'tar.exe', 'curl.exe']
      const found = busyWin.filter((t) => taskOut.toLowerCase().includes(t))
      if (found.length > 0) {
        warnings.push(`背景仍有正在執行的傳輸/壓縮進程：${found.join(', ')}`)
      }
    }
  }

  const ckptRoot = path.join(dshHomeDir, 'checkpoints')
  if (fs.existsSync(ckptRoot)) {
    try {
      for (const slug of fs.readdirSync(ckptRoot)) {
        const latest = path.join(ckptRoot, slug, 'latest.json')
        if (!fs.existsSync(latest)) continue
        const data = JSON.parse(fs.readFileSync(latest, 'utf8'))
        if (data.status === 'in_progress') {
          warnings.push(`檢查點 [${slug}] 狀態仍為 in_progress，建議先更新為 done 或 blocked。`)
        }
      }
    } catch {}
  }

  if (platformInfo.kind === 'android') {
    const wakefulness = runQuiet('dumpsys', ['power'])
    if (wakefulness && /mWakefulness=(Asleep|Dozing)/i.test(wakefulness)) {
      blockers.push('裝置螢幕目前處於休眠/鎖屏狀態，無法透過 UI 自動化點擊電源選單。')
    }
  }

  return {
    ok: blockers.length === 0,
    platform: platformInfo,
    blockers,
    warnings,
    checkedAt: new Date().toISOString(),
  }
}
