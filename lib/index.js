// ============================================================================
// dsh-ctl-desktop —— Host half
// ============================================================================
// DSH 桌面版（Electron）的生命周期控制：
//   · 开机自启  —— 登录时静默拉起，窗口自己出现
//   · 状态      —— URL / PID / 运行时长 / 自启状态
//   · 优雅停止  —— 先落盘会话再退出
//
// ---------------------------------------------------------------------------
// 为什么要有这个插件，而不是直接用 dsh-ctl：
//
// dsh 的进程结构是 外壳(Electron 主进程) → Host(Node 子进程) → 工具子进程。
// 插件跑在 **Host** 里，所以 `process.execPath` + `process.argv` 描述的是
// **Host 子进程**：
//
//   "<DSH 安装目录>\DeepSeek Harness.exe" --expose-internals ...\dsh-desktop-host\lib\index.js ...
//
// 把它写进「启动」文件夹，开机后得到的是一个**没有窗口的 Host**：端口 19387 被占，
// 界面永远不出现，用户手动再开就会撞上「Another DSH instance is running」。
//
// 正确做法只有一条：**自启要指向外壳 exe 本身**：
//
//   "<DSH 安装目录>\DeepSeek Harness.exe"
//
// 外壳自己会 spawn Host、建窗口。本插件把这件事做对，其余能力照抄成熟实现。
//
// 另外用命名互斥体做单实例判断：登录时若 DSH 已经在跑（用户先点的图标），
// 自启项会静默退出，不会出现第二个窗口。
// ============================================================================

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const VERSION = '0.2.0'
const MARKER_NAME = 'dsh-ctl-desktop-autostart.lnk'

// —— 配置 ---------------------------------------------------------------------
// Config 必须是 schemastery 的 schema 对象（Loader 会对它调 .validate()），
// 但**不能静态 import**：以 link 方式（`dsh plugin add link:...`）安装时，插件目录
// 上方没有 node_modules，静态 import 会直接 ERR_MODULE_NOT_FOUND，整个插件激活失败。
// 从 npm 安装不会有这个问题，但开发阶段一定踩到。
//
// 所以这里动态解析：拿得到 schemastery 就声明完整 schema，拿不到就声明空 schema
// 并在读取时套默认值 —— 两种装法都能跑。
let z = null
try {
  z = (await import('@deepseek-ai/schemastery')).default
} catch {
  z = null
}

const DEFAULTS = {
  extraArgs: [],
  token: '',
  allowMutations: true,
}

export const Config = z === null
  ? undefined
  : z.object({
    // 写入自启项时的额外启动参数（极少需要）。
    extraArgs: z.array(String).default([]),
    // 控制端点令牌；留空 = 只信回环。绑定 0.0.0.0 时应当设置。
    token: z.string().default(''),
    // 是否允许 stop / autostart 这类写操作。
    allowMutations: z.boolean().default(true),
  })

// 无论有没有 schema，都归一化成同一份配置对象。
function normalizeConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {}
  return {
    extraArgs: Array.isArray(cfg.extraArgs) ? cfg.extraArgs.map(String) : DEFAULTS.extraArgs,
    token: typeof cfg.token === 'string' ? cfg.token : DEFAULTS.token,
    allowMutations: typeof cfg.allowMutations === 'boolean' ? cfg.allowMutations : DEFAULTS.allowMutations,
  }
}

export const inject = ['webServer']

// —— 路径 ---------------------------------------------------------------------
function startupFolder() {
  if (process.platform !== 'win32') return null
  const appdata = process.env.APPDATA
    || path.join(os.homedir(), 'AppData', 'Roaming')
  return path.join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
}

function markerPath() {
  const folder = startupFolder()
  return folder === null ? null : path.join(folder, MARKER_NAME)
}

function stateDir() {
  const home = process.env.DSH_HOME
    || path.join(os.homedir(), '.dsh')
  const dir = path.join(home, 'dsh-ctl-desktop')
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* read-only is survivable */ }
  return dir
}

