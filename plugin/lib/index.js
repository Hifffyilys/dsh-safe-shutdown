import { appendAudit, createGuardian, dshHome, restoreSnapshot } from './guardian.js'
import { detectPlatform, runPreflightChecks } from './platform.js'

export const name = 'local-self-preserve'

const MIN_DELAY_SECONDS = 5
const MAX_DELAY_SECONDS = 30 * 24 * 60 * 60

function shortTime(iso) {
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return '--:--'
    return new Intl.DateTimeFormat('zh-TW', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d)
  } catch {
    return iso?.slice(11, 16) || '--:--'
  }
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function platformBadge(platformInfo) {
  if (platformInfo.kind === 'android') {
    return platformInfo.isSamsung ? platformInfo.oneUiLabel : 'Android'
  }
  const labels = { windows: 'Windows', macos: 'macOS', linux: 'Linux', wsl: 'WSL' }
  return labels[platformInfo.os] || 'Desktop'
}

function powerBadge(power) {
  if (!power) return ''
  const src = power.powerSource === 'ac' ? 'AC' : power.powerSource === 'battery' ? 'BAT' : ''
  const pct = typeof power.batteryPercent === 'number' ? ` ${power.batteryPercent}%` : ''
  return src || pct ? ` · ${src}${pct}` : ''
}

function stripText(status) {
  const badge = platformBadge(status.platform)
  const pwr = powerBadge(status.power)
  if (!status.enabled) return `守護已暫停 (${badge})`
  if (!status.lastSnapshot) return status.lastError ? `守護中 · 存檔錯誤` : `守護中 (${badge}${pwr})`
  return `守護中 · ${shortTime(status.lastSnapshot.createdAt)}${pwr}`
}

function buildPanelView(status) {
  const last = status.lastSnapshot
  const badge = platformBadge(status.platform)
  const pwr = status.power || {}
  const rec = status.recovery || {}
  const actions = [
    { label: '立即存檔', action: 'snapshot', icon: 'save', style: 'primary' },
    { label: '10分鐘後關機', action: 'schedule-shutdown-10', icon: 'power' },
  ]
  if (status.platform.supportsSleep) {
    actions.push({ label: '10分鐘後休眠', action: 'schedule-sleep-10', icon: 'moon' })
  }

  const powerDesc = pwr.batteryPercent !== null && pwr.batteryPercent !== undefined
    ? `${pwr.powerSource.toUpperCase()} · ${pwr.batteryPercent}% (${pwr.chargingState})`
    : `${(pwr.powerSource || 'ac').toUpperCase()} 外接供電`

  return {
    type: 'stack',
    title: `安全守護 · ${badge}`,
    children: [
      {
        type: 'metric',
        label: '最後存檔',
        value: last ? shortTime(last.createdAt) : '尚未',
        caption: last
          ? `${last.trigger} · ${formatBytes(last.bytes)} · ${last.files} 個檔案`
          : `每 ${status.intervalSeconds} 秒自動守護`,
      },
      {
        type: 'metric',
        label: '電源與能源狀態',
        value: powerDesc,
        caption: `Recovery 守護：${rec.authorized ? (rec.active ? '運行中' : '就緒') : `已停用 (${rec.authReason})`}`,
      },
      {
        type: 'metric',
        label: '保留快照 & 宿主',
        value: `${status.snapshotCount} / ${status.keepSnapshots} (${status.platform.agentHost})`,
        caption: status.mirrorToExternal ? '已開啟外部儲存鏡像' : '只保存在 DSH 目錄',
      },
      {
        type: 'text',
        text: status.lastError
          ? `上次錯誤：${status.lastError}`
          : `位置：${status.snapshotRoot}`,
      },
      {
        type: 'actions',
        items: actions,
      },
      {
        type: 'callout',
        tone: 'info',
        text: '支援 /safe-power、/safe-check、/safe-recover、/safe-shutdown 10m、/safe-restart 10m、/safe-exit 10m 與 /safe-cancel。',
      },
    ],
  }
}

