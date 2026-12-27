/**
 * 纯定价原语：内置价目表、分层合并、条目匹配与费用计算。
 *
 * 本模块没有 I/O、没有可变全局状态，host 半与测试共用。价格单位统一为
 * 「每百万 token 的货币金额」；币种由每个条目自己的 `currency` 决定。
 *
 * 条目按 `(provider, model)` 匹配并支持 `*` 通配，优先级从高到低：
 * 精确 → provider 通配 → model 通配 → 全通配。同一优先级内先出现的条目获胜。
 *
 * @module @lantiosity/dsh-token-fee/pricing
 */

/** 价格换算基数：价目表以百万 token 计价。 */
export const TOKENS_PER_MILLION = 1_000_000

/** 计费桶名，顺序即详情面板的展示顺序。 */
export const BUCKET_KEYS = Object.freeze(['input', 'cacheRead', 'cacheWrite', 'output'])

/** 默认展示币种。 */
export const DEFAULT_CURRENCY = 'CNY'

/**
 * DeepSeek 官方时段调度：北京时间周一至周五 09:00-12:00 与 14:00-18:00 为高峰，
 * 其余时段为空闲。官方口径是「法定节假日除外」，**连调休上班的周末也按空闲计**——
 * 因此这里只挂 `holidays: 'cn'`（排除法定节假日），不挂 `workdays`（数据见
 * `data/cn-holidays.json`）。
 *
 * `workdays` 是为「你的提供方把调休周末算高峰」这种场景准备的通用能力，默认不用。
 */
export const DEEPSEEK_SCHEDULE = Object.freeze({
  timezone: 'Asia/Shanghai',
  peakDays: Object.freeze([1, 2, 3, 4, 5]),
  peakWindows: Object.freeze([Object.freeze(['09:00', '12:00']), Object.freeze(['14:00', '18:00'])]),
  holidays: 'cn',
})

/**
 * 内置命名调度表。条目用名字引用调度，用户改一处即可让所有引用它的条目同时生效；
 * 也允许条目直接内联一个调度对象。
 */
export const BUILTIN_SCHEDULES = Object.freeze({ deepseek: DEEPSEEK_SCHEDULE })

/**
 * 没有加载到节假日数据时的占位集合表。
 *
 * 内置 `deepseek` 调度按名字引用 `cn`，若数据文件缺失就让这个引用失败，插件会直接
 * 装载不了——那是环境问题，不该是致命错误。这张空表保证 `cn` 总能解析（只是没有
 * 日期，判定退化成纯工作日），同时用户写错的名字仍照旧报错：那是配置错误，不是
 * 缺数据，应当立刻知道。
 */
export const EMPTY_HOLIDAY_SETS = Object.freeze({
  cn: Object.freeze({ holidays: Object.freeze([]), workdays: Object.freeze([]) }),
})

const DEEPSEEK_PRICE_SOURCE = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/'

/** 构造一个内置条目的价格块。 */
function prices({ input, cacheRead, output, cacheWrite = 0 }) {
  return Object.freeze({ input, cacheRead, cacheWrite, output })
}

/**
 * 内置默认价目表：DeepSeek 官方人民币定价（元 / 百万 token）。
 *
 * `provider` 精确绑定某条路由，不做通配：同一模型经不同供应商（中转商、聚合网关、
 * 自建代理）调用时价格并不相同，因此中转价格必须由用户显式添加条目，插件不会用
 * 官方价冒充。数值取自官方定价页：
 * deepseek-flash 高峰 输入 2 / 缓存命中 0.04 / 输出 8，空闲为高峰的一半；
 * deepseek-v4-pro 高峰 输入 9 / 缓存命中 0.30 / 输出 27，空闲为高峰的一半。
 *
 * **一条条目覆盖两条路由**：DSH 有 `deepseek-official`（API key）与
 * `deepseek-account`（账号令牌，「DeepSeek 账号」）两条 DeepSeek 路由，它们共用同一套
 * Messages 传输、同一份模型目录（`deepseek-flash` / `deepseek-v4-pro`）与同一份价目。
 * 因此只按官方路由 id 各建一条条目，账号路由经 {@link PROVIDER_ALIASES} 别名命中
 * 同一条——列表里是一条，改价也只改一处。
 *
 * 要给账号路由另定价，按 `provider: "deepseek-account"` 加一条即可：精确命中永远
 * 优先于别名回退，两条路由因此仍可分开定价。
 *
 * `schedule` 写成命名引用 `'deepseek'` 而不是内联一份规则：内置条目在每次重建
 * 有效表时都会按当前命名表重新解析，用户在内置规则上做的改动（例如官方调整了
 * 高峰时段）因此能作用到内置条目；内联对象会让内置条目永远锁死在出厂规则上。
 */

/** 内置模型规格：条目 id 的短后缀、模型 id、价格块与补充说明。价格只在这里出现一次。 */
const DEEPSEEK_BUILTIN_MODELS = Object.freeze([
  Object.freeze({
    id: 'flash',
    model: 'deepseek-flash',
    prices: Object.freeze({
      peak: prices({ input: 2, cacheRead: 0.04, output: 8 }),
      offPeak: prices({ input: 1, cacheRead: 0.02, output: 4 }),
    }),
    note: '旧模型名 deepseek-v4-flash 由同一模型提供服务并按其计费。',
  }),
  Object.freeze({
    id: 'v4-pro',
    model: 'deepseek-v4-pro',
    prices: Object.freeze({
      peak: prices({ input: 9, cacheRead: 0.3, output: 27 }),
      offPeak: prices({ input: 4.5, cacheRead: 0.15, output: 13.5 }),
    }),
    note: 'DeepSeek-V4-Pro-0813。',
  }),
])

/** 内置条目挂在这条路由 id 上；账号路由经 provider 别名命中同一条。 */
const DEEPSEEK_BUILTIN_PROVIDER = 'deepseek-official'

export const BUILTIN_PRICING = Object.freeze(DEEPSEEK_BUILTIN_MODELS.map(spec => Object.freeze({
  id: `builtin-${DEEPSEEK_BUILTIN_PROVIDER}-${spec.id}-cny`,
  provider: DEEPSEEK_BUILTIN_PROVIDER,
  model: spec.model,
  currency: 'CNY',
  schedule: 'deepseek',
  prices: spec.prices,
  source: DEEPSEEK_PRICE_SOURCE,
  note: `官方 API 与「DeepSeek 账号」路由共用本条目；${spec.note}`,
})))

/** 同义模型名到内置条目所用模型名的别名，用于回退匹配。 */
export const MODEL_ALIASES = Object.freeze({
  'deepseek-v4-flash': 'deepseek-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-flash',
})