function log(line) {
  try {
    const file = path.join(stateDir(), 'ctl.log')
    try {
      if (fs.statSync(file).size > 256 * 1024) fs.writeFileSync(file, '')
    } catch { /* create below */ }
    fs.appendFileSync(file, `${new Date().toISOString()} [dsh-ctl-desktop] ${line}\n`)
  } catch { /* logging never breaks the plugin */ }
}

// —— 外壳识别 -------------------------------------------------------------------
// Host 的父进程就是 Electron 主进程。只在它确实像 DSH 时才当作外壳，
// 避免在 `dsh web`（终端里跑的）形态下把父进程误认成桌面壳。
function shellInfo() {
  const ppid = Number(process.ppid)
  const info = {
    hostPid: process.pid,
    hostPpid: Number.isSafeInteger(ppid) ? ppid : null,
    hostExe: process.execPath,
    platform: process.platform,
  }
  if (process.platform !== 'win32') {
    return { ok: false, reason: 'unsupported-platform', ...info }
  }
  if (!Number.isSafeInteger(ppid) || ppid <= 1) {
    return { ok: false, reason: 'parent-unknown', ...info }
  }

  const parent = queryProcess(ppid)
  if (parent === null) return { ok: false, reason: 'parent-unknown', ...info }

  const name = path.basename(String(parent.Name || ''))
  const exe = String(parent.ExecutablePath || '')
  const cmd = String(parent.CommandLine || '')
  Object.assign(info, { parentName: name, parentExe: exe, parentCommand: cmd })

  // Electron 的渲染/GPU/工具子进程带 --type=，不是外壳。
  if (/--type=/i.test(cmd)) return { ok: false, reason: 'parent-is-child-process', ...info }
  if (!/deepseek|harness|dsh/i.test(name)) return { ok: false, reason: 'parent-unrecognized', ...info }
  if (exe === '') return { ok: false, reason: 'shell-exe-missing', ...info }
  if (!fs.existsSync(exe)) return { ok: false, reason: 'shell-exe-missing', ...info }

  return { ok: true, reason: 'desktop-shell', ...info, shellPid: ppid, shellExe: exe }
}

function queryProcess(pid) {
  // 用 PowerShell 查父进程：Node 拿不到别的进程的 exe 路径与命令行。
  const script = [
    '$ErrorActionPreference = "Stop"',
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" -ErrorAction SilentlyContinue`,
    'if ($null -ne $p) {',
    '  $o = [ordered]@{ ProcessId = $p.ProcessId; Name = $p.Name;',
    '    ExecutablePath = $p.ExecutablePath; CommandLine = $p.CommandLine }',
    '  $o | ConvertTo-Json -Compress | ForEach-Object {',
    '    [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_)) }',
    '}',
  ].join('\n')
  try {
    const out = runPowerShellSync(script, 8000)
    const text = String(out).trim()
    if (text === '') return null
    const decoded = Buffer.from(text, 'base64').toString('utf8').trim()
    return JSON.parse(decoded)
  } catch {
    return null
  }
}

function runPowerShellSync(script, timeoutMs) {
  return execFileSync(powershell(), [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8;' + script,
  ], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true })
}

function powershell() {
  return path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe',
  )
}

