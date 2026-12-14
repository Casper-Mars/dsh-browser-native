/**
 * 运行时兼容探针：在**真的装上本包**的 dsh profile 上冷启动一次，断言
 * 8 个 browser tool 已注册。`dsh --dump-config` 只证明 patch 能组合，
 * 不证明插件 `apply()` 能跑通；服务契约或模块解析变更会在冷启动时暴露。
 *
 * 用法（由 dsh-compat.sh 调用，必须从 dsh 安装目录运行，裸导入才能解析）：
 *
 *   DSH_HOME=<临时目录> PROBE_PROFILE=compat node compat-probe.mjs
 *
 * 退出码：全 PASS 为 0，任一断言失败为 1，启动失败 / 超时为 1。
 *
 * 关停另设上限（PROBE_SHUTDOWN_TIMEOUT_MS，默认 3000ms）：等不到关停完成就打印
 * 一行说明，然后照常输出结论并退出。上限只决定「等多久不再等」，不改变断言
 * 口径与退出码——所有断言都在关停之前跑完。
 *
 * 本文件同时可被静态检查导入，因此顶层不得有副作用：只有直接执行时才跑探针主体。
 */
import process from 'node:process'
import { pathToFileURL } from 'node:url'

/** 期望由本包注册的工具（与 src/tools.ts 的 BROWSER_TOOL_NAMES 一致）。 */
export const EXPECTED_TOOLS = [
  'browser_navigate',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_screenshot',
  'browser_evaluate',
  'browser_viewport',
  'browser_close',
]

/**
 * 工具清单方法：dsh 0.2.x 的 ctx.tools 只有 `definitions(scope?, toolSet?)`，
 * dsh 0.3.0-rc.2 起改名并收窄为 `getAll(scope?)`（definitions 被移除）。
 * 按新→旧顺序取第一个存在的方法，两个都没有才算契约变更。
 */
const TOOL_LIST_METHODS = ['getAll', 'definitions']

const DEFAULT_TIMEOUT_MS = 90_000

/**
 * 关停等待上限。取值判据：
 *   - 下限：dsh 0.2.x 的正常关停是毫秒级，这个值要远大于它，别把正常关停误判成卡住；
 *   - 上限：dsh 0.3.0-rc.2 起 runProfile 的 shutdown() 迟迟不 resolve，dsh 自己的兜底
 *     是 5s 后 process.exit() 强退整个进程，会把后面的结论行一起吞掉（dsh-compat.sh
 *     第 3 层正是靠「运行时探针全部通过」这一行判定通过）；所以必须早于 5s 拿回控制权。
 * 可用 PROBE_SHUTDOWN_TIMEOUT_MS 覆盖（调大时注意别越过 dsh 的 5s 兜底）。
 * 超时分支会打一行日志留痕，避免「关停卡死」被静默吞掉。
 */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 3_000