/**
 * 同义路由 id 到内置条目所用路由 id 的别名，用于回退匹配。
 *
 * `deepseek` 是历史路由 id；`deepseek-account` 是 DSH 的 DeepSeek **账号**路由
 * （`@deepseek-ai/dsh-llm-deepseek-account`，界面里叫「DeepSeek 账号」），与
 * `deepseek-official` 共用同一套 Messages 传输与同一份模型目录，账号侧的模型 id
 * 是 `deepseek-v4-flash` / `deepseek-v4-pro`——前者再由 {@link MODEL_ALIASES}
 * 回退到 `deepseek-flash`。
 *
 * 账号路由与 API key 路由是否同价由 DeepSeek 决定，这里按官方价计：不做这层回退
 * 的话，账号路由的用量会整段落进「未配置价格」而从合计里消失。
 */
export const PROVIDER_ALIASES = Object.freeze({
  deepseek: 'deepseek-official',
  'deepseek-account': 'deepseek-official',
})

const WEEKDAY_NUMBER = Object.freeze({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 })

/** 非空字符串或 null。 */
function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** 非负有限数或 null。 */
function nonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** ICU 认可的货币代码集合，惰性求值；运行时不提供该 API 时为 null。 */
let knownCurrencies = null

/** 取 ICU 货币白名单，不可用时返回 null（此时只做格式校验）。 */
function supportedCurrencies() {
  if (knownCurrencies === null && typeof Intl.supportedValuesOf === 'function') {
    knownCurrencies = new Set(Intl.supportedValuesOf('currency'))
  }
  return knownCurrencies
}

/**
 * 校验并归一化一个货币代码。
 *
 * 除格式外还对照 ICU 的 ISO 4217 白名单，避免把 `CNY` 拼成 `CNA` 之类后
 * 金额静默变形；运行时不提供 `Intl.supportedValuesOf` 时退回格式校验。
 * @param value - 待校验的代码。
 * @param label - 出错信息中使用的定位标签。
 * @returns 大写的货币代码。
 */
export function assertCurrencyCode(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z]{3}$/.test(value)) {
    throw new Error(`${label} 必须是三位货币代码，例如 CNY`)
  }
  const code = value.toUpperCase()
  const known = supportedCurrencies()
  if (known !== null && !known.has(code)) {
    throw new Error(`${label} 不是可识别的货币代码：${value}`)
  }
  return code
}

/** 把 `HH:MM` 解析成当日分钟数。 */
function minuteOf(clock) {
  const match = /^(\d{2}):(\d{2})$/.exec(clock)
  if (match === null) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23 || minute > 59) return null
  return hour * 60 + minute
}

/** 一个日期串是否为 `YYYY-MM-DD`，且是真实存在的日历日。 */
function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

/**
 * 校验调度的 `holidays` / `workdays`：可以是一个命名节假日集合，也可以直接内联日期数组。
 *
 * 两个字段同名同形但方向相反：`holidays` 里的日期**不算高峰**（法定节假日），
 * `workdays` 里的日期**算高峰**（调休上班的周末）。名称引用在这里只校验可用性，
 * 展开成日期数组由 {@link freezeSchedule} 完成——下游（投影折叠、浏览器半）因此
 * 只需认识日期数组，不必知道集合名。
 * @param value - 字段原值。
 * @param field - 出错信息里的字段名。
 * @param label - 出错信息里的定位标签。
 * @param holidaySets - 可用的命名节假日集合。
 * @returns 冻结的日期数组。
 */
function normalizeHolidayRef(value, field, label, holidaySets) {
  if (value === undefined || value === null) return Object.freeze([])
  if (typeof value === 'string') {
    const named = holidaySets?.[value]
    if (named === undefined) {
      const available = Object.keys(holidaySets ?? {}).join('、') || '（无）'
      throw new Error(`${label}.schedule.${field} 引用了未定义的节假日集合 "${value}"；可用：${available}`)
    }
    return freezeDates(named?.[field], `${label}.schedule.${field}(${value})`)
  }
  return freezeDates(value, `${label}.schedule.${field}`)
}

/** 校验并冻结一串日期。 */
function freezeDates(dates, label) {
  if (!Array.isArray(dates)) throw new Error(`${label} 必须是日期数组或集合名`)
  const seen = new Set()
  for (const [index, date] of dates.entries()) {
    if (!isCalendarDate(date)) throw new Error(`${label}[${index}] 必须是 YYYY-MM-DD 形式的真实日期`)
    if (seen.has(date)) throw new Error(`${label} 中日期重复：${date}`)
    seen.add(date)
  }
  return Object.freeze([...dates].sort())
}

/**
 * 校验一份命名节假日集合表，返回冻结的深拷贝。
 *
 * 数据源是随包发布的 `data/cn-holidays.json` 的 `sets` 段，因此这里只做结构校验：
 * 集合名、两个方向相反的日期表，以及可选的展示名。`holidays` 里的日期不算高峰，
 * `workdays` 里的日期算高峰。
 * @param sets - `{ 名字: { name?, holidays, workdays } }` 映射。
 * @param label - 出错信息中使用的定位标签。
 * @returns 冻结后的集合表；入参为空时返回 {@link EMPTY_HOLIDAY_SETS}。
 */
export function normalizeHolidaySets(sets, label = 'holiday sets') {
  if (sets === undefined || sets === null) return EMPTY_HOLIDAY_SETS
  if (typeof sets !== 'object' || Array.isArray(sets)) throw new Error(`${label} 必须是对象`)
  const result = {}
  for (const [key, value] of Object.entries(sets)) {
    if (nonEmptyString(key) === null) throw new Error(`${label} 的名字不能为空`)
    const displayName = nonEmptyString(value?.name)
    result[key] = Object.freeze({
      ...displayName === null ? {} : { name: displayName },
      holidays: freezeDates(value?.holidays ?? [], `${label}.${key}.holidays`),
      workdays: freezeDates(value?.workdays ?? [], `${label}.${key}.workdays`),
    })
  }
  return Object.freeze(result)
}