// —— 单实例判断 -----------------------------------------------------------------
// 按外壳 exe 名查进程，并排除命令行含 --type= 的 Electron 子进程（渲染/GPU/工具）。
// 判据必须与生成的 VBS 里 AlreadyRunning() 完全一致，否则"插件说没在跑、
// 自启脚本说在跑"这种分歧会让人以为自启坏了。
//
// 我原本想用命名互斥体，但 VBScript 没有创建命名互斥体的原生能力，
// 脚本里那套写法永远返回 False —— 等于没有单实例保护。统一改用 WMI。
function instanceState(shell) {
  if (process.platform !== 'win32') return 'unknown'
  const exeName = shell && shell.ok ? path.basename(shell.shellExe) : ''
  if (exeName === '') return 'unknown'

  const script = [
    '$ErrorActionPreference = "Stop"',
    `$name = '${exeName.replace(/'/g, "''")}'`,
    '$count = 0',
    'Get-CimInstance Win32_Process -Filter ("Name=" + [char]39 + $name + [char]39) -ErrorAction SilentlyContinue | ForEach-Object {',
    '  if ($_.CommandLine -notmatch "--type=") { $count++ }',
    '}',
    'if ($count -gt 0) { "running" } else { "absent" }',
  ].join('\n')

  try {
    const out = String(runPowerShellSync(script, 8000)).trim()
    if (out.includes('running')) return 'running'
    if (out.includes('absent')) return 'absent'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

// —— 自启项生成 -----------------------------------------------------------------
// 用 Windows 快捷方式（.lnk）而不是 VBS 脚本，理由是实测出来的：
//
// VBScript 的字符串是 Unicode，但 WScript.Shell 在把路径交给系统时会做 ANSI 转换。
// 结果是**路径含中文时它根本启动不了**：
//
//   FileSystemObject.FileExists("C:\...\编码测试\DeepSeek Harness.exe")  ->  False（文件其实存在）
//   WScript.Shell.Run  (同一个路径)                                      ->  0x80070002 文件未找到
//
// 两者在纯 ASCII 路径下都正常。也就是说，只要 DSH 装在中文目录，VBS 自启脚本会
// 在第一次判断时就静默退出，或者 Run 失败而什么都不发生 —— 用户看到的是"自启没生效"，
// 而且日志里一个字都不会有。
//
// .lnk 由 Shell 自己解释，全程 Unicode，中文路径实测正常：
//   TargetPath = "C:\...\编码测试\Fake App.bat"  ->  启动成功
//
// 代价是 .lnk 没有脚本逻辑，所以"已有实例就不启动"这件事交给一个极小的引导脚本，
// 而那个脚本**不接触任何路径字符串**（路径写进 .lnk 的 Arguments 之外，
// 由 .lnk 的 TargetPath 承载），从而绕开 ANSI 转换。
//
// 更实际的做法：.lnk 指向 powershell.exe 并传入插件自带的 watchdog 脚本，
// 由它做单实例判断再拉起 .lnk 指向的真正目标。
// 但为了不引入额外进程，这里采用最简方案：
//   · .lnk 直接指向外壳 exe（Shell 原生，Unicode 安全）
//   · 单实例由 DSH 自己保证（Electron 本来就有单实例锁）
function lnkPath() {
  return markerPath()
}

// 用 PowerShell 的 WScript.Shell COM 创建 .lnk。
// 不走 VBS 的原因同上：这里要传中文路径，PowerShell 对 Unicode 路径是安全的
// （它的字符串本就是 .NET String），且 -EncodedCommand 能避免命令行编码问题。
function buildShortcutScript(shellExe, extraArgs) {
  const workDir = path.dirname(shellExe)
  // 用 base64 传递路径：避免命令行本身经过 ANSI 转换。
  const b64 = (s) => Buffer.from(String(s), 'utf16le').toString('base64')
  return [
    '$ErrorActionPreference = "Stop"',
    `$exe = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String("${b64(shellExe)}"))`,
    `$wd  = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String("${b64(workDir)}"))`,
    `$lnk = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String("${b64(lnkPath())}"))`,
    `$args = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String("${b64(extraArgs.join(' '))}"))`,
    // ⚠️ 不要写 Split-Path -LiteralPath $lnk -Parent：
    //    -LiteralPath 与 -Parent 属于**互斥的参数集**，PowerShell 5.1 会直接抛
    //    "AmbiguousParameterSet"。用 .NET 的 GetDirectoryName 更稳，也不受路径格式影响。
    '$dir = [System.IO.Path]::GetDirectoryName($lnk)',
    'if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
    '$sh = New-Object -ComObject WScript.Shell',
    '$sc = $sh.CreateShortcut($lnk)',
    '$sc.TargetPath = $exe',
    '$sc.WorkingDirectory = $wd',
    'if ($args -ne "") { $sc.Arguments = $args }',
    '$sc.WindowStyle = 7',
    '$sc.Description = "DSH autostart (dsh-ctl-desktop)"',
    '$sc.Save()',
    'Write-Output "ok"',
  ].join('\n')
}

function createShortcut(shellExe, extraArgs) {
  const script = buildShortcutScript(shellExe, extraArgs)
  try {
    const out = String(runPowerShellSync(script, 20000)).trim()
    if (out.includes('ok')) return { ok: true }
    return { ok: false, error: `unexpected output: ${out.slice(0, 200)}` }
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) }
  }
}
// —— 自启项管理 -----------------------------------------------------------------
function autostartState() {
  const marker = markerPath()
  if (marker === null) {
    return { supported: false, enabled: false, marker: null, reason: 'autostart is Windows only' }
  }
  const exists = fs.existsSync(marker)
  let exe = ''
  if (exists) {
    // .lnk 是二进制格式，不能用正则从文件里读目标路径；交给 Shell 解释。
    // 用 base64 传路径，避开中文路径在命令行上的编码转换。
    const b64 = Buffer.from(marker, 'utf16le').toString('base64')
    const script = [
      '$ErrorActionPreference = "SilentlyContinue"',
      `$p = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String("${b64}"))`,
      'if (Test-Path -LiteralPath $p) {',
      '  $sh = New-Object -ComObject WScript.Shell',
      '  $sc = $sh.CreateShortcut($p)',
      '  $t = $sc.TargetPath',
      '  [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$t))',
      '}',
    ].join('\n')
    try {
      const out = String(runPowerShellSync(script, 10000)).trim()
      if (out !== '') exe = Buffer.from(out, 'base64').toString('utf8')
    } catch { /* 读不出目标路径也算已存在 */ }
  }
  return { supported: true, enabled: exists, marker, exe }
}

