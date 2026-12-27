#!/usr/bin/env node
/**
 * dsh-token-fee 浏览器半冒烟测试。
 *
 * 在 Node 里搭一个最小的 `window.__ModuleLoader__` 与 `document`，加载
 * `lib/client.js`，取出模块工厂，用真实 React（来自 dsh profile 的
 * node_modules，缺失时退回替身）渲染三个导出组件，并驱动 `apply` 检查
 * slot 注册。
 *
 * 运行：node scripts/test-client.mjs
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

let passed = 0
const failures = []
/** 未落定的异步用例；汇总前必须等它们跑完。 */
const pending = []

/**
 * 运行一个用例并记录结果。
 *
 * 异步用例必须登记到 `pending` 里而不是就地计数：本文件末尾的 `process.exit()`
 * 跑在微任务之前，直接调用 `body()` 的话异步断言根本来不及执行就被杀掉，用例会
 * 无条件算作通过——这正是「两侧时段兜底一致」等三条用例此前形同虚设的原因。
 * @param label - 用例名。
 * @param body - 用例体，可返回 promise。
 */
function test(label, body) {
  let result
  try {
    result = body()
  } catch (error) {
    failures.push({ label, error })
    return
  }
  if (result !== null && typeof result?.then === 'function') {
    pending.push(result.then(() => { passed += 1 }, (error) => { failures.push({ label, error }) }))
    return
  }
  passed += 1
}

//#region 加载模块

const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const profileModules = join(dshHome, 'profiles', 'node_modules')

/**
 * 解析一个真实依赖。
 *
 * 先找 dsh profile 的 `node_modules`（本机真实运行环境里的那一份），再退回本包
 * 自己的 `node_modules`（CI 里由 devDependencies 提供）。两者都没有时返回 null，
 * 渲染用例会跳过。
 * @param id - 模块标识。
 * @returns 模块，或 null。
 */
function tryRequire(id) {
  const anchors = [
    join(profileModules, 'noop.js'),
    join(import.meta.dirname, '..', 'noop.js'),
  ]
  for (const anchor of anchors) {
    try {
      return createRequire(anchor)(id)
    } catch {
      // 换下一个锚点。
    }
  }
  return null
}

/** 最小 DOM 替身：client.js 用它注入样式标签，并支持按 id 去重与移除。 */
const styleTags = []
globalThis.document = {
  // 只认 client.js 真正发出的选择器形状：style[data-plugin-css="<id>"]。
  querySelector: (selector) => {
    const match = /data-plugin-css="([^"]+)"/.exec(selector)
    if (match === null) return null
    return styleTags.find(tag => tag.dataset.pluginCss === match[1]) ?? null
  },
  createElement: () => ({
    dataset: {},
    textContent: '',
    remove() {
      const index = styleTags.indexOf(this)
      if (index >= 0) styleTags.splice(index, 1)
    },
  }),
  head: { appendChild: tag => styleTags.push(tag) },
}
globalThis.window = { innerWidth: 1280, innerHeight: 900 }

let loaded = null
globalThis.window.__ModuleLoader__ = {
  load(spec) {
    loaded = spec
  },
}

await import(pathToFileURL(join(import.meta.dirname, '..', 'lib', 'client.js')).href)

const react = tryRequire('react')
const jsxRuntime = tryRequire('react/jsx-runtime')
const reactDomServer = tryRequire('react-dom/server')
const hasRealReact = react !== null && jsxRuntime !== null && reactDomServer !== null

/** 替身 React：只够让模块工厂完成装配，不做真实渲染。 */
const stubReact = {
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useLayoutEffect: () => {},
  useMemo: factory => factory(),
  useRef: value => ({ current: value }),
  useCallback: fn => fn,
  useId: () => ':stub:',
}

const stubJsxRuntime = {
  jsx: (type, props) => ({ type, props }),
  jsxs: (type, props) => ({ type, props }),
}

/**
 * 官方图标的替身。
 *
 * 每个替身把自己渲染成带 `data-icon` 的 svg，用例据此断言实际取到的是哪一个
 * 导出名。图标命名换过一次口径：0.1.5-rc.1 至 0.1.6-alpha.2 把尺寸写进名字，
 * 0.1.7-rc.1 改成写字重，因此两套名字都要能渲染。
 * @param name - 写进 `data-icon` 的标记。
 * @returns 一个图标组件替身。
 */
function iconStub(name) {
  return () => react.createElement('svg', { 'data-icon': name })
}

/** 0.1.5-rc.1 ~ 0.1.6-alpha.2 形状的图标导出。 */
const LEGACY_ICONS = {
  IconDatabaseOutline16: iconStub('database-16'),
  IconChevronDownOutline14: iconStub('chevron-14'),
}

/** 0.1.7-rc.1 形状的图标导出。 */
const WEIGHTED_ICONS = {
  IconDatabaseOutlineRegular: iconStub('database-regular'),
  IconDatabaseOutlineMedium: iconStub('database-medium'),
  IconChevronDownOutlineRegular: iconStub('chevron-regular'),
  IconChevronDownOutlineMedium: iconStub('chevron-medium'),
}

/** 默认的官方 primitives 替身（旧命名，即 0.1.5-rc.1 / 0.1.6-alpha.2 的形状）。 */
function stubPrimitives(icons = LEGACY_ICONS) {
  return {
    ...icons,
    // 官方按钮：把 variant/size 落到 data 属性上，便于断言用的是哪一种样式。
    Button: ({ variant = 'ghost', size = 'md', children, ...rest }) => react.createElement(
      'button',
      { type: 'button', 'data-variant': variant, 'data-size': size, ...rest },
      children,
    ),
    // 组合框的下拉列表：展开时把候选渲染成列表，收起时只渲染 anchor。
    // 用 createElement 而不是裸对象，否则 React 会把它当成非法子节点。
    Menu: ({ open, anchor, items, onSelect }) => react.createElement(
      'span',
      null,
      anchor,
      open
        ? react.createElement(
          'ul',
          { className: 'tf_menuListStub' },
          items.map(item => react.createElement(
            'li',
            { key: item.id, 'data-id': item.id, onClick: () => onSelect(item.id) },
            item.type === 'label' ? item.text : item.id,
          )),
        )
        : null,
    ),
  }
}

/** 模块工厂收到的 require 实现。 */
function makeRequire(options = {}) {
  return id => {
    if (id === 'react') return hasRealReact ? react : stubReact
    if (id === 'react/jsx-runtime') return hasRealReact ? jsxRuntime : stubJsxRuntime
    if (id === 'react-dom') return { createPortal: node => node }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      return stubPrimitives(options.icons)
    }
    throw new Error(`未预期的模块请求：${id}`)
  }
}

const clientExports = loaded.factory(makeRequire())

//#endregion

//#region 测试替身

/** 带峰谷两档价的内置条目替身。 */
const SPLIT_BUILTIN = {
  id: 'builtin-deepseek-official-flash-cny',
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  currency: 'CNY',
  schedule: { timezone: 'Asia/Shanghai', peakDays: [1, 2, 3, 4, 5], peakWindows: [['09:00', '12:00']] },
  prices: {
    peak: { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 },
    offPeak: { input: 1, cacheRead: 0.02, cacheWrite: 0, output: 4 },
  },
  note: 'DeepSeek 官方定价。',
}

/** 只有单一价格的内置条目替身。 */
const FLAT_BUILTIN = {
  id: 'builtin-flat',
  provider: 'deepseek-official',
  model: 'flat-model',
  currency: 'CNY',
  schedule: null,
  prices: { peak: { input: 3, cacheRead: 0.1, cacheWrite: 0, output: 9 } },
}

/** 用户文件里的默认条目替身（有效表与编辑器草稿共用）。 */
const FILE_ENTRY = {
  id: 'mine',
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  currency: 'CNY',
  schedule: null,
  prices: { peak: { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 } },
}

/**
 * 价目表句柄替身。
 * @param options.entries - 有效价目表（`data.entries`），供费用换算使用。
 * @param options.fileEntries - 用户文件条目（`data.file.entries`），编辑器草稿的来源。
 * @param options.routes - 已配置路由，供 provider / model 建议使用。
 * @param options.displayCurrency - 展示币种，默认 `CNY`。
 * @param options.exchangeRates - 折算汇率表，默认空（只并列、不折算）。
 */
function fakePricing(options = {}) {
  const fileEntries = options.fileEntries ?? [FILE_ENTRY]
  const snapshot = {
    status: 'ready',
    error: options.error ?? null,
    data: {
      displayCurrency: options.displayCurrency ?? 'CNY',
      exchangeRates: options.exchangeRates ?? {},
      entries: options.entries ?? fileEntries,
      builtin: options.builtin ?? [SPLIT_BUILTIN],
      schedules: {},
      builtinSchedules: { deepseek: { timezone: 'Asia/Shanghai', peakDays: [1, 2, 3, 4, 5], peakWindows: [['09:00', '12:00'], ['14:00', '18:00']] } },
      routes: options.routes ?? [
        {
          id: 'deepseek-official',
          name: 'DeepSeek',
          models: [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }, { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }],
        },
        { id: 'my-gateway', name: 'My Gateway', models: [{ id: 'glm-5', name: 'GLM-5' }] },
      ],
      file: {
        path: '/tmp/token-fee.json',
        exists: options.fileEntries !== undefined,
        entries: fileEntries,
        schedules: options.fileSchedules ?? null,
        error: options.fileError ?? null,
      },
      configEntryCount: 0,
    },
  }
  return {
    get: () => snapshot,
    subscribe: () => () => {},
    load: async () => {},
    save: async () => snapshot.data,
    reset: async () => snapshot.data,
  }
}

/** 一个把固定投影值喂给组件的 `useProjection` 替身。 */
function fakeUseProjection(value) {
  return () => value
}

/** 只覆盖被测断言的字典替身；缺失的键回退为键名，便于发现未翻译的调用。 */
const t = (key, params) => {
  const dictionary = {
    'pill.aria': '本会话花费 {value}',
    'pill.unpriced': '未配置价格',
    'pill.unpricedShort': '{count} 项未定价',
    'pill.modeFlat': '计费模式：统一',
    'pill.modeSplit': '计费模式：峰谷',
    'pill.tariffPeak': '当前时段：高峰',
    'pill.tariffOffPeak': '当前时段：空闲',
    'pill.remaining': '剩余时间：{time}',
    'bucket.input': '缓存未命中',
    'detail.tariffSplit': '区分峰谷',
    'detail.noPrice': '缺少价目条目',
    'detail.unpriced': '未配置价格',
    'detail.wildcard': '通配条目',
    'detail.flatBadge': '{tokens} 未记录时段',
    'detail.cardTokens': '{tokens} token',
    'detail.toggleModel': '展开或收起 {model} 的分桶明细',
    'detail.groupMeta': '{tokens} tokens · {value}',
    'detail.flatNote': '有 {tokens} tokens 是在峰谷规则生效之前记录的，插件无法判断它们属于哪个时段，现按高峰价计入。改一次价格配置即可让历史重新计算。',
    'bucket.cacheRead': '缓存命中',
    'bucket.cacheWrite': '缓存写入',
    'bucket.output': '输出',
    'editor.fileHint': '用户价目表：{path}',
    'editor.fileBroken': '文件无效，已暂停保存',
    'editor.fileBrokenHint': '价目表文件读不出来，已暂停保存以免覆盖；请先修好文件或放弃修改后重载。',
    'editor.save': '保存',
    'editor.discard': '放弃修改并重新载入',
    'editor.resetDefaults': '恢复内置价目',
    'editor.addEntry': '新增条目',
    'editor.addSchedule': '新增规则',
    'editor.offPeakShort': '空闲 · {bucket}',
    'editor.tariffPeak': '高峰',
    'editor.tariffOffPeak': '空闲',
    'editor.tariffFlat': '单价',
    'editor.customFlat': '自定义 · 统一单价',
    'editor.customSplit': '自定义 · 区分峰谷',
    'editor.edit': '编辑',
    'editor.invalidPriceShort': '—',
    'editor.invalidPriceHint': '不是有效的非负数字，保存时会按 0 处理',
    'editor.savedWithCorrections': '已保存。以下输入不是有效的非负数字，已按 0 保存：{fields}',
    'editor.dirtyHint': '修改后请点「保存」写入文件。',
    'editor.builtinSchedule': '内置规则',
    'editor.customSchedule': '自定义规则',
    'editor.builtinScheduleOverridden': '内置规则 · 已覆盖',
    'editor.revertSchedule': '恢复内置',
    'editor.collapse': '完成',
    'editor.scheduleName': '规则名称',
    'editor.scheduleNone': '单价',
    'editor.timezone': '时区',
    'editor.peakDays': '高峰星期',
    'editor.peakWindows': '高峰时段',
    'editor.holidays': '法定节假日',
    'editor.holidaysNone': '不排除',
    'editor.holidaysHint': '选中的节假日集合里，那些日期不算高峰。',
    'editor.addWindow': '新增时段',
    'weekday.mon': '一',
    'weekday.tue': '二',
    'weekday.wed': '三',
    'weekday.thu': '四',
    'weekday.fri': '五',
    'weekdayLong.sun': '周日',
    'weekdayLong.mon': '周一',
    'weekdayLong.tue': '周二',
    'weekdayLong.wed': '周三',
    'weekdayLong.thu': '周四',
    'weekdayLong.fri': '周五',
    'editor.dayRange': '{from} 至 {to}',
    'editor.hour': '时',
    'editor.minute': '分',
    'editor.windowInvalid': '结束需晚于开始',
    'editor.errorNoWindow': '规则 {rule} 至少要有一个高峰时段。',
    'editor.errorWindowFormat': '规则 {rule} 的第 {index} 个高峰时段没填全（时 00–23、分 00–59）。',
    'editor.errorWindowOrder': '规则 {rule} 的第 {index} 个高峰时段必须结束得比开始晚。',
    'editor.schedulesTitle': '峰谷规则',
    'editor.peakPrices': '高峰单价（每百万 token）',
    'editor.prices': '单价（每百万 token）',
    'editor.offPeakPrices': '空闲单价（每百万 token）',
    'editor.splitTariff': '区分峰谷',
    'editor.noEntries': '还没有自定义条目',
    'editor.providerEmpty': '（未填供应商）',
    'editor.entryCount': '{count} 条',
    'editor.toggleProvider': '展开或折叠 {provider}',
    'detail.totalLabel': '合计',
    'detail.totalLabelWithSubagents': '合计（含子代理）',
    'subagents.title': '子代理（{count}）',
    'subagents.toggle': '展开或收起 {label} 的用量明细',
    'subagents.unreadable': '读不到用量',
    'subagents.missing': '{count} 个子代理的用量暂时读不到，未计入合计。',
    'subagents.truncated': '另有 {count} 个未统计。',
    'subagents.noUsage': '未产生用量',
    'subagents.nested': '含 {count} 个嵌套',
    'subagents.error': '子代理用量读取失败：{message}',
    'detail.totalExact': '精确金额 {value} · 共 {tokens} tokens',
    'detail.convertedNote': '外币已按汇率折算：{rates}。折算合计是参考值，不是实际入账金额。',
    'detail.missingRate': '另有 {value} 未折算进合计：未配置 {codes} 的汇率。在插件配置里加 exchangeRates 即可并入。',
    'editor.listSeparator': '、',
    'settings.intro': '为每个供应商与模型配置 token 单价。',
  }
  const template = dictionary[key] ?? key
  if (params === undefined) return template
  return Object.entries(params).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), template)
}

/** 用真实 React 渲染一个元素为静态标记。 */
/**
 * 用服务端渲染器把元素渲染成静态标记。
 *
 * 组件本身只在浏览器里跑（bundle 由 Web Client 装载），这里借服务端渲染器做
 * 字符串比对。`useLayoutEffect` 在服务端渲染下不执行且会告警，而定位钩子必须
 * 无条件调用（hooks 规则），所以这条告警是测试手法的产物而非缺陷：面板只在
 * 用户点开后才渲染，服务端渲染永远不会产出它。只抑制这一条，其余告警照常抛出。
 * @param element - 要渲染的元素。
 * @returns 静态 HTML。
 */
function render(element) {
  assert.ok(hasRealReact, '需要真实 React 才能渲染')
  const originalError = console.error
  console.error = (...args) => {
    const first = typeof args[0] === 'string' ? args[0] : ''
    if (first.includes('useLayoutEffect does nothing on the server')) return
    originalError(...args)
  }
  try {
    return reactDomServer.renderToStaticMarkup(element)
  } finally {
    console.error = originalError
  }
}

/**
 * 渲染规则编辑表单。
 *
 * 规则卡片默认收敛成只读摘要，编辑控件只有展开后才存在，因此时区下拉、星期
 * 按钮、时段输入这些断言必须直接渲染表单组件。
 * @param overrides - 覆盖默认的 props。
 * @returns 静态 HTML。
 */
function renderScheduleEditor(overrides = {}) {
  return render(react.createElement(clientExports.ScheduleEditor, {
    name: 'deepseek',
    schedule: { timezone: 'Asia/Shanghai', peakDays: [1, 2, 3, 4, 5], peakWindows: [['09:00', '12:00']] },
    scheduleNames: ['deepseek'],
    holidaySets: FAKE_HOLIDAY_SETS,
    builtin: false,
    overridden: false,
    t,
    onChange: () => {},
    onRename: () => {},
    onRemove: () => {},
    onCollapse: () => {},
    ...overrides,
  }))
}

/** 节假日集合替身，形状与 host 快照里的 `holidaySets` 一致。 */
const FAKE_HOLIDAY_SETS = {
  cn: { name: '中国大陆法定节假日', holidays: ['2026-02-16'], workdays: ['2026-02-14'] },
}

/**
 * 渲染一张只读价目卡片。
 *
 * 条目列表现在默认按供应商折叠，凡是要断言卡片内部排版（单价表、页脚、徽章）的
 * 用例都应当直接渲染这张卡片，而不是绕经设置页再去展开分组——被测单元本来就是
 * 卡片，不是折叠层。
 * @param entry - 条目。
 * @param overrides - 覆盖默认的 props。
 * @returns 静态 HTML。
 */
function renderPriceCard(entry, overrides = {}) {
  return render(react.createElement(clientExports.PriceCard, {
    entry,
    badge: '内置',
    t,
    ...overrides,
  }))
}

