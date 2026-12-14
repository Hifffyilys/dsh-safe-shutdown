import { createGuardian, readConfig } from './guardian.js'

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

function stripText(status) {
  if (!status.enabled) return '守護已暫停'
  if (!status.lastSnapshot) return status.lastError ? '守護中 · 存檔錯誤' : '守護中 · 尚無存檔'
  return `守護中 · ${shortTime(status.lastSnapshot.createdAt)}`
}

function buildPanelView(status) {
  const last = status.lastSnapshot
  return {
    type: 'stack',
    title: '安全守護',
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
        label: '保留快照',
        value: `${status.snapshotCount} / ${status.keepSnapshots}`,
        caption: status.mirrorToSdcard ? '已開啟手機儲存鏡像' : '只保存在 DSH 目錄',
      },
      {
        type: 'text',
        text: status.lastError
          ? `上次錯誤：${status.lastError}`
          : `狀態：${status.enabled ? '守護中' : '已暫停'}，每 ${status.intervalSeconds} 秒自動存檔；斷網或引擎退出時會觸發額外存檔。`,
      },
      { type: 'text', text: `位置：${status.snapshotRoot}` },
      {
        type: 'actions',
        items: [
          { label: '立即存檔', action: 'snapshot', icon: 'save', style: 'primary' },
          { label: '10分鐘後關機', action: 'schedule-shutdown-10', icon: 'power' },
        ],
      },
      {
        type: 'callout',
        tone: 'info',
        text: '在對話輸入 /safe-shutdown 10m、/safe-exit 10m 或 /safe-shutdown daily 23:30 可安排定時收尾。',
      },
      {
        type: 'callout',
        tone: 'warn',
        text: '只保護 DSH 狀態與任務檢查點，不自動複製整個工作區；需要時可在 config.json 的 extraPaths 加入資料夾。',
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

function shutdownPrompt(mode) {
  if (mode === 'exit') {
    return [
      '[安全守護] 已到收尾時間。',
      '請先完成或安全保存目前的工作：依照 samsung-safe-shutdown 技能，用 checkpoint.py 寫入並驗證最新檢查點（記錄 summary、done、todo、resume 與重要檔案）。',
      '檢查點成功後，用 mcp__phone__key 的 home 鍵把 DSH Go 最小化到背景；不要關機、不要清除資料。',
      '若檢查點失敗，或畫面被鎖住而無法確認，請保留目前狀態並回報原因。',
    ].join('\n')
  }
  return [
    '[安全守護] 已到預定關機時間。',
    '請先完成或安全收尾目前的工作：依照 samsung-safe-shutdown 技能，用 checkpoint.py 寫入並驗證最新檢查點（記錄 summary、done、todo、resume 與重要檔案）。',
    '檢查點成功後，用 mcp__phone__key 的 home 鍵把 DSH Go 最小化；再從 Samsung 通知欄的電源控制開啟電源選單，對 Power off 連按兩次。',
    '任何一步失敗、檢查點沒有 verified、或無法操作電源選單時，請留下手機電源並回報原因；不要亂點、不要重試結果不明的操作。',
  ].join('\n')
}

function scheduleRequest(mode, rawInput) {
  const dailyTime = mode === 'shutdown' ? parseDaily(rawInput) : null
  if (dailyTime !== null) {
    return {
      title: `安全守護：每日關機 ${dailyTime.slice(0, 5)}`,
      prompt: shutdownPrompt('shutdown'),
      timing: { kind: 'daily', daily: { time: dailyTime, time_zone: localTimeZone() } },
      target: { kind: 'new' },
      description: `每日 ${dailyTime.slice(0, 5)}`,
      permanent: true,
    }
  }
  const seconds = parseDelay(rawInput, mode === 'shutdown' ? 60 : 30)
  if (seconds === null) return null
  return {
    title: mode === 'shutdown' ? '安全守護：排程關機' : '安全守護：排程收起',
    prompt: shutdownPrompt(mode),
    timing: { kind: 'after', after_seconds: seconds },
    target: { kind: 'session', sessionId: undefined },
    description: formatDelay(seconds),
    seconds,
    permanent: false,
  }
}

export function apply(ctx) {
  const guardian = createGuardian({ logger: ctx.logger })
  ctx.effect(() => {
    guardian.start()
    return () => guardian.stop()
  })

  const scheduleSafeFinish = async (mode, rawInput, actorSessionId) => {
    const schedule = ctx.get('schedule')
    if (!schedule || typeof schedule.create !== 'function') {
      return { ok: false, error: '排程服務不可用，無法安排定時收尾。' }
    }
    const request = scheduleRequest(mode, rawInput)
    if (request === null) {
      return { ok: false, error: mode === 'shutdown' ? '格式：/safe-shutdown 10m、/safe-shutdown 600 或 /safe-shutdown daily 23:30' : '格式：/safe-exit 30s、/safe-exit 10m 或 /safe-exit 1h' }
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
      return {
        ok: true,
        text: request.permanent
          ? `已安排 ${request.description}（${localTimeZone()}）自動安全收尾。`
          : `已安排 ${request.description} 後自動安全${mode === 'shutdown' ? '關機' : '收起'}。`,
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
        name: 'safe-exit',
        description: '存檔後最小化 DSH Go，保持在背景',
        input: { hint: '[30s|10m|1h]' },
        handler: async ({ agent, rawInput }) => {
          const result = await scheduleSafeFinish('exit', rawInput, agent?.session?.id)
          return result.ok ? { kind: 'success', text: result.text } : { kind: 'error', text: result.error }
        },
      })
      reg({
        name: 'safe-shutdown',
        description: '先存檔，再由 agent 關閉 Samsung 手機電源',
        input: { hint: '[10m|daily 23:30]' },
        handler: async ({ agent, rawInput }) => {
          const result = await scheduleSafeFinish('shutdown', rawInput, agent?.session?.id)
          return result.ok ? { kind: 'success', text: result.text } : { kind: 'error', text: result.error }
        },
      })
      reg({
        name: 'safe-status',
        description: '查看安全守護狀態',
        handler: async () => {
          const status = guardian.status()
          const lines = [
            `守護：${status.enabled ? '開啟' : '暫停'}；每 ${status.intervalSeconds} 秒自動存檔；保留 ${status.keepSnapshots} 份。`,
            status.lastSnapshot
              ? `最後存檔：${status.lastSnapshot.createdAt}（${status.lastSnapshot.trigger}）`
              : '尚無快照。',
            status.lastError ? `最近錯誤：${status.lastError}` : '最近沒有錯誤。',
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