/** 读毫秒级超时环境变量；缺省或非法（非数字 / 负数）时回落到默认值。 */
function readTimeoutMs(raw, fallback) {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * 取 `ctx.tools` 上可用的工具清单方法名（新→旧）：dsh 0.3.x 的 `getAll()` 优先，
 * 0.2.x 的 `definitions()` 回退；两个都没有才算服务契约变更。抽出来便于直接测这三条分支。
 */
export function pickToolList(tools) {
  if (tools === undefined || tools === null) return undefined
  return TOOL_LIST_METHODS.find((method) => typeof tools[method] === 'function')
}

/** 契约变更时把 ctx.tools 现有的属性名列出来，省得排查时再跑一遍。 */
function describeProperties(tools) {
  try {
    const keys = Object.keys(tools)
    return `Object.keys=[${keys.join(', ')}]`
  } catch {
    return 'Object.keys 不可用'
  }
}

async function main() {
  const profile = process.env.PROBE_PROFILE ?? 'ci'
  const timeoutMs = Number(process.env.PROBE_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS)
  const shutdownTimeoutMs = readTimeoutMs(process.env.PROBE_SHUTDOWN_TIMEOUT_MS, DEFAULT_SHUTDOWN_TIMEOUT_MS)
  const failures = []

  const pass = (message) => console.log(`PASS ${message}`)
  const fail = (message) => {
    failures.push(message)
    console.log(`FAIL ${message}`)
  }

  // dsh 对插件加载失败是「记录错误 + 继续启动」，不会让 runProfile 抛错。
  // 只断言 skills / preset / tool 会漏掉「某个插件 never started」这种半启动状态，
  // 所以这里同时捕获启动期的插件加载错误，作为额外的硬闸门。
  const startupErrors = []
  const startupErrorPatterns = [
    /never started/i,
    /ERR_PACKAGE_PATH_NOT_EXPORTED/,
    /Cannot find package/i,
    /does not provide an export/i,
  ]
  const originalError = console.error
  const originalWarn = console.warn
  const captureStartupError = (...args) => {
    const line = args.map((arg) => (typeof arg === 'string' ? arg : String(arg))).join(' ')
    if (startupErrorPatterns.some((pattern) => pattern.test(line))) startupErrors.push(line)
  }
  console.error = (...args) => {
    captureStartupError(...args)
    originalError(...args)
  }
  console.warn = (...args) => {
    captureStartupError(...args)
    originalWarn(...args)
  }

  const timer = setTimeout(() => {
    console.error(`FAIL 冷启动超时（${timeoutMs}ms）：profile "${profile}" 未在限定时间内完成挂载`)
    process.exit(1)
  }, timeoutMs)

  const { runProfile } = await import('@deepseek-ai/dsh/lib/profile-boot.js')
  const environment = new Map(Object.entries(process.env).map(([key, value]) => [key, { value }]))

  let ctx
  let shutdown
  try {
    ;({ ctx, shutdown } = await runProfile({ environment, profile, patchFiles: [], args: [] }))
  } catch (error) {
    clearTimeout(timer)
    console.error = originalError
    console.warn = originalWarn
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    console.error(`FAIL profile "${profile}" 冷启动失败：${detail}`)
    process.exit(1)
  }

  console.error = originalError
  console.warn = originalWarn

  try {
    if (startupErrors.length > 0) {
      fail(`启动期有 ${startupErrors.length} 条插件加载错误：${startupErrors[0].slice(0, 240)}`)
    } else {
      pass('启动期无插件加载错误')
    }

    const tools = ctx.get('tools')
    const listTools = pickToolList(tools)
    if (tools === undefined || listTools === undefined) {
      const observed = tools === undefined ? 'ctx.tools 不存在' : `ctx.tools 现有属性：${describeProperties(tools)}`
      fail(
        `ctx.tools 缺失或缺少 ${TOOL_LIST_METHODS.map((method) => `${method}()`).join(' / ')}：dsh-tools 服务契约可能已变更（${observed}）`,
      )
    } else {
      console.log(`[probe] 工具清单取自 ctx.tools.${listTools}()`)
      const names = new Set(tools[listTools]().map((tool) => tool.name))
      const missing = EXPECTED_TOOLS.filter((name) => !names.has(name))
      if (missing.length === 0) {
        pass(`8 个 browser tool 已注册：${EXPECTED_TOOLS.join(', ')}`)
      } else {
        fail(`缺少已注册工具：${missing.join(', ')}`)
      }
    }
  } catch (error) {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    fail(`探针断言抛错：${detail}`)
  } finally {
    clearTimeout(timer)
    let shutdownSettled = false
    let shutdownTimer
    try {
      await Promise.race([
        Promise.resolve(shutdown?.shutdown(failures.length === 0 ? 0 : 1)).then(() => {
          shutdownSettled = true
        }),
        new Promise((resolve) => {
          shutdownTimer = setTimeout(() => {
            console.log(`[probe] shutdown 在 ${shutdownTimeoutMs}ms 内未完成，放弃等待，继续输出结论`)
            resolve()
          }, shutdownTimeoutMs)
          shutdownTimer.unref?.()
        }),
      ])
    } catch (error) {
      // 关停失败不覆盖断言结论，但要留痕：静默吞掉会让「关停坏了」看不出来
      const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
      console.error(`[probe] 关停抛错（不影响断言结论）：${detail}`)
    } finally {
      clearTimeout(shutdownTimer)
    }
    if (shutdownSettled) console.log('[probe] shutdown 已正常完成')
  }

  if (failures.length > 0) {
    console.error(`\n兼容探针失败：${failures.length} 项断言未通过`)
    process.exit(1)
  }
  console.log('\n运行时探针全部通过')
  process.exit(0)
}

const entry = process.argv[1]
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  await main()
}