/** 校验一个时段调度，非法时抛错。 */
export function validateSchedule(schedule, label, holidaySets = EMPTY_HOLIDAY_SETS) {
  if (schedule === null || typeof schedule !== 'object' || Array.isArray(schedule)) {
    throw new Error(`${label}.schedule 必须是对象`)
  }
  assertKnownKeys(schedule, ['timezone', 'peakDays', 'peakWindows', 'holidays', 'workdays'], `${label}.schedule`)
  if (nonEmptyString(schedule.timezone) === null) throw new Error(`${label}.schedule.timezone 不能为空`)
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: schedule.timezone }).format(0)
  } catch {
    throw new Error(`${label}.schedule.timezone 不是有效时区`)
  }
  if (!Array.isArray(schedule.peakDays) || schedule.peakDays.length === 0) {
    throw new Error(`${label}.schedule.peakDays 必须是非空数组`)
  }
  for (const day of schedule.peakDays) {
    if (!Number.isInteger(day) || day < 0 || day > 6) {
      throw new Error(`${label}.schedule.peakDays 只能包含 0-6 的整数（0 为周日）`)
    }
  }
  if (!Array.isArray(schedule.peakWindows) || schedule.peakWindows.length === 0) {
    throw new Error(`${label}.schedule.peakWindows 必须是非空数组`)
  }
  for (const [index, window] of schedule.peakWindows.entries()) {
    if (!Array.isArray(window) || window.length !== 2) {
      throw new Error(`${label}.schedule.peakWindows[${index}] 必须是 [开始, 结束]`)
    }
    const start = minuteOf(String(window[0]))
    const end = minuteOf(String(window[1]))
    if (start === null || end === null || start >= end) {
      throw new Error(`${label}.schedule.peakWindows[${index}] 必须是同一天内的非空区间（HH:MM）`)
    }
  }
  normalizeHolidayRef(schedule.holidays, 'holidays', label, holidaySets)
  normalizeHolidayRef(schedule.workdays, 'workdays', label, holidaySets)
}

/**
 * 未知字段白名单校验。
 *
 * 顶层插件配置对未知键是 fail-loud 的，但条目、价格块与调度曾经静默忽略未知字段：
 * 把 `provider` 拼成 `provder` 会让 provider 回落成通配 `*`（可能套上别人的价），
 * 把 `cacheRead` 拼成 `cache_read` 会静默按 0 计。这类错误「保存成功、界面正常」，
 * 只在和对端对账时表现为金额不对，因此必须当场报错。
 * @param object - 待校验对象。
 * @param allowed - 允许出现的字段名。
 * @param label - 出错信息里使用的定位标签。
 * @throws 出现白名单之外的字段时。
 */
function assertKnownKeys(object, allowed, label) {
  const unknown = Object.keys(object).filter(key => !allowed.includes(key))
  if (unknown.length > 0) {
    throw new Error(`${label} 含未知字段：${unknown.join(', ')}（已知字段：${[...allowed].sort().join(', ')}）`)
  }
}

/** 校验一个价格块（四个桶齐全且非负）。 */
function validateUnitPrices(block, label) {
  if (block === null || typeof block !== 'object' || Array.isArray(block)) {
    throw new Error(`${label} 必须是对象`)
  }
  assertKnownKeys(block, BUCKET_KEYS, label)
  const normalized = {}
  for (const bucket of BUCKET_KEYS) {
    const value = nonNegativeNumber(block[bucket] ?? 0)
    if (value === null) throw new Error(`${label}.${bucket} 必须是非负数字`)
    normalized[bucket] = value
  }
  return normalized
}

/**
 * 校验并归一化一个价目条目。
 * @param raw - 待校验的条目。
 * @param label - 出错信息中使用的定位标签。
 * @param schedules - 可用的命名调度表；条目用字符串引用它。
 * @param holidaySets - 可用的命名节假日集合；调度的 `holidays` / `workdays` 用字符串引用它。
 * @returns 归一化后的条目（浅拷贝，价格块与调度已冻结）。
 * @throws 当字段缺失、类型错误、调度非法或引用了未知调度名/节假日集合时。
 */