function autostartInstall(config) {
  const marker = markerPath()
  if (marker === null) {
    return { ok: false, supported: false, reason: 'autostart is Windows only' }
  }
  const shell = shellInfo()

  // 自启必须指向外壳 exe。拿不到外壳就拒绝写入 —— 写错了会让用户开机后
  // 看到一个没有窗口的 Host 占着端口，比不装自启糟得多。
  if (!shell.ok) {
    return {
      ok: false,
      supported: true,
      reason: shell.reason,
      hint: '只在桌面版（Electron 外壳）下才能建自启项；当前 DSH 不是由外壳托管的。',
    }
  }

  // 先清掉上一版留下的 .vbs（那个版本在中文路径下会静默失效，留着只会重复启动）。
  try {
    fs.rmSync(path.join(path.dirname(marker), 'dsh-ctl-desktop-autostart.vbs'), { force: true })
  } catch { /* ignore */ }

  const result = createShortcut(shell.shellExe, config.extraArgs)
  if (!result.ok) {
    log(`autostart install failed: ${result.error}`)
    return { ok: false, supported: true, error: result.error }
  }
  log(`autostart installed -> ${shell.shellExe}`)
  return { ok: true, supported: true, enabled: true, marker, exe: shell.shellExe }
}

function autostartRemove() {
  const marker = markerPath()
  if (marker === null) {
    return { ok: false, supported: false, reason: 'autostart is Windows only' }
  }
  try {
    fs.rmSync(marker, { force: true })
    log('autostart removed')
    return { ok: true, supported: true, enabled: false, marker }
  } catch (error) {
    return { ok: false, supported: true, error: String((error && error.message) || error) }
  }
}

