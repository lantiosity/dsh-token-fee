#!/usr/bin/env node
/**
 * dsh-token-fee 进程级回归。
 *
 * `test-host.mjs` 用 `fakeContext()` 手搭上下文，覆盖不到真实装载路径。这里用
 * `--patch` overlay 把插件装进一个真实的 `dsh web` 进程，探测插件端点，并验证
 * **端点异常时进程仍然存活**——P0-1 的原始症状正是一个逃逸的 rejection 会让
 * `dsh web` 直接退出。
 *
 * 需要 `dsh` 在 PATH 上、web profile 里装好了本插件、且本机可启动 web 进程；任一
 * 条不满足时整体跳过。跳过用
 * **退出码 77**（autotools 的「skipped」约定），与「通过（0）」区分开——旧实现跳过
 * 也 exit 0，CI 因此看不出这些用例其实一个都没跑。
 *
 * DSH 0.4 起 web 路由默认受启动令牌保护（无 Cookie 一律 401）。本脚本从子进程
 * 输出解析 WebApp 打印的带令牌入口 URL，经 `GET /connect?token=…` 换取 API
 * Cookie 再访问端点；旧版 DSH 无此认证层，探测直接 200，脚本自动走无认证路径。
 *
 * 设 `TOKEN_FEE_REQUIRE_PROCESS=1`（CI 用）时跳过变成失败（退出码 1）：环境没装
 * `dsh` 之类的意外会让流水线直接红，而不是静默绿。
 *
 * 运行：node scripts/test-process.mjs
 */

import { spawn, spawnSync } from 'node:child_process'
import { request as httpRequest, createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 严格模式：跳过即失败。CI 装了 dsh 之后必须一条都不跳。可用 `--strict` 或环境变量打开。 */
const REQUIRE_PROCESS = process.env.TOKEN_FEE_REQUIRE_PROCESS === '1' || process.argv.includes('--strict')
/** 跳过时的退出码；严格模式下用 1 让流水线变红。 */
const SKIP_CODE = REQUIRE_PROCESS ? 1 : 77

/**
 * 取一个当前空闲的端口。
 *
 * 固定端口会让并行运行互相冲突（本机 GUI 也可能占用），因此让 OS 分配后立刻释放。
 * @returns 可用的端口号。
 */
async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('未能取到空闲端口'))))
    })
  })
}

// 分配端口同样按「跳过」处理：禁止绑定监听套接字的受限容器里 createServer/listen
// 会失败，那与 spawn 失败是同一类环境前提不满足，不该让脚本以未捕获异常退出 1。
let PORT
try {
  PORT = await freePort()
} catch (error) {
  console.log(`跳过进程级回归：无法分配本地端口（${error?.message ?? error}）。`)
  process.exit(SKIP_CODE)
}
const BASE = `http://127.0.0.1:${PORT}`
const PRICING = `${BASE}/api/token-fee/pricing`
const RESET = `${BASE}/api/token-fee/pricing/reset`
const SUBAGENTS = `${BASE}/api/token-fee/subagents`
const AUX = `${BASE}/api/token-fee/aux`
const ACTION_HEADER = 'x-dsh-token-fee-action'
const START_TIMEOUT_MS = 120_000
const PROBE_CURRENCY = 'CNY'
const PROBE_RATE_CURRENCY = 'USD'
const PROBE_RATE = 7.2

let passed = 0
const failures = []
/** DSH 0.4 的 API Cookie（`name=value`）；旧版 DSH 无需认证时保持 null。 */
let authCookie = null

/** 运行一个用例并记录结果。 */
async function test(label, body) {
  try {
    await body()
    passed += 1
  } catch (error) {
    failures.push({ label, error })
  }
}

/**
 * 轮询直到服务器应答或超时。
 *
 * 子进程已经退出（或 spawn 失败）时立刻返回：旧实现无论失败原因都要等满
 * `START_TIMEOUT_MS = 120s` 才去检查，CI 里判一次「没有 dsh」要白等两分钟。
 * @param deadline - 最晚等到什么时刻。
 * @returns 是否应答。
 */
