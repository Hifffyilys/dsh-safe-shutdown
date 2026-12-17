// Multi-Platform Power & Energy Manager (power telemetry, visible minimize, graceful exit, auto-shutdown).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { detectPlatform, runQuiet } from './platform.js'

/**
 * Observe real-time multi-platform power & energy state:
 * - Power source: 'ac' | 'battery' | 'ups' | 'unknown'
 * - Battery level (0-100) & charging status ('charging' | 'discharging' | 'full' | 'not-charging' | 'unknown')
 * - Low-power / battery-saver mode & thermal throttling hint
 */
export function observePowerState(platformInfo = detectPlatform()) {
  const observedAt = new Date().toISOString()

  if (platformInfo.kind === 'android') {
    const dump = runQuiet('dumpsys', ['battery'])
    if (dump) {
      const ac = /AC powered:\s*true/i.test(dump)
      const usb = /USB powered:\s*true/i.test(dump)
      const wireless = /Wireless powered:\s*true/i.test(dump)
      const levelMatch = /level:\s*(\d+)/i.exec(dump)
      const statusMatch = /status:\s*(\d+)/i.exec(dump)
      const tempMatch = /temperature:\s*(\d+)/i.exec(dump)
      const level = levelMatch ? Number(levelMatch[1]) : null
      // Android BatteryManager status: 2=CHARGING, 3=DISCHARGING, 4=NOT_CHARGING, 5=FULL
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0
      const chargingMap = { 2: 'charging', 3: 'discharging', 4: 'not-charging', 5: 'full' }
      const chargingState = chargingMap[statusCode] || 'unknown'
      const onExternalPower = ac || usb || wireless
      const powerSource = onExternalPower ? 'ac' : 'battery'
      const tempC = tempMatch ? Number(tempMatch[1]) / 10 : null
      const lowPowerMode = runQuiet('settings', ['get', 'global', 'low_power']) === '1'

      return {
        platform: platformInfo.os,
        isSamsung: platformInfo.isSamsung,
        powerSource,
        onExternalPower,
        batteryPercent: level,
        chargingState,
        temperatureC: tempC,
        lowPowerMode,
        criticalBattery: level !== null && !onExternalPower && level <= 15,
        observedAt,
      }
    }
    return {
      platform: 'android',
      isSamsung: platformInfo.isSamsung,
      powerSource: 'unknown',
      onExternalPower: null,
      batteryPercent: null,
      chargingState: 'unknown',
      temperatureC: null,
      lowPowerMode: false,
      criticalBattery: false,
      observedAt,
    }
  }

  if (platformInfo.os === 'windows') {
    const raw = runQuiet('powershell', [
      '-NoProfile',
      '-Command',
      'Get-CimInstance Win32_Battery | Select-Object EstimatedChargeRemaining,BatteryStatus | ConvertTo-Json -Compress',
    ], 2500)
    if (raw) {
      try {
        const parsed = JSON.parse(raw)
        const bat = Array.isArray(parsed) ? parsed[0] : parsed
        if (bat && typeof bat.EstimatedChargeRemaining === 'number') {
          // BatteryStatus: 1=Discharging, 2=AC/Charging
          const onAc = bat.BatteryStatus === 2 || bat.BatteryStatus === 6 || bat.BatteryStatus === 7
          return {
            platform: 'windows',
            isSamsung: false,
            powerSource: onAc ? 'ac' : 'battery',
            onExternalPower: onAc,
            batteryPercent: bat.EstimatedChargeRemaining,
            chargingState: onAc ? 'charging' : 'discharging',
            temperatureC: null,
            lowPowerMode: false,
            criticalBattery: !onAc && bat.EstimatedChargeRemaining <= 15,
            observedAt,
          }
        }
      } catch {}
    }
    // Desktop PC without battery -> always AC powered
    return {
      platform: 'windows',
      isSamsung: false,
      powerSource: 'ac',
      onExternalPower: true,
      batteryPercent: null,
      chargingState: 'not-applicable',
      temperatureC: null,
      lowPowerMode: false,
      criticalBattery: false,
      observedAt,
    }
  }

  if (platformInfo.os === 'macos') {
    const battOut = runQuiet('pmset', ['-g', 'batt'])
    if (battOut) {
      const onAc = /AC Power/i.test(battOut)
      const pctMatch = /(\d+)%/.exec(battOut)
      const level = pctMatch ? Number(pctMatch[1]) : null
      const charging = /;\s*charging;/i.test(battOut) ? 'charging' : /;\s*charged;/i.test(battOut) ? 'full' : level !== null ? 'discharging' : 'not-applicable'
      return {
        platform: 'macos',
        isSamsung: false,
        powerSource: onAc ? 'ac' : 'battery',
        onExternalPower: onAc,
        batteryPercent: level,
        chargingState: charging,
        temperatureC: null,
        lowPowerMode: /lowpowermode\s+1/i.test(runQuiet('pmset', ['-g'])),
        criticalBattery: level !== null && !onAc && level <= 15,
        observedAt,
      }
    }
  }

  // Linux / WSL: inspect /sys/class/power_supply
  const psRoot = '/sys/class/power_supply'
  if (fs.existsSync(psRoot)) {
    try {
      const entries = fs.readdirSync(psRoot)
      let batteryPercent = null
      let chargingState = 'not-applicable'
      let onAc = null

      for (const name of entries) {
        const base = path.join(psRoot, name)
        const typeFile = path.join(base, 'type')
        const type = fs.existsSync(typeFile) ? fs.readFileSync(typeFile, 'utf8').trim() : ''
        if (type === 'Mains') {
          const onlineFile = path.join(base, 'online')
          if (fs.existsSync(onlineFile)) {
            onAc = fs.readFileSync(onlineFile, 'utf8').trim() === '1'
          }
        } else if (type === 'Battery') {
          const capFile = path.join(base, 'capacity')
          const statFile = path.join(base, 'status')
          if (fs.existsSync(capFile)) batteryPercent = Number(fs.readFileSync(capFile, 'utf8').trim())
          if (fs.existsSync(statFile)) chargingState = fs.readFileSync(statFile, 'utf8').trim().toLowerCase()
        }
      }

      const powerSource = onAc === true ? 'ac' : batteryPercent !== null ? 'battery' : 'ac'
      return {
        platform: platformInfo.os,
        isSamsung: false,
        powerSource,
        onExternalPower: onAc ?? (batteryPercent === null),
        batteryPercent,
        chargingState,
        temperatureC: null,
        lowPowerMode: false,
        criticalBattery: batteryPercent !== null && onAc === false && batteryPercent <= 15,
        observedAt,
      }
    } catch {}
  }

  return {
    platform: platformInfo.os,
    isSamsung: false,
    powerSource: 'ac',
    onExternalPower: true,
    batteryPercent: null,
    chargingState: 'not-applicable',
    temperatureC: null,
    lowPowerMode: false,
    criticalBattery: false,
    observedAt,
  }
}