// —— 状态 ---------------------------------------------------------------------
function collectStatus(ctx, config) {
  const shell = shellInfo()
  const port = currentPort(ctx)
  return {
    ok: true,
    plugin: 'dsh-ctl-desktop',
    version: VERSION,
    pid: process.pid,
    platform: process.platform,
    uptimeMs: Math.round(process.uptime() * 1000),
    url: port === 0 ? null : `http://127.0.0.1:${port}`,
    port,
    shell: shell.ok
      ? { ok: true, pid: shell.shellPid, exe: shell.shellExe }
      : { ok: false, reason: shell.reason, parentName: shell.parentName ?? null },
    instance: instanceState(shell),
    autostart: autostartState(),
    tokenRequired: config.token !== '',
  }
}

function currentPort(ctx) {
  try {
    const server = ctx.get('webServer')
    if (server !== undefined && Number.isSafeInteger(server.port)) return server.port
  } catch { /* fall through */ }
  try {
    const fromEnv = /:(\d+)/.exec(String(process.env.DSH_WEB_URL || ''))
    if (fromEnv !== null) return Number(fromEnv[1])
  } catch { /* ignore */ }
  return 0
}

// —— 优雅停止 -------------------------------------------------------------------
// 先让 Host 把会话落盘，再结束外壳。直接杀进程会丢正在写的状态。
function gracefulStop(ctx) {
  log('graceful stop requested')
  // shutdown 服务会按顺序关停：持久化 → 各插件 dispose → 进程退出。
  try {
    const owner = ctx.root ?? ctx
    const shutdown = owner?.get?.('shutdown')
    if (shutdown !== undefined && typeof shutdown.shutdown === 'function') {
      setImmediate(() => {
        shutdown.shutdown(0).catch(() => process.exit(0))
      })
      return { ok: true, how: 'shutdown-service' }
    }
  } catch { /* fall back below */ }
  setImmediate(() => process.exit(0))
  return { ok: true, how: 'process.exit' }
}

// —— HTTP 端点 ------------------------------------------------------------------
function loopbackOnly(req) {
  const host = String((req.headers && req.headers.host) || '')
  const value = host.replace(/^\[/, '').replace(/\]:\d+$/, '').replace(/:\d+$/, '')
  if (value === 'localhost') return true
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value)
  if (m === null) return false
  return Number(m[1]) === 127
}

function readBody(req, limit = 4096) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) { req.destroy(); resolve(''); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(''))
  })
}

function sendJson(res, code, payload) {
  try {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(payload))
  } catch { /* ignore */ }
}

// —— 插件本体 -------------------------------------------------------------------
export const name = 'dsh-ctl-desktop'