/** 渲染条目编辑表单。 */
function renderEntryEditor(overrides = {}) {
  return render(react.createElement(clientExports.EntryEditor, {
    entry: FILE_ENTRY,
    index: 0,
    scheduleNames: ['deepseek'],
    routes: [
      {
        id: 'deepseek-official',
        name: 'DeepSeek',
        models: [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }, { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }],
      },
      { id: 'my-gateway', name: 'My Gateway', models: [{ id: 'glm-5', name: 'GLM-5' }] },
    ],
    onOverlayToggle: () => {},
    t,
    onChange: () => {},
    onRemove: () => {},
    onCollapse: () => {},
    ...overrides,
  }))
}

/** 构造一个捕获 slot 注册的客户端上下文替身。 */
function fakeClientContext() {
  const registrations = []
  return {
    registrations,
    ctx: {
      effect: factory => factory(),
      locale: {
        register: () => {},
        bind: () => t,
      },
      slots: {
        inject: (name, callback) => {
          callback()
        },
        register: (options, component) => {
          registrations.push({ options, component })
          return () => {}
        },
      },
    },
  }
}

//#endregion

//#region 用例

test('模块以正确的包名注册', () => {
  assert.equal(loaded.id, '@lantiosity/dsh-token-fee')
})

test('模块导出 apply 与 inject', () => {
  assert.equal(typeof clientExports.apply, 'function')
  assert.deepEqual(clientExports.inject, ['slots', 'locale'])
})