export function normalizeEntry(raw, label = 'pricing entry', schedules = BUILTIN_SCHEDULES, holidaySets = EMPTY_HOLIDAY_SETS) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} 必须是对象`)
  }
  assertKnownKeys(raw, ['id', 'provider', 'model', 'currency', 'prices', 'schedule', 'source', 'note'], label)
  const id = nonEmptyString(raw.id)
  if (id === null) throw new Error(`${label}.id 不能为空`)
  const provider = nonEmptyString(raw.provider) ?? '*'
  const model = nonEmptyString(raw.model)
  if (model === null) throw new Error(`${label}.model 不能为空`)
  const currency = assertCurrencyCode(nonEmptyString(raw.currency) ?? DEFAULT_CURRENCY, `${label}.currency`)
  const prices_ = raw.prices
  if (prices_ === null || typeof prices_ !== 'object' || Array.isArray(prices_)) {
    throw new Error(`${label}.prices 必须是对象`)
  }
  const peak = validateUnitPrices(prices_.peak, `${label}.prices.peak`)
  const hasOffPeak = prices_.offPeak !== undefined && prices_.offPeak !== null
  const offPeak = hasOffPeak ? validateUnitPrices(prices_.offPeak, `${label}.prices.offPeak`) : undefined
  const schedule = resolveScheduleRef(raw.schedule, label, schedules, holidaySets)
  if (offPeak !== undefined && schedule === null) {
    throw new Error(`${label} 配置了 offPeak 价格却没有 schedule`)
  }
  const source = nonEmptyString(raw.source)
  const note = nonEmptyString(raw.note)
  return Object.freeze({
    id,
    provider,
    model,
    currency,
    schedule,
    prices: Object.freeze(offPeak === undefined
      ? { peak: Object.freeze(peak) }
      : { peak: Object.freeze(peak), offPeak: Object.freeze(offPeak) }),
    ...source === null ? {} : { source },
    ...note === null ? {} : { note },
  })
}

/** 解析条目的 `schedule` 字段：null、命名引用或内联对象，统一展开为冻结对象。 */
function resolveScheduleRef(value, label, schedules, holidaySets) {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') {
    const named = schedules?.[value]
    if (named === undefined) {
      throw new Error(`${label}.schedule 引用了未定义的调度 "${value}"；可用：${Object.keys(schedules ?? {}).join('、') || '（无）'}`)
    }
    validateSchedule(named, `${label}.schedule(${value})`, holidaySets)
    return freezeSchedule(named, holidaySets)
  }
  validateSchedule(value, label, holidaySets)
  return freezeSchedule(value, holidaySets)
}

/** 冻结一份调度规则的深拷贝，并把节假日集合名展开成日期数组。 */
function freezeSchedule(schedule, holidaySets = EMPTY_HOLIDAY_SETS) {
  return Object.freeze({
    timezone: schedule.timezone,
    peakDays: Object.freeze([...schedule.peakDays]),
    peakWindows: Object.freeze(schedule.peakWindows.map(window => Object.freeze([...window]))),
    // 展开成日期数组：投影折叠与浏览器半因此只需认识数组，不必知道集合名。
    holidays: normalizeHolidayRef(schedule.holidays, 'holidays', 'schedule', holidaySets),
    workdays: normalizeHolidayRef(schedule.workdays, 'workdays', 'schedule', holidaySets),
  })
}

/**
 * 校验并归一化整张价目表。
 *
 * **允许空数组**：编辑器的规则区是独立于条目区的，文档也把「先建规则、再挂到条目
 * 上」写成了正常操作顺序，因此一份只有 `schedules`、还没有任何条目的文件必须能保存。
 * 空层在 {@link mergePricingLayers} 里本来就被跳过，内置层与配置层照常生效。
 * 非数组仍直接报错——那是形状问题，不是「暂时空着」。
 * @param entries - 条目数组，可以为空。
 * @param label - 出错信息中使用的定位标签。
 * @param schedules - 可用的命名调度表。
 * @param holidaySets - 可用的命名节假日集合。
 * @returns 归一化后的冻结数组。
 * @throws 当 `entries` 不是数组或任一条目非法时。
 */
export function validatePricing(entries, label = 'pricing', schedules = BUILTIN_SCHEDULES, holidaySets = EMPTY_HOLIDAY_SETS) {
  if (!Array.isArray(entries)) throw new Error(`${label} 必须是数组`)
  const seen = new Set()
  // 同一层内 `(provider, model, currency)` 相同的两条条目：合并时会静默让后一条覆盖
  // 前一条（编辑器却两条都显示），于是出现「改了价却没生效」。这里直接报错点名两条 id。
  // 跨层的同身份覆盖是**设计如此**（用户层 / 配置层覆盖内置），不在校验范围内。
  const identities = new Map()
  const normalized = entries.map((entry, index) => {
    const item = normalizeEntry(entry, `${label}[${index}]`, schedules, holidaySets)
    if (seen.has(item.id)) throw new Error(`${label} 中 id 重复：${item.id}`)
    seen.add(item.id)
    const identity = `${item.provider}\u0000${item.model}\u0000${item.currency}`
    const previous = identities.get(identity)
    if (previous !== undefined) {
      throw new Error(`${label} 中 ${previous} 与 ${item.id} 的 (provider, model, currency) 相同：后一条会静默覆盖前一条，请合并成一条`)
    }
    identities.set(identity, item.id)
    return item
  })
  return Object.freeze(normalized)
}

/**
 * 按 `(provider, model, currency)` 身份合并多层价目表，后出现的层覆盖先出现的层。
 *
 * 每层可以是原始数组（会被校验）或已归一化的数组；返回数组保持「覆盖者替换被覆盖者
 * 的位置」这一顺序，使匹配优先级仍然由条目顺序决定。
 * @param layers - 从低到高的层数组。
 * @param schedules - 可用的命名调度表。
 * @param holidaySets - 可用的命名节假日集合。
 * @returns 合并后的冻结数组。
 */
export function mergePricingLayers(layers, schedules = BUILTIN_SCHEDULES, holidaySets = EMPTY_HOLIDAY_SETS) {
  const byKey = new Map()
  for (const [index, layer] of layers.entries()) {
    if (layer === undefined || layer === null) continue
    if (Array.isArray(layer) && layer.length === 0) continue
    const entries = validatePricing(layer, `pricing layer ${index}`, schedules, holidaySets)
    for (const entry of entries) {
      const key = `${entry.provider}\u0000${entry.model}\u0000${entry.currency}`
      if (byKey.has(key)) {
        const previous = byKey.get(key)
        byKey.set(key, { order: previous.order, entry })
      } else {
        byKey.set(key, { order: byKey.size, entry })
      }
    }
  }
  return Object.freeze([...byKey.values()].sort((a, b) => a.order - b.order).map(row => row.entry))
}

/**
 * 校验一份命名调度表，返回冻结的深拷贝。
 * @param schedules - `{ 名字: 调度 }` 映射。
 * @param label - 出错信息中使用的定位标签。
 * @param holidaySets - 可用的命名节假日集合。
 * @returns 冻结后的调度表。
 */
export function validateSchedules(schedules, label = 'schedules', holidaySets = EMPTY_HOLIDAY_SETS) {
  if (schedules === null || typeof schedules !== 'object' || Array.isArray(schedules)) {
    throw new Error(`${label} 必须是对象`)
  }
  const result = {}
  for (const [key, value] of Object.entries(schedules)) {
    if (nonEmptyString(key) === null) throw new Error(`${label} 的名字不能为空`)
    validateSchedule(value, `${label}.${key}`, holidaySets)
    result[key] = freezeSchedule(value, holidaySets)
  }
  return Object.freeze(result)
}

/** 匹配得分：精确 0，provider 通配 1，model 通配 2，全通配 3；不匹配为 null。 */
function matchScore(entry, provider, model) {
  const providerHit = entry.provider === '*' || entry.provider === provider
  const modelHit = entry.model === '*' || entry.model === model
  if (!providerHit || !modelHit) return null
  if (entry.provider !== '*' && entry.model !== '*') return 0
  if (entry.model !== '*') return 1
  if (entry.provider !== '*') return 2
  return 3
}

/** 在给定身份上取最优条目：精确 0，provider 通配 1，model 通配 2，全通配 3。 */
function bestMatch(entries, provider, model) {
  let best = null
  let bestScore = Infinity
  for (const entry of entries) {
    const score = matchScore(entry, provider, model)
    if (score === null || score >= bestScore) continue
    best = entry
    bestScore = score
    if (score === 0) break
  }
  return best
}

/**
 * 为一个 provider/model 解析最优价目条目。
 *
 * 先按调用方给出的精确身份匹配；未命中时依次尝试路由别名与模型别名，
 * 因此历史路由 id（`deepseek`）与已下线的模型名仍能落到官方条目上。
 * 供应商必须精确匹配或由条目显式写成 `*`，插件不会把一个供应商的价格
 * 套用到另一个供应商。
 *
 * @param entries - 归一化后的价目表。
 * @param provider - 路由 provider id。
 * @param model - 模型 id。
 * @returns 命中的条目，未命中为 null。
 */
export function matchEntry(entries, provider, model) {
  const providerAlias = PROVIDER_ALIASES[provider]
  const modelAlias = MODEL_ALIASES[model]
  const candidates = [
    [provider, model],
    ...providerAlias === undefined ? [] : [[providerAlias, model]],
    ...modelAlias === undefined ? [] : [[provider, modelAlias]],
    ...providerAlias === undefined || modelAlias === undefined ? [] : [[providerAlias, modelAlias]],
  ]
  for (const [candidateProvider, candidateModel] of candidates) {
    const hit = bestMatch(entries, candidateProvider, candidateModel)
    if (hit !== null) return hit
  }
  return null
}

/**
 * 每个时区一个 `Intl.DateTimeFormat`，复用到会话结束。
 *
 * `zonedParts` 在倒计时路径上每秒被调用多次；每次 new 一个 formatter 是这段代码最大
 * 的开销（实测反复构造比读取慢两个数量级）。时区数量有限，按 zone 缓存不会涨。
 */
const zonedFormatters = new Map()

/** 取（或建）某个时区的墙上时间格式化器。 */
function zonedFormatter(timezone) {
  let formatter = zonedFormatters.get(timezone)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    zonedFormatters.set(timezone, formatter)
  }
  return formatter
}

/** 把时间戳换成调度时区下的墙上时间（含秒）。 */
function zonedParts(timestamp, timezone) {
  const parts = Object.fromEntries(zonedFormatter(timezone).formatToParts(new Date(timestamp))
    .filter(part => part.type !== 'literal')
    .map(part => [part.type, part.value]))
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    weekday: WEEKDAY_NUMBER[parts.weekday],
    minute: Number(parts.hour) * 60 + Number(parts.minute),
    second: Number(parts.second),
  }
}

/** 某时刻在调度时区下的 UTC 偏移（毫秒）。 */
function zoneOffsetMs(timestamp, timezone) {
  const clock = zonedParts(timestamp, timezone)
  const wall = Date.UTC(
    clock.year,
    clock.month - 1,
    clock.day,
    Math.floor(clock.minute / 60),
    clock.minute % 60,
    clock.second,
  )
  return wall - Math.floor(timestamp / 1000) * 1000
}

/**
 * 把调度时区下的墙上时间换算成**所有**对应的绝对时间戳。
 *
 * 夏令时让「墙上时刻 → 绝对时刻」变成 0～2 个解：
 *   - 春令时跳过的那一小时（纽约 3 月某日 02:00–03:00）没有任何绝对时刻对应，返回空数组；
 *   - 秋令时重复的那一小时（11 月某日 01:00–02:00）对应两个绝对时刻，都返回。
 *
 * 只按单条偏移修正一次的旧实现（`guess - offset(guess - offset(guess))`）两个方向都会
 * 出错：春令时那天会把不存在的边界算到一个**已经过去**的时刻，秋令时那天只取其中一个
 * 解——胶囊上的倒计时因此在 DST 切换日错到 21–24 小时。
 *
 * 做法：取目标墙上时刻前后各 26 小时处的偏移作为候选（真实 DST 幅度 ≤ 2 小时，26 小时
 * 足以跨过任何一次切换），对每个候选偏移反解一次，再用 `zonedParts` 复算验证——只有
 * 复算出的墙上时刻与目标完全一致才是真解。
 * @param wall - `{ year, month, day, hour, minute, second }`，均为时区本地值。
 * @param timezone - IANA 时区名。
 * @returns 升序的绝对时间戳数组（0、1 或 2 个）。
 */
function wallClockTimestamps(wall, timezone) {
  const naive = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second ?? 0)
  const windows = [naive - 26 * 3600_000, naive + 26 * 3600_000, naive]
  const solutions = new Set()
  for (const probe of windows) {
    const instant = naive - zoneOffsetMs(probe, timezone)
    const clock = zonedParts(instant, timezone)
    if (clock.year === wall.year
      && clock.month === wall.month
      && clock.day === wall.day
      && clock.minute === wall.hour * 60 + wall.minute
      && clock.second === (wall.second ?? 0)) {
      solutions.add(instant)
    }
  }
  return [...solutions].sort((left, right) => left - right)
}

/**
 * 在 `[from, to]` 之间寻找 UTC 偏移发生变化的时刻（分钟精度）。
 *
 * 只比较窗口两端的偏移：真实时区的偏移变化只来自夏令时，两次切换相隔数月，因此在一个
 * 最多几十天的窗口里最多发生一次。两端相同即认为窗口内没有切换（2 次 Intl 调用），
 * 不同则二分到分钟（约 16 次）。比「预扫一整年（366 次）」便宜两个数量级——后者在每秒
 * 调用的倒计时路径上会明显卡顿。
 * @param timezone - IANA 时区名。
 * @param from - 窗口起点（毫秒）。
 * @param to - 窗口终点（毫秒）。
 * @returns 切换时刻（毫秒），窗口内没有切换时为 null。
 */
function transitionBetween(timezone, from, to) {
  const startOffset = zoneOffsetMs(from, timezone)
  if (zoneOffsetMs(to, timezone) === startOffset) return null
  let low = from
  let high = to
  while (high - low > 60_000) {
    const mid = low + Math.floor((high - low) / 120_000) * 60_000
    if (mid <= low) break
    if (zoneOffsetMs(mid, timezone) === startOffset) low = mid
    else high = mid
  }
  return high
}

/** 按调度对象缓存的例外日期集合与扫描上限。 */
const scheduleInfoCache = new WeakMap()

/**
 * 取（或建）一个调度的查询辅助结构。
 *
 * `holidays` / `workdays` 是日期数组：`tariffAt` 每折一个用量样本、倒计时每秒都要查，
 * `includes` 在 62 个日期的随包数据上是线性扫描。这里一次性转成 Set 并按调度对象
 * 缓存（调度是冻结对象，按身份缓存安全）。
 *
 * 顺带算出扫描上限：例外日期只影响「找不到切换点时的上界」，取首末例外日期的跨度
 * 加 8 天余量，硬顶 400 天。
 * @param schedule - 归一化后的调度。
 * @returns `{ holidays, workdays, maxScanDays }`。
 */
function scheduleInfo(schedule) {
  const cached = scheduleInfoCache.get(schedule)
  if (cached !== undefined) return cached
  const holidays = new Set(schedule.holidays ?? [])
  const workdays = new Set(schedule.workdays ?? [])
  let first = Infinity
  let last = -Infinity
  for (const date of [...holidays, ...workdays]) {
    const time = Date.parse(`${date}T00:00:00Z`)
    if (!Number.isFinite(time)) continue
    if (time < first) first = time
    if (time > last) last = time
  }
  const spanDays = first === Infinity ? 0 : Math.max(0, Math.round((last - first) / 86_400_000))
  const info = { holidays, workdays, maxScanDays: Math.min(400, 8 + spanDays) }
  scheduleInfoCache.set(schedule, info)
  return info
}

/**
 * 判定一个时间戳落在条目调度的哪个时段。
 *
 * 判定顺序：先看调度的 `holidays`（法定节假日，直接算空闲，即使落在高峰星期），
 * 再看它是否是高峰日——`peakDays` 命中的星期，或 `workdays`（调休上班）命中的
 * 日期——最后看是否落在某个高峰窗口内。
 * @param entry - 归一化后的价目条目。
 * @param timestamp - 事件时间（毫秒）。
 * @returns `'peak'` 或 `'offPeak'`；无空闲价或时间戳非法时恒为 `'peak'`。
 */
export function tariffAt(entry, timestamp) {
  if (entry.prices.offPeak === undefined || entry.schedule === null) return 'peak'
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return 'peak'
  const schedule = entry.schedule
  const info = scheduleInfo(schedule)
  const clock = zonedParts(timestamp, schedule.timezone)
  const date = `${String(clock.year).padStart(4, '0')}-${String(clock.month).padStart(2, '0')}-${String(clock.day).padStart(2, '0')}`
  // 法定节假日不算高峰，优先于高峰星期与调休——同一天同时出现在两张表里时以假期为准。
  if (info.holidays.has(date)) return 'offPeak'
  const peakDay = schedule.peakDays.includes(clock.weekday) || info.workdays.has(date)
  if (!peakDay) return 'offPeak'
  const inWindow = schedule.peakWindows.some(([start, end]) => {
    const from = minuteOf(String(start))
    const to = minuteOf(String(end))
    return from !== null && to !== null && clock.minute >= from && clock.minute < to
  })
  return inWindow ? 'peak' : 'offPeak'
}

/**
 * 找出一个时刻之后的下一次时段切换。
 *
 * 时段只可能在三类时刻变化：
 *   1. 窗口起点、窗口终点与零点这些**墙上**边界；
 *   2. UTC 偏移跳变瞬间——春令时跳过的那个小时里没有任何墙上时刻对应，但时钟跨过
 *      窗口边界的那一刻就是切换点（例如高峰 01:00–02:00、纽约春令时当天 02:00 不存在，
 *      切换发生在 01:59:59→03:00 的跳变瞬间），漏掉它倒计时会多算一整天；
 *   3. 秋令时重复小时的两个解都要尝试——同一个墙上时刻可能对应两个绝对时刻。
 *
 * 逐日推进的上限取决于调度里例外日期的**跨度**：没有例外时 8 天足够（最稀疏的规则
 * 「只在周一 09:00-12:00」从周一 12:00 起要等近 7 天）；有例外时要覆盖「第一个例外日
 * 到最后一个例外日」再留 8 天余量。旧实现固定 32 天，遇到「连续 5 个周一放假」那种
 * 跨度 28 天、下一次高峰在 34.88 天后的规则仍会算不出切换（倒计时消失）。
 * 逐日推进、**当天内提前返回**：真正的切换点通常就在当天或次日，逐日枚举到第一个
 * 不同时段就停。旧实现先把最多 400 天 × 5 个边界 × 3 个探针的候选全部枚举完再排序
 * ——随包节假日数据跨 2026–2027（62 个日期）时，一次调用要 12036 次
 * `Intl.formatToParts`、约 55 ms，而浏览器半每秒调用一次。
 * @param entry - 归一化后的价目条目（必须带调度与空闲价）。
 * @param timestamp - 起始时刻（毫秒）。
 * @returns `{ at, tariff }`；超出上限仍未找到时为 null。
 */
function nextTariffBoundary(entry, timestamp) {
  const schedule = entry.schedule
  const info = scheduleInfo(schedule)
  const current = tariffAt(entry, timestamp)
  const clock = zonedParts(timestamp, schedule.timezone)
  const boundaries = new Set([0])
  for (const [start, end] of schedule.peakWindows) {
    boundaries.add(minuteOf(String(start)))
    boundaries.add(minuteOf(String(end)))
  }
  const minutes = [...boundaries].filter(value => value !== null).sort((a, b) => a - b)
  const dayMs = 86_400_000
  const maxOffset = info.maxScanDays
  const horizon = timestamp + maxOffset * dayMs
  // 偏移跳变在窗口内最多一次，先定位（两端相同只有 2 次 Intl，命中才二分）。
  // 它放进第 0 天的候选里：按天升序比较时，它要么被同一天更早的候选抢先，
  // 要么作为「前面几天都没有切换」时的正确结果返回。
  const transition = transitionBetween(schedule.timezone, timestamp, horizon)
  for (let dayOffset = 0; dayOffset <= maxOffset; dayOffset += 1) {
    const date = new Date(Date.UTC(clock.year, clock.month - 1, clock.day + dayOffset))
    const candidates = []
    for (const minute of minutes) {
      for (const instant of wallClockTimestamps({
        year: date.getUTCFullYear(),
        month: date.getUTCMonth() + 1,
        day: date.getUTCDate(),
        hour: Math.floor(minute / 60),
        minute: minute % 60,
        second: 0,
      }, schedule.timezone)) {
        if (instant > timestamp) candidates.push(instant)
      }
    }
    if (dayOffset === 0 && transition !== null && transition > timestamp) candidates.push(transition)
    candidates.sort((left, right) => left - right)
    for (const instant of candidates) {
      const tariff = tariffAt(entry, instant)
      if (tariff !== current) return { at: instant, tariff }
    }
  }
  return null
}

/**
 * 判定一个条目在某一时刻的计费状态，含下一次切换的等待时间。
 *
 * host 与浏览器半各有一份同构实现：host 用 {@link tariffAt} 给每个用量样本定档，
 * 浏览器用这里的 `remainingMs` 渲染胶囊上的「当前时段 + 剩余时间」。两侧必须
 * 给出相同的时段与相同的切换时刻，否则倒计时会指向一个不会发生切换的时间点。
 * @param entry - 归一化后的价目条目。
 * @param timestamp - 当前时刻（毫秒）。
 * @returns `{ split, tariff, nextTariff, remainingMs }`；不分峰谷时 `split` 为
 *   false，`nextTariff` 与 `remainingMs` 为 null。
 */
export function tariffStateAt(entry, timestamp) {
  if (entry.prices.offPeak === undefined || entry.schedule === null
    || typeof timestamp !== 'number' || !Number.isFinite(timestamp)) {
    return { split: false, tariff: 'peak', nextTariff: null, remainingMs: null }
  }
  const tariff = tariffAt(entry, timestamp)
  const next = cachedNextBoundary(entry, timestamp)
  return {
    split: true,
    tariff,
    nextTariff: next === null ? null : next.tariff,
    remainingMs: next === null ? null : Math.max(0, next.at - timestamp),
  }
}

/**
 * 下一次切换点按条目缓存：只要查询时刻还没跨过它，结果就不变。
 *
 * 浏览器半每秒调用一次 `tariffStateAt`，而切换点本身在跨过之前是常量——缓存后每秒
 * 只剩一次 `tariffAt`（1 次 Intl），不必重跑整段扫描。条目对象在每次快照里是新实例，
 * WeakMap 不会持有陈旧数据。
 */
const boundaryCache = new WeakMap()

/**
 * 取（或重算）一个条目的下一次切换点。
 * @param entry - 归一化后的价目条目（必须带调度与空闲价）。
 * @param timestamp - 查询时刻（毫秒）。
 * @returns `{ at, tariff }` 或 null。
 */
function cachedNextBoundary(entry, timestamp) {
  const cached = boundaryCache.get(entry)
  if (cached !== undefined && timestamp >= cached.since && timestamp < cached.next.at) return cached.next
  const next = nextTariffBoundary(entry, timestamp)
  if (next !== null) boundaryCache.set(entry, { since: timestamp, next })
  return next
}

/**
 * 折叠一个用量样本时的时段归属。
 *
 * 这是**唯一**应该用来给样本分桶的入口：找不到价目条目、或条目没有空闲价时返回
 * `'flat'`（不分峰谷），而不是冒充 `'peak'`。后者会让「高峰用量」凭空变大——条目
 * 还不存在（用户尚未配置）或只填了统一单价时，那两档价格在文件里根本不存在。
 *
 * 投影状态是持久化的检查点，标签一旦写进去就冻结，因此把「不知道」说成「高峰」
 * 无法靠事后补规则自动纠正；调用方另需让检查点随价目表失效（见 `stateVersion`）。
 * @param entry - 命中的价目条目，未命中为 null。
 * @param timestamp - 样本时间（毫秒）。
 * @returns `'peak'`、`'offPeak'` 或 `'flat'`。
 */
export function tariffOf(entry, timestamp) {
  if (entry === null || entry === undefined) return 'flat'
  if (entry.prices.offPeak === undefined || entry.schedule === null) return 'flat'
  // 时间戳不可用时同样不知道落在哪个时段，不能顺手记成高峰。
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return 'flat'
  return tariffAt(entry, timestamp)
}

/**
 * 计算一个 token 桶在指定时段下的费用明细。
 * @param entry - 命中的价目条目。
 * @param tariff - `'peak'`、`'offPeak'` 或 `'flat'`；只有 `'offPeak'` 走空闲价块。
 * @param buckets - `{ input, cacheRead, cacheWrite, output }` token 数。
 * @returns 各桶金额与合计，未定价的桶为 0。
 */
export function costOfEntry(entry, tariff, buckets) {
  const unit = entry.prices.offPeak !== undefined && tariff === 'offPeak' ? entry.prices.offPeak : entry.prices.peak
  const components = {}
  let amount = 0
  for (const bucket of BUCKET_KEYS) {
    const tokens = nonNegativeNumber(buckets?.[bucket] ?? 0) ?? 0
    const price = unit[bucket] ?? 0
    const value = tokens / TOKENS_PER_MILLION * price
    components[bucket] = value
    amount += value
  }
  return { amount, currency: entry.currency, components, unit: { ...unit }, entryId: entry.id, tariff }
}

/**
 * 校验汇率表。
 *
 * 形状是 `{ 币种代码: 数值 }`，含义为**1 单位该币种等于多少展示币种**——即汇率
 * 已经是「相对展示币种」的方向，换算时直接相乘。展示币种自身不该出现在表里
 * （它是目标，不是来源），出现就报错，免得用户以为写了会生效。
 *
 * @param raw - 配置里的 `exchangeRates`。
 * @param displayCurrency - 展示币种（折算目标）。
 * @returns 冻结的汇率表；未配置时为空对象。
 * @throws 当形状错误、币种码非法、汇率为非正数或误含展示币种时。
 */
export function normalizeExchangeRates(raw, displayCurrency = DEFAULT_CURRENCY) {
  if (raw === undefined || raw === null) return Object.freeze({})
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('exchangeRates 必须是对象')
  const result = {}
  for (const [key, rate] of Object.entries(raw)) {
    const code = nonEmptyString(key)
    if (code === null) throw new Error('exchangeRates 的币种代码不能为空')
    const currency = assertCurrencyCode(code, 'exchangeRates 的币种代码')
    if (currency === displayCurrency) {
      throw new Error(`exchangeRates 不应包含展示币种 ${currency}：它是折算目标，不需要汇率`)
    }
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
      throw new Error(`exchangeRates.${currency} 必须是正数`)
    }
    result[currency] = rate
  }
  return Object.freeze(result)
}

/**
 * 合并汇率表：文件层在前，配置层覆盖。
 *
 * 汇率现在主要写在 `token-fee.json` 里（改完即生效，不用重启），`cordis.yml` 里那份
 * 仍然保留为管理员覆盖——沿用与价目表相同的层次顺序（内置 → 用户文件 → 插件配置），
 * 因此同一个币种在配置里写了就以配置为准，没写的沿用文件里的。
 *
 * 两层在进入这里之前都应已过 {@link normalizeExchangeRates}；这里只做键级合并，
 * 不重复校验（否则「配置里写 0」这类错误会在两处以不同措辞抛出）。
 * @param fileRates - 文件层的汇率表。
 * @param configRates - 配置层的汇率表。
 * @returns 冻结的合并结果。
 */
export function mergeExchangeRates(fileRates, configRates) {
  const merged = { ...(fileRates ?? {}), ...(configRates ?? {}) }
  return Object.freeze(merged)
}

/**
 * 两张汇率表是否等价（键集相同、每个值相等）。
 *
 * 用来判断「只改了汇率」的变化：那种改动不影响折叠语义，因此不该动
 * `projectionVersion`（会把所有会话检查点作废、白折一遍历史），但**必须**通知
 * 订阅者，否则面板上的折算合计要等下次重启才更新。
 * @param left - 左表。
 * @param right - 右表。
 * @returns 等价时为真。
 */
export function sameExchangeRates(left, right) {
  const a = left ?? {}
  const b = right ?? {}
  const aKeys = Object.keys(a)
  if (aKeys.length !== Object.keys(b).length) return false
  return aKeys.every(key => a[key] === b[key])
}

/** 并列展示用的币种合计：展示币种在前，其余按金额降序，只保留金额大于 0 的。 */
function currencyTotals(byCurrency, displayCurrency) {
  return Object.entries(byCurrency)
    .filter(([, value]) => value > 0)
    .map(([currency, amount]) => ({ currency, amount }))
    .sort((a, b) => {
      if (a.currency === displayCurrency) return -1
      if (b.currency === displayCurrency) return 1
      return b.amount - a.amount
    })
}

/**
 * 折算合计。
 *
 * 只有**每一种**存在金额的币种都配了汇率时才返回值——半个合计比没有合计更危险：
 * 它看起来像「全部算完了」，实际漏掉了一种币，正是这个函数要避免的事。
 * @returns 折算成展示币种的合计；任一外币缺汇率时为 null。
 */
function convertedTotal(byCurrency, displayCurrency, exchangeRates) {
  let total = 0
  for (const [currency, amount] of Object.entries(byCurrency)) {
    if (amount === 0) continue
    if (currency === displayCurrency) {
      total += amount
      continue
    }
    const rate = exchangeRates?.[currency]
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) return null
    total += amount * rate
  }
  return total
}

/**
 * 把投影里的用量行换算成费用视图。
 *
 * 用量行来自 host 投影，每行是「一个 (provider, model, tariff) 三元组的四个 token 桶」。
 * 行按条目解析价格：未命中的行只报 token 数，金额为 null，并计入 `unpriced`。
 *
 * 多币种：`amount` 只累加展示币种，各币种原值另进 `byCurrency` 与并列展示用的
 * `totals`。配了汇率时 `convertedAmount` 给出折算合计；**缺任一外币汇率就是
 * null**，不会给出一个悄悄漏币的「合计」。换算方向见 {@link normalizeExchangeRates}。
 *
 * @param rows - 用量行数组，每行含 `provider`、`model`、`tariff` 与四个桶。
 * @param entries - 归一化后的价目表。
 * @param displayCurrency - 展示币种。
 * @param exchangeRates - `{ 币种: 汇率 }`，1 单位该币种等于多少展示币种。
 * @returns 展示用的费用视图。
 */
export function computeCost(rows, entries, displayCurrency = DEFAULT_CURRENCY, exchangeRates = {}) {
  const models = []
  const byCurrency = {}
  const unpriced = []
  let amount = 0
  let tokens = 0
  for (const row of rows ?? []) {
    const buckets = {}
    for (const bucket of BUCKET_KEYS) buckets[bucket] = nonNegativeNumber(row?.[bucket] ?? 0) ?? 0
    const rowTokens = BUCKET_KEYS.reduce((sum, bucket) => sum + buckets[bucket], 0)
    tokens += rowTokens
    const entry = matchEntry(entries, row.provider, row.model)
    if (entry === null) {
      unpriced.push({ provider: row.provider, model: row.model, buckets })
      // 没有条目就没有时段可判：兜底与 `tariffOf` 一致取 `flat`（「不知道」），
      // 而不是 `peak`——后者会把未定价的用量说成高峰。
      models.push({
        provider: row.provider,
        model: row.model,
        tariff: row.tariff ?? 'flat',
        buckets,
        tokens: rowTokens,
        priced: false,
        currency: null,
        amount: null,
        components: null,
        entryId: null,
      })
      continue
    }
    const cost = costOfEntry(entry, row.tariff ?? tariffOf(entry, row.time), buckets)
    byCurrency[cost.currency] = (byCurrency[cost.currency] ?? 0) + cost.amount
    if (cost.currency === displayCurrency) amount += cost.amount
    models.push({
      provider: row.provider,
      model: row.model,
      tariff: cost.tariff,
      buckets,
      tokens: rowTokens,
      priced: true,
      currency: cost.currency,
      amount: cost.amount,
      components: cost.components,
      entryId: cost.entryId,
    })
  }
  return {
    currency: displayCurrency,
    amount,
    tokens,
    models,
    unpriced,
    byCurrency,
    /** 并列展示用：展示币种在前，其余按金额降序，只含金额大于 0 的币种。 */
    totals: currencyTotals(byCurrency, displayCurrency),
    /** 折算成展示币种的合计；任一外币缺汇率时为 null。 */
    convertedAmount: convertedTotal(byCurrency, displayCurrency, exchangeRates),
    /** 有金额但没配汇率、因而折不进合计的币种。 */
    missingRates: Object.keys(byCurrency)
      .filter(currency => currency !== displayCurrency && byCurrency[currency] > 0 && exchangeRates?.[currency] === undefined),
    /** 展示币种之外还存在金额时为 true。 */
    mixedCurrency: Object.keys(byCurrency).some(currency => currency !== displayCurrency && byCurrency[currency] > 0),
  }
}


/**
 * 内置的搜索单价。
 *
 * DeepSeek 官方 Search API（DSH 搜索提供方 id `deepseek-search-api`）按成功请求计费：
 * 每 1,000 次 5 元（DeepSeek 官方 2026-11 价格），即每次 `0.005` 元 CNY。
 *
 * **只对应这一个搜索提供方**：其他搜索提供方（旧版 Messages 搜索 `deepseek-official`、
 * 第三方搜索 API）不套用这个价格——它们要么按模型 token 计费、要么有自己的价目，
 * 需要时由用户在 `searchPrices` 里单独配置。
 */
export const BUILTIN_SEARCH_PRICES = Object.freeze({
  'deepseek-search-api': Object.freeze({ amount: 0.005, currency: 'CNY' }),
})

/** 校验一个搜索单价：`{ amount, currency }`。 */
function normalizeSearchPrice(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} 必须是 { amount, currency } 对象`)
  }
  for (const key of Object.keys(value)) {
    if (key !== 'amount' && key !== 'currency') {
      throw new Error(`${label} 含未知字段：${key}（已知字段：amount, currency）`)
    }
  }
  const amount = value.amount
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
    throw new Error(`${label}.amount 必须是非负数字`)
  }
  const currency = assertCurrencyCode(nonEmptyString(value.currency) ?? DEFAULT_CURRENCY, `${label}.currency`)
  return Object.freeze({ amount, currency })
}