/**
 * Build an explicit, user-authorized plan for visible minimization, task finalization,
 * graceful exit, and optional system power actions. Never conceal processes or resist user termination.
 */
export function buildPowerActionPlan(action, platformInfo = detectPlatform()) {
  if (platformInfo.kind === 'android') {
    const actionLabel = action === 'restart' ? 'Restart / 重新啟動' : 'Power off / 關機'
    return {
      mode: 'ui-automation',
      action,
      keepAliveHint: '不修改系統電池策略、不建立隱藏常駐；任務收尾期間由宿主正常管理 App 生命週期。',
      minimizeStep: '如使用者已授權 UI 操作，按 Home 將可見 App 切到背景；這不是隱藏程序，也不阻止使用者停止 App。',
      shutdownStep: platformInfo.isSamsung
        ? `展開 ${platformInfo.oneUiLabel} 通知欄/快速設定（或 DeX 電源選單），點按電源圖示並對「${actionLabel}」連續點按兩次確認自動關機。`
        : `打開 Android 系統電源選單並二次確認「${actionLabel}」。`,
    }
  }

  if (platformInfo.os === 'windows') {
    const cmd = action === 'restart'
      ? { bin: 'shutdown', args: ['/r', '/t', '30', '/c', 'DSH Safe Shutdown: Restarting'] }
      : action === 'sleep'
        ? { bin: 'rundll32.exe', args: ['powrprof.dll,SetSuspendState', '0,1,0'] }
        : { bin: 'shutdown', args: ['/s', '/t', '30', '/c', 'DSH Safe Shutdown: Powering off'] }
    return {
      mode: 'exec',
      action,
      keepAliveHint: '不安裝隱藏常駐或抵抗 Task End 的程序；僅在已授權的關機倒數期間交由作業系統處理。',
      minimizeStep: '將目前可見視窗最小化至工作列；不隱藏程序、不修改啟動項。',
      cmd,
    }
  }

  if (platformInfo.os === 'macos') {
    const cmd = action === 'restart'
      ? { bin: 'osascript', args: ['-e', 'tell app "System Events" to restart'] }
      : action === 'sleep'
        ? { bin: 'pmset', args: ['sleepnow'] }
        : { bin: 'osascript', args: ['-e', 'tell app "System Events" to shut down'] }
    return {
      mode: 'exec',
      action,
      keepAliveHint: '不建立隱藏常駐；系統電源操作僅在使用者已啟用的授權政策下執行。',
      minimizeStep: '將前端視窗最小化；不將 App 設為隱藏或不可見的常駐程序。',
      cmd,
    }
  }

  if (platformInfo.os === 'wsl') {
    const cmd = action === 'restart'
      ? { bin: 'shutdown.exe', args: ['/r', '/t', '30'] }
      : { bin: 'shutdown.exe', args: ['/s', '/t', '30'] }
    return {
      mode: 'exec',
      action,
      keepAliveHint: 'WSL 不會建立隱藏常駐；宿主機電源操作必須經明確授權。',
      minimizeStep: '可最小化可見終端視窗；不隱藏或保護程序免受使用者結束。',
      cmd,
    }
  }

  const cmd = action === 'restart'
    ? { bin: 'systemctl', args: ['reboot'] }
    : action === 'sleep'
      ? { bin: 'systemctl', args: ['suspend'] }
      : { bin: 'systemctl', args: ['poweroff'] }
  return {
    mode: 'exec',
    action,
    keepAliveHint: '不使用 systemd-inhibit 或 detached 常駐來規避使用者終止；電源操作須符合明確授權。',
    minimizeStep: '若處於桌面環境，可將可見視窗最小化；不隱藏程序。',
    cmd,
  }
}

