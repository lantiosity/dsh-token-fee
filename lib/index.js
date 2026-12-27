/**
 * dsh-token-fee — host 半。
 *
 * 两件事：
 *   1. 注册一个会话投影 `tokenFee`，把每次模型调用的计费用量按
 *      `(provider, model, 时段)` 折叠成整段日志的累计值，供 Web 客户端读取。
 *   2. 注册两个仅限回环的端点，让客户端读写用户价目表文件
 *      `<DSH_HOME>/token-fee.json`。
 *
 * 费用金额不在 host 计算：投影只携带 token 桶，客户端拿到同一份价目表后自行
 * 换算，因此改价格无需重启，也不会让持久化的投影缓存失效。
 *
 * @module @lantiosity/dsh-token-fee
 */

import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import {
  BUCKET_KEYS,
  BUILTIN_PRICING,
  BUILTIN_SEARCH_PRICES,
  BUILTIN_SCHEDULES,
  DEFAULT_CURRENCY,
  assertCurrencyCode,
  matchEntry,
  mergeExchangeRates,
  mergePricingLayers,
  mergeSearchPrices,
  normalizeHolidaySets,
  normalizeExchangeRates,
  normalizeSearchPrices,
  sameExchangeRates,
  sameSearchPrices,
  tariffOf,
  validatePricing,
  validateSchedules,
} from './pricing.js'

/** Cordis 插件名。 */
export const name = 'token-fee'

/** 价目表读写端点（精确路由，先于连接插件的 `/api` 前缀处理器命中）。 */
export const PRICING_PATH = '/api/token-fee/pricing'

/** 恢复内置价目表的端点（删除用户文件）。 */
export const PRICING_RESET_PATH = '/api/token-fee/pricing/reset'

/**
 * 读取其它会话（子代理）用量行的端点。
 *
 * 子代理跑在自己的会话里，用量不会出现在父会话的事件流中，因此父会话的投影天然
 * 只统计自己。这个端点按会话 id 取回子会话的 `tokenFee` 行，客户端再折进当前会话
 * 的合计。只读、只回环，因此不需要写操作那个自定义请求头。
 */
export const SUBAGENTS_PATH = '/api/token-fee/subagents'

/** 辅助花费（自动审核 / 搜索）统计端点。 */
export const AUX_PATH = '/api/token-fee/aux'

/** 一次最多查询多少个子会话：数量由会话里的子代理决定，这里只挡异常放大。 */
const MAX_SUBAGENT_IDS = 64

/**
 * 递归收集子代理子树的深度上限。
 *
 * `subagentCatalog` 只登记直接子会话，孙代要自己往下走。正常调用树只有 1–2 层，
 * 这里给一个宽裕的上限：既能覆盖 workflow 式的多层委派，又能防住异常深的链与回环
 * （回环另有 seen 集合兜底）。
 */
const MAX_SUBAGENT_DEPTH = 4

/** 写操作必须携带的自定义请求头；它让浏览器把请求当成非简单请求，从而挡掉跨站伪造。 */
const ACTION_HEADER = 'x-dsh-token-fee-action'

/** 请求体上限：价目表是人工维护的小文件。 */
const MAX_BODY_BYTES = 512 * 1024

/** 投影折叠语义的版本；折叠逻辑变化时必须递增。 */
const FOLD_VERSION = 3

/** 表指纹的进位基数，保证 `FOLD_VERSION * REVISION_SCALE + 指纹` 仍是安全整数。 */
const REVISION_SCALE = 1e9

/**
 * 有效价目表的内容指纹（32 位）。
 *
 * 只覆盖**影响折叠语义**的字段：条目顺序/条数、`provider` / `model`（决定匹配哪一条）、
 * 有没有 `offPeak`（决定 `tariff` 是 peak/offPeak 还是 flat），以及解析后的调度
 * （时区、高峰星期、高峰窗口、节假日与调休日期）。
 *
 * `prices`、`currency`、`note`、`source`、`id` **不在**指纹里：它们只影响展示时的金额
 * 换算，不改变每个用量样本被归到哪个时段。旧实现对整份条目做哈希，于是改一个单价
 * 或一句备注都会让 `projectionVersion()` 变化，进而作废**所有会话**的检查点并触发
 * 从 `seq 0` 的全量重折——长会话上这是可感知的卡顿，与「价格只是展示层换算」的
 * 设计初衷相反。
 * @param entries - 归一化后的条目数组。
 * @returns 32 位无符号整数。
 */
function tableRevision(entries) {
  const signature = entries.map(entry => ({
    provider: entry.provider,
    model: entry.model,
    split: entry.prices.offPeak !== undefined,
    schedule: entry.schedule === null
      ? null
      : {
        timezone: entry.schedule.timezone,
        peakDays: entry.schedule.peakDays,
        peakWindows: entry.schedule.peakWindows,
        holidays: entry.schedule.holidays ?? [],
        workdays: entry.schedule.workdays ?? [],
      },
  }))
  return createHash('sha256').update(JSON.stringify(signature)).digest().readUInt32BE(0)
}

//#region 配置

/** 用户价目表文件的默认位置。 */
export function defaultPricingFile() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'token-fee.json')
}

/** 本插件承认的配置键；其余键在装载期报错而不是被静默忽略。 */
const CONFIG_KEYS = new Set(['displayCurrency', 'exchangeRates', 'pricingFile', 'pricing', 'schedules'])

/**
 * 插件配置的 Standard Schema 校验器。
 *
 * cordis 只要求 `Config['~standard'].validate`（`vendor/cordis/src/fiber.ts:53`：
 * 同步返回 `{ value }` 或 `{ issues }`），因此这里手写一个符合该规范的对象，
 * 而不是 `import '@deepseek-ai/schemastery'`：本插件以 link 方式安装，Node 从
 * 插件真实路径逐级向上找 `node_modules`，够不到 `$DSH_HOME/profiles/node_modules`，
 * 引入那个包会让插件在装载期直接失败（已实测 `ERR_MODULE_NOT_FOUND`）。
 *
 * schema 负责结构、类型、默认值与未知键；跨字段规则（价目条目引用命名调度）
 * 由 {@link resolveConfig} 承担，Standard Schema 表达不了它。
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: '@lantiosity/dsh-token-fee',
    /**
     * 校验并填默认值。
     * @param value - `cordis.yml` 中该条目的 `config`。
     * @returns 通过时为 `{ value }`，否则为 `{ issues }`。
     */
    validate(value) {
      if (value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value))) {
        return { issues: [{ message: 'token-fee: config 必须是对象' }] }
      }
      const source = value ?? {}
      const issues = []
      for (const key of Object.keys(source)) {
        if (!CONFIG_KEYS.has(key)) {
          issues.push({ message: `token-fee: 未知配置项 ${JSON.stringify(key)}；可用：${[...CONFIG_KEYS].join('、')}` })
        }
      }
      const displayCurrency = source.displayCurrency ?? DEFAULT_CURRENCY
      try {
        assertCurrencyCode(displayCurrency, 'token-fee: displayCurrency')
      } catch (error) {
        issues.push({ message: String(error?.message ?? error) })
      }
      if (source.exchangeRates !== undefined && source.exchangeRates !== null) {
        try {
          normalizeExchangeRates(source.exchangeRates, displayCurrency)
        } catch (error) {
          issues.push({ message: `token-fee: ${String(error?.message ?? error)}` })
        }
      }
      if (source.pricingFile !== undefined && (typeof source.pricingFile !== 'string' || source.pricingFile.trim() === '')) {
        issues.push({ message: 'token-fee: pricingFile 必须是非空路径字符串' })
      }
      if (source.schedules !== undefined && source.schedules !== null) {
        try {
          validateSchedules(source.schedules, 'token-fee: schedules', HOLIDAY_SETS)
        } catch (error) {
          issues.push({ message: String(error?.message ?? error) })
        }
      }
      if (source.pricing !== undefined && source.pricing !== null) {
        try {
          validatePricing(
            source.pricing,
            'token-fee: pricing',
            mergeSchedules(BUILTIN_SCHEDULES, source.schedules),
            HOLIDAY_SETS,
          )
        } catch (error) {
          issues.push({ message: String(error?.message ?? error) })
        }
      }
      return issues.length > 0 ? { issues } : { value: { ...source, displayCurrency } }
    },
  },
}