function parseDelay(rawInput, fallbackSeconds) {
  let text = String(rawInput ?? '').trim().toLowerCase()
  if (text === '') return fallbackSeconds
  text = text.replace(/^after\s+/, '').replace(/^in\s+/, '')
  text = text
    .replace(/秒/g, 's')
    .replace(/分鐘/g, 'm')
    .replace(/小時/g, 'h')
    .replace(/天/g, 'd')
    .replace(/分/g, 'm')
    .replace(/時/g, 'h')
  let seconds
  if (/^\d+$/.test(text)) {
    seconds = Number(text)
  } else {
    const match = /^(\d+)\s*([smhd])$/.exec(text)
    if (!match) return null
    const unit = { s: 1, m: 60, h: 3600, d: 86400 }[match[2]]
    seconds = Number(match[1]) * unit
  }
  if (!Number.isFinite(seconds)) return null
  return Math.min(MAX_DELAY_SECONDS, Math.max(MIN_DELAY_SECONDS, Math.round(seconds)))
}

function parseDaily(rawInput) {
  const match = /^(?:daily|每天)\s+(\d{1,2}):(\d{2})$/.exec(String(rawInput ?? '').trim().toLowerCase())
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) return null
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00`
}

function formatDelay(seconds) {
  if (seconds % 86400 === 0) return `${seconds / 86400} 天`
  if (seconds % 3600 === 0) return `${seconds / 3600} 小時`
  if (seconds % 60 === 0) return `${seconds / 60} 分鐘`
  return `${seconds} 秒`
}

function localTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || process.env.TZ || 'UTC'
  } catch {
    return process.env.TZ || 'UTC'
  }
}

function buildActionPrompt(mode, platformInfo, powerManager) {
  const plan = powerManager.plan(mode === 'exit' ? 'shutdown' : mode)
  const header = `[安全守護 · ${platformBadge(platformInfo)}] 已到預定${
    mode === 'exit' ? '收起' : mode === 'restart' ? '重啟' : mode === 'sleep' ? '休眠' : '關機'
  }時間。`

  const step1 = '1. 執行 pre-flight 與電源狀態檢查，依照 safe-shutdown 技能用 checkpoint.py 寫入並驗證最終檢查點（status=done/blocked，記錄完整 summary 與 resume）。'
  const step2 = `2. 安全收尾與可見視窗最小化：${plan.keepAliveHint} ${plan.minimizeStep}`

  if (mode === 'exit') {
    return [header, step1, step2, '3. 任務收斂完成並已最小化可見視窗，保留裝置電源。'].join('\n')
  }

  if (plan.mode === 'ui-automation') {
    return [
      header,
      step1,
      step2,
      `3. 自動關機執行：${plan.shutdownStep}`,
      '4. 若畫面已鎖定、電源選單不可見或檢查點未 verified，請保留電源並回報原因。',
    ].join('\n')
  }

  const cmdLine = `${plan.cmd.bin} ${plan.cmd.args.join(' ')}`
  return [
    header,
    step1,
    step2,
    `3. 自動關機執行：確認無活躍阻塞任務後，在使用者已授權的情況下，向作業系統提交原生電源指令（保留系統取消倒數） \`${cmdLine}\`。`,
  ].join('\n')
}

function scheduleRequest(mode, rawInput, platformInfo, powerManager) {
  if (mode === 'sleep' && !platformInfo.supportsSleep) {
    return { error: `目前平台（${platformBadge(platformInfo)}）不支援真正設備休眠，請改用 /safe-exit 或 /safe-shutdown。` }
  }
  const dailyTime = (mode === 'shutdown' || mode === 'sleep') ? parseDaily(rawInput) : null
  const labelMap = { shutdown: '關機', restart: '重啟', sleep: '休眠', exit: '收起' }
  const actionLabel = labelMap[mode] || '收尾'

  if (dailyTime !== null) {
    return {
      title: `安全守護：每日${actionLabel} ${dailyTime.slice(0, 5)}`,
      prompt: buildActionPrompt(mode, platformInfo, powerManager),
      timing: { kind: 'daily', daily: { time: dailyTime, time_zone: localTimeZone() } },
      target: { kind: 'new' },
      description: `每日 ${dailyTime.slice(0, 5)}`,
      permanent: true,
    }
  }
  const seconds = parseDelay(rawInput, mode === 'exit' ? 30 : 60)
  if (seconds === null) return null
  return {
    title: `安全守護：排程${actionLabel}`,
    prompt: buildActionPrompt(mode, platformInfo, powerManager),
    timing: { kind: 'after', after_seconds: seconds },
    target: { kind: 'session', sessionId: undefined },
    description: formatDelay(seconds),
    seconds,
    permanent: false,
  }
}