export function createPowerManager(options = {}) {
  const platformInfo = options.platform ?? detectPlatform()
  const logger = options.logger ?? null
  const onLowBattery = typeof options.onLowBattery === 'function' ? options.onLowBattery : null
  const onPowerSourceChange = typeof options.onPowerSourceChange === 'function' ? options.onPowerSourceChange : null

  let timer = null
  let lastState = null
  let lowBatteryAlerted = false

  const poll = () => {
    const current = observePowerState(platformInfo)
    if (lastState && lastState.powerSource !== current.powerSource && current.powerSource !== 'unknown') {
      logger?.info?.(`[power-manager] power source changed: ${lastState.powerSource} -> ${current.powerSource}`)
      try { onPowerSourceChange?.(current, lastState) } catch {}
    }
    if (current.criticalBattery && !lowBatteryAlerted) {
      lowBatteryAlerted = true
      logger?.warn?.(`[power-manager] critical battery (${current.batteryPercent}%) on ${platformInfo.os}`)
      try { onLowBattery?.(current) } catch {}
    } else if (!current.criticalBattery) {
      lowBatteryAlerted = false
    }
    lastState = current
    return current
  }

  const start = (intervalMs = 30_000) => {
    if (timer !== null) return
    poll()
    timer = setInterval(poll, intervalMs)
    timer.unref?.()
  }

  const stop = () => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  return {
    start,
    stop,
    poll,
    status: () => lastState ?? poll(),
    plan: (action) => buildPowerActionPlan(action, platformInfo),
  }
}