/**
 * 校验用户文件里的 `searchPrices`：`{ 搜索提供方 id: { amount, currency } }`。
 * 缺省或 null 返回空表。
 * @param value - 文件里的值。
 * @param label - 出错信息里使用的定位标签。
 * @returns 冻结的映射表。
 */
export function normalizeSearchPrices(value, label = 'token-fee.json searchPrices') {
  if (value === undefined || value === null) return Object.freeze({})
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} 必须是对象`)
  const result = {}
  for (const [provider, raw] of Object.entries(value)) {
    const id = nonEmptyString(provider)
    if (id === null) throw new Error(`${label} 的搜索提供方 id 不能为空`)
    result[id] = normalizeSearchPrice(raw, `${label}.${id}`)
  }
  return Object.freeze(result)
}

/**
 * 合并搜索单价层：后面的层按提供方覆盖前面的层（内置价 <- 用户文件）。
 * @param layers - 从低到高的层。
 * @returns 冻结的合并结果。
 */
export function mergeSearchPrices(...layers) {
  const merged = {}
  for (const layer of layers) {
    if (layer === undefined || layer === null) continue
    for (const [provider, price] of Object.entries(layer)) merged[provider] = price
  }
  return Object.freeze(merged)
}

/** 两个搜索单价表是否逐提供方相同（amount 与 currency）。 */
export function sameSearchPrices(left, right) {
  const keys = new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})])
  for (const key of keys) {
    const a = left?.[key]
    const b = right?.[key]
    if (a === undefined || b === undefined) return false
    if (a.amount !== b.amount || a.currency !== b.currency) return false
  }
  return true
}