/** 解析插件配置；未配置的字段回落到默认值，非法值直接抛错（fail loud）。 */
export function resolveConfig(raw) {
  const source = raw === null || raw === undefined || typeof raw !== 'object' ? {} : raw
  const rawCurrency = source.displayCurrency
  const displayCurrency = rawCurrency === undefined
    ? DEFAULT_CURRENCY
    : assertCurrencyCode(rawCurrency, 'token-fee: displayCurrency')
  const rawFile = source.pricingFile
  if (rawFile !== undefined && (typeof rawFile !== 'string' || rawFile.trim() === '')) {
    throw new Error('token-fee: pricingFile 必须是非空路径字符串')
  }
  const file = rawFile === undefined ? defaultPricingFile() : resolvePricingFile(rawFile.trim())
  return {
    displayCurrency,
    exchangeRates: normalizeExchangeRates(source.exchangeRates, displayCurrency),
    pricingFile: file,
    schedules: source.schedules === undefined || source.schedules === null
      ? null
      : validateSchedules(source.schedules, 'token-fee config.schedules', HOLIDAY_SETS),
    pricing: source.pricing === undefined || source.pricing === null
      ? null
      : validatePricing(source.pricing, 'token-fee config.pricing', mergeSchedules(BUILTIN_SCHEDULES, source.schedules), HOLIDAY_SETS),
  }
}

/**
 * 读取随包发布的节假日数据。
 *
 * `data/cn-holidays.json` 是**静态包数据**（年度更新靠改文件，不靠运行时配置），
 * 因此进程内同步读一次当常量用：Config 校验与投影注册都跑在装载期，两者都必须
 * 同步拿到它，异步读会让 `stateVersion` 在注册时还拿不到表指纹。
 *
 * 读不到就直接抛：这个文件随包发布，缺失说明安装不完整（`files` 与 CI 的载荷
 * 核对都盯着它），静默退化成「没有节假日」会让高峰判定悄悄算错。
 *
 * 缺 `sets` 键同样直接抛：`normalizeHolidaySets(undefined)` 会**安静地**返回空集合表，
 * 于是内置 `cn` 引用解析成一个没有日期的集合，高峰判定退化成纯工作日——正是上面
 * 那句注释说的「悄悄算错」。文件残缺必须让人立刻看到，而不是把 2026 春节按高峰计。
 * @returns 归一化后的节假日集合表。
 */
function loadHolidaySets() {
  const raw = readFileSync(new URL('../data/cn-holidays.json', import.meta.url), 'utf8')
  const sets = JSON.parse(raw)?.sets
  if (sets === undefined || sets === null) {
    throw new Error('data/cn-holidays.json 缺少 sets 段：节假日数据不完整，拒绝以「没有节假日」继续')
  }
  return normalizeHolidaySets(sets, 'data/cn-holidays.json sets')
}

/** 内置节假日集合；进程内只读一次。 */
const HOLIDAY_SETS = loadHolidaySets()

/** 按名字合并多层命名调度表，后出现的层覆盖先出现的层。 */
function mergeSchedules(...layers) {
  const result = {}
  for (const layer of layers) {
    if (layer === null || layer === undefined) continue
    for (const [key, value] of Object.entries(layer)) result[key] = value
  }
  return validateSchedules(result, 'schedules', HOLIDAY_SETS)
}

/** 相对路径按 `DSH_HOME` 解析，绝对路径原样使用。 */
function resolvePricingFile(value) {
  if (isAbsolute(value)) return value
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, value)
}

//#endregion

//#region 价目表装载

/**
 * 有效价目表：内置层 → 用户文件层 → 插件配置层，后者覆盖前者。命名调度表按同样
 * 的顺序合并，因此用户可以覆盖内置的 `deepseek` 规则或新增自己的规则。
 *
 * 文件带 mtime 缓存，读取端点每次触达时最多做一次 `stat`，因此手工编辑
 * `token-fee.json` 后无需重启即可生效。
 */
export class PricingStore {
  /**
   * @param config - 已解析的插件配置。
   */
  constructor(config) {
    this.config = config
    this.fileEntries = []
    /** 落盘时的原始条目数组（未归一化）。 */
    this.rawFileEntries = []
    this.fileSchedules = null
    /** 文件层自己的汇率表（配置层可以覆盖，但保存时要写回这一层）。 */
    this.fileExchangeRates = Object.freeze({})
    /** 生效的汇率表：文件层叠加配置层。 */
    this.exchangeRates = mergeExchangeRates(this.fileExchangeRates, config.exchangeRates)
    /** 用户文件里的搜索单价（按搜索提供方 id）；不在文件里的提供方沿用内置价。 */
    this.fileSearchPrices = Object.freeze({})
    /** 生效的搜索单价 = 内置价叠加文件层。 */
    this.searchPrices = mergeSearchPrices(BUILTIN_SEARCH_PRICES, this.fileSearchPrices)
    this.fileExists = false
    this.fileMtimeMs = -1
    this.fileError = null
    /** 有效表的内容指纹；每次重建时重算，变了就通知监听者。 */
    this.revision = 0
    this.revisionListeners = new Set()
    /** 写盘队列：见 {@link PricingStore#save}，并发保存必须串行。 */
    this.writeQueue = Promise.resolve()
    this.schedules = mergeSchedules(BUILTIN_SCHEDULES, config.schedules)
    this.entries = mergePricingLayers([BUILTIN_PRICING, config.pricing], this.schedules, HOLIDAY_SETS)
          this.revision = tableRevision(this.entries)
  }

  /**
   * 订阅「有效价目表变了」。
   *
   * 投影的 `stateVersion` 带着表指纹，价目表一变就重新注册，持久化检查点因此版本
   * 不匹配，整段日志会按新表重折——历史样本的时段归属跟着新规则走。
   * @param listener - 表内容变化时调用。
   * @returns 退订函数。
   */
  onChange(listener) {
    this.revisionListeners.add(listener)
    return () => {
      this.revisionListeners.delete(listener)
    }
  }

  /**
   * 投影状态版本：折叠语义版本与有效价目表指纹的组合。
   *
   * 折叠会把「这个样本属于哪个时段」写进状态，而那是一个纯粹由价目表决定的派生
   * 值。把它烘进持久化检查点意味着改规则/补价格都改不动历史；把表指纹并进
   * `stateVersion` 之后，检查点随表失效，历史因此能自己算对。
   *
   * 指纹先对 {@link REVISION_SCALE} 取模再相加：指纹是 32 位哈希，上界 4294967295，
   * 而 `REVISION_SCALE` 只取 1e9，**约 77% 的指纹大于它**——不取模的话，指纹会
   * 溢出到高一档 `FOLD_VERSION` 的区间，两个不同的 (折叠版本, 指纹) 组合会算出同一个
   * `stateVersion`，检查点因此不会失效。
   * 上限约 7.3e9，仍是安全整数。
   * @returns 可直接用作 `stateVersion` 的整数。
   */
  projectionVersion() {
    return FOLD_VERSION * REVISION_SCALE + (this.revision % REVISION_SCALE)
  }