async function waitForServer(deadline) {
  while (Date.now() < deadline) {
    // 子进程已退出或 spawn 失败：再等下去没有意义。
    if (childExited !== null || spawnFailure !== null) return false
    try {
      const response = await fetch(PRICING, { headers: { accept: 'application/json' } })
      if (response.status > 0) return true
    } catch {
      // 还没起来，继续等。
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  return false
}

/** 给请求带上 DSH 0.4 的 API Cookie（旧版无需认证时原样返回）。 */
function withAuth(init = {}) {
  if (authCookie === null) return init
  return { ...init, headers: { ...(init.headers ?? {}), cookie: authCookie } }
}

/** 带超时的 fetch，避免用例挂死；自动附带认证 Cookie。 */
async function fetchWithTimeout(url, init = {}) {
  return fetch(url, withAuth({ ...init, signal: AbortSignal.timeout(15_000) }))
}

/**
 * 用 node:http 发一个可以自定义 `Host` 的原始请求。
 *
 * undici 的 fetch 把 `Host` 当受限头，手工设置会被忽略，因此验证 Host 防线
 * 只能走这一层。
 * @param path - 请求路径。
 * @param host - 要伪造的 Host 头。
 * @param options - `{ cookie }`：回环 Host 的正向用例需要带上认证 Cookie；伪造
 *   外部 Host 的负向用例不带（与浏览器的同源 Cookie 行为一致）。
 * @returns 状态码。
 */
async function requestWithHost(path, host, options = {}) {
  const headers = { host, accept: 'application/json' }
  if (options.cookie === true && authCookie !== null) headers.cookie = authCookie
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port: PORT,
      path,
      method: 'GET',
      headers,
      timeout: 15_000,
    }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode ?? 0))
    })
    req.on('timeout', () => { req.destroy(new Error('请求超时')) })
    req.on('error', reject)
    req.end()
  })
}

// ---------------------------------------------------------------------------
// DSH 0.4 的登录认证
//
// 0.4 起 web 路由默认受启动令牌保护：无 Cookie 的探测一律 401。WebApp 就绪后会把
// 带启动令牌的入口 URL 打到 stdout（`dsh web: http://…/?token=…`，printUrl 默认开），
// API 客户端拿这个令牌请求 `GET /connect?token=…`，换取一张 API Cookie，之后所有
// 请求带上它即可。旧版 DSH 没有这层认证，探测直接 200，下面的逻辑自然跳过。
// ---------------------------------------------------------------------------

/** 子进程输出里的入口 URL 行（令牌只在内存里用，不写日志）。 */
const ENTRY_URL_PATTERN = /dsh web:\s*(https?:\/\/\S+)/

/** 把输出里的启动令牌打码，避免失败日志泄漏凭据。 */
function redactOutput(text) {
  return String(text ?? '').replace(/([?&]token=)[^\s&]+/g, '$1***')
}

/** 从累计的子进程输出里取启动令牌；没有或端口对不上就返回 null。 */
function launchTokenFromOutput() {
  const match = childOutput.match(ENTRY_URL_PATTERN)
  if (!match) return null
  try {
    const url = new URL(match[1])
    if (url.port !== String(PORT)) return null
    const token = url.searchParams.get('token')
    return token !== null && token !== '' ? token : null
  } catch {
    return null
  }
}

/** 等启动 URL 行出现（WebApp 在就绪之后才打印，可能晚于第一次 401 探测）。 */
async function waitForLaunchToken(timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const token = launchTokenFromOutput()
    if (token !== null) return token
    if (childExited !== null || spawnFailure !== null) return null
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  return launchTokenFromOutput()
}

/**
 * 用启动令牌换 API Cookie（`GET /connect?token=…` → 3xx + Set-Cookie）。
 * @param token - 启动令牌。
 * @returns `{ ok, status, cookie, error? }`。
 */