export function apply(ctx) {
  const platformInfo = detectPlatform()
  const guardian = createGuardian({ logger: ctx.logger, platform: platformInfo })

  ctx.effect(() => {
    guardian.start()
    return () => guardian.stop('plugin-unload')
  })

  const scheduleSafeFinish = async (mode, rawInput, actorSessionId) => {
    const schedule = ctx.get('schedule')
    if (!schedule || typeof schedule.create !== 'function') {
      return { ok: false, error: '排程服務不可用，無法安排定時收尾。' }
    }
    const request = scheduleRequest(mode, rawInput, platformInfo, guardian.powerManager)
    if (request === null) {
      return {
        ok: false,
        error: `格式：/safe-${mode} 10m、/safe-${mode} 600` + (mode === 'shutdown' || mode === 'sleep' ? ` 或 /safe-${mode} daily 23:30` : ''),
      }
    }
    if (request.error) {
      return { ok: false, error: request.error }
    }
    const before = guardian.snapshotNow(`pre-${mode}`)
    if (!before.ok) {
      return { ok: false, error: `存檔失敗，未安排收尾：${before.error}` }
    }
    if (request.target.kind === 'session') {
      if (!actorSessionId) return { ok: false, error: '找不到目前會話，無法安排。' }
      request.target = { kind: 'session', sessionId: actorSessionId }
    }
    const { title, prompt, timing, target } = request
    try {
      const entry = await schedule.create({ title, prompt, timing, target }, actorSessionId)
      appendAudit('schedule-create', { mode, title, description: request.description, platform: platformInfo.os })
      const labelMap = { shutdown: '關機', restart: '重啟', sleep: '休眠', exit: '收起' }
      return {
        ok: true,
        text: request.permanent
          ? `已安排 ${request.description}（${localTimeZone()}）自動安全${labelMap[mode]}。`
          : `已安排 ${request.description} 後自動安全${labelMap[mode]}（${platformBadge(platformInfo)}）。`,
        entry,
      }
    } catch (error) {
      return { ok: false, error: `安排失敗：${String(error?.message ?? error)}` }
    }
  }

  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.effect(() => {
      const offs = []
      const reg = (definition) => {
        try { offs.push(commandCtx.commands.register(definition)) } catch (error) {
          ctx.logger?.warn?.(`[self-preserve] command registration failed: ${error?.message ?? error}`)
        }
      }

      reg({
        name: 'safe-save',
        description: '立即建立一次安全守護快照',
        handler: () => {
          const result = guardian.snapshotNow('command-save')
          return result.ok
            ? { kind: 'success', text: `已存檔 ${result.id}（${formatBytes(result.bytes)}，${result.files} 個檔案）。` }
            : { kind: 'error', text: `存檔失敗：${result.error}` }
        },
      })

      reg({
        name: 'safe-power',
        description: '觀察多平台即時電源與能源狀態',
        handler: () => {
          const pwr = guardian.powerManager.poll()
          const lines = [
            `平台：${platformBadge(platformInfo)} (${platformInfo.model})`,
            `供電來源：${pwr.powerSource.toUpperCase()}（外接電源：${pwr.onExternalPower === null ? '未知' : pwr.onExternalPower ? '是' : '否'}）`,
            pwr.batteryPercent !== null ? `電池電量：${pwr.batteryPercent}%（狀態：${pwr.chargingState}）` : '電池電量：桌面端無電池或未回報',
            pwr.temperatureC !== null ? `電池溫度：${pwr.temperatureC}°C` : null,
            `省電模式：${pwr.lowPowerMode ? '已開啟' : '關閉'}`,
          ].filter(Boolean)
          return { kind: 'success', text: lines.join('\n') }
        },
      })

      reg({
        name: 'safe-recover',
        description: '查看故障恢復守護狀態或執行兩階段原子快照還原（支援 status | restore [snap-id] | revoke | authorize）',
        input: { hint: '[status|restore|revoke|authorize]' },
        handler: ({ rawInput }) => {
          const tokens = String(rawInput ?? '').trim().split(/\s+/).filter(Boolean)
          const sub = (tokens[0] || 'status').toLowerCase()

          if (sub === 'revoke') {
            const res = guardian.recovery.revoke('command-revoke')
            return { kind: 'success', text: `已撤銷故障恢復授權（${res.reason}），Recovery 守護已停止且重啟後不會自動啟動。` }
          }
          if (sub === 'authorize') {
            guardian.recovery.authorize()
            const started = guardian.recovery.start()
            return { kind: 'success', text: `已重新授權並啟動 Recovery 守護（待恢復任務：${started.pendingTasks.length} 個）。` }
          }
          if (sub === 'restore') {
            const target = tokens[1] || 'latest'
            const res = restoreSnapshot(target)
            return res.ok
              ? { kind: 'success', text: `已完成兩階段原子還原（快照：${res.id}，校驗檔案：${res.verifiedFiles} 個，還原目錄：${res.restored.join(', ')}）。` }
              : { kind: 'error', text: `原子還原失敗（已回滾）：${res.error}` }
          }

          const rec = guardian.recovery.status()
          const lines = [
            `Recovery 授權狀態：${rec.authorized ? '已授權' : `已停用 (${rec.authReason})`}`,
            `生命週期狀態：${rec.active ? '獨立運行中' : '已停止'}`,
            `待恢復檢查點：${rec.pendingTasks.length} 個`,
          ]
          for (const t of rec.pendingTasks) {
            lines.push(`  - [${t.slug}] (${t.status}) ${t.title} -> ${t.resume || '無 resume 指令'}`)
          }
          return { kind: 'success', text: lines.join('\n') }
        },
      })

      reg({
        name: 'safe-exit',
        description: '存檔後最小化可見視窗，保留電源',
        input: { hint: '[30s|10m|1h]' },
        handler: async ({ agent, rawInput }) => {
          const result = await scheduleSafeFinish('exit', rawInput, agent?.session?.id)
          return result.ok ? { kind: 'success', text: result.text } : { kind: 'error', text: result.error }
        },
      })

      reg({
        name: 'safe-shutdown',
        description: '先存檔並執行健康檢查，依授權安排安全關機',
        input: { hint: '[10m|daily 23:30]' },
        handler: async ({ agent, rawInput }) => {
          const result = await scheduleSafeFinish('shutdown', rawInput, agent?.session?.id)
          return result.ok ? { kind: 'success', text: result.text } : { kind: 'error', text: result.error }
        },
      })

      reg({
        name: 'safe-restart',
        description: '先存檔並執行健康檢查，再安全重新啟動裝置',
        input: { hint: '[10m]' },
        handler: async ({ agent, rawInput }) => {
          const result = await scheduleSafeFinish('restart', rawInput, agent?.session?.id)
          return result.ok ? { kind: 'success', text: result.text } : { kind: 'error', text: result.error }
        },
      })

      reg({
        name: 'safe-sleep',
        description: '（桌面端）先存檔並進入睡眠/休眠模式',
        input: { hint: '[10m|daily 23:30]' },
        handler: async ({ agent, rawInput }) => {
          const result = await scheduleSafeFinish('sleep', rawInput, agent?.session?.id)
          return result.ok ? { kind: 'success', text: result.text } : { kind: 'error', text: result.error }
        },
      })

      reg({
        name: 'safe-check',
        description: '執行關機前 Pre-flight 健康檢查、電源狀態與平台偵測',
        handler: () => {
          const report = runPreflightChecks(dshHome(), platformInfo)
          const pwr = guardian.powerManager.poll()
          const lines = [
            `平台偵測：${platformBadge(platformInfo)} (${platformInfo.model}, host=${platformInfo.agentHost})`,
            `電源狀態：${pwr.powerSource.toUpperCase()}${pwr.batteryPercent !== null ? ` (${pwr.batteryPercent}%, ${pwr.chargingState})` : ''}`,
            `狀態判定：${report.ok ? '通過（可安全收尾）' : '存在阻塞項（不建議立即關機）'}`,
          ]
          if (report.blockers.length > 0) lines.push('阻塞項：' + report.blockers.join('；'))
          if (report.warnings.length > 0) lines.push('警告：' + report.warnings.join('；'))
          else lines.push('警告：無活躍高風險背景任務。')
          return { kind: report.ok ? 'success' : 'error', text: lines.join('\n') }
        },
      })

      reg({
        name: 'safe-cancel',
        description: '取消所有尚未執行的安全守護排程',
        handler: async () => {
          const schedule = ctx.get('schedule')
          if (!schedule || typeof schedule.list !== 'function') {
            return { kind: 'error', text: '排程服務不可用。' }
          }
          try {
            const listed = await schedule.list({ active: true, limit: 200 })
            const safe = (listed?.items ?? []).filter((item) => typeof item?.title === 'string' && item.title.startsWith('安全守護'))
            let cancelled = 0
            for (const item of safe) {
              const fn = schedule.delete || schedule.remove || schedule.cancel
              if (typeof fn === 'function' && item.id) {
                await fn.call(schedule, item.id)
                cancelled += 1
              }
            }
            appendAudit('schedule-cancel', { cancelled })
            return { kind: 'success', text: cancelled > 0 ? `已取消 ${cancelled} 個安全守護排程。` : '目前沒有進行中的安全守護排程。' }
          } catch (error) {
            return { kind: 'error', text: `取消排程失敗：${String(error?.message ?? error)}` }
          }
        },
      })

      reg({
        name: 'safe-status',
        description: '查看日常監控、電源管理與故障恢復狀態',
        handler: async () => {
          const status = guardian.status()
          const pwr = status.power
          const rec = status.recovery
          const lines = [
            `平台與宿主：${platformBadge(platformInfo)}（${platformInfo.model} · agent=${platformInfo.agentHost}）`,
            `日常監控：${status.enabled ? '開啟' : '暫停'}；每 ${status.intervalSeconds} 秒自動存檔；保留 ${status.keepSnapshots} 份。`,
            `電源狀態：${pwr.powerSource.toUpperCase()}${pwr.batteryPercent !== null ? ` · ${pwr.batteryPercent}% (${pwr.chargingState})` : ''}`,
            `故障恢復：${rec.authorized ? (rec.active ? '獨立運行中' : '已授權') : `已撤銷/停用 (${rec.authReason})`}（待恢復任務：${rec.pendingTasks.length}）`,
            status.lastSnapshot
              ? `最後存檔：${status.lastSnapshot.createdAt}（${status.lastSnapshot.trigger}）`
              : '尚無快照。',
          ]
          const schedule = ctx.get('schedule')
          if (schedule && typeof schedule.list === 'function') {
            try {
              const listed = await schedule.list({ active: true, limit: 200 })
              const safe = (listed?.items ?? []).filter((item) => typeof item?.title === 'string' && item.title.startsWith('安全守護'))
              lines.push(`已排程的安全收尾：${safe.length} 個。`)
            } catch {}
          }
          return { kind: 'success', text: lines.join('\n') }
        },
      })

      return () => {
        for (const off of offs) {
          try { if (typeof off === 'function') off() } catch {}
        }
      }
    })
  })

  ctx.inject(['dshGo'], (goCtx) => {
    goCtx.dshGo.on('save-now', () => {
      const result = guardian.snapshotNow('manual')
      if (result.ok) {
        return { toast: `已安全存檔 · ${shortTime(result.createdAt)}` }
      }
      return { toast: `存檔失敗：${String(result.error).slice(0, 60)}` }
    })

    goCtx.dshGo.panel('guardian', {
      view: () => buildPanelView(guardian.status()),
      actions: {
        snapshot: () => {
          const result = guardian.snapshotNow('manual')
          if (!result.ok) return { toast: `存檔失敗：${String(result.error).slice(0, 60)}` }
          return { toast: `已安全存檔 · ${shortTime(result.createdAt)}`, refresh: 'guardian' }
        },
        'schedule-shutdown-10': async (scope) => {
          const result = await scheduleSafeFinish('shutdown', '10m', scope?.sessionId)
          return result.ok
            ? { toast: '已安排 10 分鐘後安全關機', refresh: 'guardian' }
            : { toast: String(result.error).slice(0, 60) }
        },
        'schedule-sleep-10': async (scope) => {
          const result = await scheduleSafeFinish('sleep', '10m', scope?.sessionId)
          return result.ok
            ? { toast: '已安排 10 分鐘後安全休眠', refresh: 'guardian' }
            : { toast: String(result.error).slice(0, 60) }
        },
      },
    })

    goCtx.dshGo.strip('guardian-status', (scope, emit) => {
      const push = (status) => {
        try { emit({ text: stripText(status) }) } catch {}
      }
      push(guardian.status())
      const unsubscribe = guardian.subscribe(push)
      const timer = setInterval(() => push(guardian.status()), 30_000)
      timer.unref?.()
      return () => {
        unsubscribe()
        clearInterval(timer)
      }
    })
  })
}