test('样式随 apply 注入且幂等', () => {
  // 注入是一个 effect：卸载即撤销，重新 apply 复用同一标签而不堆积。
  const first = fakeClientContext()
  clientExports.apply(first.ctx)
  assert.equal(styleTags.length, 1, '首次 apply 应注入一个样式标签')
  assert.match(styleTags[0].textContent, /\.tf_pill\{/)
  assert.equal(styleTags[0].dataset.plugin, '@lantiosity/dsh-token-fee')
  const second = fakeClientContext()
  clientExports.apply(second.ctx)
  assert.equal(styleTags.length, 1, '重复 apply 不应堆积样式标签')
})

test('样式 effect 的 disposer 移除本次注入的标签', () => {
  // 先把已有标签清掉，让下一次 apply 成为真正的创建者。
  while (styleTags.length > 0) styleTags[0].remove()
  const disposers = []
  const ctx = {
    effect: (factory) => {
      const disposer = factory()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    locale: { register: () => {}, bind: () => t },
    slots: { inject: () => {}, register: () => () => {} },
  }
  clientExports.apply(ctx)
  assert.equal(styleTags.length, 1)
  for (const dispose of disposers) dispose()
  assert.equal(styleTags.length, 0, 'disposer 应移除样式标签')
  // 复原：后续用例仍需要一个已注入的样式表。
  clientExports.apply(fakeClientContext().ctx)
})

test('样式只描述自己的元素，不改写其他插件的布局', () => {
  const cssText = styleTags[0].textContent
  // 依赖 ui-chat 的私有标记或改写承载其他 occupant 的父容器布局，都会在官方
  // 调整结构时造成破坏性失败（输入区被撑变形），而不只是视觉降级。
  assert.doesNotMatch(cssText, /data-composer-stats/, '不得依赖 ui-chat 的私有标记')
  assert.doesNotMatch(cssText, /:has\(>/, '不得改写承载其他 occupant 的父容器布局')
})

test('胶囊根节点交给 composer dock 排布，不独占整行', () => {
  // 回归：0.1.6-alpha.2 把 composer dock 抽成了一行 flex，slot 的每个 occupant
  // 都是它的直接子项。根节点写 width:100% 会吃掉整行剩余宽度，把官方统计胶囊
  // 与上下文表盘挤到两端。
  const rule = /\.tf_root\{([^}]*)\}/.exec(styleTags[0].textContent)
  assert.ok(rule !== null, '应有 .tf_root 规则')
  assert.doesNotMatch(rule[1], /(^|;)width:/, '不得自带宽度')
  assert.doesNotMatch(rule[1], /padding/)
  assert.doesNotMatch(rule[1], /(^|;)margin/)
  assert.match(rule[1], /min-width:0/)
  // 与官方 StatsPills.root 同一档次级文本。
  assert.match(rule[1], /--dsh-content-font-size-secondary/)
})

test('每处半透明菜单底色都配了毛玻璃滤镜', () => {
  // 回归：0.1.7-alpha.1 起 `--dsw-specific-menu` 从不透明变成了半透明，官方契约
  // 是「绘制该底色的高层级表面同时应用 `backdrop-filter:
  // var(--dsw-menu-backdrop-filter)`」。只画底色不加模糊，表面就是一层能看穿
  // 页面的玻璃。
  //
  // 这里断言的是「所有」绘制该底色的规则，而不是逐个点名：新增一处表面时忘了
  // 配对滤镜，用例就会失败，不必等它被写第二遍。DSH 自己的
  // elevation-styles 用例用的也是这条判据。
  const cssText = styleTags[0].textContent
  const menus = [...cssText.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter(([, , body]) => /background:var\(--dsw-specific-menu\)/.test(body))
  assert.ok(menus.length > 0, '应至少有一处绘制菜单底色')
  for (const [, selector, body] of menus) {
    assert.match(body, /backdrop-filter:var\(--dsw-menu-backdrop-filter\)/, `${selector.trim()} 画了菜单底色却没配毛玻璃滤镜`)
  }
  // 0.1.6-alpha.2 及更早没有这个变量，声明在计算值阶段失效、backdrop-filter 回到
  // none，正是需要的降级（那边底色本就不透明），所以不需要版本判断。
  assert.ok(menus.some(([, selector]) => selector.includes('.tf_panel')), '面板应在其中')
})

test('吸顶控件用不透明表面，不靠毛玻璃遮住滚过去的正文', () => {
  // 回归：保存条曾照抄面板的 `--dsw-specific-menu` + 毛玻璃。但保存条嵌在**已经有**
  // `backdrop-filter` 的面板里，嵌套的滤镜不会再去模糊祖先之外的内容，于是半透明
  // 底色直接透出滚过去的正文。官方对 sticky 控件也是这条规矩：
  // TerminalBlock.module.css 的「Card surface, not transparent」。
  const cssText = styleTags[0].textContent
  const sticky = [...cssText.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter(([, , body]) => /position:sticky/.test(body))
  assert.ok(sticky.length > 0, '应至少有一处吸顶控件')
  for (const [, selector, body] of sticky) {
    assert.doesNotMatch(body, /background:var\(--dsw-specific-menu\)/, `${selector.trim()} 是吸顶控件，不得用半透明菜单底色`)
    assert.match(body, /background:var\(--dsw-alias-bg-layer-\d\)/, `${selector.trim()} 是吸顶控件，需要不透明层级底色`)
  }
  assert.ok(sticky.some(([, selector]) => selector.includes('.tf_saveBar')), '保存条应在其中')
})

test('样式引用的设计 token 都在已核对的白名单里', () => {
  // 回归：曾引用 `--dsw-alias-fill-l1`/`-l2`、`--dsw-alias-separator-primary` 与
  // `--dsw-alias-state-warning-primary`。前三个 DSH 从未定义过，第四个是
  // `--dsw-alias-state-warn-primary` 的笔误——引用不存在的自定义属性会让整条声明
  // 在计算值阶段失效，选中态底色、徽章底色、分隔符颜色全部静默丢失。
  //
  // 白名单是逐个对着 DSH 的 ui-theme 与 ui-primitives 核对过的；`--dsw-menu-backdrop-filter`
  // 只从 0.1.7-alpha.1 起存在，其余在整个 0.1.5-rc.1 ~ 0.1.7-rc.1 区间都有。
  const allowlist = new Set([
    '--dsw-alias-bg-layer-3',
    '--dsw-alias-border-l1',
    '--dsw-alias-border-l2',
    '--dsw-alias-border-l4',
    '--dsw-alias-brand-primary',
    '--dsw-alias-interactive-bg-hover',
    '--dsw-alias-interactive-bg-hover-danger',
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-label-tertiary',
    '--dsw-alias-state-error-primary',
    '--dsw-alias-state-warn-primary',
    '--dsw-elevation-prominent',
    '--dsw-elevation-stroke-color',
    '--dsw-menu-backdrop-filter',
    '--dsw-specific-menu',
  ])
  const used = new Set(Array.from(styleTags[0].textContent.matchAll(/--dsw-[a-z0-9-]+/g), match => match[0]))
  assert.deepEqual([...used].filter(token => !allowlist.has(token)).sort(), [], '出现了未核对的设计 token')
  // 反向也要盯：白名单里被写错的 token 永远不该再出现。
  for (const typo of ['--dsw-alias-fill-l1', '--dsw-alias-fill-l2', '--dsw-alias-separator-primary', '--dsw-alias-state-warning-primary']) {
    assert.ok(!used.has(typo), `${typo} 在 DSH 里不存在`)
  }
})

test('表单控件沿用官方 ConfigField 的配方', () => {
  // 回归：面板里的输入框与下拉框曾是 1px border-l2 + 7px 圆角 + bg-overlay，
  // 聚焦只把描边从 l2 换成 l1——比 DSH 其余控件重，对焦时又几乎没有反应。
  // 官方的 `ConfigField.module.css` 与 `settings-form/fields.module.css` 一致给出：
  // 0.5px 发丝描边（border-l4）、8px 圆角、层级底色、对焦换品牌色、非法值换错误色。
  const cssText = styleTags[0].textContent
  /** 取出某条规则的声明体；选择器逐字匹配，因此逗号列表也照写。 */
  const ruleBody = (selector) => {
    const at = cssText.indexOf(`${selector}{`)
    if (at < 0) return null
    return cssText.slice(at + selector.length + 1, cssText.indexOf('}', at))
  }

  for (const selector of ['.tf_input,.tf_select', '.tf_combo', '.tf_clock', '.tf_ruleName', '.tf_day']) {
    const body = ruleBody(selector)
    assert.ok(body !== null, `应有 ${selector} 规则`)
    assert.match(body, /border:0\.5px solid var\(--dsw-alias-border-l4\)/, `${selector} 应用 0.5px 发丝描边`)
    assert.match(body, /border-radius:8px/, `${selector} 应用 8px 圆角`)
  }
  for (const selector of ['.tf_input:focus,.tf_select:focus', '.tf_combo:focus-within', '.tf_clock:focus', '.tf_ruleName:focus']) {
    const body = ruleBody(selector)
    assert.ok(body !== null, `应有 ${selector} 规则`)
    assert.match(body, /border-color:var\(--dsw-alias-brand-primary\)/, `${selector} 对焦时应换成品牌色描边`)
  }
  // 非法值走官方属性，不再自造 data 属性。
  assert.match(cssText, /\[aria-invalid='true'\]/)
  assert.doesNotMatch(cssText, /\[data-invalid\]/)
})

test('规则表单给出法定节假日下拉框', () => {
  // 数据随包发布、由 host 通过快照送达，因此界面里只可能选到真实存在的集合；
  // 值写的是集合名而不是日期数组，落盘时保持名字，换一年的数据只需换配置文件。
  const html = renderScheduleEditor()
  assert.match(html, /<span class="tf_fieldLabel">法定节假日<\/span>/)
  assert.match(html, /<option value=""[^>]*>不排除<\/option>/, '要能选回「不排除」')
  assert.match(html, /<option value="cn"[^>]*>中国大陆法定节假日<\/option>/, '选项用集合的展示名')
  assert.match(html, /Dates in the selected holiday set|选中的节假日集合/, '应有说明')

  // 选中态由草稿里的集合名决定。
  const selected = renderScheduleEditor({
    schedule: { timezone: 'Asia/Shanghai', peakDays: [1], peakWindows: [['09:00', '12:00']], holidays: 'cn' },
  })
  assert.match(selected, /<option value="cn"[^>]*selected[^>]*>中国大陆法定节假日<\/option>/)

  // 文件里写了数据中没有的名字时补进选项，避免一编辑就把它丢掉。
  const unknown = renderScheduleEditor({
    schedule: { timezone: 'Asia/Shanghai', peakDays: [1], peakWindows: [['09:00', '12:00']], holidays: 'custom' },
  })
  assert.match(unknown, /<option value="custom"[^>]*selected[^>]*>custom<\/option>/)
})

test('规则摘要带上节假日集合的展示名', () => {
  const collapsed = render(react.createElement(clientExports.RuleCard, {
    name: 'mine',
    schedule: { timezone: 'Asia/Shanghai', peakDays: [1], peakWindows: [['09:00', '12:00']], holidays: 'cn' },
    badge: '自定义规则',
    holidaySets: FAKE_HOLIDAY_SETS,
    t,
    actions: null,
  }))
  assert.match(collapsed, /Asia\/Shanghai · 周一 · 09:00–12:00 · 中国大陆法定节假日/)
  // 没挂集合时不显示这一段。
  const plain = render(react.createElement(clientExports.RuleCard, {
    name: 'mine',
    schedule: { timezone: 'Asia/Shanghai', peakDays: [1], peakWindows: [['09:00', '12:00']] },
    badge: '自定义规则',
    holidaySets: FAKE_HOLIDAY_SETS,
    t,
    actions: null,
  }))
  assert.doesNotMatch(plain, /中国大陆法定节假日/)
})

test('浏览器半的时段判定与 host 半一样认节假日', async () => {
  // 两侧的 tariffAt 是两份镜像实现；浏览器侧漏掉节假日会让胶囊把假期显示成高峰，
  // 而 host 侧已经把那些样本记成 offPeak，倒计时就会指向错误的时刻。
  const hostPricing = await import('../lib/pricing.js')
  const schedule = {
    timezone: 'Asia/Shanghai',
    peakDays: [1, 2, 3, 4, 5],
    peakWindows: [['09:00', '12:00']],
    holidays: ['2026-02-16'],
    workdays: ['2026-02-14'],
  }
  const prices = {
    peak: { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 },
    offPeak: { input: 1, cacheRead: 0.02, cacheWrite: 0, output: 4 },
  }
  const hostEntry = hostPricing.normalizeEntry({
    id: 'x', provider: 'deepseek-official', model: 'deepseek-flash', currency: 'CNY', schedule, prices,
  })
  const browserEntry = { id: 'x', provider: 'deepseek-official', model: 'deepseek-flash', currency: 'CNY', schedule, prices }
  // 假期内的周一 10:00、调休的周六 10:00、以及作为对照的普通周一与普通周六。
  for (const at of [
    Date.UTC(2026, 1, 16, 2, 0),
    Date.UTC(2026, 1, 14, 2, 0),
    Date.UTC(2026, 1, 9, 2, 0),
    Date.UTC(2026, 7, 15, 2, 0),
  ]) {
    assert.equal(
      clientExports.tariffAt(browserEntry, at),
      hostPricing.tariffAt(hostEntry, at),
      `${new Date(at).toISOString()} 两侧判定应一致`,
    )
  }
  assert.equal(clientExports.tariffAt(browserEntry, Date.UTC(2026, 1, 16, 2, 0)), 'offPeak')
  assert.equal(clientExports.tariffAt(browserEntry, Date.UTC(2026, 1, 14, 2, 0)), 'peak')
})

test('apply 注册费用胶囊与设置页', () => {
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  assert.equal(registrations.length, 2)
  const names = registrations.map(row => row.options.name).sort()
  assert.deepEqual(names, ['conversation.composer.dock', 'settings.section'])
  const dock = registrations.find(row => row.options.name === 'conversation.composer.dock')
  assert.equal(dock.options.id, 'token-fee')
  assert.equal(dock.options.locale, 'token-fee')
  const section = registrations.find(row => row.options.name === 'settings.section')
  assert.equal(typeof section.options.label, 'function')
  assert.equal(typeof section.options.inject, 'function')
  assert.ok(section.options.inject().pricing, '设置页应收到价目表句柄')
})

test('没有用量时不渲染胶囊', () => {
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const dock = registrations.find(row => row.options.name === 'conversation.composer.dock')
  const html = render(react.createElement(dock.component, {
    useProjection: fakeUseProjection(undefined),
    t,
    pricing: fakePricing(),
  }))
  assert.equal(html, '')
})

test('有已定价用量时渲染精确到分的金额', () => {
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const dock = registrations.find(row => row.options.name === 'conversation.composer.dock')
  const html = render(react.createElement(dock.component, {
    useProjection: fakeUseProjection({
      route: { provider: 'deepseek-official', model: 'deepseek-flash' },
      rows: [{
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        tariff: 'peak',
        input: 1_000_000,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
      }],
    }),
    t,
    pricing: fakePricing(),
  }))
  assert.match(html, /tf_pill/)
  // 金额由 Intl 按运行时 locale 渲染（货币符号位置与小数分隔符都会变），
  // 因此只断言数值本身。
  assert.match(html, /2[.,]00/, '一百万未命中输入应按每百万 2 的单价计价')
  assert.doesNotMatch(html, /未配置价格/)
})

/**
 * 用指定的官方图标导出渲染一枚有已定价用量的胶囊。
 * @param icons - 充当官方图标导出的对象。
 * @returns 静态 HTML。
 */
function renderPillWith(icons) {
  const exports = loaded.factory(makeRequire({ icons }))
  const { ctx, registrations } = fakeClientContext()
  exports.apply(ctx)
  const dock = registrations.find(row => row.options.name === 'conversation.composer.dock')
  return render(react.createElement(dock.component, {
    useProjection: fakeUseProjection({
      route: { provider: 'deepseek-official', model: 'deepseek-flash' },
      rows: [{
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        tariff: 'peak',
        input: 1_000_000,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
      }],
    }),
    t,
    pricing: fakePricing(),
  }))
}

test('0.1.5-rc.1 / 0.1.6-alpha.2 的图标命名仍能渲染', () => {
  const html = renderPillWith(LEGACY_ICONS)
  assert.match(html, /data-icon="database-16"/)
})

test('0.1.7-rc.1 的字重图标命名也能渲染', () => {
  // 回归：0.1.7-rc.1 把 `IconDatabaseOutline16` 换成了
  // `IconDatabaseOutlineRegular`/`Medium`。解构出的 `undefined` 被当成组件交给
  // React 会抛「Element type is invalid」，整枚胶囊连同面板一起消失——而缺的
  // 只是一个装饰性图标。
  const html = renderPillWith(WEIGHTED_ICONS)
  assert.match(html, /data-icon="database-regular"/, '应优先取与旧命名观感一致的 Regular 档')
  assert.match(html, /tf_pill/)
})

test('图标导出都取不到时降级为不画图标，胶囊本身照常渲染', () => {
  const html = renderPillWith({})
  assert.doesNotMatch(html, /<svg/, '没有可用图标时不应画图标')
  assert.match(html, /tf_pill/, '缺图标不应连累胶囊')
  assert.match(html, /2[.,]00/, '金额仍应渲染')
})

test('未配置价格的供应商渲染未定价提示', () => {
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const dock = registrations.find(row => row.options.name === 'conversation.composer.dock')
  const html = render(react.createElement(dock.component, {
    useProjection: fakeUseProjection({
      route: { provider: 'my-gateway', model: 'glm-5' },
      rows: [{ provider: 'my-gateway', model: 'glm-5', tariff: 'peak', input: 500, cacheRead: 0, cacheWrite: 0, output: 500 }],
    }),
    t,
    pricing: fakePricing(),
  }))
  assert.match(html, /未配置价格/)
  assert.match(html, /tf_pill/)
})

test('设置页渲染价目表与峰谷规则编辑器', () => {
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const section = registrations.find(row => row.options.name === 'settings.section')
  const html = render(react.createElement(section.component, { t, pricing: fakePricing() }))
  assert.match(html, /tf_panel|tf_settings/)
  assert.match(html, /token-fee\.json/)
  assert.match(html, /新增条目/)
  assert.match(html, /新增规则/)
})

test('内联调度被采纳为可编辑的命名规则', () => {
  const adopted = clientExports.adoptPricing([
    {
      id: 'inline',
      provider: 'my-gateway',
      model: 'glm-5',
      currency: 'CNY',
      schedule: { timezone: 'UTC', peakDays: [1], peakWindows: [['00:00', '06:00']] },
      prices: {
        peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 },
        offPeak: { input: 0.5, cacheRead: 0, cacheWrite: 0, output: 0.5 },
      },
    },
  ], null)
  assert.equal(adopted.entries.length, 1)
  assert.equal(adopted.entries[0].schedule, 'inline-1')
  assert.equal(adopted.schedules['inline-1'].timezone, 'UTC')
})

test('没有空闲价的条目不会被塞进内联规则', () => {
  const adopted = clientExports.adoptPricing([
    {
      id: 'flat',
      provider: 'my-gateway',
      model: 'glm-5',
      currency: 'CNY',
      schedule: { timezone: 'UTC', peakDays: [1], peakWindows: [['00:00', '06:00']] },
      prices: { peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 } },
    },
  ], null)
  // 单一单价的条目用不到峰谷判定，不该凭空多出一条 inline-1 规则。
  assert.equal(adopted.entries[0].schedule, null)
  assert.deepEqual(adopted.schedules, {})
})

test('命名引用与无调度条目原样保留', () => {
  const adopted = clientExports.adoptPricing([
    { id: 'a', provider: 'x', model: 'y', currency: 'CNY', schedule: 'deepseek', prices: { peak: {} } },
    { id: 'b', provider: 'x', model: 'z', currency: 'CNY', schedule: null, prices: { peak: {} } },
  ], { mine: { timezone: 'UTC', peakDays: [1], peakWindows: [['00:00', '01:00']] } })
  assert.equal(adopted.entries[0].schedule, 'deepseek')
  assert.equal(adopted.entries[1].schedule, null)
  assert.deepEqual(Object.keys(adopted.schedules), ['mine'])
})

test('采纳不会改写原始条目对象', () => {
  const source = {
    id: 'inline',
    provider: 'x',
    model: 'y',
    currency: 'CNY',
    schedule: { timezone: 'UTC', peakDays: [1], peakWindows: [['00:00', '06:00']] },
    prices: {
      peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 },
      offPeak: { input: 0.5, cacheRead: 0, cacheWrite: 0, output: 0.5 },
    },
  }
  const adopted = clientExports.adoptPricing([source], null)
  assert.equal(typeof source.schedule, 'object')
  assert.equal(adopted.entries[0].schedule, 'inline-1')
  assert.notEqual(adopted.entries[0], source)
})

test('点击判定把锚点与面板都当作内部', () => {
  const inside = { current: { contains: target => target === 'in' } }
  const elsewhere = { current: { contains: () => false } }
  const empty = { current: null }
  assert.equal(clientExports.isInsideRoots('in', [inside]), true)
  assert.equal(clientExports.isInsideRoots('in', [elsewhere, inside]), true)
  assert.equal(clientExports.isInsideRoots('out', [inside, elsewhere]), false)
  assert.equal(clientExports.isInsideRoots('out', [empty]), false)
  assert.equal(clientExports.isInsideRoots(null, [inside]), false)
  assert.equal(clientExports.isInsideRoots(undefined, [inside]), false)
})

test('computeView 按供应商分组并按桶累计金额', () => {
  const entries = [{
    id: 'a',
    provider: 'p',
    model: 'm',
    currency: 'CNY',
    schedule: null,
    prices: { peak: { input: 2, cacheRead: 0.5, cacheWrite: 0, output: 8 } },
  }]
  const view = clientExports.computeView({
    rows: [
      { provider: 'p', model: 'm', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 },
      { provider: 'p', model: 'm', tariff: 'offPeak', input: 0, cacheRead: 1_000_000, cacheWrite: 0, output: 0 },
    ],
  }, entries, 'CNY')
  assert.equal(view.groups.length, 1)
  assert.equal(view.amount, 2.5)
  assert.equal(view.groups[0].models[0].buckets.input, 1_000_000)
  assert.equal(view.groups[0].models[0].buckets.cacheRead, 1_000_000)
  assert.equal(view.groups[0].models[0].amounts.input, 2)
  assert.equal(view.groups[0].models[0].amounts.cacheRead, 0.5)
  assert.equal(view.unpricedCount, 0)
})

test('computeView 把未定价模型单独标记且不计入合计', () => {
  const view = clientExports.computeView({
    rows: [{ provider: 'my-gateway', model: 'glm-5', tariff: 'peak', input: 1000, cacheRead: 0, cacheWrite: 0, output: 0 }],
  }, [], 'CNY')
  assert.equal(view.amount, 0)
  assert.equal(view.tokens, 1000)
  assert.equal(view.unpricedCount, 1)
  assert.equal(view.groups[0].models[0].priced, false)
})

test('内置价目按「四列价格 + 高峰/空闲两行」的表格排版', () => {
  // 条目列表默认按供应商折叠，因此直接渲染卡片本身。
  const html = renderPriceCard(SPLIT_BUILTIN)
  assert.match(html, /tf_priceTable/)
  assert.match(html, /缓存未命中<\/span><span class="tf_priceHead">缓存命中<\/span><span class="tf_priceHead">缓存写入<\/span><span class="tf_priceHead">输出<\/span>/)
  assert.match(html, /<span class="tf_priceRowLabel">高峰<\/span>(<span class="tf_priceValue">[^<]*<\/span>){4}/)
  // 货币符号与小数分隔符都由 Intl 按运行时 locale 决定（zh-CN 为 ¥1.00/M，
  // en-US 为 CN¥1.00/M，de-DE 为 1,00 CN¥/M），因此只断言数值与 /M 后缀。
  assert.match(html, /<span class="tf_priceRowLabel">空闲<\/span><span class="tf_priceValue">[^<]*1[.,]00[^<]*\/M<\/span>/)
})

test('不区分峰谷的条目只渲染一行价格', () => {
  const html = renderPriceCard(FLAT_BUILTIN)
  assert.match(html, /<span class="tf_priceRowLabel">单价<\/span><span class="tf_priceValue">[^<]*3[.,]00[^<]*\/M<\/span>/)
  assert.doesNotMatch(html, /tf_priceRowLabel">高峰/)
  assert.doesNotMatch(html, /tf_priceRowLabel">空闲/)
})

test('新增条目排在第一位，而不是追加到最后', () => {
  // 条目一多，追加到末尾会让用户点完「新增条目」还得往下滚才能找到那个刚出现的
  // 空编辑框；而且顺序决定同优先级通配条目的匹配顺序，排在最前也符合「刚加的优先」。
  const existing = [{ id: 'a' }, { id: 'b' }]
  const fresh = { id: 'new' }
  assert.deepEqual(clientExports.prependEntry(existing, fresh), [fresh, ...existing])
  assert.equal(clientExports.prependEntry(existing, fresh)[0], fresh)
  // 不改动入参。
  assert.deepEqual(existing, [{ id: 'a' }, { id: 'b' }])
  // 空列表也能用。
  assert.deepEqual(clientExports.prependEntry([], fresh), [fresh])
})

test('条目按供应商、模型名排序后分组', () => {
  // 故意把供应商与模型都打乱：结果必须按名字排好，而不是按原始顺序。
  const entries = [
    { id: 'a', provider: 'zeta', model: 'b' },
    { id: 'b', provider: 'alpha', model: 'z' },
    { id: 'c', provider: 'zeta', model: 'a' },
    { id: 'd', provider: 'beta', model: 'm' },
  ]
  const groups = clientExports.entryGroups(entries)
  assert.deepEqual(groups.map(group => group.provider), ['alpha', 'beta', 'zeta'])
  // 组内按模型名排序，且每项带着它在**原始数组**里的下标——排序与折叠都只作用于
  // 呈现，编辑与删除仍按下标回写。
  assert.deepEqual(groups[2].items.map(item => [item.entry.id, item.index]), [['c', 2], ['a', 0]])
  assert.deepEqual(groups[0].items.map(item => [item.entry.id, item.index]), [['b', 1]])
})

test('排序忽略大小写，但不合并分组', () => {
  const entries = [
    { id: 'a', provider: 'Beta', model: 'm' },
    { id: 'b', provider: 'alpha', model: 'm' },
    { id: 'c', provider: 'beta', model: 'm' },
    { id: 'd', provider: 'alpha', model: 'n' },
  ]
  const groups = clientExports.entryGroups(entries)
  // 比较时忽略大小写（alpha 排在 Beta 之前），但**分组按原样**——provider id
  // 大小写敏感，`Beta` 与 `beta` 是两条不同的路由，不该被并成一组。
  assert.deepEqual(groups.map(group => group.provider), ['alpha', 'Beta', 'beta'])
  // 组内按模型名排序。
  assert.deepEqual(groups[0].items.map(item => item.entry.id), ['b', 'd'])
})

test('空供应商排在所有非空值之前', () => {
  // 这正好让刚新增、还没填 provider 的条目落在列表最前面。
  const groups = clientExports.entryGroups([
    { id: 'a', provider: 'zeta', model: 'm' },
    { id: 'b', provider: '', model: '' },
  ])
  assert.deepEqual(groups.map(group => group.provider), ['', 'zeta'])
})

test('排序不改动传入的数组', () => {
  const entries = [
    { id: 'a', provider: 'zeta', model: 'm' },
    { id: 'b', provider: 'alpha', model: 'm' },
  ]
  clientExports.entryGroups(entries)
  assert.deepEqual(entries.map(entry => entry.id), ['a', 'b'])
})

test('还没填供应商的条目自成一组，并显示占位名', () => {
  assert.deepEqual(clientExports.entryGroups([{ id: 'a', provider: '', model: '' }]).map(group => group.provider), [''])
  const html = render(react.createElement(clientExports.ProviderGroup, {
    provider: '', count: 1, collapsed: false, onToggle: () => {}, t,
  }, 'body'))
  assert.match(html, /（未填供应商）/)
})

test('分组默认展开，折叠后内容不再渲染', () => {
  const open = render(react.createElement(clientExports.ProviderGroup, {
    provider: 'p1', count: 2, collapsed: false, onToggle: () => {}, t,
  }, react.createElement('span', { className: 'inner' }, 'x')))
  assert.match(open, /<span class="tf_providerName">p1<\/span>/)
  assert.match(open, /<span class="tf_providerCount">2 条<\/span>/)
  assert.match(open, /aria-expanded="true"/)
  assert.match(open, /class="inner"/)
  assert.doesNotMatch(open, /data-collapsed/)

  const closed = render(react.createElement(clientExports.ProviderGroup, {
    provider: 'p1', count: 2, collapsed: true, onToggle: () => {}, t,
  }, react.createElement('span', { className: 'inner' }, 'x')))
  assert.match(closed, /aria-expanded="false"/)
  assert.match(closed, /data-collapsed="true"/)
  assert.doesNotMatch(closed, /class="inner"/, '折叠后不应渲染内容')
  // 表头必须留着，否则折叠之后再也没法展开。
  assert.match(closed, /tf_providerToggle/)
})

test('编辑器把自定义条目按供应商分组、排序，且默认折叠', () => {
  // 故意乱序给：渲染出来必须按供应商、模型名排好。
  const three = [
    { ...FILE_ENTRY, id: 'e1', provider: 'zeta', model: 'm2' },
    { ...FILE_ENTRY, id: 'e2', provider: 'alpha', model: 'm9' },
    { ...FILE_ENTRY, id: 'e3', provider: 'zeta', model: 'm1' },
  ]
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const section = registrations.find(row => row.options.name === 'settings.section')
  const html = render(react.createElement(section.component, {
    t,
    pricing: fakePricing({ entries: three, fileEntries: three }),
  }))
  // 两个供应商各一个表头：zeta 归一组的两个条目，alpha 一个。
  assert.match(html, /<span class="tf_providerName">zeta<\/span>/)
  assert.match(html, /<span class="tf_providerName">alpha<\/span>/)
  assert.match(html, /<span class="tf_providerCount">2 条<\/span>/)
  assert.match(html, /<span class="tf_providerCount">1 条<\/span>/)
  // 分组按供应商名升序。
  assert.ok(html.indexOf('tf_providerName">alpha') < html.indexOf('tf_providerName">zeta'), 'alpha 应排在 zeta 之前')
  // **默认折叠**：只给出「供应商 · 条数」，卡片内容不渲染。
  assert.doesNotMatch(html, /zeta \/ m1/, '默认折叠时不该渲染条目卡片')
  assert.doesNotMatch(html, /alpha \/ m9/)
  assert.match(html, /aria-expanded="false"/)
  assert.match(html, /data-collapsed="true"/)
})

test('只读区把内置条目按供应商列出', async () => {
  // 一条内置条目覆盖官方 API 与「DeepSeek 账号」两条路由，因此只读区里只有
  // 官方那一个分组、两条模型；账号路由靠 provider 别名命中同一条，不再单列。
  const hostPricing = await import('../lib/pricing.js')
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const section = registrations.find(row => row.options.name === 'settings.section')
  const html = render(react.createElement(section.component, {
    t,
    pricing: fakePricing({ builtin: hostPricing.BUILTIN_PRICING }),
  }))
  // 分组默认折叠，因此这里看到的是「供应商 · 条数」。
  assert.match(html, /<span class="tf_providerName">deepseek-official<\/span>/)
  assert.doesNotMatch(html, /<span class="tf_providerName">deepseek-account<\/span>/, '账号路由不再单列')
  assert.match(html, /<span class="tf_providerCount">2 条<\/span>/)
  // 卡片本身（展开后才渲染）：两条模型，说明里点出它同时覆盖账号路由，
  // 否则用户会以为账号侧没价。
  const cards = hostPricing.BUILTIN_PRICING.map(item => renderPriceCard(item)).join('')
  assert.match(cards, /deepseek-official \/ deepseek-flash/)
  assert.match(cards, /deepseek-official \/ deepseek-v4-pro/)
  assert.match(cards, /DeepSeek 账号/)
  assert.doesNotMatch(cards, /未配置价格/)
})

test('正在输入 provider 时分组键不随输入变化', () => {
  // 回归：分组键曾经直接取 provider，而用户正是在输入它——每击一键 key 就变，
  // React 会把整棵子树拆掉重建，输入框因此失焦，表单里的草稿也一起丢。
  // 含编辑中条目的分组改用条目 id 作键：它不随输入变化。
  // 走 entryGroupList（渲染层用的同一个函数），断言覆盖真实渲染路径。
  const groupKeys = (providerValue) => clientExports
    .entryGroupList([{ ...FILE_ENTRY, id: 'custom-1', provider: providerValue }], new Set(['custom-1']))
    .map(group => group.key);

  assert.deepEqual(groupKeys(''), groupKeys('d'));
  assert.deepEqual(groupKeys('deepseek'), groupKeys('deepseeker'));
  // 键必须唯一：两条正在编辑的条目不能抢同一棵子树。
  const two = clientExports
    .entryGroupList(
      [{ ...FILE_ENTRY, id: 'custom-1', provider: '' }, { ...FILE_ENTRY, id: 'custom-2', provider: '' }],
      new Set(['custom-1', 'custom-2']),
    )
    .map(group => group.key);
  assert.equal(new Set(two).size, two.length);
  // 没有编辑中的条目时，键仍是 provider（按供应商折叠要靠它）。
  const folded = clientExports.entryGroupList([{ ...FILE_ENTRY, id: 'e1', provider: 'zeta' }], new Set());
  assert.deepEqual(folded.map(group => group.key), ['zeta']);
  assert.equal(folded[0].editingId, undefined);
})

test('provider / model 两列与「币种 / 峰谷规则」对齐', () => {
  // 对齐由结构保证：两行共用同一个 `.tf_grid2`，而不是各写一套数值凑巧相同。
  // 曾经为收窄加过固定像素与带空列的专用网格，结果要么容器一变窄就溢出、
  // 要么与下一行错位。
  const html = renderEntryEditor();
  assert.doesNotMatch(html, /tf_grid2Route/, '不应再有专用的路由网格');
  const rows = html.match(/class="tf_grid2"/g) ?? [];
  assert.ok(rows.length >= 2, `应至少有两处共用 tf_grid2（实际 ${rows.length}）`);
  // 光有轨道还不够：官方 `Menu` 把 anchor 包在 `display:inline-flex` 的收缩盒里，
  // 该包装的 `min-width:auto` 以内容宽度为下限，会越过轨道盖到相邻字段上。
  // 必须给它一个**确定宽度**——只写 min/max-width 时实测仍然膨胀（内容下限优先于
  // max-width），补 width:100% 之后两列才真正等于轨道宽度。
  const cap = /\.tf_field > \*:not\(\.tf_fieldLabel\)\{([^}]*)\}/.exec(styleTags[0].textContent);
  assert.ok(cap !== null, '应把字段子元素的宽度夹在轨道内');
  assert.match(cap[1], /(^|;)width:100%/, '必须有确定宽度，否则内容下限会撑破轨道');
  assert.match(cap[1], /min-width:0/);
})

test('高峰星期独占一行，不与时区挤在同一网格里', () => {
  // 7 个星期按钮本身要 214px；挤在两列网格的一列里会把价格设置面板的宽度下限
  // 顶到 460px 以上。独占一行后下限回到四列单价表那边（约 380px）。
  const html = renderScheduleEditor()
  const days = /<div class="tf_days">/.exec(html)
  assert.ok(days !== null, '应有星期按钮行')
  // 星期按钮行之前应是一段把网格关掉的标记，而不是仍留在 `.tf_grid2` 内部：
  // 取网格开始与星期行之间的片段，其中必须出现网格的闭合。
  const grid = html.indexOf('<div class="tf_grid2">')
  assert.ok(grid >= 0, '时区与节假日应并排在一行里')
  assert.ok(grid < days.index, '网格应排在星期按钮行之前')
  const between = html.slice(grid, days.index)
  // 从网格开头到星期行之间，**未闭合的** `<div>` 只应有 1 个——就是星期按钮自己
  // 那层 `.tf_field` 包装（它当然还没闭合）。若是 2 个，多出来的那个就是网格本身，
  // 说明星期行仍留在网格内部。比逐个匹配闭合标签可靠。
  const opens = (between.match(/<div\b/g) ?? []).length
  const closes = (between.match(/<\/div>/g) ?? []).length
  assert.equal(opens - closes, 1, `星期行之前网格应已闭合（<div> ${opens} / </div> ${closes}）`)
  // 时区与法定节假日同处那一个网格里。
  assert.match(between, /tf_fieldLabel">时区</)
  assert.match(between, /tf_fieldLabel">法定节假日</)
})

test('时区使用带 UTC 偏移的下拉框', () => {
  // 规则默认收起，因此直接渲染规则表单，而不是走收敛态的卡片。
  const html = renderScheduleEditor()
  assert.match(html, /<select class="tf_select">/)
  // 偏移随夏令时变化：纽约 7 月是 GMT-4、1 月是 GMT-5。断言必须跟着实现算，
  // 不能写死某个季节的值——写死会让发布闸门每年 11 月至次年 3 月必红
  // （v0.6.0 就带着一条这样的季节性断言发布出去了）。
  for (const zone of ['Asia/Shanghai', 'UTC', 'America/New_York', 'Asia/Calcutta']) {
    const escapedZone = zone.replace(/[/]/g, '\\/')
    const escapedLabel = clientExports.timezoneLabel(zone).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    assert.match(html, new RegExp(`value="${escapedZone}"[^>]*>${escapedLabel}<`), `${zone} 的选项文本应与当前偏移一致`)
  }
})

test('倒计时的重算成本有上界（不随例外数据量爆炸）', () => {
  // 随包节假日数据跨 2026–2027（62 个日期）。旧实现按「例外跨度 + 8 天」把扫描上限顶到
  // 400 天，先把所有候选枚举完再排序：一次 12036 次 Intl.formatToParts、约 55 ms，
  // 而胶囊每秒调用一次——这就是「面板开着时每秒卡一下」的来源。
  const raw = JSON.parse(readFileSync(new URL('../data/cn-holidays.json', import.meta.url), 'utf8')).sets.cn
  const entry = {
    id: 'cost', provider: 'deepseek-official', model: 'deepseek-flash', currency: 'CNY',
    schedule: {
      timezone: 'Asia/Shanghai',
      peakDays: [1, 2, 3, 4, 5],
      peakWindows: [['09:00', '12:00'], ['14:00', '18:00']],
      holidays: raw.holidays,
      workdays: raw.workdays,
    },
    prices: {
      peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 2 },
      offPeak: { input: 0.5, cacheRead: 0, cacheWrite: 0, output: 1 },
    },
  }
  const original = Intl.DateTimeFormat.prototype.formatToParts
  let calls = 0
  Intl.DateTimeFormat.prototype.formatToParts = function countingFormatToParts(...args) {
    calls += 1
    return original.apply(this, args)
  }
  try {
    // 冷调用：真实数据下应远低于把 400 天全枚举一遍的量级。
    calls = 0
    const cold = clientExports.tariffStateAt(entry, Date.parse('2026-11-24T07:00:00Z'))
    const coldCalls = calls
    assert.equal(cold.split, true)
    assert.ok(cold.remainingMs > 0, '高峰窗口内应给出剩余时间')
    assert.ok(coldCalls < 200, `冷调用应低于 200 次 Intl，实际 ${coldCalls}`)
    // 热调用：没跨过切换点时应命中缓存，只剩 tariffAt 的 1 次。
    calls = 0
    clientExports.tariffStateAt(entry, Date.parse('2026-11-24T07:00:00Z') + 60_000)
    assert.ok(calls <= 2, `同一窗口内的重算应命中缓存（≤2 次 Intl），实际 ${calls}`)
  } finally {
    Intl.DateTimeFormat.prototype.formatToParts = original
  }
})

test('两半的时段与下一次切换在 DST 边界上逐点一致', async () => {
  // 同构是这份代码唯一的正确性来源：两半各有一份 `nextTariffBoundary`，任何一侧改错
  // 都会让胶囊指向一个不会发生切换的时刻。这里直接拿 host 半当 oracle 逐点对照，
  // 重点覆盖纽约/柏林/悉尼的春、秋令时切换日。
  const hostPricing = await import('../lib/pricing.js')
  const zones = ['America/New_York', 'Europe/Berlin', 'Australia/Sydney']
  const windows = [['01:00', '02:00'], ['02:00', '03:00'], ['09:00', '12:00']]
  const months = [3, 4, 10, 11]
  let compared = 0
  for (const zone of zones) {
    for (const window of windows) {
      const entry = hostPricing.normalizeEntry({
        id: 'z',
        provider: 'p',
        model: 'm',
        currency: 'CNY',
        schedule: { timezone: zone, peakDays: [0, 1, 2, 3, 4, 5, 6], peakWindows: [window] },
        prices: {
          peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 },
          offPeak: { input: 0.5, cacheRead: 0, cacheWrite: 0, output: 0.5 },
        },
      }, 'z')
      for (const month of months) {
        const base = Date.UTC(2026, month - 1, 1, 0, 0)
        for (let step = 0; step < 16; step += 1) {
          const at = base + step * 6 * 3600_000
          const host = hostPricing.tariffStateAt(entry, at)
          const browser = clientExports.tariffStateAt(entry, at)
          const where = `${zone} ${window.join('-')} @${new Date(at).toISOString()}`
          assert.equal(browser.tariff, host.tariff, `时段不一致：${where}`)
          assert.equal(browser.nextTariff, host.nextTariff, `下一次时段不一致：${where}`)
          assert.equal(browser.remainingMs, host.remainingMs, `剩余时间不一致：${where}`)
          compared += 1
        }
      }
    }
  }
  assert.ok(compared >= 500, `比较次数应足够，实际 ${compared}`)
})

test('春令时空洞与秋令时重复小时的倒计时', () => {
  // 纽约 2026-03-08 02:00 EST → 03:00 EDT（02:00 不存在）；2026-11-01 02:00 EDT → 01:00 EST
  // （01:00–02:00 出现两次）。旧实现按单条偏移反解，两个方向都会错 21–24 小时。
  const entry = {
    id: 'z', provider: 'p', model: 'm', currency: 'CNY',
    schedule: { timezone: 'America/New_York', peakDays: [0, 1, 2, 3, 4, 5, 6], peakWindows: [['01:00', '02:00']] },
    prices: {
      peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 },
      offPeak: { input: 0.5, cacheRead: 0, cacheWrite: 0, output: 0.5 },
    },
  }
  const spring = clientExports.tariffStateAt(entry, Date.parse('2026-03-08T05:30:00Z'))
  assert.equal(spring.tariff, 'offPeak')
  assert.equal(spring.remainingMs, 30 * 60_000, `春令时应剩 30 分钟，实际 ${spring.remainingMs / 60000}`)
  const fall = clientExports.tariffStateAt(entry, Date.parse('2026-11-01T05:30:00Z'))
  assert.equal(fall.tariff, 'peak')
  assert.equal(fall.remainingMs, 90 * 60_000, `秋令时应剩 90 分钟，实际 ${fall.remainingMs / 60000}`)
})

test('UTC 偏移文本与夏令时偏移都可确定地断言', () => {
  // 纯函数：整点不带分钟，半点/非整点带两位分钟。
  const f = clientExports.formatUtcOffset
  assert.equal(f(0), 'GMT+0')
  assert.equal(f(480), 'GMT+8')
  assert.equal(f(-300), 'GMT-5')
  assert.equal(f(330), 'GMT+5:30')
  assert.equal(f(-210), 'GMT-3:30')
  assert.equal(f(345), 'GMT+5:45')
  // 偏移本身按传入时刻算，因此不受运行季节影响。
  const july = new Date('2026-07-15T00:00:00Z')
  const january = new Date('2026-01-15T00:00:00Z')
  assert.equal(clientExports.timezoneOffsetMinutes('America/New_York', july), -240)
  assert.equal(clientExports.timezoneOffsetMinutes('America/New_York', january), -300)
  assert.equal(clientExports.timezoneOffsetMinutes('Asia/Shanghai', july), 480)
  // 不传时刻时仍与标签拼装同源。
  const zone = 'America/New_York'
  assert.equal(clientExports.timezoneLabel(zone), zone + ' (' + f(clientExports.timezoneOffsetMinutes(zone)) + ')')
})

test('时区按 UTC 偏移升序排列而非字母序', () => {
  const zones = clientExports.supportedTimezones()
  assert.ok(zones.length > 100, `应枚举出全部时区，实际 ${zones.length}`)
  let previous = null
  for (const zone of zones) {
    const offset = clientExports.timezoneOffsetMinutes(zone)
    assert.notEqual(offset, null, `${zone} 应能解析出偏移`)
    if (previous !== null) {
      assert.ok(previous <= offset, `${zone}（${offset}）不应排在偏移 ${previous} 的时区之后`)
    }
    previous = offset
  }
  // 两端分别是地球上最西与最东的时区，字母序不会这样排列。
  assert.match(zones[0], /^Pacific\/(Midway|Niue|Pago_Pago)$/)
  assert.match(zones.at(-1), /^Pacific\/(Kiritimati|Tongatapu)$/)
})

test('同一偏移内按名字排序且 UTC 居首', () => {
  const zones = clientExports.supportedTimezones()
  const zero = zones.filter(zone => clientExports.timezoneOffsetMinutes(zone) === 0)
  assert.equal(zero[0], 'UTC')
  const rest = zero.slice(1)
  assert.deepEqual(rest, [...rest].sort((a, b) => a.localeCompare(b)))
})

test('未定价提示带有可用的「去配置价格」按钮', () => {
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const dock = registrations.find(row => row.options.name === 'conversation.composer.dock')
  const html = render(react.createElement(dock.component, {
    useProjection: fakeUseProjection({
      route: { provider: 'my-gateway', model: 'glm-5' },
      rows: [{ provider: 'my-gateway', model: 'glm-5', tariff: 'peak', input: 500, cacheRead: 0, cacheWrite: 0, output: 500 }],
    }),
    t,
    pricing: fakePricing(),
  }))
  assert.match(html, /未配置价格/)
})

test('价格输入原样保留小数点等中间态', () => {
  const prices = { peak: { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 } }
  // 关键：草稿必须是字符串 "1."，否则输入框回显 "1"，小数点被吞掉。
  const first = clientExports.applyPriceDraft(prices, 'peak', 'input', '1.')
  assert.equal(first.peak.input, '1.')
  const second = clientExports.applyPriceDraft(first, 'peak', 'input', '1.5')
  assert.equal(second.peak.input, '1.5')
  assert.equal(second.peak.cacheRead, 0.04, '未触碰的桶保持原值')
  assert.equal(prices.peak.input, 2, '不得就地修改传入的草稿')
})

test('保存时把价格草稿转成数字', () => {
  const block = clientExports.toPriceBlock({ input: '1.', cacheRead: '.5', cacheWrite: '', output: '0.04' })
  assert.deepEqual(block.prices, { input: 1, cacheRead: 0.5, cacheWrite: 0, output: 0.04 })
  assert.deepEqual(block.corrected, [])
})

test('非法价格就地归零并报告，而不是让保存失败', () => {
  // 一个笔误不该阻塞整次保存、连带其它条目一起丢掉。
  const block = clientExports.toPriceBlock({
    input: '0s',
    cacheRead: '-1',
    cacheWrite: '',
    output: '6',
  })
  assert.deepEqual(block.prices, { input: 0, cacheRead: 0, cacheWrite: 0, output: 6 })
  assert.deepEqual(block.corrected, ['input', 'cacheRead'])
})

test('空白价格按 0 处理且不算修正', () => {
  const block = clientExports.toPriceBlock({ input: '  ', cacheRead: 0, cacheWrite: 0, output: 0 })
  assert.deepEqual(block.prices, { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 })
  assert.deepEqual(block.corrected, [])
})

test('provider 与 model 使用可输入的组合框，而不是原生 datalist', () => {
  // 条目列表默认折叠，因此直接渲染不该出现组合框的那两种形态。
  const card = renderPriceCard({ ...FILE_ENTRY, provider: 'my-gateway', model: 'glm-5' }, {
    badge: '自定义 · 统一单价',
    actions: react.createElement('button', { type: 'button', className: 'tf_editStub' }, '编辑'),
  })
  assert.doesNotMatch(card, /<datalist/)
  assert.match(card, /tf_priceTable/)
  assert.match(card, />编辑</)
  assert.doesNotMatch(card, /tf_combo/)
  // 编辑态才出现组合框（可输入，不是原生 datalist）。
  const editor = renderEntryEditor({ entry: { ...FILE_ENTRY, provider: 'my-gateway', model: 'glm-5' } })
  assert.doesNotMatch(editor, /<datalist/)
  assert.match(editor, /tf_combo/)
  assert.match(editor, /tf_comboInput/)
})

test('组合框只在展开编辑后出现', () => {
  // 收敛态（只读卡片）与编辑态的控件集合互斥。
  const collapsed = renderPriceCard({ ...FILE_ENTRY, provider: 'not-configured', model: '' })
  assert.doesNotMatch(collapsed, /tf_combo/)
  assert.match(collapsed, /tf_priceTable/)
  assert.match(renderEntryEditor({ entry: { ...FILE_ENTRY, provider: 'not-configured', model: '' } }), /tf_combo/)
})

test('缺少路由建议时仍可自由输入', () => {
  // 没有路由建议不影响编辑表单：输入框本身是自由文本，不受候选限制。
  const html = renderEntryEditor({ routes: [], entry: FILE_ENTRY })
  assert.match(html, /tf_combo/)
  assert.match(html, /value="deepseek-official"/)
  assert.match(html, /value="deepseek-flash"/)
  // 收敛态卡片照旧。
  assert.match(renderPriceCard(FILE_ENTRY), /tf_priceTable/)
  assert.match(renderPriceCard(FILE_ENTRY), /deepseek-official \/ deepseek-flash/)
})

test('保存键位于编辑器顶部而非页面底部', () => {
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const section = registrations.find(row => row.options.name === 'settings.section')
  const html = render(react.createElement(section.component, { t, pricing: fakePricing() }))
  const saveBar = html.indexOf('tf_saveBar')
  // 用自定义条目区的标题定位内容起点，避开 settings.intro 那段说明文字。
  const entriesSection = html.indexOf('editor.entriesTitle')
  assert.ok(saveBar >= 0, '应有保存工具栏')
  assert.ok(entriesSection >= 0, '应有条目编辑区')
  assert.ok(saveBar < entriesSection, '保存工具栏应排在编辑内容之前')
  assert.match(html, /data-variant="primary"[^>]*>保存</)
  // 底部不再重复一个保存键，避免两处入口语义重叠。
  assert.equal(html.split('>保存<').length - 1, 1)
})

test('币种与峰谷规则都是下拉框，选项带本地化名称', () => {
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const section = registrations.find(row => row.options.name === 'settings.section')
  const html = render(react.createElement(section.component, { t, pricing: fakePricing() }))
  // 时区下拉在展开规则表单后出现。
  assert.match(renderScheduleEditor(), /<option value="Asia\/Shanghai"[^>]*>Asia\/Shanghai \(GMT\+8\)<\/option>/)
  // 币种下拉只在条目编辑态出现，收敛态不该有可编辑的币种控件。按 option 的
  // value 判断而不是它的本地化名称：后者随运行时 locale 变化。
  assert.doesNotMatch(html, /<option value="CNY"/)
  assert.doesNotMatch(html, /tf_combo/)
})

test('已保存的自定义条目按内置条目的格式呈现', () => {
  // 与内置卡片同构：标题行 + 四列单价表 + 页脚操作位。
  const html = renderPriceCard(
    { ...FILE_ENTRY, provider: 'my-gateway', model: 'glm-5' },
    {
      badge: '自定义 · 统一单价',
      actions: react.createElement('button', { type: 'button', className: 'tf_editStub' }, '编辑'),
    },
  )
  assert.match(html, /my-gateway \/ glm-5/)
  assert.match(html, /tf_priceTable/)
  assert.match(html, /tf_cardFoot/)
  assert.match(html, /tf_cardActions/)
  // 统一单价的条目只渲染一行，并标为「自定义 · 统一单价」。
  assert.match(html, /自定义 · 统一单价/)
  assert.doesNotMatch(html, /tf_priceRowLabel">高峰/)
})

test('区分峰谷的自定义条目渲染两行并标注', () => {
  const html = renderPriceCard({
    ...FILE_ENTRY,
    provider: 'my-gateway',
    model: 'glm-5',
    schedule: 'mine',
    prices: {
      peak: { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 },
      offPeak: { input: 1, cacheRead: 0.02, cacheWrite: 0, output: 4 },
    },
  }, { badge: '自定义 · 区分峰谷' })
  assert.match(html, /自定义 · 区分峰谷/)
  assert.match(html, /tf_priceRowLabel">高峰/)
  assert.match(html, /tf_priceRowLabel">空闲/)
})

test('价格草稿在卡片上安全降级为占位符', () => {
  // 中间态（"1."）能显示为数字；非法值显示占位符而不是 NaN。
  assert.equal(clientExports.priceNumber('1.'), 1)
  assert.equal(clientExports.priceNumber('.5'), 0.5)
  assert.equal(clientExports.priceNumber(''), null)
  assert.equal(clientExports.priceNumber('abc'), null)
  assert.equal(clientExports.priceNumber('-1'), null)
  assert.equal(clientExports.priceNumber(0.04), 0.04)
})

test('新条目默认不分峰谷，也不带峰谷规则引用', () => {
  const fresh = clientExports.blankEntry()
  assert.equal(fresh.schedule, null, '新条目不该预设峰谷规则')
  assert.equal(fresh.prices.offPeak, undefined, '新条目默认统一单价')
  assert.ok(fresh.id.startsWith('custom-'))
})

//#region 峰谷规则的编辑与保存

/** 一条编辑态草稿：价格是字符串，与输入框里的中间态一致。 */
function draftEntry(overrides = {}) {
  return {
    id: 'draft-1',
    provider: 'tokenrhythm',
    model: 'deepseek-flash',
    currency: 'CNY',
    schedule: null,
    prices: { peak: { input: '1', cacheRead: '0.1', cacheWrite: '', output: '2' } },
    ...overrides,
  }
}

test('选中一个规则就等于开启峰谷，并以高峰价为初值', () => {
  // 规则下拉曾经在未勾选「区分峰谷」时被禁用，界面看上去就是「峰谷规则配不了」。
  const next = clientExports.applyScheduleChoice(draftEntry(), 'deepseek')
  assert.equal(next.schedule, 'deepseek')
  assert.deepEqual(next.prices.offPeak, { input: '1', cacheRead: '0.1', cacheWrite: '', output: '2' })
  // 高峰价原样保留，用户只改需要改的那一档。
  assert.deepEqual(next.prices.peak, { input: '1', cacheRead: '0.1', cacheWrite: '', output: '2' })
})

test('选回「统一单价」清掉空闲价与规则引用', () => {
  const split = clientExports.applyScheduleChoice(draftEntry(), 'deepseek')
  const flat = clientExports.applyScheduleChoice(split, '')
  assert.equal(flat.schedule, null)
  assert.equal(flat.prices.offPeak, undefined)
  assert.deepEqual(flat.prices.peak, split.prices.peak)
})

test('重新选中规则不会用高峰价覆盖已填好的空闲价', () => {
  const split = draftEntry({
    schedule: 'deepseek',
    prices: {
      peak: { input: '1', cacheRead: '0.1', cacheWrite: '', output: '2' },
      offPeak: { input: '0.5', cacheRead: '0.05', cacheWrite: '', output: '1' },
    },
  })
  const next = clientExports.applyScheduleChoice(split, 'night')
  assert.equal(next.schedule, 'night')
  assert.equal(next.prices.offPeak.input, '0.5')
})

test('勾选「区分峰谷」时沿用已有引用，否则取第一条规则', () => {
  assert.equal(clientExports.applySplitToggle(draftEntry(), true, ['deepseek']).schedule, 'deepseek')
  const kept = clientExports.applySplitToggle(draftEntry({ schedule: 'night' }), true, ['deepseek', 'night'])
  assert.equal(kept.schedule, 'night')
  // 没有任何规则时留空，交给 collectProblems 拦下，而不是伪造一个引用。
  assert.equal(clientExports.applySplitToggle(draftEntry(), true, []).schedule, null)
  const off = clientExports.applySplitToggle(clientExports.applySplitToggle(draftEntry(), true, ['deepseek']), false, ['deepseek'])
  assert.equal(off.schedule, null)
  assert.equal(off.prices.offPeak, undefined)
})

test('保存时保留尚未被引用的峰谷规则', () => {
  // 回归：曾按「是否被条目引用」过滤规则，于是「先建规则、再挂到条目上」这条
  // 最自然的路径会在保存时把刚建好的规则悄悄丢掉，手工写进文件的规则也会被
  // 一次无关的保存抹掉。
  const { entries, schedules } = clientExports.buildSavePayload(
    [draftEntry()],
    { mine: { timezone: 'UTC', peakDays: [1], peakWindows: [['00:00', '06:00']] } },
    t,
  )
  assert.deepEqual(Object.keys(schedules), ['mine'])
  assert.equal(entries[0].schedule, undefined, '统一单价的条目不该带规则引用')
})

test('保存时按条目分别写入高峰与空闲价', () => {
  const entry = clientExports.applyScheduleChoice(draftEntry(), 'mine')
  const { entries, schedules } = clientExports.buildSavePayload([entry], { mine: { timezone: 'UTC', peakDays: [1], peakWindows: [['00:00', '06:00']] } }, t)
  assert.equal(entries[0].schedule, 'mine')
  assert.deepEqual(entries[0].prices.peak, { input: 1, cacheRead: 0.1, cacheWrite: 0, output: 2 })
  assert.deepEqual(entries[0].prices.offPeak, { input: 1, cacheRead: 0.1, cacheWrite: 0, output: 2 })
  assert.deepEqual(Object.keys(schedules), ['mine'])
})

test('保存时把非法价格归零并报告字段', () => {
  const { entries, corrected } = clientExports.buildSavePayload(
    [draftEntry({ prices: { peak: { input: '0s', cacheRead: '', cacheWrite: '', output: '6' } } })],
    {},
    t,
  )
  assert.deepEqual(entries[0].prices.peak, { input: 0, cacheRead: 0, cacheWrite: 0, output: 6 })
  assert.equal(corrected.length, 1)
  assert.match(corrected[0], /缓存未命中/)
})

test('保存时把文件层的汇率原样带回，没配就不写这个键', () => {
  // 设置页的保存是**整份覆盖写**：不带 exchangeRates 就等于「保存一次价目表就把
  // 汇率清空」。带的是文件层那份而不是生效值——生效值可能被 cordis.yml 覆盖，
  // 写回去会把管理员配置固化进用户文件。
  const withRates = clientExports.buildSavePayload([draftEntry()], {}, t, { USD: 7.2 })
  assert.deepEqual(withRates.exchangeRates, { USD: 7.2 })
  assert.equal('exchangeRates' in clientExports.buildSavePayload([draftEntry()], {}, t, {}), false, '没配汇率时不该写出空表')
  assert.equal('exchangeRates' in clientExports.buildSavePayload([draftEntry()], {}, t), false)
})

test('保存会把文件层汇率一起发进请求体（P0-1 接线）', async () => {
  // 只断言 buildSavePayload 的返回值是不够的：v0.6.0 就是在这里漏掉的——helper
  // 返回了 exchangeRates，但 pricing.save() 的请求体只序列化了 { entries, schedules }，
  // 于是用户点一次保存就把 token-fee.json 里的汇率清空了（静默数据丢失）。
  // 这条用例走「载荷组装 → API → 请求体」的真实接线。
  const api = clientExports.createPricingApi()
  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (path, init) => {
    calls.push({ path, init })
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, file: { path: 'x', exists: true, entries: [], rawEntries: [], schedules: null, exchangeRates: {}, error: null } }),
    }
  }
  try {
    const payload = clientExports.buildSavePayload([draftEntry()], {}, t, { USD: 7.2 })
    await api.save(payload.entries, payload.schedules, payload.exchangeRates)
    await api.save([], null, {})
  } finally {
    globalThis.fetch = originalFetch
  }
  const posts = calls.filter(call => call.init?.method === 'POST')
  assert.equal(posts.length, 2)
  const withRates = JSON.parse(posts[0].init.body)
  assert.deepEqual(withRates.exchangeRates, { USD: 7.2 }, '请求体必须带汇率')
  assert.equal(Array.isArray(withRates.entries) && withRates.entries.length, 1)
  // 空表不写这个键（host 的「空表不落盘」语义）。
  assert.equal('exchangeRates' in JSON.parse(posts[1].init.body), false)
})

test('host 合法的缺字段文件在编辑器里补齐默认值，不再抛 TypeError', () => {
  // host 把 provider / currency / 价格桶都当「可选 + 默认值」（*、CNY、0），所以
  // 下面这份文件是合法的；但草稿直接用原始层字段做 trim，缺字段会 undefined.trim()
  // 抛错，而旧实现把本地拦截放在 try 之外 → busy 卡死、保存不可用。
  const { entries } = clientExports.adoptPricing(
    [{ id: 'minimal-1', model: 'model-a', prices: { peak: { input: 1, output: 2 } } }],
    {},
  )
  assert.equal(entries[0].provider, '*')
  assert.equal(entries[0].currency, 'CNY')
  assert.equal(entries[0].schedule, null)
  assert.deepEqual(entries[0].prices.peak, { input: 1, cacheRead: 0, cacheWrite: 0, output: 2 })
  // 关键：补齐后本地拦截与载荷组装都不再抛错。
  assert.deepEqual(clientExports.collectProblems(entries, {}, [], t), [])
  const payload = clientExports.buildSavePayload(entries, {}, t)
  assert.equal(payload.entries.length, 1)
  assert.equal(payload.entries[0].provider, '*')
  assert.equal(payload.entries[0].currency, 'CNY')
  // 已经带全字段的条目不被改写。
  const full = clientExports.adoptPricing([{
    id: 'full', provider: 'p', model: 'm', currency: 'USD',
    prices: { peak: { input: 1, cacheRead: 2, cacheWrite: 3, output: 4 } },
  }], {})
  assert.deepEqual(full.entries[0].prices.peak, { input: 1, cacheRead: 2, cacheWrite: 3, output: 4 })
  assert.equal(full.entries[0].currency, 'USD')
})

test('文件无效时禁用保存与恢复内置，避免覆盖用户手写内容', () => {
  // 文件读不出来时草稿是空的，旧实现两个破坏性按钮仍可点：点一次就把整份文件
  // 覆盖成空表（或直接删掉）。host 侧还有 409 保护，这里断言界面上就点不到。
  const broken = render(react.createElement(clientExports.PricingEditor, {
    pricing: fakePricing({ fileError: '价目表文件无效：token-fee.json entries[0].id 不能为空' }),
    t,
    onOverlayToggle: () => {},
  }))
  assert.match(broken, /价目表文件无效/, '应把文件错误显示出来')
  assert.match(broken, /文件无效，已暂停保存/, '保存状态应说明已暂停')
  // 保存与恢复内置都带 disabled；放弃修改不带（它是非破坏性重读）。
  const buttons = [...broken.matchAll(/<button type="button"([^>]*)>([^<]*)<\/button>/g)].map(match => ({ attrs: match[1], text: match[2] }))
  const save = buttons.find(button => button.text === '保存')
  const restore = buttons.find(button => button.text === '恢复内置价目')
  const discard = buttons.find(button => button.text === '放弃修改并重新载入')
  assert.ok(save !== undefined, `应有保存按钮：${buttons.map(b => b.text).join(' | ')}`)
  assert.match(save.attrs, /disabled/, '文件无效时保存应禁用')
  assert.match(restore.attrs, /disabled/, '文件无效时恢复内置应禁用')
  assert.ok(discard !== undefined)
  assert.doesNotMatch(discard.attrs, /disabled/, '放弃修改应始终可用')
  // 文件正常时保存可用。
  const ok = render(react.createElement(clientExports.PricingEditor, {
    pricing: fakePricing(),
    t,
    onOverlayToggle: () => {},
  }))
  const okSave = [...ok.matchAll(/<button type="button"([^>]*)>([^<]*)<\/button>/g)]
    .map(match => ({ attrs: match[1], text: match[2] }))
    .find(button => button.text === '保存')
  assert.ok(okSave !== undefined)
  assert.doesNotMatch(okSave.attrs, /disabled/, '文件正常时保存应可用')
})

test('保存不改写平面条目的 schedule 引用', () => {
  // 平面条目（只有统一单价、没有 offPeak）用不到峰谷判定，但 host 允许它带着
  // `schedule` 引用；旧实现保存时一律把它写成 null，等于静默改写用户手工维护的文件。
  const flat = draftEntry({
    id: 'flat-with-schedule',
    schedule: 'my-rule',
    prices: { peak: { input: '1', cacheRead: '0', cacheWrite: '0', output: '2' } },
  })
  const kept = clientExports.buildSavePayload([flat], { 'my-rule': { timezone: 'UTC', peakDays: [1], peakWindows: [['09:00', '12:00']] } }, t)
  assert.equal(kept.entries[0].schedule, 'my-rule', '平面条目的 schedule 引用必须原样保留')
  // 真正没有 schedule 的条目仍然不写这个键。
  const bare = clientExports.buildSavePayload([draftEntry()], {}, t)
  assert.equal('schedule' in bare.entries[0], false)
})

test('空面板也要说出子代理读取失败（错误不再被吞）', () => {
  // 会话自己没有用量、子代理接口调用失败时，旧实现只显示「还没有产生计费用量」，
  // 真正的错误被提前返回吞掉了。
  const html = render(react.createElement(clientExports.FeeDetail, {
    view: clientExports.computeView({ rows: [] }, [SPLIT_BUILTIN], 'CNY', {}),
    subagents: { cards: [], rows: [], missing: 2, truncated: 0, total: clientExports.computeView({ rows: [] }, [SPLIT_BUILTIN], 'CNY', {}), error: 'HTTP 500' },
    exchangeRates: {},
    t,
    pricingError: null,
    onConfigure: () => {},
  }))
  assert.match(html, /detail\.empty/)
  assert.match(html, /子代理用量读取失败：HTTP 500/)
  assert.match(html, /HTTP 500/)
  assert.match(html, /2 个子代理的用量暂时读不到/)
})

test('金额按币种标准小数位显示（JPY 0 位、BHD 3 位）', () => {
  // 固定两位会把日元显示成 ¥0.00、把巴林第纳尔截掉第三位。
  const money = (value, currency) => clientExports.formatMoney(value, currency)
  assert.match(money(1234, 'JPY'), /1,234/)
  assert.doesNotMatch(money(1234, 'JPY'), /\./)
  assert.match(money(1234.567, 'BHD'), /1,234\.567/)
  assert.match(money(1.5, 'CNY'), /1\.50/)
})

test('没有任何规则时保存传 null 而不是空对象', () => {
  // host 对 `schedules` 的判据是 null / 非 null，空对象会被写进文件。
  assert.equal(clientExports.buildSavePayload([draftEntry()], {}, t).schedules, null)
})

test('峰谷规则区列出内置与自定义规则，收敛成摘要卡片', () => {
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const section = registrations.find(row => row.options.name === 'settings.section')
  const html = render(react.createElement(section.component, {
    t,
    pricing: fakePricing({
      fileSchedules: { mine: { timezone: 'UTC', peakDays: [1], peakWindows: [['00:00', '06:00']] } },
      fileEntries: [{
        ...FILE_ENTRY,
        provider: 'my-gateway',
        model: 'glm-5',
        schedule: 'mine',
        prices: {
          peak: { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 },
          offPeak: { input: 1, cacheRead: 0.02, cacheWrite: 0, output: 4 },
        },
      }],
    }),
  }))
  // 条目卡片与两张规则卡片各有一个「编辑」键；展开前不渲染编辑控件。
  assert.match(html, /<span class="tf_entryName">deepseek<\/span><span class="tf_entryScope">内置规则<\/span>/)
  assert.match(html, /<span class="tf_entryName">mine<\/span><span class="tf_entryScope">自定义规则<\/span>/)
  assert.match(html, /<p class="tf_ruleSummary">Asia\/Shanghai · 周一 至 周五 · 09:00–12:00、14:00–18:00<\/p>/)
  assert.match(html, /<p class="tf_ruleSummary">UTC · 周一 · 00:00–06:00<\/p>/)
  // 条目分组默认折叠，因此这里只见两张规则卡片各自的「编辑」键。
  assert.equal(html.split('>编辑<').length - 1, 2, '两张规则卡片各有一个编辑键')
  assert.doesNotMatch(html, /tf_ruleName/, '收敛态没有改名输入框')
  assert.doesNotMatch(html, /tf_iconButton/, '收敛态没有删除键')
})

test('规则摘要用星期全称并把连续三天以上压成区间', () => {
  const summary = peakDays => clientExports.scheduleSummary(
    { timezone: 'Asia/Shanghai', peakDays, peakWindows: [['09:00', '12:00']] },
    t,
  )
  // 星期按钮上放的是单字（一/五），摘要里放不下语境，一律用全称。
  assert.match(summary([1, 2, 3, 4, 5]), /^Asia\/Shanghai · 周一 至 周五 · 09:00–12:00$/)
  assert.match(summary([1]), /· 周一 ·/)
  // 两天不压缩：`周一 至 周二` 并不比 `周一、周二` 短。
  assert.match(summary([1, 2]), /· 周一、周二 ·/)
  assert.match(summary([1, 3]), /· 周一、周三 ·/)
  // 周日排在最后：与周五之间隔着周六，不构成区间。
  assert.match(summary([5, 0]), /· 周日、周五 ·/)
})

test('时与分各占一个窄输入框，超范围的值敲不进去', () => {
  // 整条 `HH:MM` 用一个宽框收，框宽远大于内容，而且 25:61 要到保存时才被拒绝。
  assert.equal(clientExports.sanitizeClock('hour', '25'), '5')
  assert.equal(clientExports.sanitizeClock('hour', '23'), '23')
  assert.equal(clientExports.sanitizeClock('hour', '2'), '2')
  assert.equal(clientExports.sanitizeClock('minute', '61'), '1')
  assert.equal(clientExports.sanitizeClock('minute', '59'), '59')
  // 非数字一律丢掉，所以粘贴 `09:00` 只会留下 `09`。
  assert.equal(clientExports.sanitizeClock('hour', '09:00'), '09')
  assert.equal(clientExports.sanitizeClock('hour', 'a1b2'), '12')
  assert.equal(clientExports.sanitizeClock('hour', 'abc'), '')
  assert.equal(clientExports.sanitizeClock('hour', ''), '')
})

test('时刻在草稿里可处于中间态，写文件前补零', () => {
  assert.deepEqual(clientExports.clockParts('09:00'), { hour: '09', minute: '00' })
  assert.deepEqual(clientExports.clockParts('9:5'), { hour: '9', minute: '5' })
  // 清空一半时另一半点仍然显示得出来，用户能接着往下敲。
  assert.deepEqual(clientExports.clockParts(':05'), { hour: '', minute: '05' })
  assert.deepEqual(clientExports.clockParts('12:'), { hour: '12', minute: '' })
  assert.equal(clientExports.padClock('9:5'), '09:05')
  assert.equal(clientExports.padClock('09:00'), '09:00')
  // host 只认补零后的值，解析不了的交给校验报错。
  assert.equal(clientExports.padClock(''), '')
})

test('保存时把时段补零成 HH:MM', () => {
  const { schedules } = clientExports.buildSavePayload([], { mine: {
    timezone: 'UTC',
    peakDays: [1],
    peakWindows: [['9:5', '18:0'], ['20:00', '22:30']],
  } }, t)
  assert.deepEqual(schedules.mine.peakWindows, [['09:05', '18:00'], ['20:00', '22:30']])
})

test('保存前拦下倒序与没填全的高峰时段', () => {
  const entry = clientExports.applyScheduleChoice(draftEntry(), 'mine')
  const problems = windows => clientExports.collectProblems(
    [entry],
    { mine: { timezone: 'UTC', peakDays: [1], peakWindows: windows } },
    ['mine'],
    t,
  )
  assert.deepEqual(problems([['09:00', '12:00']]), [])
  assert.deepEqual(problems([['9:0', '12:0']]), [], '未补零不算错，保存时会补齐')
  assert.match(problems([['12:05', '09:07']])[0], /必须结束得比开始晚/)
  assert.match(problems([['09:00', '09:00']])[0], /必须结束得比开始晚/)
  assert.match(problems([['09:00', '']])[0], /没填全/)
  assert.match(problems([])[0], /至少要有一个高峰时段/)
})

test('时段行渲染四个窄框，倒序时就地标红', () => {
  const html = renderScheduleEditor()
  assert.equal(html.split('class="tf_clock"').length - 1, 4, '起止各一个时框与一个分框')
  assert.match(html, /<input class="tf_clock"[^>]*maxLength="2"[^>]*value="09"\/>/)
  assert.match(html, /<input class="tf_clock"[^>]*maxLength="2"[^>]*value="12"\/>/)
  assert.doesNotMatch(html, /tf_windowHint/)
  const broken = renderScheduleEditor({
    schedule: { timezone: 'UTC', peakDays: [1], peakWindows: [['12:05', '09:07']] },
  })
  assert.match(broken, /class="tf_windowHint">结束需晚于开始</)
  // 非法值走官方的 `aria-invalid`，与 ConfigField / settings-form 同一着色约定。
  assert.equal(broken.split('aria-invalid="true"').length - 1, 4, '整行四个框都标红')
})

test('规则表单可以改名，并有与条目一致的「完成」键', () => {
  const html = renderScheduleEditor()
  assert.match(html, /<input class="tf_ruleName"[^>]*value="deepseek"/)
  assert.match(html, />完成</)
  assert.match(html, /高峰星期/)
  assert.match(html, /时区/)
})

test('内置规则不给删除键，自定义规则给', () => {
  // 内置规则总能被用户层覆盖，删除它没有意义；自定义规则可以删。
  const custom = renderScheduleEditor({ name: 'mine' })
  const builtin = renderScheduleEditor({ name: 'deepseek', builtin: true })
  // 每个高峰时段各有一个 ✕，头部那个才是「删除整条规则」。
  assert.equal(custom.split('tf_iconButton').length - 1, 2)
  assert.equal(builtin.split('tf_iconButton').length - 1, 1)
  assert.match(builtin, /内置规则/)
})

test('覆盖内置规则后它仍是内置规则，并可一键恢复', () => {
  // 内置条目按名字引用 `deepseek`，一旦允许把这条覆盖改名，内置条目会悄悄退回
  // 出厂规则，而用户以为自己只是改了个名字。
  const overridden = renderScheduleEditor({ name: 'deepseek', builtin: true, overridden: true })
  assert.doesNotMatch(overridden, /tf_ruleName/)
  assert.match(overridden, />恢复内置</)
  assert.doesNotMatch(renderScheduleEditor({ name: 'deepseek', builtin: true }), />恢复内置</, '没覆盖过就没有可恢复的东西')
})

test('覆盖过的内置规则在收敛态标为「已覆盖」', () => {
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const section = registrations.find(row => row.options.name === 'settings.section')
  const html = render(react.createElement(section.component, {
    t,
    pricing: fakePricing({ fileSchedules: { deepseek: { timezone: 'UTC', peakDays: [1], peakWindows: [['00:00', '06:00']] } } }),
  }))
  assert.match(html, /<span class="tf_entryName">deepseek<\/span><span class="tf_entryScope">内置规则 · 已覆盖<\/span>/)
  assert.match(html, /<p class="tf_ruleSummary">UTC · 周一 · 00:00–06:00<\/p>/)
})

test('规则下拉在未开启峰谷时也可用', () => {
  // 回归：这个下拉曾经是 `disabled: !split`，于是「配置峰谷规则」在界面上看起来
  // 根本点不动。直接渲染条目表单，而不是走收敛态的卡片。
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const html = render(react.createElement(clientExports.EntryEditor, {
    entry: draftEntry(),
    index: 0,
    scheduleNames: ['deepseek', 'mine'],
    routes: [],
    onOverlayToggle: () => {},
    onChange: () => {},
    onRemove: () => {},
    onCollapse: () => {},
    t,
  }))
  assert.doesNotMatch(html, /<select[^>]*disabled/)
  // 规则下拉与 provider / model 同一套外观：`tf_combo` 显示当前值，选项交给
  // 官方 Menu（收起时不渲染列表）。停在没有规则上，显示「统一单价」。
  assert.match(html, /class="tf_combo"/)
  assert.match(html, /class="tf_comboValue"[^>]*>单价</)
  assert.doesNotMatch(html, /<select/)
  assert.doesNotMatch(html, /<option/)
  // 统一单价时只有高峰价一档，勾选框未勾上。
  assert.match(html, /<input type="checkbox"\/>/)
  assert.match(html, /高峰单价（每百万 token）|单价（每百万 token）/)
  assert.doesNotMatch(html, /空闲单价/)
})

test('条目表单在区分峰谷时补出空闲价一栏', () => {
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const split = clientExports.applyScheduleChoice(draftEntry(), 'mine')
  const html = render(react.createElement(clientExports.EntryEditor, {
    entry: split,
    index: 0,
    scheduleNames: ['deepseek', 'mine'],
    routes: [],
    onOverlayToggle: () => {},
    onChange: () => {},
    onRemove: () => {},
    onCollapse: () => {},
    t,
  }))
  // 选了规则之后，组合框显示规则名本身（不再有原生 <option selected>）。
  assert.match(html, /class="tf_comboValue"[^>]*>mine</)
  assert.doesNotMatch(html, /<option/)
  assert.match(html, /高峰单价（每百万 token）/)
  assert.match(html, /空闲单价（每百万 token）/)
  assert.match(html, /<input type="checkbox" checked=""/)
})

//#endregion

test('面板以锚点中线居中', () => {
  const viewport = { width: 1280, height: 800 }
  // 锚点在视口正中：面板中线应与锚点中线重合。
  const centered = clientExports.panelPosition(
    { left: 600, width: 80, top: 700 },
    400,
    viewport,
  )
  assert.equal(centered.left, 600 + 40 - 200)
  // 垂直方向贴着锚点上沿往上排，留 8px 间隙。
  assert.equal(centered.bottom, 800 - 700 + 8)
})

test('面板靠边时被夹回视口内', () => {
  const viewport = { width: 1280, height: 800 }
  // 锚点贴近左边缘：面板不能跑到屏幕外。
  const left = clientExports.panelPosition({ left: 0, width: 40, top: 700 }, 400, viewport)
  assert.equal(left.left, 12)
  // 锚点贴近右边缘：右侧同样要留出边距。
  const right = clientExports.panelPosition({ left: 1260, width: 20, top: 700 }, 400, viewport)
  assert.equal(right.left, 1280 - 400 - 12)
})

test('面板比视口还宽时以左边距为准', () => {
  // 宁可右侧溢出也不让左边界丢失，否则面板左侧内容点不到。
  const narrow = clientExports.panelPosition({ left: 300, width: 40, top: 700 }, 2000, { width: 800, height: 600 })
  assert.equal(narrow.left, 12)
})

test('面板宽度按标签页区分', () => {
  const cssText = styleTags[0].textContent
  // 明细只有合计与几张卡片，撑到价格设置的宽度会显得空。
  assert.match(cssText, /\.tf_panel\[data-tab=detail\]\{width:max-content/)
  assert.match(cssText, /\.tf_panel\[data-tab=pricing\]\{width:min\(440px/)
})

test('host 与浏览器两侧的费用换算结果一致', async () => {
  // 两侧各有一份换算实现（host 的 pricing.js 与 client 的 computeView）。浏览器
  // 侧无法 import host 模块（不同的加载机制），所以只能靠这条断言把它们钉住。
  const hostPricing = await import('../lib/pricing.js')
  const entries = hostPricing.validatePricing([
    {
      id: 'split',
      provider: 'my-gateway',
      model: 'glm-5',
      currency: 'CNY',
      schedule: 'deepseek',
      prices: {
        peak: { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 },
        offPeak: { input: 1, cacheRead: 0.02, cacheWrite: 0, output: 4 },
      },
    },
  ])
  const rows = [
    { provider: 'my-gateway', model: 'glm-5', tariff: 'peak', input: 1_000_000, cacheRead: 500_000, cacheWrite: 0, output: 250_000 },
    { provider: 'my-gateway', model: 'glm-5', tariff: 'offPeak', input: 2_000_000, cacheRead: 0, cacheWrite: 0, output: 1_000_000 },
  ]
  const host = hostPricing.computeCost(rows, entries, 'CNY')
  const browser = clientExports.computeView({ rows }, entries, 'CNY')
  assert.equal(browser.amount, host.amount, '合计金额必须一致')
  assert.equal(browser.tokens, host.tokens, 'token 总数必须一致')
  assert.equal(browser.unpricedCount, host.unpriced.length)
  assert.equal(browser.groups.length, 1)
  // host 按行给桶明细，浏览器按模型合并；逐桶金额也要对得上。
  const hostByBucket = {}
  for (const model of host.models) {
    for (const [bucket, value] of Object.entries(model.components)) {
      hostByBucket[bucket] = (hostByBucket[bucket] ?? 0) + value
    }
  }
  const browserModel = browser.groups[0].models[0]
  for (const [bucket, value] of Object.entries(hostByBucket)) {
    assert.equal(browserModel.amounts[bucket], value, `${bucket} 金额必须一致`)
  }
})

test('倒计时按 hh:mm:ss 渲染且小时不进位到天', () => {
  assert.equal(clientExports.formatCountdown(0), '00:00:00')
  assert.equal(clientExports.formatCountdown(1000), '00:00:01')
  assert.equal(clientExports.formatCountdown(59_999), '00:01:00')
  assert.equal(clientExports.formatCountdown(2 * 3_600_000), '02:00:00')
  // 跨周末的长间隔按总小时数显示，比「2 天 15 小时」更贴近「还剩多久」。
  assert.equal(clientExports.formatCountdown(63 * 3_600_000), '63:00:00')
  // 向上取整：最后一秒不能提前显示 00:00:00。
  assert.equal(clientExports.formatCountdown(1), '00:00:01')
  assert.equal(clientExports.formatCountdown(-5), '00:00:00')
})

test('计费模式取自当前路由命中的条目', () => {
  // 没有价目条目时不给结论：此刻的计费模式无从谈起。
  assert.equal(clientExports.describeBilling(null, 0), null)
  assert.equal(clientExports.describeBilling(undefined, 0), null)
  // 单一单价的条目是「统一」，且不带倒计时。
  assert.deepEqual(clientExports.describeBilling(FLAT_BUILTIN, 0), {
    split: false,
    tariff: 'peak',
    nextTariff: null,
    remainingMs: null,
  })
  // 区分峰谷的条目给出当前时段与到下一次切换的剩余时间（周一 10:00 CST → 12:00）。
  const state = clientExports.describeBilling(SPLIT_BUILTIN, Date.UTC(2026, 7, 17, 2, 0))
  assert.equal(state.split, true)
  assert.equal(state.tariff, 'peak')
  assert.equal(state.nextTariff, 'offPeak')
  assert.equal(state.remainingMs, 2 * 3_600_000)
})

/** 混合币种用的美元条目：百万未命中输入 1 美元。 */
const USD_ENTRY = {
  id: 'custom-usd',
  provider: 'my-gateway',
  model: 'glm-5',
  currency: 'USD',
  prices: { peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 4 } },
}

/** 一次人民币（2 元）+ 一次美元（1 美元）的用量行。 */
const MIXED_USAGE_ROWS = [
  { provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 },
  { provider: 'my-gateway', model: 'glm-5', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 },
]

test('浏览器半的多币种视图与 host 半同构', async () => {
  const hostPricing = await import('../lib/pricing.js')
  const entries = [SPLIT_BUILTIN, USD_ENTRY]
  // 未配汇率：并列两种币，折算合计为 null，缺汇率的币种被点名。
  const plain = clientExports.computeView({ rows: MIXED_USAGE_ROWS }, entries, 'CNY', {})
  assert.equal(plain.amount, 2)
  assert.deepEqual(plain.totals, [{ currency: 'CNY', amount: 2 }, { currency: 'USD', amount: 1 }])
  assert.equal(plain.convertedAmount, null)
  assert.deepEqual(plain.missingRates, ['USD'])
  // 与 host 半逐字一致。
  const host = hostPricing.computeCost(MIXED_USAGE_ROWS, entries, 'CNY')
  assert.equal(plain.amount, host.amount)
  assert.deepEqual(plain.totals, host.totals)
  assert.equal(plain.convertedAmount, host.convertedAmount)
  assert.deepEqual(plain.missingRates, host.missingRates)
  // 配了汇率：折算合计出现，原值仍保留。
  const converted = clientExports.computeView({ rows: MIXED_USAGE_ROWS }, entries, 'CNY', { USD: 7.2 })
  assert.equal(converted.convertedAmount, 2 + 7.2)
  assert.deepEqual(converted.missingRates, [])
  assert.deepEqual(converted.totals, host.totals)
})

test('胶囊并列显示多币种，而不是只算展示币种', () => {
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const dock = registrations.find(row => row.options.name === 'conversation.composer.dock')
  const html = render(react.createElement(dock.component, {
    useProjection: fakeUseProjection({
      route: { provider: 'deepseek-official', model: 'deepseek-flash' },
      rows: MIXED_USAGE_ROWS,
    }),
    t,
    pricing: fakePricing({ entries: [SPLIT_BUILTIN, USD_ENTRY] }),
  }))
  const amount = /<span class="tf_amount">([^<]*)<\/span>/.exec(html)
  assert.ok(amount !== null, '应有金额段')
  assert.match(amount[1], /\+/, '多币种应并列显示（美元部分此前被丢掉）')
  assert.doesNotMatch(amount[1], /≈/, '未配汇率时不该出现折算合计')
})

test('配了汇率后胶囊在并列金额后面给出折算合计', () => {
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const dock = registrations.find(row => row.options.name === 'conversation.composer.dock')
  const html = render(react.createElement(dock.component, {
    useProjection: fakeUseProjection({
      route: { provider: 'deepseek-official', model: 'deepseek-flash' },
      rows: MIXED_USAGE_ROWS,
    }),
    t,
    pricing: fakePricing({ entries: [SPLIT_BUILTIN, USD_ENTRY], exchangeRates: { USD: 7.2 } }),
  }))
  const amount = /<span class="tf_amount">([^<]*)<\/span>/.exec(html)
  assert.ok(amount !== null, '应有金额段')
  assert.match(amount[1], /\+/, '仍要并列各币种原值')
  // 折算合计用 ≈ 标明是参考值，不是任何一方的实际入账金额。
  assert.match(amount[1], /≈/)
})

test('胶囊在统一单价模型上标注「统一」', () => {  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const dock = registrations.find(row => row.options.name === 'conversation.composer.dock')
  const html = render(react.createElement(dock.component, {
    // FILE_ENTRY 只有单一单价，路由也指向它。
    useProjection: fakeUseProjection({
      route: { provider: 'deepseek-official', model: 'deepseek-flash' },
      rows: [{ provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 }],
    }),
    t,
    pricing: fakePricing(),
  }))
  assert.match(html, /<span class="tf_mode">计费模式：统一<\/span>/)
  assert.doesNotMatch(html, /tf_tariff/, '统一单价没有时段可显示')
  assert.doesNotMatch(html, /tf_countdown/)
})

test('胶囊在峰谷模型上标注「峰谷」并给出当前时段与剩余时间', () => {
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const dock = registrations.find(row => row.options.name === 'conversation.composer.dock')
  const html = render(react.createElement(dock.component, {
    useProjection: fakeUseProjection({
      route: { provider: 'deepseek-official', model: 'deepseek-flash' },
      rows: [{ provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 }],
    }),
    t,
    pricing: fakePricing({ entries: [SPLIT_BUILTIN] }),
  }))
  assert.match(html, /<span class="tf_mode">计费模式：峰谷<\/span>/)
  // 当前时段与倒计时都跟着真实时钟走，只断言形态。
  assert.match(html, /<span class="tf_tariff" data-tariff="(peak|offPeak)">当前时段：(高峰|空闲)<\/span>/)
  assert.match(html, /<span class="tf_countdown">剩余时间：\d{2,}:\d{2}:\d{2}<\/span>/)
})

test('胶囊的分隔符与官方同规格：同处一个 flex 子项、不设字色、不带尾随空格', () => {
  // 回归：分隔符曾做成 `.tf_pill` 的直接子项，于是 `·` 两侧各多付一次 `gap:6px`，
  // 同一个点从约 15px 撑到约 27px；内容还写成 `"· "`（多一个尾随空格），而字色
  // 写成了更淡的 `--dsw-alias-label-dimmed`。
  //
  // 官方 StatsPills 把 `·` 放在 `.label` 内部（同一个 flex 子项），且 `.sep` 指向
  // 未定义的 `--dsw-alias-separator-primary`，声明失效后 color 继承胶囊自身。
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const dock = registrations.find(row => row.options.name === 'conversation.composer.dock')
  const html = render(react.createElement(dock.component, {
    useProjection: fakeUseProjection({
      route: { provider: 'deepseek-official', model: 'deepseek-flash' },
      rows: [{ provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 }],
    }),
    t,
    pricing: fakePricing({ entries: [SPLIT_BUILTIN] }),
  }))
  // 金额与各段都在同一个 `.tf_text` 里，分隔符夹在中间。
  const text = /<span class="tf_text">(.*?)<\/span><\/button>/.exec(html)
  assert.ok(text !== null, '应有 .tf_text 分组')
  assert.match(text[1], /^<span class="tf_amount">/)
  assert.match(text[1], /<span class="tf_sep">·<\/span>/, '分隔符应无尾随空格')
  assert.doesNotMatch(text[1], /· /, '分隔符不得带尾随空格')
  // 分隔符不得落在 `.tf_text` 之外（那样会再吃一次胶囊的 gap）。
  const seps = (html.match(/class="tf_sep"/g) ?? []).length
  assert.equal(seps, 3, '三段计费信息之间应有三个分隔符')
  assert.equal((text[1].match(/class="tf_sep"/g) ?? []).length, seps, '分隔符必须都在 .tf_text 内')
  // 不设字色即继承胶囊字色，与官方一致（悬停时点也跟着变亮）。
  const rule = /\.tf_sep\{([^}]*)\}/.exec(styleTags[0].textContent)
  assert.ok(rule !== null, '应有 .tf_sep 规则')
  assert.doesNotMatch(rule[1], /color/, '分隔符不得写死字色')
  assert.match(rule[1], /margin:0 6px/)
})

test('胶囊的计费模式跟随当前路由而不是会话里的其他模型', () => {
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const dock = registrations.find(row => row.options.name === 'conversation.composer.dock')
  // 会话里两个模型都出现过：峰谷的 deepseek-flash 与统一的 flat-model。
  const rows = [
    { provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 },
    { provider: 'deepseek-official', model: 'flat-model', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 },
  ]
  const entries = [SPLIT_BUILTIN, FLAT_BUILTIN]
  const flat = render(react.createElement(dock.component, {
    useProjection: fakeUseProjection({ route: { provider: 'deepseek-official', model: 'flat-model' }, rows }),
    t,
    pricing: fakePricing({ entries }),
  }))
  assert.match(flat, /<span class="tf_mode">计费模式：统一<\/span>/)
  assert.doesNotMatch(flat, /tf_tariff/)
  const split = render(react.createElement(dock.component, {
    useProjection: fakeUseProjection({ route: { provider: 'deepseek-official', model: 'deepseek-flash' }, rows }),
    t,
    pricing: fakePricing({ entries }),
  }))
  assert.match(split, /<span class="tf_mode">计费模式：峰谷<\/span>/)
  assert.match(split, /class="tf_tariff"/)
})

test('当前模型没有价目条目时不标注计费模式', () => {
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const dock = registrations.find(row => row.options.name === 'conversation.composer.dock')
  const html = render(react.createElement(dock.component, {
    useProjection: fakeUseProjection({
      route: { provider: 'my-gateway', model: 'glm-5' },
      rows: [{ provider: 'my-gateway', model: 'glm-5', tariff: 'peak', input: 500, cacheRead: 0, cacheWrite: 0, output: 500 }],
    }),
    t,
    pricing: fakePricing(),
  }))
  assert.doesNotMatch(html, /tf_mode/)
  assert.doesNotMatch(html, /tf_tariff/)
  assert.doesNotMatch(html, /tf_countdown/)
})

test('两侧的时段判定与倒计时一致', async () => {
  // 与费用换算同理：host 用 tariffAt 给每个用量样本定档，浏览器用同一套规则
  // 渲染倒计时，两侧不一致会让胶囊指向错误的切换时刻。
  const hostPricing = await import('../lib/pricing.js')
  const raw = {
    id: 'split',
    provider: 'my-gateway',
    model: 'glm-5',
    currency: 'CNY',
    schedule: {
      timezone: 'Asia/Shanghai',
      peakDays: [1, 2, 3, 4, 5],
      peakWindows: [['09:00', '12:00'], ['14:00', '18:00']],
    },
    prices: {
      peak: { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 },
      offPeak: { input: 1, cacheRead: 0.02, cacheWrite: 0, output: 4 },
    },
  }
  const host = hostPricing.normalizeEntry(raw)
  // 从周六 00:00 CST 起按小时扫 8 天：调度边界都落在整点，足以覆盖窗口起止、
  // 周末与跨周。
  const start = Date.UTC(2026, 7, 14, 16, 0)
  for (let step = 0; step < 24 * 8; step += 1) {
    const at = start + step * 3_600_000
    assert.deepEqual(
      clientExports.tariffStateAt(raw, at),
      hostPricing.tariffStateAt(host, at),
      `时刻 ${new Date(at).toISOString()} 两侧结果应一致`,
    )
  }
})

test('真实节假日数据下两侧一致，且连休假期不丢倒计时', async () => {
  // 用**随包发布的真实数据**跑，而不是内联一份手写假期：手写假期只能证明两侧实现
  // 同构，证明不了「数据文件与内置调度挂得上、两侧用同一份数据算出同一结果」。
  // 回归背景：客户端曾把逐日推进上限写死 8 天，而 host 在有节假日例外时放宽到
  // 32 天（0.4.0 只改了 host 一侧）。2026 年春节连休 9 天，从节前最后一个高峰窗口
  // 结束起，客户端 8 天内找不到下一次切换，胶囊上的「剩余时间」整段消失。
  const hostPricing = await import('../lib/pricing.js')
  const sets = hostPricing.normalizeHolidaySets(
    JSON.parse(readFileSync(new URL('../data/cn-holidays.json', import.meta.url), 'utf8')).sets,
  )
  const [entry] = hostPricing.validatePricing(
    hostPricing.BUILTIN_PRICING, 'probe', hostPricing.BUILTIN_SCHEDULES, sets,
  )
  assert.ok(entry.schedule.holidays.length > 0, '内置调度应挂上随包的节假日集合')

  const start = Date.parse('2026-02-13T00:00:00+08:00')
  const end = Date.parse('2026-02-26T00:00:00+08:00')
  let inHoliday = 0
  for (let at = start; at <= end; at += 3_600_000) {
    const mine = clientExports.tariffStateAt(entry, at)
    assert.deepEqual(mine, hostPricing.tariffStateAt(entry, at), `时刻 ${new Date(at).toISOString()} 两侧结果应一致`)
    // 假期里必须仍能给出下一次切换，否则胶囊没有倒计时可显示。
    if (at >= Date.parse('2026-02-16T00:00:00+08:00') && at <= Date.parse('2026-02-24T23:59:59+08:00')) {
      assert.notEqual(mine.remainingMs, null, `假期内 ${new Date(at).toISOString()} 应仍有下一次切换`)
      inHoliday += 1
    }
  }
  assert.ok(inHoliday > 150, `应覆盖假期内的大量时刻，实际 ${inHoliday}`)
})

test('条目为空是合法的（可以只保存规则）', () => {
  // 规则区与条目区各自独立，文档把「先建规则、再挂到条目上」写成了正常顺序，
  // 因此只有 schedules、还没有任何条目的文件必须存得下去。曾经这里会拦住保存。
  assert.deepEqual(clientExports.collectProblems([], { mine: {
    timezone: 'Asia/Shanghai', peakDays: [1], peakWindows: [['09:00', '12:00']],
  } }, ['mine'], t), [])
  // 但条目本身的问题照旧拦得住。（替身字典没有这条文案，`t()` 会原样返回键名。）
  const bad = clientExports.collectProblems([{ ...FILE_ENTRY, model: '' }], {}, [], t)
  assert.equal(bad.length, 1)
  assert.match(bad[0], /errorNoModel/)
})

test('紧凑 token 在进位到 1000K 时显示成 1M', () => {
  const f = clientExports.formatCompactTokens
  assert.equal(f(812), '812')
  assert.equal(f(34_500), '34.5K')
  // 999 950 会被 K 档四舍五入成 1000K——读者还得自己换算，同一数量级就该显示 1M。
  assert.equal(f(999_950), '1M')
  assert.equal(f(999_999), '1M')
  assert.equal(f(999_000), '999K')
  assert.equal(f(1_000_000), '1M')
  assert.equal(f(1_240_000), '1.2M')
})

test('两侧的时段归属兜底一致（都落到 flat）', async () => {
  // 兜底值决定「还没配置价格」的用量被记成什么，两侧不一致会让浏览器按一套规则
  // 计价、host 按另一套分桶。
  const hostPricing = await import('../lib/pricing.js')
  const split = {
    id: 'x',
    provider: 'p',
    model: 'm',
    currency: 'CNY',
    schedule: { timezone: 'Asia/Shanghai', peakDays: [1], peakWindows: [['09:00', '12:00']] },
    prices: {
      peak: { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 },
      offPeak: { input: 1, cacheRead: 0.02, cacheWrite: 0, output: 4 },
    },
  }
  const flat = { ...split, prices: { peak: { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 } } }
  const peakAt = Date.UTC(2026, 7, 17, 2, 0)
  for (const entry of [split, flat, null, undefined]) {
    for (const at of [peakAt, Date.UTC(2026, 7, 15, 2, 0), undefined, Number.NaN]) {
      assert.equal(
        clientExports.tariffOf(entry, at),
        hostPricing.tariffOf(entry, at),
        `条目 ${entry?.id ?? entry} 在 ${String(at)} 的兜底应一致`,
      )
    }
  }
  assert.equal(clientExports.tariffOf(split, peakAt), 'peak')
  assert.equal(clientExports.tariffOf(split, Date.UTC(2026, 7, 15, 2, 0)), 'offPeak')
  assert.equal(clientExports.tariffOf(flat, peakAt), 'flat')
  assert.equal(clientExports.tariffOf(null, peakAt), 'flat')
})

test('computeView 单独统计 flat 行，且只在条目已有峰谷价时提示', () => {
  const rows = [
    { provider: 'p', model: 'm', tariff: 'flat', input: 1000, cacheRead: 0, cacheWrite: 0, output: 0 },
    { provider: 'p', model: 'm', tariff: 'offPeak', input: 1000, cacheRead: 0, cacheWrite: 0, output: 0 },
  ]
  const flatEntry = {
    id: 'f',
    provider: 'p',
    model: 'm',
    currency: 'CNY',
    schedule: null,
    prices: { peak: { input: 2, cacheRead: 0, cacheWrite: 0, output: 8 } },
  }
  const splitEntry = {
    ...flatEntry,
    id: 's',
    schedule: { timezone: 'Asia/Shanghai', peakDays: [1], peakWindows: [['09:00', '12:00']] },
    prices: { ...flatEntry.prices, offPeak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 4 } },
  }
  // 统一单价下 flat 是常态，不该报「未记录时段」。
  assert.equal(clientExports.computeView({ rows }, [flatEntry], 'CNY').flatTokens, 0)
  const view = clientExports.computeView({ rows }, [splitEntry], 'CNY')
  assert.equal(view.flatTokens, 1000)
  assert.equal(view.groups[0].models[0].flatTokens, 1000)
  // flat 行仍按高峰价块计，不会变成免费。
  assert.equal(view.amount, 0.003)
})

/** 明细面板里一个模型行的替身。 */
function fakeModelItem(overrides = {}) {
  return {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    tokens: 1_000_000,
    buckets: { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 },
    amounts: { input: 2, cacheRead: 0, cacheWrite: 0, output: 0 },
    amount: 2,
    priced: true,
    entry: SPLIT_BUILTIN,
    flatTokens: 0,
    currency: 'CNY',
    ...overrides,
  }
}

test('明细面板的模型卡片默认折叠，只给总量与费用', () => {
  const html = render(react.createElement(clientExports.ModelCard, {
    item: fakeModelItem(), currency: 'CNY', t, expanded: false, onToggle: () => {},
  }))
  // 默认只露出「模型 · 总 token · 费用」。
  assert.match(html, /class="tf_cardToggle"/)
  assert.match(html, /aria-expanded="false"/)
  assert.match(html, /data-collapsed="true"/)
  assert.match(html, /1M token/)
  assert.match(html, /tf_cardAmount/)
  // 分桶明细不渲染。
  assert.doesNotMatch(html, /tf_rows/)
  assert.doesNotMatch(html, /tf_rowLabel/)
  // 没有徽章时连容器都不渲染：空的 inline-flex 会生成行盒，把折叠卡片底部撑出
  // 一整块空白，表头看着也就没居中。
  assert.doesNotMatch(html, /tf_badges/)
})

test('模型卡片展开后才给出分桶明细', () => {
  const html = render(react.createElement(clientExports.ModelCard, {
    item: fakeModelItem(), currency: 'CNY', t, expanded: true, onToggle: () => {},
  }))
  assert.match(html, /aria-expanded="true"/)
  assert.doesNotMatch(html, /data-collapsed/)
  assert.match(html, /tf_rows/)
  assert.match(html, /tf_rowLabel">缓存未命中/)
  // 中性身份徽章随明细出现。
  assert.match(html, /区分峰谷/)
})

test('折叠态仍显示警示徽章', () => {
  // 未记录时段与未配置价格关乎账单准不准，不能藏在一次点击之后。
  const flat = render(react.createElement(clientExports.ModelCard, {
    item: fakeModelItem({ flatTokens: 500_000 }), currency: 'CNY', t, expanded: false, onToggle: () => {},
  }))
  assert.match(flat, /data-warn="true"/)
  assert.match(flat, /500K 未记录时段/)
  // 有徽章时才渲染容器。
  assert.match(flat, /tf_badges/)
  // 中性徽章随明细一起收起。
  assert.doesNotMatch(flat, /区分峰谷/)

  const unpriced = render(react.createElement(clientExports.ModelCard, {
    item: fakeModelItem({ priced: false, entry: null, amount: 0 }), currency: 'CNY', t, expanded: false, onToggle: () => {},
  }))
  assert.match(unpriced, /data-warn="true"/)
  assert.match(unpriced, /缺少价目条目/)
})

test('明细的供应商行也按币种分别累加', () => {
  // 只有外币用量的供应商，旧实现只累加展示币种，那一行会显示成 ¥0.00——
  // 看上去就是「供应商行只显示人民币」。
  const view = clientExports.computeView({ rows: MIXED_USAGE_ROWS }, [SPLIT_BUILTIN, USD_ENTRY], 'CNY', {})
  const gateway = view.groups.find(group => group.provider === 'my-gateway')
  assert.deepEqual(gateway.totals, [{ currency: 'USD', amount: 1 }])
  assert.equal(gateway.amount, 0, '展示币种合计仍为 0，但并列合计里有美元')
  const html = render(react.createElement(clientExports.FeeDetail, {
    view, exchangeRates: {}, t, pricingError: null, onConfigure: () => {},
  }))
  const meta = /tf_groupName">my-gateway<\/span><span class="tf_groupMeta">([^<]*)</.exec(html)
  assert.ok(meta !== null, '应有 my-gateway 的供应商行')
  // 币种符号与小数分隔符随 locale 变化，因此只断言「出现了非零数字」。
  assert.match(meta[1], /[1-9]/, `供应商行不该是零：${meta[1]}`)
})

test('同一供应商下有两种币种时，供应商行并列显示', () => {
  const entries = [
    { id: 'cny', provider: 'mixed', model: 'a', currency: 'CNY', prices: { peak: { input: 2, cacheRead: 0, cacheWrite: 0, output: 8 } } },
    { id: 'usd', provider: 'mixed', model: 'b', currency: 'USD', prices: { peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 4 } } },
  ]
  const rows = [
    { provider: 'mixed', model: 'a', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 },
    { provider: 'mixed', model: 'b', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 },
  ]
  const plain = clientExports.computeView({ rows }, entries, 'CNY', {})
  assert.deepEqual(plain.groups[0].totals, [{ currency: 'CNY', amount: 2 }, { currency: 'USD', amount: 1 }])
  // 与总计同一条判据：缺任一外币汇率就不给折算合计。
  assert.equal(plain.groups[0].convertedAmount, null)
  const converted = clientExports.computeView({ rows }, entries, 'CNY', { USD: 7.2 })
  assert.equal(converted.groups[0].convertedAmount, 2 + 1 * 7.2)
  assert.deepEqual(converted.groups[0].totals, plain.groups[0].totals)
})

test('明细面板把「未记录时段」的用量说出来', () => {  const rows = [{ provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'flat', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 }]
  const view = clientExports.computeView({ rows }, [SPLIT_BUILTIN], 'CNY')
  const html = render(react.createElement(clientExports.FeeDetail, { view, t, pricingError: null, onConfigure: () => {} }))
  assert.match(html, /tf_badge" data-warn="true">1M 未记录时段</)
  assert.match(html, /有 1,000,000 tokens 是在峰谷规则生效之前记录的/)
})

test('子代理用量按会话折成卡片，读不到的记一笔', () => {
  // 子代理跑在自己的会话里，用量不在本会话的事件流里，因此要按 id 单独取回。
  // 取不到时如实记数——少算的钱要说得出为什么少，而不是当成 0。
  const catalog = [
    { id: 's1', createdAt: 1, mode: 'continuable', label: '审查代码' },
    { id: 's2', createdAt: 2, mode: 'one-shot' },
  ]
  const children = [
    { id: 's1', rows: [{ provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 }], source: 'live' },
    { id: 's2', rows: null, source: null, reason: 'no-session' },
  ]
  const result = clientExports.subagentViews(children, catalog, [SPLIT_BUILTIN], 'CNY', {})
  assert.equal(result.cards.length, 2)
  assert.equal(result.cards[0].label, '审查代码', '标签取自目录投影')
  assert.equal(result.cards[0].mode, 'continuable')
  // 与自身用量同一套换算：内置 flash 高峰 2 元/百万。
  assert.equal(result.cards[0].view.amount, 2)
  assert.equal(result.cards[0].view.tokens, 1_000_000)
  // 没有 label 时退回会话 id，而不是显示成空白。
  assert.equal(result.cards[1].label, 's2')
  assert.equal(result.cards[1].view, null)
  assert.equal(result.cards[1].reason, 'no-session')
  assert.equal(result.missing, 1)
  // 只有真拿到行的那一个进合计。
  assert.equal(result.rows.length, 1)
  assert.equal(result.total.amount, 2)
})

test('「未产生用量」与「读不到」是两件事，嵌套与被截断都要说出来', () => {
  // 端点对「真没产生用量」回空数组、对「观测失败」回 null；旧实现把两者都当
  // 「读不到」并计入未计入数，等于把确凿的 0 说成了读取失败。
  const catalog = [
    { id: 'empty', createdAt: 1, mode: 'one-shot', label: '空跑代理' },
    { id: 'nested', createdAt: 2, mode: 'continuable', label: '带孙代' },
    { id: 'broken', createdAt: 3, mode: 'one-shot', label: '读不到' },
  ]
  const children = [
    { id: 'empty', rows: [], source: 'prepared', reason: null, descendants: 0 },
    { id: 'nested', rows: [{ provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 }], source: 'prepared', reason: null, descendants: 2 },
    { id: 'broken', rows: null, source: null, reason: 'observe-failed: boom', descendants: 0 },
  ]
  const result = clientExports.subagentViews(children, catalog, [SPLIT_BUILTIN], 'CNY', {}, 3)
  assert.equal(result.missing, 1, '只有 null 才算未计入')
  assert.equal(result.truncated, 3)
  const [empty, nested, broken] = result.cards
  assert.equal(empty.empty, true)
  assert.equal(empty.view.tokens, 0, '未产生用量应显示 0')
  assert.equal(nested.descendants, 2)
  assert.equal(nested.view.amount, 2)
  assert.equal(broken.view, null)
  // 合计只含真正拿到的行。
  assert.equal(result.total.amount, 2)
  const html = render(react.createElement(clientExports.FeeDetail, {
    view: clientExports.computeView({ rows: [] }, [SPLIT_BUILTIN], 'CNY', {}),
    subagents: { ...result, error: null },
    exchangeRates: {},
    t,
    pricingError: null,
    onConfigure: () => {},
  }))
  assert.match(html, /未产生用量/)
  assert.match(html, /含 2 个嵌套/)
  assert.match(html, /读不到用量/)
  assert.match(html, /1 个子代理的用量暂时读不到/)
  assert.match(html, /另有 3 个未统计/)
})

test('明细面板给子代理单独成组，合计含子代理', () => {
  const ownRows = [{ provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 }]
  const childRows = [{ provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'peak', input: 2_000_000, cacheRead: 0, cacheWrite: 0, output: 0 }]
  const entries = [SPLIT_BUILTIN]
  const view = clientExports.computeView({ rows: ownRows }, entries, 'CNY', {})
  const subagents = clientExports.subagentViews(
    [{ id: 's1', rows: childRows, source: 'live' }],
    [{ id: 's1', createdAt: 1, mode: 'continuable', label: '实现功能' }],
    entries, 'CNY', {},
  )
  // 合计从原始行重算，而不是把两个视图相加。
  const total = clientExports.computeView({ rows: [...ownRows, ...childRows] }, entries, 'CNY', {})
  const html = render(react.createElement(clientExports.FeeDetail, {
    view, total, subagents, exchangeRates: {}, t, pricingError: null, onConfigure: () => {},
  }))
  // 标题改成「含子代理」，让人知道这个数不只是自己的。
  assert.match(html, /合计（含子代理）/)
  assert.match(html, /子代理（1）/)
  assert.match(html, /实现功能/)
  // 组标题的 token 数取子代理合计视图；取错键会显示成 `NaNM`（实测过）。
  assert.doesNotMatch(html, /NaN/, '子代理组标题不该出现 NaN')
  // 子代理的钱不能同时出现在供应商分组里（那会重复计数）。
  assert.equal((html.match(/tf_groupName/g) ?? []).length, 2, '只应有本会话的供应商组 + 子代理组')
  const exact = /<div class="tf_totalExact">([^<]*)<\/div>/.exec(html)
  assert.match(exact[1], new RegExp(total.amount.toFixed(2).replace('.', '\\.')), `合计应含子代理：${exact[1]}`)
  // 子代理卡片默认收起：明细要点开才出现。
  assert.doesNotMatch(html, /deepseek-official<\/span><span class="tf_rowTokens">/)
})

test('没有子代理时合计标题不变', () => {
  const view = clientExports.computeView(
    { rows: [{ provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 }] },
    [SPLIT_BUILTIN], 'CNY', {},
  )
  const html = render(react.createElement(clientExports.FeeDetail, {
    view,
    subagents: clientExports.subagentViews([], [], [SPLIT_BUILTIN], 'CNY', {}),
    exchangeRates: {}, t, pricingError: null, onConfigure: () => {},
  }))
  assert.match(html, /<div class="tf_totalLabel">合计<\/div>/)
  assert.doesNotMatch(html, /含子代理/)
  assert.doesNotMatch(html, /tf_group.*data-subagents/)
})

test('子代理读不到用量时如实说明未计入合计', () => {
  const view = clientExports.computeView({ rows: [] }, [SPLIT_BUILTIN], 'CNY', {})
  const subagents = clientExports.subagentViews(
    [{ id: 's1', rows: null, source: null, reason: 'no-cache' }],
    [{ id: 's1', createdAt: 1, mode: 'one-shot', label: '外部代理' }],
    [SPLIT_BUILTIN], 'CNY', {},
  )
  const html = render(react.createElement(clientExports.FeeDetail, {
    view, subagents: { ...subagents, error: null }, exchangeRates: {}, t, pricingError: null, onConfigure: () => {},
  }))
  assert.match(html, /1 个子代理的用量暂时读不到，未计入合计/)
  assert.match(html, /读不到用量/)
  // 只有子代理、自己没有用量时也要能渲染出面板，而不是走空态。
  assert.doesNotMatch(html, /本会话还没有产生计费用量/)
})

test('明细合计把各币种并列，缺汇率时点名', () => {
  const view = clientExports.computeView({ rows: MIXED_USAGE_ROWS }, [SPLIT_BUILTIN, USD_ENTRY], 'CNY', {})
  const html = render(react.createElement(clientExports.FeeDetail, {
    view,
    exchangeRates: {},
    t,
    pricingError: null,
    onConfigure: () => {},
  }))
  // 合计区并列两种币，而不是只写展示币种。
  const exact = /<div class="tf_totalExact">([^<]*)<\/div>/.exec(html)
  assert.ok(exact !== null, '应有精确金额行')
  assert.match(exact[1], /\+/, '精确金额应并列各币种')
  const value = /<div class="tf_totalValue">([^<]*)<\/div>/.exec(html)
  assert.ok(value !== null, '应有合计主数字')
  assert.match(value[1], /\+/, '主数字没有折算合计时退回并列文本')
  // 折算不出来就不显示 ≈，不能凭空报一个数。
  assert.doesNotMatch(value[1], /≈/)
  // 缺汇率的币种被点名，而不是被默默丢掉。
  assert.match(html, /未配置 USD 的汇率/)
})

test('明细在配了汇率后给出折算合计并写明汇率', () => {
  const view = clientExports.computeView({ rows: MIXED_USAGE_ROWS }, [SPLIT_BUILTIN, USD_ENTRY], 'CNY', { USD: 7.2 })
  const html = render(react.createElement(clientExports.FeeDetail, {
    view,
    exchangeRates: { USD: 7.2 },
    t,
    pricingError: null,
    onConfigure: () => {},
  }))
  // 主数字是折算合计，用 ≈ 标明是参考值。
  const value = /<div class="tf_totalValue">([^<]*)<\/div>/.exec(html)
  assert.ok(value !== null, '应有合计主数字')
  assert.match(value[1], /≈/)
  // 说明行写明用的是哪条汇率，用户能对账。
  assert.match(html, /1 USD = 7\.2 CNY/)
})

test('DeepSeek 账号路由在浏览器半命中同一条内置条目', async () => {
  // 回归：`deepseek-account`（DSH 的「DeepSeek 账号」路由）与 `deepseek-official`
  // 是两条路由、一套价。内置表只有官方那一条，账号路由经 provider 别名命中它；
  // 浏览器半的 matchEntry 是 host 半的镜像实现，别名表漏同步会让胶囊把账号路由
  // 显示成未配置价格。
  const hostPricing = await import('../lib/pricing.js')
  const rows = [{
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    tariff: 'peak',
    input: 1_000_000,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
  }]
  const host = hostPricing.computeCost(rows, hostPricing.BUILTIN_PRICING, 'CNY')
  const browser = clientExports.computeView({ rows }, hostPricing.BUILTIN_PRICING, 'CNY')
  assert.equal(host.unpriced.length, 0, 'host 半不应判为未配置')
  assert.equal(browser.unpricedCount, 0, '浏览器半不应判为未配置')
  assert.equal(host.amount, 2, '百万未命中输入按 flash 高峰价 2 计')
  assert.equal(browser.amount, 2, '两侧金额必须一致')
  // 命中官方那条内置条目——别名只影响匹配，不改写条目自己的 provider。
  assert.equal(
    hostPricing.matchEntry(hostPricing.BUILTIN_PRICING, 'deepseek-account', 'deepseek-flash')?.id,
    'builtin-deepseek-official-flash-cny',
  )
  assert.equal(
    hostPricing.matchEntry(hostPricing.BUILTIN_PRICING, 'deepseek-account', 'deepseek-flash')?.provider,
    'deepseek-official',
  )

  // 胶囊上的计费模式走的是同一份镜像匹配。这里故意用官方侧的旧模型名
  // `deepseek-v4-flash`，顺带覆盖「账号路由 + 模型别名」这条回退路径。
  const { ctx, registrations } = fakeClientContext()
  clientExports.apply(ctx)
  const dock = registrations.find(row => row.options.name === 'conversation.composer.dock')
  const html = render(react.createElement(dock.component, {
    useProjection: fakeUseProjection({
      route: { provider: 'deepseek-account', model: 'deepseek-v4-flash' },
      rows,
    }),
    t,
    pricing: fakePricing({ entries: [SPLIT_BUILTIN] }),
  }))
  assert.match(html, /<span class="tf_mode">计费模式：峰谷<\/span>/, '账号路由应命中间隔峰谷的内置条目')
  assert.doesNotMatch(html, /未配置价格/)
  assert.match(html, /2[.,]00/)
})

test('两侧对未定价模型的判定一致', async () => {
  const hostPricing = await import('../lib/pricing.js')
  const rows = [{ provider: 'nobody', model: 'nothing', tariff: 'peak', input: 100, cacheRead: 0, cacheWrite: 0, output: 100 }]
  const host = hostPricing.computeCost(rows, hostPricing.BUILTIN_PRICING, 'CNY')
  const browser = clientExports.computeView({ rows }, hostPricing.BUILTIN_PRICING, 'CNY')
  assert.equal(host.amount, 0)
  assert.equal(browser.amount, 0)
  assert.equal(host.unpriced.length, 1)
  assert.equal(browser.unpricedCount, 1)
  assert.equal(browser.tokens, 200)
})

//#endregion

if (!hasRealReact) {
  console.warn('警告：未找到 profile 的 React，渲染用例已跳过')
}

// 等所有异步用例落定，再汇总——异步断言晚于同步部分完成，先于它们退出就会漏报。
test('auxViews：按搜索提供方各自的单价计价，未配置的只计次数', () => {
  const aux = {
    purposes: {
      'auto-review': {
        calls: 2,
        rows: [{ provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 }],
      },
    },
    searches: { total: 6, byProvider: { 'deepseek-search-api': 4, 'deepseek-official': 2 } },
  }
  const prices = { 'deepseek-search-api': { amount: 0.005, currency: 'CNY' } }
  const result = clientExports.auxViews(aux, [SPLIT_BUILTIN], 'CNY', {}, prices)
  assert.equal(result.purposes.length, 1)
  const item = result.purposes[0]
  assert.equal(item.purpose, 'auto-review')
  assert.equal(item.calls, 2)
  assert.equal(item.view.tokens, 1_000_000)
  // 辅助调用的原始行也要暴露出来，供合计并入
  assert.equal(result.rows.length, 1)
  // 1M input @ peak ¥2/M = ¥2.00（SPLIT_BUILTIN 的 peak.input = 2）
  assert.equal(item.view.amount, 2)
  // 4 次 deepseek-search-api × ¥0.005 = ¥0.02；2 次 deepseek-official 没有单价，只计次数
  assert.equal(result.searches.total, 6)
  assert.equal(result.searches.priced, 4)
  assert.equal(result.searches.unpriced, 2)
  assert.ok(Math.abs(result.searches.byCurrency.CNY - 0.02) < 1e-12)
  assert.equal(result.searches.summary.amount, 0.02)
  // 只用了其他提供方时：即使传了 DeepSeek 官方 Search API 的单价，也不套用
  const other = clientExports.auxViews(
    { purposes: {}, searches: { total: 2, byProvider: { 'deepseek-official': 2 } } },
    [SPLIT_BUILTIN], 'CNY', {}, prices,
  )
  assert.equal(other.searches.priced, 0)
  assert.equal(other.searches.unpriced, 2)
  assert.deepEqual(other.searches.byCurrency, {})
  // 空
  const empty = clientExports.auxViews(null, [SPLIT_BUILTIN], 'CNY', {}, {})
  assert.deepEqual(empty.purposes, [])
  assert.equal(empty.searches.total, 0)
  assert.equal(empty.searches.priced, 0)
})

test('明细面板展示「其他花费」分节：有价显示金额，无价只提示次数', () => {
  const view = clientExports.computeView({
    rows: [{ provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'peak', input: 1000, cacheRead: 0, cacheWrite: 0, output: 10 }],
  }, [SPLIT_BUILTIN], 'CNY', {})
  const emptyTotal = clientExports.computeView({ rows: [] }, [SPLIT_BUILTIN], 'CNY', {})
  const prices = { 'deepseek-search-api': { amount: 0.005, currency: 'CNY' } }
  const aux = clientExports.auxViews({
    purposes: {
      'auto-review': {
        calls: 2,
        rows: [{ provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 }],
      },
    },
    searches: { total: 4, byProvider: { 'deepseek-search-api': 4 } },
  }, [SPLIT_BUILTIN], 'CNY', {}, prices)
  const html = render(react.createElement(clientExports.FeeDetail, {
    view,
    subagents: { cards: [], rows: [], missing: 0, truncated: 0, total: emptyTotal, error: null },
    aux,
    exchangeRates: {},
    t,
    pricingError: null,
    onConfigure: () => {},
  }))
  assert.match(html, /data-aux="true"/)
  // 有辅助花费时总计标题写明已计入
  assert.match(html, /detail\.totalLabelWithAux/)
  assert.match(html, /detail\.auxTitle/)
  assert.match(html, /detail\.auxAutoReview/)
  assert.match(html, /detail\.auxSearch/)
  // 4 × ¥0.005 = ¥0.02 出现在搜索行里
  assert.match(html, /0\.02/)
  // 只有其他提供方（无单价）：提示未配置单价，不算成 DeepSeek 官方价
  const unpriced = clientExports.auxViews({
    purposes: {},
    searches: { total: 2, byProvider: { 'deepseek-official': 2 } },
  }, [SPLIT_BUILTIN], 'CNY', {}, prices)
  const html2 = render(react.createElement(clientExports.FeeDetail, {
    view,
    subagents: { cards: [], rows: [], missing: 0, truncated: 0, total: emptyTotal, error: null },
    aux: unpriced,
    exchangeRates: {},
    t,
    pricingError: null,
    onConfigure: () => {},
  }))
  assert.match(html2, /detail\.auxSearchNoPrice/)
})

test('buildSavePayload 规范化并保留 searchPrices；空表不写该键', () => {
  const payload = clientExports.buildSavePayload([draftEntry()], {}, t, {}, {
    'deepseek-search-api': { amount: '0.005', currency: 'cny' },
    'other-search': { amount: 0.01, currency: 'USD' },
  })
  assert.deepEqual(payload.searchPrices, {
    'deepseek-search-api': { amount: 0.005, currency: 'CNY' },
    'other-search': { amount: 0.01, currency: 'USD' },
  })
  assert.equal('searchPrices' in clientExports.buildSavePayload([draftEntry()], {}, t, {}, {}), false)
  assert.equal('searchPrices' in clientExports.buildSavePayload([draftEntry()], {}, t, {}), false)
})

test('addCurrencyCost：多币种搜索金额并进总计，不动 token 与分组', () => {
  const base = clientExports.computeView({
    rows: [{ provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'peak', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 }],
  }, [SPLIT_BUILTIN], 'CNY', {})
  assert.equal(base.amount, 2)
  const withCost = clientExports.addCurrencyCost(base, { CNY: 0.02 }, {})
  assert.equal(withCost.amount, 2.02)
  assert.equal(withCost.tokens, base.tokens, 'token 数不变')
  assert.equal(withCost.groups.length, base.groups.length)
  const cny = withCost.totals.find(item => item.currency === 'CNY')
  assert.ok(Math.abs(cny.amount - 2.02) < 1e-9)
  assert.equal(withCost.convertedAmount, 2.02)
  // 空 / 零：原样返回
  assert.equal(clientExports.addCurrencyCost(base, {}, {}), base)
  assert.equal(clientExports.addCurrencyCost(base, { CNY: 0 }, {}), base)
  // 外币搜索单价：并入 byCurrency，折算需要汇率；缺汇率时 convertedAmount 为 null
  const usd = clientExports.addCurrencyCost(base, { USD: 0.5 }, { USD: 7.2 })
  assert.equal(usd.mixedCurrency, true)
  assert.equal(usd.amount, 2)
  assert.ok(Math.abs(usd.convertedAmount - (2 + 0.5 * 7.2)) < 1e-9)
  const missing = clientExports.addCurrencyCost(base, { USD: 0.5 }, {})
  assert.equal(missing.convertedAmount, null)
  assert.deepEqual(missing.missingRates, ['USD'])
  // 本会话 + 辅助行一起重算：辅助行按同一本价目表计费
  const merged = clientExports.computeView({
    rows: [
      { provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'peak', input: 500_000, cacheRead: 0, cacheWrite: 0, output: 0 },
      { provider: 'deepseek-official', model: 'deepseek-flash', tariff: 'peak', input: 250_000, cacheRead: 0, cacheWrite: 0, output: 0 },
    ],
  }, [SPLIT_BUILTIN], 'CNY', {})
  assert.equal(merged.amount, 1.5)
})

await Promise.all(pending)

for (const failure of failures) {
  console.error(`✗ ${failure.label}`)
  console.error(`  ${failure.error.stack ?? failure.error.message}`)
}
console.log(`\n${passed} 个用例通过，${failures.length} 个失败${hasRealReact ? '' : '（React 缺失）'}`)
process.exit(failures.length === 0 ? 0 : 1)