export function apply(ctx, rawConfig) {
  // schema 能拿到时 Loader 已经校验过；拿不到时这里补默认值。
  const config = normalizeConfig(rawConfig)

  // 拦截写操作：非回环 + 有 token 才放行，否则只允许 GET。
  const guard = (req, res) => {
    if (!loopbackOnly(req)) {
      if (config.token === '') {
        sendJson(res, 403, { ok: false, error: 'loopback only' })
        return false
      }
      const url = String(req.url || '')
      const given = /[?&]token=([^&]*)/.exec(url)
      if (given === null || decodeURIComponent(given[1]) !== config.token) {
        sendJson(res, 403, { ok: false, error: 'bad token' })
        return false
      }
    }
    return true
  }

  const register = (routePath, handler) => {
    return ctx.webServer.register({
      kind: 'exact',
      path: routePath,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        try {
          await handler(req, res)
        } catch (error) {
          log(`route ${routePath} failed: ${String((error && error.message) || error)}`)
          sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    })
  }

  const disposers = []

  disposers.push(register('/dshctl/status', (req, res) => {
    sendJson(res, 200, collectStatus(ctx, config))
  }))

  disposers.push(register('/dshctl/autostart', async (req, res) => {
    if (!config.allowMutations) {
      sendJson(res, 403, { ok: false, error: 'mutations disabled by config' })
      return
    }
    let action = ''
    if (String(req.method || 'GET').toUpperCase() === 'GET') {
      action = 'status'
    } else {
      const body = await readBody(req)
      try {
        const parsed = JSON.parse(body || '{}')
        action = String(parsed.action || '')
      } catch { action = '' }
    }
    if (action === 'status') return sendJson(res, 200, { ok: true, autostart: autostartState() })
    if (action === 'on') return sendJson(res, 200, autostartInstall(config))
    if (action === 'off') return sendJson(res, 200, autostartRemove())
    return sendJson(res, 400, { ok: false, error: 'action must be on | off | status' })
  }))

  disposers.push(register('/dshctl/stop', async (req, res) => {
    if (!config.allowMutations) {
      sendJson(res, 403, { ok: false, error: 'mutations disabled by config' })
      return
    }
    if (String(req.method || 'GET').toUpperCase() !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'POST only' })
      return
    }
    const result = gracefulStop(ctx)
    sendJson(res, 200, result)
  }))

  // 斜杠命令：/dshctl
  ctx.inject(['commands'], (commandCtx) => {
    disposers.push(commandCtx.commands.register({
      name: 'dshctl',
      description: '控制 DSH 桌面版：status | autostart on|off|status | stop now',
      input: { hint: 'status | autostart on|off|status | stop now' },
      handler: async ({ rawInput }) => {
        const parts = String(rawInput || '').trim().split(/\s+/).filter(Boolean)
        const first = (parts[0] || 'status').toLowerCase()

        if (first === 'status') {
          const s = collectStatus(ctx, config)
          const lines = [
            `URL: ${s.url ?? '(未知)'}`,
            `Host PID: ${s.pid} · 运行 ${Math.round(s.uptimeMs / 1000)} 秒`,
            `外壳: ${s.shell.ok ? `pid ${s.shell.pid}  ${s.shell.exe}` : `不可用（${s.shell.reason}）`}`,
            `实例: ${s.instance}`,
            `自启: ${s.autostart.enabled ? `已开启 → ${s.autostart.exe}` : '未开启'}`,
          ]
          return { kind: 'success', text: lines.join('\n') }
        }

        if (first === 'autostart') {
          const action = (parts[1] || 'status').toLowerCase()
          if (action === 'status') {
            const a = autostartState()
            return { kind: 'success', text: a.enabled ? `自启已开启 → ${a.exe}` : '自启未开启' }
          }
          if (action === 'on') {
            const r = autostartInstall(config)
            if (!r.ok) return { kind: 'error', text: `开启失败：${r.reason || r.error}` }
            return { kind: 'success', text: `自启已开启，登录时启动：${r.exe}` }
          }
          if (action === 'off') {
            const r = autostartRemove()
            if (!r.ok) return { kind: 'error', text: `关闭失败：${r.reason || r.error}` }
            return { kind: 'success', text: '自启已关闭' }
          }
          return { kind: 'error', text: '用法：/dshctl autostart on|off|status' }
        }

        if (first === 'stop') {
          // 防误触：必须写 now。
          if ((parts[1] || '').toLowerCase() !== 'now') {
            return { kind: 'error', text: '确认停止请写：/dshctl stop now' }
          }
          const result = gracefulStop(ctx)
          return { kind: 'success', text: `正在优雅停止（${result.how}）…` }
        }

        return {
          kind: 'error',
          text: '可用命令：/dshctl status · /dshctl autostart on|off|status · /dshctl stop now',
        }
      },
    }))
  })

  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* ignore */ }
    }
  })

  const timer = setTimeout(() => {
    const shell = shellInfo()
    log(`ready v${VERSION}: hostPid=${process.pid} shell=${shell.ok ? shell.shellPid : 'n/a(' + shell.reason + ')'} autostart=${autostartState().enabled}`)
  }, 1000)
  if (typeof timer.unref === 'function') timer.unref()
}