async function connectWithLaunchToken(token) {
  try {
    const response = await fetch(`${BASE}/connect?token=${encodeURIComponent(token)}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    })
    const raw = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(value => typeof value === 'string')
    // Cookie 名带 authority；只要 name=value，属性（Path/HttpOnly/…）不再回传。
    const cookie = raw
      .map(value => value.split(';', 1)[0].trim())
      .filter(value => value.includes('='))
      .join('; ')
    try { await response.arrayBuffer() } catch { /* 丢弃响应体即可 */ }
    if (response.status < 300 || response.status >= 400 || cookie === '') {
      return { ok: false, status: response.status, cookie: '' }
    }
    return { ok: true, status: response.status, cookie }
  } catch (error) {
    return { ok: false, status: 0, cookie: '', error: String(error?.message ?? error) }
  }
}

// 用 id 定向的 config 覆盖，而不是 insert 一个新条目：插件本就以 bundle 形式装在
// web profile 里，insert 会让同一个插件跑两份实例（同 key 投影 + 同路径端点，
// 而 webServer.register 对重复的 (kind, path) 直接抛错）。
//
// patch 的 config 是**整块替换**而非深合并，因此这里把测试依赖的键全部重述，
// 结果不随用户的 cordis.yml 配置漂移；用户的 ~/.dsh/token-fee.json 全程不被触碰。
const overlayDir = await mkdtemp(join(tmpdir(), 'token-fee-process-'))
const overlayPath = join(overlayDir, 'overlay.yml')
const pricingFile = join(overlayDir, 'token-fee.json')
await writeFile(overlayPath, [
  '# 进程级回归用的临时 overlay：把已安装实例指向临时价目表与固定展示币种。',
  '- id: token-fee',
  '  config:',
  `    displayCurrency: ${PROBE_CURRENCY}`,
  // 顺带走一遍真实 cordis 装载路径上的 exchangeRates 校验与快照字段。
  '    exchangeRates:',
  `      ${PROBE_RATE_CURRENCY}: ${PROBE_RATE}`,
  `    pricingFile: ${JSON.stringify(pricingFile)}`,
  '',
].join('\n'), 'utf8')

// shell 与 args 数组同用会触发 DEP0190；这里把整条命令拼成一个字符串，
// 各段都是本脚本自己产生的值（端口是数字，路径来自 mkdtemp 并加了引号）。
const command = `dsh --profile web --patch "${overlayPath}" --port ${PORT} --no-open`

/**
 * 启动子进程；无法启动时按「跳过」处理。
 *
 * 脚本承诺「没有 dsh 也能安全运行」，而 spawn 本身在受限沙箱、无 spawn 权限的
 * 容器、禁止管道 stdio 的环境里都会失败——那时必须以 0 退出，不能把未捕获异常
 * 抛出去，否则恰好是它最想避免的行为。
 * @returns 子进程，或 null（无法启动）。
 */
function startChild() {
  try {
    if (process.platform === 'win32') {
      // Windows 上 dsh 是 .cmd 垫片，必须经 shell 启动；停止时用 taskkill /T 杀整棵树。
      return spawn(command, { stdio: ['ignore', 'pipe', 'pipe'], shell: true })
    }
    // POSIX 上直接起 dsh（不经 shell），child.pid 就是 dsh 本身，kill 不会只杀壳。
    return spawn('dsh', ['--profile', 'web', '--patch', overlayPath, '--port', String(PORT), '--no-open'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    return { failed: String(error?.message ?? error) }
  }
}

const spawned = startChild()
if (spawned.failed !== undefined || spawned === null) {
  console.log(`跳过进程级回归：无法启动 dsh（${spawned?.failed ?? 'spawn 返回空'}）。`)
  process.exit(SKIP_CODE)
}
const child = spawned

let childOutput = ''
let spawnFailure = null
child.stdout.on('data', chunk => { childOutput += chunk })
child.stderr.on('data', chunk => { childOutput += chunk })
let childExited = null
child.on('exit', (code) => { childExited = code ?? 0 })
// 'error' 是异步的 spawn 失败（ENOENT/EPERM），与同步 throw 同样要按跳过处理。
child.on('error', (error) => { spawnFailure = String(error?.message ?? error) })

/**
 * 停掉子进程（连同整棵进程树）并等它真正退出。
 *
 * Windows 上 `shell: true` 让 child 是 cmd.exe：`child.kill()` 只结束壳进程，
 * 真正跑 dsh 的 node 孙进程会变成孤儿继续监听端口（实测每次 verify 残留一个
 * 实例，累计 9 个）。`taskkill /T` 连同整棵进程树一起结束。
 */
async function stopChild() {
  if (childExited !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    try { child.kill() } catch { /* 可能已退出 */ }
  }
  let deadline = Date.now() + 15_000
  while (childExited === null && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  if (childExited === null && process.platform !== 'win32') {
    try { child.kill('SIGKILL') } catch { /* 忽略 */ }
    deadline = Date.now() + 3_000
    while (childExited === null && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
}

let started = false
try {
  started = await waitForServer(Date.now() + START_TIMEOUT_MS)
} catch {
  started = false
}

/** 清理临时目录，避免测试留下垃圾。 */
async function cleanup() {
  await rm(overlayDir, { recursive: true, force: true })
}

/** 先停子进程（整棵进程树）再清理临时目录，最后以指定退出码退出。 */
async function finish(code) {
  await stopChild()
  await cleanup()
  process.exit(code)
}

if (spawnFailure !== null) {
  console.log(`跳过进程级回归：无法启动 dsh（${spawnFailure}）。`)
  await finish(SKIP_CODE)
}

if (!started) {
  const hint = childExited !== null ? `子进程已退出（code ${childExited}）` : '启动超时'
  console.log(`跳过进程级回归：dsh web 未能在 ${PORT} 上应答（${hint}）。`)
  console.log(redactOutput(childOutput.trim().split('\n').slice(-6).join('\n')))
  await finish(SKIP_CODE)
}

// 探测端点：
//   - 404：插件没装进 web profile（环境前提不满足，跳过）；
//   - 401：DSH 0.4 的登录认证层先拦住请求，用启动令牌换 API Cookie 后重试；
//   - 200：旧版 DSH 无认证层，或不带认证的实现，直接继续。
let probe = await fetchWithTimeout(PRICING)
if (probe.status === 401) {
  const token = await waitForLaunchToken(15_000)
  if (token === null) {
    console.log('跳过进程级回归：DSH 需要登录认证，但子进程输出里没有带启动令牌的入口 URL（printUrl 是否被关闭？）。')
    console.log(redactOutput(childOutput.trim().split('\n').slice(-6).join('\n')))
    await finish(SKIP_CODE)
  }
  const connected = await connectWithLaunchToken(token)
  if (!connected.ok) {
    console.log(`进程级回归失败：已拿到启动令牌，但 /connect 换取 API Cookie 失败（状态 ${connected.status}${connected.error === undefined ? '' : `，${connected.error}`}）。`)
    await finish(1)
  }
  authCookie = connected.cookie
  probe = await fetchWithTimeout(PRICING)
  if (probe.status === 401) {
    console.log('进程级回归失败：携带 /connect 换来的 Cookie 后端点仍返回 401。')
    await finish(1)
  }
}
if (probe.status === 404) {
  console.log('跳过进程级回归：web profile 中未安装 @lantiosity/dsh-token-fee（探测返回 404）。')
  console.log('先运行 dsh plugin --profile web add <本目录>，再执行本用例。')
  await finish(SKIP_CODE)
}

try {
  await test('真实装载路径下 GET 返回价目表与路由', async () => {
    const response = await fetchWithTimeout(PRICING)
    if (response.status !== 200) throw new Error(`期望 200，得到 ${response.status}`)
    const body = await response.json()
    if (body.ok !== true) throw new Error(`ok 不为 true：${JSON.stringify(body)}`)
    if (!Array.isArray(body.entries) || body.entries.length === 0) throw new Error('内置条目为空')
    if (!Array.isArray(body.routes)) throw new Error('routes 不是数组')
    if (typeof body.file?.path !== 'string') throw new Error('file.path 缺失')
    // 临时 overlay 的 config 覆盖必须生效：写的是临时文件，不是用户的 ~/.dsh。
    if (body.file.path !== pricingFile) {
      throw new Error(`pricingFile 覆盖未生效：期望 ${pricingFile}，得到 ${body.file.path}`)
    }
    // patch 的 config 是整块替换，displayCurrency 同样由本脚本重述，因此这里
    // 断言的是覆盖生效，而不是用户当前配置碰巧等于它。
    if (body.displayCurrency !== PROBE_CURRENCY) {
      throw new Error(`displayCurrency 覆盖未生效：期望 ${PROBE_CURRENCY}，得到 ${body.displayCurrency}`)
    }
    // 汇率同样由 patch 重述：确认它走完 cordis 的 schema 校验后原样进了快照。
    if (body.exchangeRates?.[PROBE_RATE_CURRENCY] !== PROBE_RATE) {
      throw new Error(`exchangeRates 未随快照返回：${JSON.stringify(body.exchangeRates)}`)
    }
    // 汇率现在也有一层在用户文件里；快照必须把文件层单独暴露出来（保存时要写回它）。
    if (typeof body.file?.exchangeRates !== 'object' || body.file.exchangeRates === null) {
      throw new Error(`file.exchangeRates 缺失：${JSON.stringify(body.file)}`)
    }
    // 内置搜索单价只对应 DeepSeek 官方 Search API（deepseek-search-api），
    // 不套用到旧版 deepseek-official：快照字段在真实装载路径下必须如此。
    if (body.builtinSearchPrices?.['deepseek-search-api']?.amount !== 0.005
      || body.builtinSearchPrices?.['deepseek-search-api']?.currency !== 'CNY') {
      throw new Error(`内置搜索单价缺失：${JSON.stringify(body.builtinSearchPrices)}`)
    }
    if (body.searchPrices?.['deepseek-official'] !== undefined) {
      throw new Error(`内置搜索单价不应套用到 deepseek-official：${JSON.stringify(body.searchPrices)}`)
    }
    // 节假日数据由 `new URL('../data/cn-holidays.json', import.meta.url)` 定位，
    // 这条断言确认它在真实装载路径下解析得到——装错位置或漏进 files 都会在这里露出来。
    if (!Array.isArray(body.holidaySets?.cn?.holidays) || body.holidaySets.cn.holidays.length === 0) {
      throw new Error(`节假日数据未随快照返回：${JSON.stringify(body.holidaySets)}`)
    }
    // 真实装载路径必须看到 2027 年的数据（数据文件覆盖 2026–2027）：装载期只读一次，
    // 更新数据后若不重启 host 半，旧进程里仍是上一版——这条断言能看出跑的是哪一版。
    if (!body.holidaySets.cn.holidays.some(date => String(date).startsWith('2027-'))) {
      throw new Error('快照里没有 2027 年节假日：host 半未重启或数据文件未更新')
    }
  })

  await test('子代理用量端点在真实装载路径下应答并优雅降级', async () => {
    // 端点要读四个内部面（sessions / sessionProjections / sessionProjectionCache /
    // sessionQuery）。这里在**真实进程**里确认路由确实注册上了、并且读不到时会
    // 如实回 reason 而不是抛 500——服务改名或签名变化都会在这里露出来。
    const empty = await fetchWithTimeout(SUBAGENTS)
    if (empty.status !== 200) throw new Error(`空 ids 期望 200，得到 ${empty.status}`)
    const emptyBody = await empty.json()
    if (emptyBody.ok !== true) throw new Error(`ok 不为 true：${JSON.stringify(emptyBody)}`)
    if (!Array.isArray(emptyBody.children) || emptyBody.children.length !== 0) {
      throw new Error(`空 ids 应回空数组：${JSON.stringify(emptyBody)}`)
    }

    const missing = await fetchWithTimeout(`${SUBAGENTS}?ids=does-not-exist`)
    if (missing.status !== 200) throw new Error(`未知会话期望 200，得到 ${missing.status}`)
    const missingBody = await missing.json()
    const row = missingBody.children?.[0]
    if (row === undefined) throw new Error(`应回一行：${JSON.stringify(missingBody)}`)
    if (row.id !== 'does-not-exist') throw new Error(`id 应原样带回：${row.id}`)
    if (row.rows !== null) throw new Error(`未知会话不该有用量行：${JSON.stringify(row)}`)
    // 原因要么是 `observe-failed: …`（会话不存在），要么是 `no-session`。关键是它
    // **不是** `no-query`：那说明 `sessionQuery` 这个服务在真实进程里解析得到。
    if (typeof row.reason !== 'string' || row.reason === '') {
      throw new Error(`读不到时必须给出原因：${JSON.stringify(row)}`)
    }
    if (row.reason === 'no-query') {
      throw new Error(`sessionQuery 服务缺失，子代理用量将永远读不到：${JSON.stringify(row)}`)
    }

    // 非回环 Host 被拒（与其它端点同一套守卫）。
    const foreign = await requestWithHost(`${SUBAGENTS}?ids=x`, 'evil.example.com')
    if (foreign !== 403) throw new Error(`非回环 Host 期望 403，得到 ${foreign}`)
    // 写入方法被拒。
    const posted = await fetchWithTimeout(SUBAGENTS, { method: 'POST' })
    if (posted.status !== 405) throw new Error(`POST 期望 405，得到 ${posted.status}`)

    const alive = await fetchWithTimeout(PRICING)
    if (alive.status !== 200) throw new Error('探测子代理端点后价目端点不再应答')
  })

  await test('辅助花费端点在真实装载路径下应答并优雅降级', async () => {
    // 端点读不到会话时也必须回 200 + 空统计，而不是 500：它是面板的轮询目标。
    const empty = await fetchWithTimeout(`${AUX}?session=process-probe-none`)
    if (empty.status !== 200) throw new Error(`空会话期望 200，得到 ${empty.status}`)
    const payload = await empty.json()
    if (payload.ok !== true || payload.session !== 'process-probe-none') {
      throw new Error(`响应不符：${JSON.stringify(payload)}`)
    }
    if (payload.searches?.total !== 0) throw new Error(`空会话搜索次数应为 0：${JSON.stringify(payload.searches)}`)
    if (payload.purposes === null || typeof payload.purposes !== 'object') {
      throw new Error(`purposes 应是对象：${JSON.stringify(payload.purposes)}`)
    }
    // 非回环 Host 被拒（与其它端点同一套守卫）。
    const foreign = await requestWithHost(`${AUX}?session=x`, 'evil.example.com')
    if (foreign !== 403) throw new Error(`非回环 Host 期望 403，得到 ${foreign}`)
  })

  await test('缺少动作头的写请求被拒绝且进程存活', async () => {
    const response = await fetchWithTimeout(PRICING, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entries: [] }),
    })
    if (response.status !== 403) throw new Error(`期望 403，得到 ${response.status}`)
    const alive = await fetchWithTimeout(PRICING)
    if (alive.status !== 200) throw new Error('拒绝写请求后端点不再应答')
  })

  await test('非法请求体返回 400 且进程存活', async () => {
    const response = await fetchWithTimeout(PRICING, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [ACTION_HEADER]: 'save' },
      body: '{ not json',
    })
    if (response.status !== 400) throw new Error(`期望 400，得到 ${response.status}`)
  })

  await test('非法价目表返回 400 而不是让进程退出', async () => {
    const response = await fetchWithTimeout(PRICING, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [ACTION_HEADER]: 'save' },
      body: JSON.stringify({ entries: [{ id: 'x', provider: 'p', model: '', prices: { peak: {} } }] }),
    })
    if (response.status !== 400) throw new Error(`期望 400，得到 ${response.status}`)
  })

  await test('非回环 Host 被拒绝', async () => {
    // Host 头是 DNS-rebinding 防线的一部分：连接落在本机但 Host 是外部域名时拒绝。
    const status = await requestWithHost('/api/token-fee/pricing', 'evil.example.com')
    if (status !== 403) throw new Error(`期望 403，得到 ${status}`)
  })

  await test('回环 Host 仍然放行', async () => {
    const status = await requestWithHost('/api/token-fee/pricing', `127.0.0.1:${PORT}`, { cookie: true })
    if (status !== 200) throw new Error(`期望 200，得到 ${status}`)
  })

  await test('reset 生效并回到内置价目', async () => {
    // 基线从端点现取，不硬编码内置条目数：内置表会随版本增删条目
    // （例如把 deepseek-account 的模型显式列进去），硬编码会让这条用例无谓地碎掉。
    const before = await (await fetchWithTimeout(PRICING)).json()
    const builtinCount = before.entries.length
    if (builtinCount === 0) throw new Error('内置条目为空，无法作为基线')
    const save = await fetchWithTimeout(PRICING, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [ACTION_HEADER]: 'save' },
      body: JSON.stringify({
        entries: [{
          id: 'probe',
          provider: 'my-gateway',
          model: 'glm-5',
          currency: 'CNY',
          prices: { peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 } },
        }],
      }),
    })
    if (save.status !== 200) throw new Error(`保存失败：${save.status}`)
    const saved = await save.json()
    if (saved.entries.length !== builtinCount + 1) {
      throw new Error(`期望 ${builtinCount + 1} 条，得到 ${saved.entries.length}`)
    }
    const reset = await fetchWithTimeout(RESET, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [ACTION_HEADER]: 'reset' },
      body: '{}',
    })
    if (reset.status !== 200) throw new Error(`reset 失败：${reset.status}`)
    const after = await reset.json()
    if (after.entries.length !== builtinCount) {
      throw new Error(`reset 后期望 ${builtinCount} 条内置，得到 ${after.entries.length}`)
    }
  })

  await test('全程结束后进程仍然存活', async () => {
    if (childExited !== null) {
      throw new Error(`子进程已退出（code ${childExited}）：\n${childOutput.trim().split('\n').slice(-8).join('\n')}`)
    }
    const response = await fetchWithTimeout(PRICING)
    if (response.status !== 200) throw new Error(`端点不再应答：${response.status}`)
  })
} finally {
  await stopChild()
  await cleanup()
}

for (const failure of failures) {
  console.error(`✗ ${failure.label}`)
  console.error(`  ${failure.error.stack ?? failure.error.message}`)
}
console.log(`\n${passed} 个用例通过，${failures.length} 个失败（进程级）`)
process.exit(failures.length === 0 ? 0 : 1)