  /** 重新读取用户文件（mtime 未变化时直接返回缓存结果）。 */
  async refresh() {
    let info = null
    try {
      info = await stat(this.config.pricingFile)
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.fileError = `无法读取价目表文件：${String(error?.message ?? error)}`
        return
      }
    }
    if (info === null) {
      if (this.fileExists || this.fileMtimeMs !== -1) {
        this.fileExists = false
        this.fileMtimeMs = -1
        this.fileEntries = []
        this.rawFileEntries = []
        this.fileSchedules = null
        this.fileSearchPrices = Object.freeze({})
        this.fileError = null
        this.rebuild()
      }
      return
    }
    if (this.fileExists && info.mtimeMs === this.fileMtimeMs) return
    try {
      const parsed = JSON.parse(await readFile(this.config.pricingFile, 'utf8'))
      const list = Array.isArray(parsed) ? parsed : parsed?.entries
      const schedules = Array.isArray(parsed) || parsed?.schedules === undefined || parsed.schedules === null
        ? null
        : validateSchedules(parsed.schedules, 'token-fee.json schedules', HOLIDAY_SETS)
      // 汇率也是用户文件的一层：写在这里改完即生效，不用重启。
      const rates = Array.isArray(parsed) || parsed?.exchangeRates === undefined || parsed.exchangeRates === null
        ? Object.freeze({})
        : normalizeExchangeRates(parsed.exchangeRates, this.config.displayCurrency)
      // 每次搜索的单价（可选）：与汇率一样属于展示层，但同样写在用户文件里。
      const searchPrices = Array.isArray(parsed) ? Object.freeze({}) : normalizeSearchPrices(parsed.searchPrices)
      const merged = mergeSchedules(BUILTIN_SCHEDULES, schedules, this.config.schedules)
      this.fileEntries = validatePricing(list, 'token-fee.json entries', merged, HOLIDAY_SETS)
      // 归一化会把 `schedule: "my-peak"` 展开成内联对象。编辑草稿必须拿原始层，
      // 否则每次经 UI 保存都会把命名引用改写成 inline-N 副本，并让引用集合落空。
      this.rawFileEntries = Array.isArray(list) ? list : []
      this.fileSchedules = schedules
      this.fileExchangeRates = rates
      this.fileSearchPrices = searchPrices
      this.fileError = null
    } catch (error) {
      this.fileEntries = []
      this.rawFileEntries = []
      this.fileSchedules = null
      this.fileExchangeRates = Object.freeze({})
      this.fileSearchPrices = Object.freeze({})
      this.fileError = `价目表文件无效：${String(error?.message ?? error)}`
    }
    this.fileExists = true
    this.fileMtimeMs = info.mtimeMs
    this.rebuild()
  }

  /** 用当前三层重建有效表；内容变了就通知订阅者。 */
  rebuild() {
    this.schedules = mergeSchedules(BUILTIN_SCHEDULES, this.fileSchedules, this.config.schedules)
    this.entries = mergePricingLayers([BUILTIN_PRICING, this.fileEntries, this.config.pricing], this.schedules, HOLIDAY_SETS)
    // 汇率**不进** `tableRevision`：它只影响展示，不影响折叠语义。放进去会让改一次
    // 汇率就把所有会话的检查点作废、白折一遍历史。但汇率变了仍要通知订阅者，
    // 否则面板上的折算合计要等下次重启才更新。
    const nextRates = mergeExchangeRates(this.fileExchangeRates, this.config.exchangeRates)
    const ratesChanged = !sameExchangeRates(this.exchangeRates, nextRates)
    this.exchangeRates = nextRates
    // 搜索单价同理：只影响展示，不进折叠指纹，但变了要通知订阅者。
    const nextSearchPrices = mergeSearchPrices(BUILTIN_SEARCH_PRICES, this.fileSearchPrices)
    const searchPricesChanged = !sameSearchPrices(this.searchPrices, nextSearchPrices)
    this.searchPrices = nextSearchPrices
    const next = tableRevision(this.entries)
    if (next === this.revision && !ratesChanged && !searchPricesChanged) return
    this.revision = next
    for (const listener of [...this.revisionListeners]) listener()
  }

  /**
   * 覆盖写入用户文件并立即重建有效表。
   *
   * **写盘串行化**：Windows 上把临时文件 `rename` 到一个正被另一个写者占用的目标会
   * 以 `EPERM` 失败（POSIX 的 `rename` 是原子替换，Windows 不是），同进程里两次并发
   * 保存因此可能直接抛错——用户在界面上连点两次「保存」就能撞到。排队执行后，每次
   * 调用仍拿到属于自己那次的结果，失败也不会卡住后面的写入。
   */
  async save(payload) {
    const queued = this.writeQueue.then(async () => {
      await mkdir(dirname(this.config.pricingFile), { recursive: true })
      // 临时名还带随机后缀：只带 pid 时两次写会撞同一个文件名，互相截断。
      const temp = `${this.config.pricingFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
      await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      await rename(temp, this.config.pricingFile)
      this.fileMtimeMs = -1
      await this.refresh()
    })
    this.writeQueue = queued.then(() => {}, () => {})
    await queued
  }

  /**
   * 删除用户文件，回到内置 + 配置层。
   *
   * 与 `save` 共用同一条写队列：两个标签页同时「保存」和「恢复内置」时，删除与写入
   * 的相对顺序必须是确定的，否则可能出现「刚删掉的又被写回来」。
   */
  async reset() {
    const queued = this.writeQueue.then(async () => {
      await rm(this.config.pricingFile, { force: true })
      // 自行清空而不是交给 refresh：文件已不存在，refresh 的 mtime 分支不会再
      // 触发清理，残留的条目会继续生效。
      this.fileEntries = []
      this.rawFileEntries = []
      this.fileSchedules = null
      this.fileExchangeRates = Object.freeze({})
      this.fileSearchPrices = Object.freeze({})
      this.fileExists = false
      this.fileMtimeMs = -1
      this.fileError = null
      this.rebuild()
    })
    this.writeQueue = queued.then(() => {}, () => {})
    await queued
  }

  /** 客户端与端点共用的快照。 */
  snapshot() {
    return {
      displayCurrency: this.config.displayCurrency,
      // **生效的**汇率表 = 文件层叠加配置层（配置层胜出）。并列展示不依赖它，
      // 只在算「折算合计」时才需要。
      exchangeRates: this.exchangeRates,
      // 生效的搜索单价（按搜索提供方 id；内置价叠加文件层）。
      searchPrices: this.searchPrices,
      // 内置搜索单价（只读，供编辑器展示「内置价」）。
      builtinSearchPrices: BUILTIN_SEARCH_PRICES,
      entries: this.entries,
      builtin: BUILTIN_PRICING,
      schedules: this.schedules,
      builtinSchedules: BUILTIN_SCHEDULES,
      // 日历数据的集合名与展示名，供编辑器列出可选项；日期本身已展开进各条调度。
      holidaySets: HOLIDAY_SETS,
      file: {
        path: this.config.pricingFile,
        exists: this.fileExists,
        // 归一化层：计价与只读展示用（价格已转成数字、调度已展开）。
        entries: this.fileEntries,
        // 原始层：编辑器草稿用，保留条目对命名调度的字符串引用。
        rawEntries: this.rawFileEntries,
        schedules: this.fileSchedules,
        // 文件**自己**那份汇率：保存时要原样写回这一层，而不是把配置层的值
        // 落进文件（那会把管理员配置悄悄固化到用户文件里）。
        exchangeRates: this.fileExchangeRates,
        searchPrices: this.fileSearchPrices,
        error: this.fileError,
      },
      // 配置层那份汇率，供编辑器说明「哪条来自 cordis.yml、覆盖了文件里的值」。
      configExchangeRates: this.config.exchangeRates,
      configEntryCount: this.config.pricing?.length ?? 0,
    }
  }
}

//#endregion

//#region 辅助花费（自动审核 / 搜索）

/**
 * 辅助花费账本。
 *
 * 记录会话里由插件捕获、但**不体现在会话日志用量里**的模型花费：
 *   - `purposes`：带 `purpose` 的辅助模型调用（自动审核等）。它们经 `ctx.llm` 的
 *     `llm/stream` 瀑布被截到精确的 usage 分片；DSH 不会把它们的用量写进会话日志，
 *     投影因此看不到。
 *   - `searches`：`web_search` 发起的查询次数（每条查询 = 一次搜索请求），按搜索
 *     提供方 id 拆分。DSH 0.4 不记录搜索的 token 用量，这里只统计次数；金额由
 *     client 按生效的 `searchPrices`（内置价 + 文件层，按提供方各自计价）换算。
 *
 * 账本按会话 id 累积，并持久化到价目表文件旁的 `token-fee-aux.json`；只有 host 进程
 * 在运行期间捕获到的调用会被计入（DSH 不提供历史回填）。
 */
const AUX_VERSION = 1
const AUX_MAX_SESSIONS = 400
const AUX_SAVE_DEBOUNCE_MS = 500

/** 辅助花费侧车文件的路径（与价目表文件同目录）。 */
function auxLedgerPath(pricingFile) {
  return join(dirname(pricingFile), 'token-fee-aux.json')
}

/** 空会话条目。 */
function emptyAuxSession() {
  return { updatedAt: 0, purposes: {}, searches: { total: 0, byProvider: {} } }
}

/** 某会话在给定时刻命中的条目的时段标签；没条目 / 无空闲价时为 `flat`。 */
function tariffAtForStore(store, provider, model, time) {
  const entry = matchEntry(store.entries, provider, model)
  return entry === null || entry.prices.offPeak === undefined || entry.schedule === null
    ? 'flat'
    : tariffOf(entry, time)
}

/** 从 `TokenUsage` 取四个桶（缺失按 0；非法值丢弃）。 */
function bucketsOfUsage(usage) {
  if (usage === null || typeof usage !== 'object') return zeroBuckets()
  const source = bucketsFrom(usage)
  const result = {}
  for (const bucket of BUCKET_KEYS) {
    const value = source[bucket]
    result[bucket] = Number.isFinite(value) && value >= 0 ? value : 0
  }
  return result
}

/**
 * 辅助花费账本（按会话累计，落盘到 token-fee-aux.json）。
 */
export class AuxLedger {
  /** @param file - 侧车文件路径。 */
  constructor(file) {
    this.file = file
    this.sessions = {}
    this.timer = null
    this.writeQueue = Promise.resolve()
    this.load()
  }

  /** 从磁盘读取；文件缺失或损坏时按空账本继续（不阻断插件装载）。 */
  load() {
    let raw = null
    try {
      raw = readFileSync(this.file, 'utf8')
    } catch {
      raw = null
    }
    if (raw === null) return
    try {
      const parsed = JSON.parse(raw)
      const sessions = parsed?.sessions
      if (parsed?.version !== AUX_VERSION || sessions === null || typeof sessions !== 'object') return
      for (const [id, entry] of Object.entries(sessions)) {
        if (entry === null || typeof entry !== 'object') continue
        this.sessions[id] = {
          updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
          purposes: entry.purposes !== null && typeof entry.purposes === 'object' ? entry.purposes : {},
          searches: entry.searches !== null && typeof entry.searches === 'object'
            ? { total: entry.searches.total ?? 0, byProvider: entry.searches.byProvider ?? {} }
            : { total: 0, byProvider: {} },
        }
      }
    } catch {
      // 侧车文件损坏：丢弃重来，用户只是少了辅助花费的历史统计。
    }
  }

  /** 取（或建）某会话的条目，并在超量时修剪最旧的会话。 */
  ensure(sessionId, time) {
    let entry = this.sessions[sessionId]
    if (entry === undefined) {
      entry = emptyAuxSession()
      this.sessions[sessionId] = entry
      const ids = Object.keys(this.sessions)
      if (ids.length > AUX_MAX_SESSIONS) {
        ids.sort((a, b) => (this.sessions[a].updatedAt ?? 0) - (this.sessions[b].updatedAt ?? 0))
        for (const id of ids.slice(0, ids.length - AUX_MAX_SESSIONS)) delete this.sessions[id]
      }
    }
    entry.updatedAt = time
    return entry
  }

  /**
   * 记一次辅助模型调用的用量（同一 purpose + provider + model + tariff 的行累加）。
   * @param sessionId - 会话 id。
   * @param record - `{ purpose, provider, model, tariff, buckets, time }`。
   */
  recordPurpose(sessionId, record) {
    try {
      const entry = this.ensure(sessionId, record.time)
      const slot = entry.purposes[record.purpose] ?? (entry.purposes[record.purpose] = { calls: 0, rows: [] })
      slot.calls += 1
      const row = slot.rows.find(item => item.provider === record.provider
        && item.model === record.model
        && item.tariff === record.tariff)
      if (row === undefined) {
        slot.rows.push({ provider: record.provider, model: record.model, tariff: record.tariff, ...record.buckets })
      } else {
        for (const bucket of BUCKET_KEYS) row[bucket] = (row[bucket] ?? 0) + (record.buckets[bucket] ?? 0)
      }
      this.scheduleSave()
    } catch {
      // 统计失败不应影响模型调用本身。
    }
  }

  /**
   * 记若干次搜索请求。
   * @param sessionId - 会话 id。
   * @param providerId - 搜索提供方 id（未知时为 `unknown`）。
   * @param count - 查询条数。
   * @param time - 时间戳（毫秒）。
   */
  recordSearch(sessionId, providerId, count, time) {
    try {
      const entry = this.ensure(sessionId, time)
      entry.searches.total += count
      entry.searches.byProvider[providerId] = (entry.searches.byProvider[providerId] ?? 0) + count
      this.scheduleSave()
    } catch {
      // 同上。
    }
  }

  /** 某会话的统计快照（没有记录时返回空条目）。 */
  snapshot(sessionId) {
    const entry = this.sessions[sessionId]
    return entry === undefined ? emptyAuxSession() : JSON.parse(JSON.stringify(entry))
  }

  /** 延迟合并写盘。 */
  scheduleSave() {
    if (this.timer !== null) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.save()
    }, AUX_SAVE_DEBOUNCE_MS)
    if (typeof this.timer?.unref === 'function') this.timer.unref()
  }

  /** 立即写盘（串行，临时文件 + 原子替换）。 */
  async save() {
    const payload = JSON.stringify({ version: AUX_VERSION, sessions: this.sessions }, null, 2) + '\n'
    this.writeQueue = this.writeQueue.then(async () => {
      await mkdir(dirname(this.file), { recursive: true })
      const temp = this.file + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp'
      await writeFile(temp, payload, 'utf8')
      await rename(temp, this.file)
    }).catch(() => {})
    await this.writeQueue
  }

  /** 插件卸载时刷盘。 */
  flush() {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    return this.save()
  }
}

/** 搜索请求选中的搜索提供方 id（未知时返回 `unknown`）。 */
function searchProviderIdOf(ctx, exec) {
  try {
    const web = ctx.get('web')
    const llmProvider = exec?.agent?.model?.current?.()?.provider
    return web?.selectSearchProvider?.(llmProvider)?.id ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * 挂上辅助花费的两个监听（都是只读观察，包装器把分片 / 结果原样转发）：
 *   - `llm/stream` 瀑布：截取带 `purpose` 与 `sessionId` 的辅助模型调用的 usage 分片；
 *   - `tools/execute` 瀑布：统计 `web_search` 工具发起的查询数。
 * @param ctx - 插件上下文。
 * @param store - 价目表存储（给辅助调用定档）。
 * @param ledger - 辅助花费账本。
 */
function attachAuxHooks(ctx, store, ledger) {
  ctx.inject(['llm'], (scoped) => {
    scoped.on('llm/stream', (options, next) => {
      const purpose = typeof options?.purpose === 'string' ? options.purpose : null
      const sessionId = typeof options?.sessionId === 'string' ? options.sessionId : null
      if (purpose === null || sessionId === null) return next()
      const provider = typeof options?.provider === 'string' ? options.provider : 'unknown'
      const model = typeof options?.model === 'string' ? options.model : 'unknown'
      const inner = next()
      return (async function* observeAuxStream() {
        let usage = null
        try {
          for await (const chunk of inner) {
            if (chunk?.type === 'usage' && chunk.usage !== undefined) usage = chunk.usage
            yield chunk
          }
        } finally {
          if (usage !== null) {
            const time = Date.now()
            ledger.recordPurpose(sessionId, {
              purpose,
              provider,
              model,
              tariff: tariffAtForStore(store, provider, model, time),
              buckets: bucketsOfUsage(usage),
              time,
            })
          }
        }
      })()
    }, { global: true })
  })

  ctx.inject(['tools'], (scoped) => {
    scoped.on('tools/execute', async (exec, next) => {
      const result = await next()
      try {
        if (exec?.name === 'web_search') {
          const sessionId = exec?.agent?.session?.id
          const queries = exec?.arguments?.queries
          const count = Array.isArray(queries)
            ? new Set(queries.filter(query => typeof query === 'string' && query.trim() !== '')).size
            : 0
          if (typeof sessionId === 'string' && sessionId !== '' && count > 0) {
            ledger.recordSearch(sessionId, searchProviderIdOf(ctx, exec), count, Date.now())
          }
        }
      } catch {
        // 统计失败不影响工具结果。
      }
      return result
    }, { global: true })
  })
}

/**
 * `GET /api/token-fee/aux?session=<id>` → 该会话的辅助花费统计。
 * @param ledger - 辅助花费账本。
 * @param req - 请求。
 * @param res - 响应。
 */
async function handleAux(_store, ledger, req, res) {
  if (!isLoopbackRequest(req)) {
    json(res, 403, { ok: false, error: 'forbidden' })
    return
  }
  if (req.method !== 'GET') {
    json(res, 405, { ok: false, error: 'method-not-allowed' })
    return
  }
  const url = new URL(req.url ?? '/', 'http://localhost')
  const sessionId = url.searchParams.get('session') ?? ''
  json(res, 200, {
    ok: true,
    session: sessionId,
    ...ledger.snapshot(sessionId),
  })
}

//#region 会话投影

/** 一个用量行的四个桶归零。 */
function zeroBuckets() {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
}

/** 从一个 `TokenUsage` 取出四个计费桶。 */
function bucketsFrom(usage) {
  return {
    input: usage.inputTokens ?? 0,
    cacheRead: usage.cacheReadTokens ?? 0,
    cacheWrite: usage.cacheWriteTokens ?? 0,
    output: usage.outputTokens ?? 0,
  }
}

/** 两个桶对象相减，结果可能为负（替换旧样本时）。 */
function subtractBuckets(left, right) {
  const result = {}
  for (const bucket of BUCKET_KEYS) result[bucket] = (left?.[bucket] ?? 0) - (right?.[bucket] ?? 0)
  return result
}

/** 桶对象是否全为零。 */
function isZeroBuckets(value) {
  return BUCKET_KEYS.every(bucket => (value?.[bucket] ?? 0) === 0)
}

/** 两个桶对象是否完全相同。 */
function bucketsEqual(left, right) {
  return BUCKET_KEYS.every(bucket => (left?.[bucket] ?? 0) === (right?.[bucket] ?? 0))
}

/** 两个桶对象相加。 */
function addBuckets(left, right) {
  const result = {}
  for (const bucket of BUCKET_KEYS) result[bucket] = (left?.[bucket] ?? 0) + (right?.[bucket] ?? 0)
  return result
}

/** 用量行的聚合键。 */
function rowKey(provider, model, tariff) {
  return `${provider}\u0000${model}\u0000${tariff}`
}

/**
 * 一个持久事件携带的用量样本。
 *
 * `assistant/message` 直接带 `usage`；否则回退到事件流里最后一个 `usage`
 * 原始分片（`assistant/attempt` 走这条路径）。
 */
export function usageOf(event) {
  if (event?.type === 'assistant/message' && event.data?.usage !== undefined) return event.data.usage
  if (event?.type !== 'assistant/message' && event?.type !== 'assistant/attempt') return undefined
  let found
  for (const record of event.data?.stream ?? []) {
    if (record?.type !== 'chunk') continue
    if (record.chunk?.type === 'usage' && record.chunk.usage !== undefined) found = record.chunk.usage
  }
  return found
}

/** 从 `request/header` 事件读出路由。 */
function routeOfHeader(event) {
  const config = event.data?.header?.config
  if (config === undefined) return null
  return { provider: String(config.provider), model: String(config.model) }
}

/** 从 `request/context` 事件读出路由。 */
function routeOfContext(event) {
  const data = event.data
  if (data === undefined) return null
  return { provider: String(data.provider), model: String(data.model) }
}

/**
 * 构造 `tokenFee` 投影单元。
 *
 * 折叠语义与 `tokenUsage` 一致：同一 `(turn, step)` 的后续样本替换先前样本，
 * `llm/retry-started` 关闭该替换槽位，因此同一步骤中的重试会各自计费。差别只在
 * 于每个样本按当时的 `(provider, model)` 与事件时间所属时段分桶。
 *
 * @param store - 价目表存储，用于判定时段。
 * @returns 满足 `ctx.sessionProjections.register()` 契约的投影定义。
 */
export function createProjectionDefinition(store) {
  return {
    key: 'tokenFee',
    stateVersion: store.projectionVersion(),
    stateSchema: {
      parse(value) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
          throw new Error('tokenFee 状态必须是对象')
        }
        // 严格校验：DSH 用 `stateSchema.parse` 校验**恢复出来的检查点状态**，结构不符
        // 就抛错并由冷读层接住、整段重折。宽松的 schema 会把「抛错→全量重算」降级成
        // 「不抛→从错误的起点继续折」——将来任何一次改状态结构却忘记递增 FOLD_VERSION
        // 都会变成历史用量静默少算。因此三个字段必须存在且类型正确，缺一个就抛。
        for (const key of ['rows', 'route', 'last']) {
          if (!(key in value)) throw new Error(`tokenFee 状态缺少 ${key} 字段`)
        }
        const rows = {}
        const rawRows = value.rows
        if (rawRows === null || typeof rawRows !== 'object' || Array.isArray(rawRows)) {
          throw new Error('tokenFee 状态的 rows 必须是对象')
        }
        {
          for (const [key, row] of Object.entries(rawRows)) {
            if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new Error('tokenFee 状态行必须是对象')
            const buckets = {}
            for (const bucket of BUCKET_KEYS) {
              const count = row[bucket]
              if (!Number.isInteger(count) || count < 0) throw new Error(`tokenFee 状态行 ${bucket} 必须是非负整数`)
              buckets[bucket] = count
            }
            if (typeof row.provider !== 'string' || typeof row.model !== 'string') {
              throw new Error('tokenFee 状态行的 provider / model 必须是字符串')
            }
            if (row.tariff !== 'peak' && row.tariff !== 'offPeak' && row.tariff !== 'flat') {
              throw new Error('tokenFee 状态行的 tariff 必须是 peak / offPeak / flat')
            }
            rows[key] = {
              provider: row.provider,
              model: row.model,
              tariff: row.tariff,
              ...buckets,
            }
          }
        }
        const route = value.route
        const last = value.last
        const parsedRoute = route === null
          ? null
          : (typeof route === 'object' && !Array.isArray(route)
              && typeof route.provider === 'string' && typeof route.model === 'string'
            ? { provider: route.provider, model: route.model }
            : (() => { throw new Error('tokenFee 状态的 route 必须是 null 或含 provider / model 字符串的对象') })())
        const parseLastBuckets = (source) => {
          const parsed = {}
          if (source === null || typeof source !== 'object' || Array.isArray(source)) {
            throw new Error('tokenFee 状态的 last.buckets 必须是对象')
          }
          for (const bucket of BUCKET_KEYS) {
            const count = source[bucket]
            if (!Number.isInteger(count) || count < 0) throw new Error(`tokenFee 状态 last.${bucket} 必须是非负整数`)
            parsed[bucket] = count
          }
          return parsed
        }
        const parsedLast = last === null
          ? null
          : (typeof last === 'object' && !Array.isArray(last)
              && Number.isInteger(last.turn) && Number.isInteger(last.step) && typeof last.key === 'string'
            ? { turn: last.turn, step: last.step, key: last.key, buckets: parseLastBuckets(last.buckets) }
            : (() => { throw new Error('tokenFee 状态的 last 必须是 null 或含 turn / step / key / buckets 的对象') })())
        return { route: parsedRoute, rows, last: parsedLast }
      },
    },
    init: () => ({ route: null, rows: {}, last: null }),
    apply: (state, event) => {
      if (event.type === 'llm/retry-started') {
        return state.last !== null && state.last.turn === event.data.turn && state.last.step === event.data.step
          ? { ...state, last: null }
          : state
      }
      if (event.type === 'request/header') {
        const route = routeOfHeader(event)
        if (route === null || (state.route !== null && state.route.provider === route.provider && state.route.model === route.model)) {
          return state
        }
        return { ...state, route }
      }
      if (event.type === 'request/context') {
        const route = routeOfContext(event)
        if (route === null || (state.route !== null && state.route.provider === route.provider && state.route.model === route.model)) {
          return state
        }
        return { ...state, route }
      }
      if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return state
      const usage = usageOf(event)
      if (usage === undefined || state.route === null) return state
      const { turn, step } = event.data
      const { provider, model } = state.route
      const entry = matchEntry(store.entries, provider, model)
      // 兜底是 `'flat'` 而不是 `'peak'`：条目还不存在或只有统一单价时，两档价格在
      // 文件里根本不存在，把「不知道」记成高峰会让高峰用量凭空变大。
      const tariff = tariffOf(entry, event.time)
      const key = rowKey(provider, model, tariff)
      const buckets = bucketsFrom(usage)
      // 同一步骤的后续样本替换先前样本：先把它从所属行里减掉，再加回新样本。
      // 行本身可能聚合了多个步骤，因此必须减去上一个样本的桶而不是整行。
      const replacing = state.last !== null && state.last.turn === turn && state.last.step === step
        ? state.last
        : null
      // 无变化短路（与官方 `tokenUsage` 同口径）：同一步骤重放**完全相同**的用量时，
      // 先减后加的净效果为零，`rows` 与 `last` 都不会变。直接返回原引用，框架因此
      // 不会为这一帧发新投影、也不会写一次检查点。
      if (replacing !== null && replacing.key === key && bucketsEqual(replacing.buckets, buckets)) return state
      const rows = { ...state.rows }
      if (replacing !== null) {
        const current = rows[replacing.key]
        if (current !== undefined) {
          const remaining = subtractBuckets(current, replacing.buckets)
          if (isZeroBuckets(remaining)) delete rows[replacing.key]
          else rows[replacing.key] = { ...current, ...remaining }
        }
      }
      const merged = addBuckets(rows[key], buckets)
      if (isZeroBuckets(merged)) delete rows[key]
      else rows[key] = { provider, model, tariff, ...merged }
      return { route: state.route, rows, last: { turn, step, key, buckets } }
    },
    wire: {
      viewSchema: {
        parse(value) {
          if (value === null || typeof value !== 'object' || !Array.isArray(value.rows)) {
            throw new Error('tokenFee 视图必须是含 rows 数组的对象')
          }
          return value
        },
      },
      view: state => ({
        route: state.route,
        rows: Object.values(state.rows).map(row => ({
          provider: row.provider,
          model: row.model,
          tariff: row.tariff,
          input: row.input,
          cacheRead: row.cacheRead,
          cacheWrite: row.cacheWrite,
          output: row.output,
        })),
      }),
    },
  }
}

//#endregion

//#region HTTP 端点

/** 写一个 JSON 响应。 */
function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** 判断一个 socket 地址是否属于回环网段（IPv4 映射的 IPv6 会被归一化）。 */
export function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  const value = address.toLowerCase()
  if (value === '::1') return true
  const ipv4 = value.startsWith('::ffff:') ? value.slice(7) : value
  const octets = ipv4.split('.')
  return octets.length === 4
    && octets[0] === '127'
    && octets.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/** 解析 Host 头里的主机名，兼容带方括号的 IPv6 字面量。 */
function hostNameOf(value) {
  if (typeof value !== 'string') return null
  const host = value.trim().toLowerCase()
  if (host.startsWith('[')) {
    const close = host.indexOf(']')
    if (close <= 1) return null
    const suffix = host.slice(close + 1)
    if (suffix !== '' && !/^:\d+$/.test(suffix)) return null
    return host.slice(1, close)
  }
  const firstColon = host.indexOf(':')
  const lastColon = host.lastIndexOf(':')
  if (firstColon !== lastColon) return host
  if (lastColon === -1) return host.replace(/\.$/, '')
  if (!/^\d+$/.test(host.slice(lastColon + 1))) return null
  return host.slice(0, lastColon).replace(/\.$/, '')
}

/** 经本机反代（tailscale serve）到达时 Host 是 tailnet 域名，对端仍是 127.0.0.1。 */
const TRUSTED_PROXY_HOSTS = ['lantiosity.tailb92dd9.ts.net']

/** 请求是否来自回环（以对端 socket 为准，Host 头只作附加校验）。 */
function isLoopbackRequest(req) {
  const peer = req.socket?.remoteAddress
  if (!isLoopbackAddress(peer)) return false
  const host = hostNameOf(req.headers.host)
  return host === 'localhost' || isLoopbackAddress(host) || TRUSTED_PROXY_HOSTS.includes(host)
}

/** 读取并解析 JSON 请求体，超限或非法时返回 null。 */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return null
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

/**
 * 列出当前已配置的 provider 与其模型，供价格编辑器做输入建议。
 *
 * 结果只是建议：adapter 允许接受未列出的模型 id，因此客户端仍必须保持自由
 * 输入。`llm` 服务或某个路由的模型发现不可用时，该部分退化为空列表而不是
 * 让整个请求失败。
 * @param ctx - 端点所在的上下文。
 * @returns `[{ id, name, models: [{ id, name }] }]`，按 provider 注册顺序。
 */
async function listConfiguredRoutes(ctx) {
  const llm = ctx.get('llm')
  if (llm === undefined) return []
  let providers
  try {
    providers = llm.listProviders()
  } catch {
    // 路由建议是便利功能，服务异常不应让整个请求失败。
    return []
  }
  return Promise.all(providers.map(async (provider) => {
    let models = []
    try {
      models = (await llm.listModels(provider.id)).map(model => ({ id: model.id, name: model.name }))
    } catch {
      // 模型发现失败只影响建议列表，路由本身仍然可用。
      models = []
    }
    return { id: provider.id, name: provider.name, models }
  }))
}

/**
 * 路由建议的短 TTL 缓存。
 *
 * 路由建议只服务价格编辑器的输入联想，可 `llm.listModels(provider)` 可能要等适配器
 * 做模型发现（慢的几秒）。旧实现把它 `await` 在 `GET /api/token-fee/pricing` 里，
 * 于是**胶囊刷新价目表**也要跟着等——两件事本来无关。
 *
 * 现在 `/pricing` 只读缓存（未命中返回空数组并在后台刷新），建议由独立端点提供，
 * 编辑器打开时自己去取；30 秒内的重复请求直接命中。
 */
export const ROUTES_PATH = '/api/token-fee/routes'
const ROUTES_TTL_MS = 30_000

/** 建一个路由建议缓存（按插件实例隔离）。 */
function createRouteCache() {
  return { at: 0, routes: [], refreshing: null }
}

/**
 * 后台刷新路由建议；同一时刻只允许一个在途刷新。
 * @param ctx - 上下文。
 * @param cache - {@link createRouteCache} 的产物。
 * @returns 刷新完成的 Promise（已有在途时复用它）。
 */
function refreshRoutes(ctx, cache) {
  if (cache.refreshing !== null) return cache.refreshing
  cache.refreshing = listConfiguredRoutes(ctx).then((routes) => {
    cache.routes = routes
    cache.at = Date.now()
  }, () => {
    // 建议失败不影响价目表：保持旧值，下一轮再试。
  }).finally(() => {
    cache.refreshing = null
  })
  return cache.refreshing
}

/**
 * 读缓存；过期时在**后台**刷新（不阻塞调用方）。
 * @param ctx - 上下文。
 * @param cache - 路由缓存。
 * @returns 当前可用的路由建议（可能是空数组或上一版）。
 */
function peekRoutes(ctx, cache) {
  if (Date.now() - cache.at >= ROUTES_TTL_MS && cache.refreshing === null) void refreshRoutes(ctx, cache)
  return cache.routes
}

/**
 * 读缓存；过期时**等待**刷新完成（独立端点用，允许慢一点）。
 * @param ctx - 上下文。
 * @param cache - 路由缓存。
 * @returns 最新路由建议。
 */
async function ensureRoutes(ctx, cache) {
  if (Date.now() - cache.at < ROUTES_TTL_MS) return cache.routes
  await refreshRoutes(ctx, cache)
  return cache.routes
}

/**
 * 注册价目表相关端点。
 *
 * handler 必须把 Promise **返回**给 webserver：它用 `await route.handler(...)`
 * 并挂 `.catch()` 做 per-request 兜底。丢弃 Promise（`void handle…`）会让兜底
 * 失效，逃逸的 rejection 落到 app-boot 注册的全局 `unhandledRejection` 处理器，
 * 当前 DSH 版本在 webserver 外层还有 last-resort `.catch()`（回 400 纯文本、记日志），
 * 因此逃逸的 rejection 不会终止进程，但客户端只拿到不可读的 400。handler 仍然要返回
 * Promise 并自行兜住异常，把失败变成结构化 JSON。
 */
function registerEndpoints(ctx, store, makeDefinition, routeCache, auxLedger) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PRICING_PATH,
    handler: (req, res) => handlePricing(ctx, store, routeCache, req, res),
  }), 'token-fee: pricing route')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PRICING_RESET_PATH,
    handler: (req, res) => handleReset(store, req, res),
  }), 'token-fee: pricing reset route')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES_PATH,
    handler: (req, res) => handleRoutes(ctx, routeCache, req, res),
  }), 'token-fee: route suggestions')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SUBAGENTS_PATH,
    handler: (req, res) => handleSubagents(ctx, makeDefinition, req, res),
  }), 'token-fee: subagent usage route')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: AUX_PATH,
    handler: (req, res) => handleAux(store, auxLedger, req, res),
  }), 'token-fee: auxiliary spend route')
}

/**
 * `GET /api/token-fee/routes` → 已配置 provider 与模型的建议列表。
 *
 * 从 `/pricing` 拆出来：模型发现可能很慢，而价目表本身是胶囊每秒都要用的。
 * @param ctx - 上下文。
 * @param routeCache - 路由缓存。
 * @param req - 请求。
 * @param res - 响应。
 */
async function handleRoutes(ctx, routeCache, req, res) {
  if (!isLoopbackRequest(req)) {
    json(res, 403, { ok: false, error: 'forbidden' })
    return
  }
  if (req.method !== 'GET') {
    json(res, 405, { ok: false, error: 'method-not-allowed' })
    return
  }
  json(res, 200, { ok: true, routes: await ensureRoutes(ctx, routeCache) })
}

/** `GET` 返回当前有效价目表，`POST` 用请求体覆盖用户文件。 */
async function handlePricing(ctx, store, routeCache, req, res) {
  if (!isLoopbackRequest(req)) {
    json(res, 403, { ok: false, error: 'forbidden' })
    return
  }
  if (req.method === 'GET') {
    await store.refresh()
    // 只读路由缓存：未命中时后台刷新，绝不让模型发现拖住价目表（胶囊每秒都读它）。
    json(res, 200, { ok: true, routes: peekRoutes(ctx, routeCache), ...store.snapshot() })
    return
  }
  if (req.method !== 'POST') {
    json(res, 405, { ok: false, error: 'method-not-allowed' })
    return
  }
  if (req.headers[ACTION_HEADER] !== 'save') {
    json(res, 403, { ok: false, error: 'forbidden-action' })
    return
  }
  const body = await readJsonBody(req)
  if (body === null || body === undefined || typeof body !== 'object') {
    json(res, 400, { ok: false, error: 'invalid-body' })
    return
  }
  // 写之前先同步文件状态：`apply` 里的首次 refresh 是异步发起的，紧接着的请求可能
  // 还没看到文件错误；这里 mtime 短路，代价只有一次 stat。
  await store.refresh()
  // 用户文件当前读不出来（JSON 坏了、条目校验不过、权限不足）时**拒绝覆盖写入**：
  // 此时有效层已回落到内置、编辑器的草稿是空的，一次保存就会把用户手写的全部条目
  // 覆盖成 `{version:1,"entries":[]}`。修好文件（refresh 会清掉 fileError）或显式
  // 传 `force: true` 才允许写。
  if (store.fileError !== null && body.force !== true) {
    json(res, 409, {
      ok: false,
      error: 'file-invalid',
      message: `用户价目表文件当前无效，已拒绝覆盖写入以免清空：${store.fileError}。修好该文件后重试，或显式传 force。`,
    })
    return
  }
  try {
    const schedules = body.schedules === undefined || body.schedules === null
      ? null
      : validateSchedules(body.schedules, 'token-fee.json schedules', HOLIDAY_SETS)
    const merged = mergeSchedules(BUILTIN_SCHEDULES, schedules, store.config.schedules)
    // 只校验，不写回归一化结果：条目对命名调度的字符串引用必须原样落盘，
    // 否则规则改动不会传播到引用它的条目。
    validatePricing(body.entries, 'token-fee.json entries', merged, HOLIDAY_SETS)
    // 汇率也写在用户文件里。这里收的是**文件层**那一份（客户端从快照的
    // `file.exchangeRates` 原样带回），因此不会把 cordis.yml 里的管理员配置
    // 固化进用户文件。
    //
    // 兼容兜底：`undefined` 表示调用方（旧版客户端、第三方脚本）根本没提汇率，
    // 此时**保留文件里现有的那一份**；只有显式传 `null` 或 `{}` 才算「清空」。
    // 保存是整份覆盖写，少一个键就会被解释成删除——已经因此丢过一次数据。
    const rates = body.exchangeRates === undefined
      ? store.fileExchangeRates
      : body.exchangeRates === null
        ? {}
        : normalizeExchangeRates(body.exchangeRates, store.config.displayCurrency)
    // 搜索单价同理：undefined = 保留文件现有值，null = 清空（只用内置价）。
    const searchPrices = body.searchPrices === undefined
      ? store.fileSearchPrices
      : normalizeSearchPrices(body.searchPrices)
    await store.save({
      version: 1,
      ...schedules === null ? {} : { schedules: body.schedules },
      // 空表不落盘：文件里只留真正配过的币种，读起来更干净。
      ...Object.keys(rates).length === 0 ? {} : { exchangeRates: rates },
      ...Object.keys(searchPrices).length === 0 ? {} : { searchPrices },
      entries: body.entries,
    })
  } catch (error) {
    json(res, 400, { ok: false, error: 'invalid-pricing', message: String(error?.message ?? error) })
    return
  }
  json(res, 200, { ok: true, ...store.snapshot() })
}

/** 删除用户文件，回到内置 + 配置层。 */
async function handleReset(store, req, res) {
  if (!isLoopbackRequest(req)) {
    json(res, 403, { ok: false, error: 'forbidden' })
    return
  }
  if (req.method !== 'POST') {
    json(res, 405, { ok: false, error: 'method-not-allowed' })
    return
  }
  if (req.headers[ACTION_HEADER] !== 'reset') {
    json(res, 403, { ok: false, error: 'forbidden-action' })
    return
  }
  try {
    await store.reset()
  } catch (error) {
    // 删除失败（权限、占用）要变成可读响应，而不是让异常逃逸到进程级处理器。
    json(res, 500, { ok: false, error: 'reset-failed', message: String(error?.message ?? error) })
    return
  }
  json(res, 200, { ok: true, ...store.snapshot() })
}

//#endregion

//#region 子会话用量

/**
 * 读一个会话**自己产生**的用量行。
 *
 * 走 `sessionQuery.observeSession(id)` 拿到该会话的完整观测（日志 + `inheritedEventCount`），
 * 再只用**日志后缀**折一遍：`seq >= inheritedEventCount` 的那一段。
 *
 * 为什么不能直接用框架折好的 `projections.values.tokenFee`：DSH 以「新建会话 id + 把父
 * 会话的事件当种子写进子会话日志」的方式启动 fork / 子代理会话，那段种子是父会话已经
 * 计过的用量。整段折叠会把父会话的钱在每个子会话里各算一遍——实测一个会话带四个子代理
 * 时，四个子代理各自显示同样的 `1068.6M token / ¥48.16`，合计直接变成四倍。
 *
 * 只取后缀是这里唯一的正解：本插件的合计口径是「这条会话的开销」，父会话自己那段已经
 * 在父会话的视图里了。`dsh-usage-stats` 处理同一问题时要额外判断「父会话存活日志是否
 * 仍覆盖种子范围」（它的场景是跨会话总账，压缩后子会话可能是唯一副本），本插件不需要：
 * 父会话的用量永远由父会话自己的视图负责。
 *
 * 观测对象是 `Disposable`，必须显式释放，否则会一直持有那个会话。
 *
 * 取不到时回一个**原因**（而不是静默成 0）：某个子代理读不到不该让整个面板打不开，
 * 但也不能假装它是 0——少算的钱要说得出为什么少。
 * @param ctx - 端点所在的上下文。
 * @param makeDefinition - 建一个投影定义（与注册用同一个工厂）。
 * @param id - 会话 id。
 * @returns `{ rows, source }`（`rows` 一定是数组）；取不到时为 `{ rows: null, source: null, reason }`。
 */
/**
 * 子代理读数的短 TTL 缓存。
 *
 * 面板每 5 秒轮询一次，端点按深度 4 遍历整棵子树。同一两秒内重复观测同一个会话没有
 * 意义（用量只增不减，2 秒的陈旧窗口对面板无感），缓存把「轮询频率」与「日志读取频率」
 * 解耦。键是会话 id，值带写入时刻，过期后原地重算。
 */
const SUBAGENT_USAGE_TTL_MS = 2000
const subagentUsageCache = new Map()

/**
 * 读一个会话的用量（带 {@link SUBAGENT_USAGE_TTL_MS} 缓存）。
 * @param ctx - 端点所在的上下文。
 * @param makeDefinition - 建一个投影定义（与注册用同一个工厂）。
 * @param id - 会话 id。
 * @returns 见 {@link observeSessionUsage}。
 */
async function readSessionUsage(ctx, makeDefinition, id) {
  const cached = subagentUsageCache.get(id)
  if (cached !== undefined && Date.now() - cached.at < SUBAGENT_USAGE_TTL_MS) return cached.usage
  const usage = await observeSessionUsage(ctx, makeDefinition, id)
  subagentUsageCache.set(id, { at: Date.now(), usage })
  if (subagentUsageCache.size > 256) {
    const deadline = Date.now() - SUBAGENT_USAGE_TTL_MS
    for (const [key, value] of subagentUsageCache) {
      if (value.at < deadline) subagentUsageCache.delete(key)
    }
  }
  return usage
}

/**
 * 真去观测一次会话（不带缓存）。
 *
 * 用 `projectionMode: 'none'`：只需要 `events` 与 `inheritedEventCount`，不让框架为这个
 * 会话把**所有**已注册投影（tokenUsage、contextPressure、sessionStats、todo…）整段
 * 水合一遍。旧实现用 `'all'`，端点每轮询一次就是「子代理数 × 日志长度 × 投影数」的
 * 重折，外加插件自己再折一遍。
 * @param ctx - 端点所在的上下文。
 * @param makeDefinition - 建一个投影定义（与注册用同一个工厂）。
 * @param id - 会话 id。
 * @returns `{ rows, source, reason, childIds }`；`rows` 一定是数组。
 */
async function observeSessionUsage(ctx, makeDefinition, id) {
  const query = ctx.get('sessionQuery')
  if (query === undefined) return { rows: [], source: null, reason: 'no-query', childIds: [] }
  let observation
  try {
    observation = await query.observeSession(id, { projectionMode: 'none' })
  } catch (error) {
    // 会话不存在、日志损坏、权限不足都落在这里；原因带上内部信息便于排查。
    return { rows: [], source: null, reason: `observe-failed: ${String(error?.message ?? error)}`, childIds: [] }
  }
  try {
    if (observation === undefined) return { rows: [], source: null, reason: 'no-session', childIds: [] }
    const inherited = Number.isInteger(observation.inheritedEventCount) ? observation.inheritedEventCount : 0
    const events = Array.isArray(observation.events) ? observation.events : []
    const definition = makeDefinition()
    let state = definition.init(observation.header, inherited)
    const childIds = []
    for (const event of events) {
      const seeded = typeof event?.seq === 'number' && event.seq < inherited
      // 子会话目录由插件自己折：`subagent/catalog` 只登记**直接**子会话
      // （`{ childId, mode, label? }`），种子里的那批属于父会话的目录。
      if (event?.type === 'subagent/catalog') {
        const childId = String(event.data?.childId ?? '')
        if (!seeded && childId !== '') childIds.push(childId)
        continue
      }
      // 种子（`seq < inheritedEventCount`）是父会话的历史：只跳过其中的**用量**事件，
      // 其余照常折叠——`request/header` 这类事件决定路由（provider / model），
      // 整段跳会让子会话自己的请求因为没有 route 而折不出任何行。
      if (seeded && (event?.type === 'assistant/message' || event?.type === 'assistant/attempt')) continue
      state = definition.apply(state, event)
    }
    const view = definition.wire.view(state)
    // 视图是 `{ rows, route }` 而不是裸数组——最初整块当 `rows` 传回去，客户端的
    // `Array.isArray(row.rows)` 判定失败，于是**所有**子代理都显示「读不到用量」。
    const rows = Array.isArray(view?.rows) ? view.rows : []
    // `source` 说明这次读数来自活会话还是已结束会话的日志，便于分辨时效性。
    return { rows, source: String(observation.source ?? 'unknown'), reason: null, childIds }
  } finally {
    try {
      observation?.[Symbol.dispose]?.()
    } catch {
      // 释放失败不该影响这次读取的结果。
    }
  }
}

/**
 * 递归收集一个子代理**整棵子树**的用量行。
 *
 * `subagentCatalog` 只登记直接子会话，孙代必须自己往下走：对每个直接子会话再观测一次，
 * 取它的直接子会话继续。深度上限与 seen 集合防环（同一子代理被再次调用时可能形成回环）。
 *
 * 每层都只折「自己那段」，父会话的种子在每层都被跳过，因此不存在重复计数；同一
 * (provider, model, tariff) 出现在多层的行由客户端按 key 累加——那正是「子树合计」。
 * @param ctx - 端点所在的上下文。
 * @param makeDefinition - 建一个投影定义。
 * @param id - 子会话 id。
 * @param seen - 已观测集合，防环。
 * @param depth - 当前深度（直接子代理为 1）。
 * @returns `{ rows, source, reason, descendants }`。
 */
async function collectSubtree(ctx, makeDefinition, id, seen, depth = 1) {
  if (seen.has(id)) return { rows: [], source: null, reason: null, descendants: 0 }
  seen.add(id)
  const usage = await readSessionUsage(ctx, makeDefinition, id)
  const rows = [...usage.rows]
  let descendants = 0
  let reason = usage.reason
  if (depth < MAX_SUBAGENT_DEPTH) {
    for (const childId of usage.childIds) {
      const child = await collectSubtree(ctx, makeDefinition, childId, seen, depth + 1)
      if (child.rows.length > 0) rows.push(...child.rows)
      descendants += 1 + child.descendants
      // 自己读不到时保留自己的原因；自己读得到、但某个后代读不到时也要说出来。
      reason = reason ?? child.reason
    }
  }
  return { rows, source: usage.source, reason, descendants }
}

/**
 * `GET /api/token-fee/subagents?ids=a,b,c` → 每个会话的 `tokenFee` 行。
 *
 * 只读、只回环。返回的 `rows` 与会话投影里的行同形（`{ provider, model, tariff,
 * input, cacheRead, cacheWrite, output, time }`），客户端用与自身用量完全相同的那套
 * 换算处理它们，因此两侧不会各算一套。
 *
 * 逐个观测而不是并行：观测意味着可能读一次子会话日志，面板每几秒轮询一次，并发
 * 放大会把磁盘打满；子代理数量本来就是个位数到十几。
 *
 * 响应里的 `truncated` 是**被截掉的 id 数**（超过 {@link MAX_SUBAGENT_IDS} 时非 0）：
 * 静默丢弃会让用户以为「已经算全了」，必须让面板说出来。
 */
async function handleSubagents(ctx, makeDefinition, req, res) {
  if (!isLoopbackRequest(req)) {
    json(res, 403, { ok: false, error: 'forbidden' })
    return
  }
  if (req.method !== 'GET') {
    json(res, 405, { ok: false, error: 'method-not-allowed' })
    return
  }
  const url = new URL(req.url ?? '/', 'http://localhost')
  // 端点自己兜住异常：webserver 的 last-resort 只回 400 纯文本，客户端拿不到可读原因，
  // 排障时只能翻日志。这里就地转成结构化 500（`ok:false` + 原因），契约不变。
  try {
    const requested = (url.searchParams.get('ids') ?? '')
    .split(',')
    .map(id => id.trim())
    .filter(id => id !== '')
  const ids = requested.slice(0, MAX_SUBAGENT_IDS)
  const seen = new Set()
  const children = []
  for (const id of ids) {
    const subtree = await collectSubtree(ctx, makeDefinition, id, seen)
    children.push({
      id,
      // 空数组 = 这个子代理（及其派生）没产生任何 LLM 用量；null = 读不到（观测失败）。
      rows: subtree.rows.length === 0 && subtree.reason !== null ? null : subtree.rows,
      source: subtree.source ?? null,
      reason: subtree.reason ?? null,
      descendants: subtree.descendants,
    })
  }
  json(res, 200, { ok: true, children, truncated: Math.max(0, requested.length - ids.length) })
  } catch (error) {
    // 就地转成结构化错误（见上面的 try）：webserver 的兜底只会回 400 纯文本。
    json(res, 500, {
      ok: false,
      error: 'subagents-failed',
      message: `读取子代理用量失败：${String(error?.message ?? error)}`,
    })
  }
}

//#endregion

/**
 * 插件入口。
 * @param ctx - host 根上下文。
 * @param config - cordis 传入的插件配置。
 */
export function apply(ctx, config) {
  const resolved = resolveConfig(config)
  const store = new PricingStore(resolved)
  void store.refresh()
  // 子代理读数的 TTL 缓存按「本次装载」隔离：同一进程里多次 apply（测试、二次装载）
  // 时不该沿用上一个实例的观测结果。
  subagentUsageCache.clear()
  // 路由建议缓存同样按插件实例隔离，避免不同上下文串用。
  const routeCache = createRouteCache()
  // 辅助花费账本（自动审核等 purpose 调用、web_search 次数）：按会话累计并落盘。
  const auxLedger = new AuxLedger(auxLedgerPath(resolved.pricingFile))
  ctx.effect(() => () => { void auxLedger.flush() }, 'token-fee: aux ledger flush')
  attachAuxHooks(ctx, store, auxLedger)

  ctx.inject(['sessionProjections'], (scoped) => {
    /**
     * 安装（或重装）投影注册。
     *
     * 折叠会把「这个样本属于哪个时段」写进状态，而那是纯粹由价目表决定的派生值。
     * 注册时用的 `stateVersion` 带着表指纹，因此价目表一变就重装一次：旧注册先
     * 撤下，检查点的 `ver` 随即不匹配，DSH 会把整段日志按新表从 `seq 0` 重折，
     * 历史样本的时段归属因此跟着新规则走，而不是冻结在当初那次折叠的判定上。
     */
    let dispose = null
    const install = () => {
      dispose?.()
      dispose = scoped.effect(
        () => scoped.sessionProjections.register(createProjectionDefinition(store)),
        'token-fee: tokenFee projection',
      )
    }
    install()
    scoped.effect(() => store.onChange(install), 'token-fee: pricing revision reload')
  })

  ctx.inject(['webServer'], (scoped) => {
    // 端点也要按「会话自己的那段」折一遍子代理用量，因此把定义一并给它：
    // 与投影注册用的是同一个工厂，折出来的行与投影视图同形。
    registerEndpoints(scoped, store, () => createProjectionDefinition(store), routeCache, auxLedger)
  })
}

export { BUILTIN_PRICING, DEFAULT_CURRENCY }
