#!/usr/bin/env node
/**
 * 组件级用例：真正驱动 `PricingEditor` 的保存按钮，检查它发给
 * `POST /api/token-fee/pricing` 的请求体。
 *
 * 为什么单独一个套件：`test-client.mjs` 用 `react-dom/server` 渲染静态 HTML，只能断言
 * 「长什么样」，不能执行 `onClick`。而 v0.6.0 之后的两次汇率回归都出在**真实调用点**上
 * ——helper 返回了 `exchangeRates`，组件却把它解构成条目数组再取 `.exchangeRates`
 * （恒为 undefined），保存照旧清空用户文件；静态断言和「直接调用 api.save」的用例
 * 都咬不住。这里用最小 React 替身直接执行组件函数与事件处理器。
 *
 * 运行：node scripts/test-editor.mjs
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

let passed = 0
const failures = []

async function test(name, body) {
  try {
    await body()
    passed += 1
    console.log(`✓ ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`✗ ${name}`)
    console.log(`  ${error?.message ?? error}`)
  }
}

/** 控制 `window.confirm` 的返回值（默认确认）。 */
let confirmResult = true

/** 最小 DOM 替身：客户端半在模块顶层会碰 `document`/`window`。 */
function installBrowserGlobals() {
  globalThis.document = {
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
    head: { appendChild() {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    visibilityState: 'visible',
  }
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 900,
    addEventListener: () => {},
    removeEventListener: () => {},
    confirm: () => confirmResult,
  }
}

/**
 * 载入客户端半并返回 `{ exports, requests }`。
 *
 * 每次调用都带查询串重新 import：`lib/client.js` 在求值时会向
 * `window.__ModuleLoader__.load` 注册自己，复用同一实例会拿到上一次的模块缓存。
 * @param snapshotOverrides - 覆盖快照里的字段（例如 `file`）。
 */
async function loadHarness(snapshotOverrides = {}, options = {}) {
  installBrowserGlobals()
  let registered = null
  globalThis.window.__ModuleLoader__ = { load(spec) { registered = spec } }
  const clientUrl = pathToFileURL(join(ROOT, 'lib', 'client.js')).href
  await import(`${clientUrl}?v=${Date.now()}-${Math.random()}`)

  // hooks 替身：默认只给初值，setter 是空操作——保存按钮的处理器读的是本次渲染的闭包，
  // 因此足以覆盖「点了保存之后发什么请求」。
  // 传 { stateful: true } 时给出一套带状态的最小渲染驱动：setter 更新槽位并同步重算根
  // 组件，用来真正驱动输入框 / 添加 / 删除 / 恢复内置这些交互（子组件被 flattenText 或
  // walkElements 直接调用时仍走无状态分支，不占根组件的槽位）。
  const stateful = options.stateful === true
  let rootComponent = null
  let rootProps = null
  let hookSlots = []
  let hookIndex = 0
  let renderingRoot = false
  let currentTree = null
  const renderRoot = () => {
    if (rootComponent === null) return
    hookIndex = 0
    renderingRoot = true
    try {
      currentTree = rootComponent(rootProps)
    } finally {
      renderingRoot = false
    }
  }
  const initialOf = (initial) => (typeof initial === 'function' ? initial() : initial)
  const reactStub = {
    useState: (initial) => {
      if (!stateful || !renderingRoot) return [initialOf(initial), () => {}]
      const index = hookIndex++
      if (!(index in hookSlots)) hookSlots[index] = initialOf(initial)
      const set = (next) => {
        const value = typeof next === 'function' ? next(hookSlots[index]) : next
        if (Object.is(value, hookSlots[index])) return
        hookSlots[index] = value
        renderRoot()
      }
      return [hookSlots[index], set]
    },
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (factory) => factory(),
    useRef: (value) => ({ current: value }),
    useCallback: (fn) => fn,
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    Fragment: 'Fragment',
  }
  const jsxRuntime = {
    jsx: (type, props) => ({ type, props }),
    jsxs: (type, props) => ({ type, props }),
    Fragment: 'Fragment',
  }
  const primitives = {
    Button: (props) => ({ type: 'button', props }),
    Menu: (props) => ({ type: 'menu', props }),
    IconDatabaseOutlineRegular: () => null,
    IconChevronDownOutlineRegular: () => null,
  }
  const exports = registered.factory((id) => {
    if (id === 'react') return reactStub
    if (id === 'react/jsx-runtime') return jsxRuntime
    if (id === 'react-dom') return { createPortal: (node) => node }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`unexpected require: ${id}`)
  })

  const requests = []
  globalThis.fetch = async (path, init) => {
    requests.push({ path, init })
    const body = { ok: true, ...snapshot(requests) }
    return { ok: true, status: 200, json: async () => body }
  }

  /** 载入后保存会返回的快照。 */
  function snapshot() {
    const fileEntries = snapshotOverrides.fileEntries ?? [
      { id: 'mine', provider: 'p', model: 'm', currency: 'CNY', prices: { peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 2 } } },
    ]
    return {
      displayCurrency: 'CNY',
      exchangeRates: { USD: 7.2 },
      entries: fileEntries,
      builtin: [],
      schedules: snapshotOverrides.schedules ?? {},
      builtinSchedules: {},
      holidaySets: {},
      configExchangeRates: {},
      configEntryCount: 0,
      searchPrices: snapshotOverrides.searchPrices ?? { 'deepseek-search-api': { amount: 0.005, currency: 'CNY' } },
      builtinSearchPrices: { 'deepseek-search-api': { amount: 0.005, currency: 'CNY' } },
      routes: [],
      file: {
        path: '/tmp/token-fee.json',
        exists: true,
        entries: fileEntries,
        rawEntries: fileEntries,
        schedules: null,
        exchangeRates: { USD: 7.2 },
        searchPrices: snapshotOverrides.fileSearchPrices ?? {},
        error: snapshotOverrides.fileError ?? null,
        ...(snapshotOverrides.file ?? {}),
      },
    }
  }

  const api = exports.createPricingApi()
  await api.load(false)
  const t = makeTranslate()
  /** 以带状态驱动挂载 PricingEditor；交互后由 getTree() 取当前元素树。 */
  function mountEditor() {
    rootComponent = exports.PricingEditor
    rootProps = { pricing: api, t, onOverlayToggle: () => {} }
    hookSlots = []
    renderRoot()
    return currentTree
  }
  return { exports, requests, api, t, mountEditor, getTree: () => currentTree }
}

/**
 * 翻译替身：未知键回退为键名，但会把 `{name}` 占位符替换成实参——否则断言里
 * 看不到「带变量」的文案（例如供应商分组标题里的 provider 名）。
 */
function makeTranslate() {
  const translate = (key, params) => {
    let out = String(key)
    for (const [name, value] of Object.entries(params ?? {})) out = out.replaceAll(`{${name}}`, String(value))
    return out
  }
  return new Proxy(translate, { get: () => translate })
}

/** 把元素树里所有可见文本拼起来，供断言用（会展开函数组件）。 */
function flattenText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flattenText).join(' ')
  if (typeof node.type === 'function') {
    const props = node.props ?? {}
    return `${flattenText(props.children ?? null)} ${flattenText(node.type(props))}`
  }
  return flattenText(node.props?.children ?? null)
}

/** 深度遍历元素树，按可见文本找带 `onClick` 的节点。 */
function findClickable(node, label) {
  if (node === null || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findClickable(child, label)
      if (hit !== null) return hit
    }
    return null
  }
  const props = node.props ?? {}
  const children = props.children
  const labelled = children === label || (Array.isArray(children) && children.length === 1 && children[0] === label)
  if (labelled && typeof props.onClick === 'function') return node
  return findClickable(children ?? null, label)
}

/** 深度遍历元素树，展开函数组件并访问每个宿主元素节点（用于定位 input）。 */
function walkElements(node, visit) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (typeof node === 'string' || typeof node === 'number') return
  if (Array.isArray(node)) {
    for (const child of node) walkElements(child, visit)
    return
  }
  if (typeof node.type === 'function') {
    walkElements(node.props?.children ?? null, visit)
    walkElements(node.type(node.props ?? {}), visit)
    return
  }
  visit(node)
  walkElements(node.props?.children ?? null, visit)
}

/** 按渲染顺序收集元素树里的全部 <input>（含函数组件内部的）。 */
function findInputs(tree) {
  const inputs = []
  walkElements(tree, (node) => {
    if (node.type === 'input') inputs.push(node)
  })
  return inputs
}

await test('保存按钮发出的请求体带上文件层汇率（真实组件路径）', async () => {
  const { exports, requests, api, t } = await loadHarness()
  const element = exports.PricingEditor({ pricing: api, t, onOverlayToggle: () => {} })
  const save = findClickable(element, 'editor.save')
  assert.ok(save !== null, '组件树里应有保存按钮')
  save.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const posts = requests.filter((entry) => entry.init?.method === 'POST')
  assert.equal(posts.length, 1, `应发出一次 POST，实际 ${posts.length}`)
  const body = JSON.parse(posts[0].init.body)
  assert.deepEqual(body.exchangeRates, { USD: 7.2 }, `请求体必须带文件层汇率，实际键：${Object.keys(body).join(',')}`)
  assert.ok(Array.isArray(body.entries), 'entries 应是数组')
})

await test('文件无效时保存按钮不发请求', async () => {
  const { exports, requests, api, t } = await loadHarness({ fileError: '价目表文件无效：entries[0].id 不能为空' })
  const element = exports.PricingEditor({ pricing: api, t, onOverlayToggle: () => {} })
  const save = findClickable(element, 'editor.save')
  assert.ok(save !== null, '组件树里应有保存按钮')
  save.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(requests.filter((entry) => entry.init?.method === 'POST').length, 0, '文件无效时不应发保存请求')
})

await test('没有配汇率时请求体不写这个键（交给 host 保留原值）', async () => {
  const { exports, requests, api, t } = await loadHarness({ file: { exchangeRates: {} }, fileEntries: [
    { id: 'mine', provider: 'p', model: 'm', currency: 'CNY', prices: { peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 2 } } },
  ] })
  const element = exports.PricingEditor({ pricing: api, t, onOverlayToggle: () => {} })
  findClickable(element, 'editor.save').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const posts = requests.filter((entry) => entry.init?.method === 'POST')
  assert.equal(posts.length, 1)
  assert.equal('exchangeRates' in JSON.parse(posts[0].init.body), false)
})

await test('切标签 / 关面板后未保存的草稿仍在，并有提示', async () => {
  // 编辑器只在「价格设置」标签页挂载：切到明细或关面板就会卸载，组件内 state 随之
  // 消失，用户刚改的内容会无声丢失。草稿按 pricing 句柄暂存，重新挂载即恢复。
  const { exports, api, t } = await loadHarness()
  const draftEntry = {
    id: 'mine',
    // 卡片默认按供应商折叠，模型名不会直接出现在文本里；用供应商名做断言。
    provider: 'draft-provider',
    model: 'restored-model',
    currency: 'CNY',
    schedule: null,
    prices: { peak: { input: 2, cacheRead: 0, cacheWrite: 0, output: 4 } },
  }
  exports.rememberDraft(api, { entries: [draftEntry], schedules: {} })
  const restored = exports.PricingEditor({ pricing: api, t, onOverlayToggle: () => {} })
  const text = flattenText(restored)
  assert.ok(text.includes('draft-provider'), `恢复的草稿应出现在编辑器里，实际渲染：${text.slice(0, 240)}`)
  assert.ok(text.includes('editor.unsavedDraft'), '应提示有未保存的修改')
  // 清空暂存后重新挂载：回到文件层内容，不再提示。
  exports.rememberDraft(api, null)
  const clean = flattenText(exports.PricingEditor({ pricing: api, t, onOverlayToggle: () => {} }))
  assert.ok(!clean.includes('draft-provider'), '清空后不应再出现草稿内容')
  assert.ok(!clean.includes('editor.unsavedDraft'), '无草稿时不该提示未保存')
})

await test('Escape 在浮层展开时交给浮层，不关闭面板', async () => {
  // Menu 自己也监听 document 上的 Escape；两个监听都关会让一次按键收起两层。
  const { exports } = await loadHarness()
  assert.equal(exports.shouldDismissOnEscape(0), true)
  assert.equal(exports.shouldDismissOnEscape(undefined), true)
  assert.equal(exports.shouldDismissOnEscape(1), false, '浮层展开时不该关面板')
  assert.equal(exports.shouldDismissOnEscape(2), false)
})

await test('「恢复内置价目」先确认，取消则不发请求', async () => {
  // 破坏性操作：直接删掉用户手写的 token-fee.json，没有撤销。误点即丢数据。
  const { exports, requests, api, t } = await loadHarness()
  const element = exports.PricingEditor({ pricing: api, t, onOverlayToggle: () => {} })
  const resetButton = findClickable(element, 'editor.resetDefaults')
  assert.ok(resetButton !== null, '应有「恢复内置价目」按钮')
  confirmResult = false
  try {
    resetButton.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(requests.filter(entry => entry.init?.method === 'POST').length, 0, '取消确认后不应发出删除请求')
  } finally {
    confirmResult = true
  }
  resetButton.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(requests.filter(entry => entry.init?.method === 'POST').length, 1, '确认后应发出删除请求')
})

await test('引用配置层（cordis.yml）规则的条目能保存', async () => {
  // 管理员在 cordis.yml 里定义 schedules，用户文件引用它：host 校验通过，但旧实现
  // 编辑器的规则名只取「内置 + 文件草稿」，本地校验会判定「引用的规则已不存在」并
  // 阻止保存。现在合并层的规则名也纳入候选。
  const rule = { timezone: 'Asia/Shanghai', peakDays: [1, 2, 3, 4, 5], peakWindows: [['09:00', '12:00']] }
  const { exports, requests, api, t } = await loadHarness({
    schedules: { 'admin-rule': rule },
    fileEntries: [{
      id: 'mine',
      provider: 'p',
      model: 'm',
      currency: 'CNY',
      schedule: 'admin-rule',
      prices: {
        peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 2 },
        offPeak: { input: 0.5, cacheRead: 0, cacheWrite: 0, output: 1 },
      },
    }],
  })
  const element = exports.PricingEditor({ pricing: api, t, onOverlayToggle: () => {} })
  findClickable(element, 'editor.save').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const posts = requests.filter(entry => entry.init?.method === 'POST')
  assert.equal(posts.length, 1, '引用配置层规则的条目应能直接保存')
  assert.equal(JSON.parse(posts[0].init.body).entries[0].schedule, 'admin-rule')
})

await test('搜索单价配置区：内置官方价只对应 deepseek-search-api，保存时原样带回', async () => {
  const { exports, requests, api, t } = await loadHarness()
  const element = exports.PricingEditor({ pricing: api, t, onOverlayToggle: () => {} })
  const text = flattenText(element)
  assert.ok(text.includes('editor.searchPricesTitle'), '应有搜索单价配置区')
  assert.ok(text.includes('deepseek-search-api'), '应列出内置搜索提供方')
  assert.ok(text.includes('editor.searchPriceBuiltin'), '未覆盖时标为内置价')
  findClickable(element, 'editor.save').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const posts = requests.filter(entry => entry.init?.method === 'POST')
  assert.equal(posts.length, 1)
  const body = JSON.parse(posts[0].init.body)
  // 文件层原本没有 searchPrices：保存不应凭空写出内置价（内置价由 host 快照提供）
  assert.equal('searchPrices' in body, false, '文件层没配时请求体不该带 searchPrices')
})

await test('文件层覆盖搜索单价：标为已覆盖并随保存请求体带回', async () => {
  const { exports, requests, api, t } = await loadHarness({
    fileSearchPrices: { 'deepseek-search-api': { amount: 0.004, currency: 'CNY' } },
  })
  const element = exports.PricingEditor({ pricing: api, t, onOverlayToggle: () => {} })
  const text = flattenText(element)
  assert.ok(text.includes('editor.searchPriceOverridden'), '覆盖内置价时应标出')
  findClickable(element, 'editor.save').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const posts = requests.filter(entry => entry.init?.method === 'POST')
  assert.equal(posts.length, 1)
  const body = JSON.parse(posts[0].init.body)
  assert.deepEqual(body.searchPrices, { 'deepseek-search-api': { amount: 0.004, currency: 'CNY' } })
})

await test('搜索单价图形化：添加其他搜索提供方（不继承内置价）并随保存写入', async () => {
  const { exports, requests, t, mountEditor, getTree } = await loadHarness({}, { stateful: true })
  mountEditor()
  // 初始只有内置行（单价 + 币种）和添加行（提供方 id + 单价 + 币种），共 5 个输入框。
  assert.equal(findInputs(getTree()).length, 5, '内置价一行 + 添加一行的输入框数量')
  // 提供方 id 为空时点「添加」：本地拦下并提示，不新增行、不改变草稿。
  findClickable(getTree(), 'editor.searchPriceAdd').props.onClick()
  assert.ok(flattenText(getTree()).includes('editor.searchPriceNoProvider'), '空提供方应提示')
  assert.equal((flattenText(getTree()).match(/editor\.searchPriceBuiltin/g) ?? []).length, 1, '仍只有内置行')
  // 填 deepseek-official 的单价 0.02 CNY：
  const [providerInput, amountInput] = findInputs(getTree()).slice(2)
  providerInput.props.onChange({ target: { value: 'deepseek-official' } })
  findInputs(getTree())[3].props.onChange({ target: { value: '0.02' } })
  findClickable(getTree(), 'editor.searchPriceAdd').props.onClick()
  const text = flattenText(getTree())
  assert.ok(text.includes('deepseek-official'), '添加后应出现该提供方的行')
  // 新行不是内置价：整页「内置价」标记仍只有 deepseek-search-api 那一行。
  assert.equal((text.match(/editor\.searchPriceBuiltin/g) ?? []).length, 1, '其他提供方不继承内置价')
  // 新行可删除（内置且未覆盖的行没有删除按钮）。
  assert.ok(findClickable(getTree(), 'editor.searchPriceRemove') !== null, '新行应有删除按钮')
  findClickable(getTree(), 'editor.save').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const posts = requests.filter(entry => entry.init?.method === 'POST')
  assert.equal(posts.length, 1)
  const body = JSON.parse(posts[0].init.body)
  assert.deepEqual(body.searchPrices, { 'deepseek-official': { amount: 0.02, currency: 'CNY' } })
  assert.equal('deepseek-search-api' in body.searchPrices, false, '没改内置价时不应把它写进文件')
})

await test('搜索单价图形化：覆盖内置价并保存，只有被覆盖的提供方写进文件', async () => {
  const { exports, requests, t, mountEditor, getTree } = await loadHarness({}, { stateful: true })
  mountEditor()
  findInputs(getTree())[0].props.onChange({ target: { value: '0.004' } })
  let text = flattenText(getTree())
  assert.ok(text.includes('editor.searchPriceOverridden'), '改内置价后应标为已覆盖内置价')
  assert.ok(findClickable(getTree(), 'editor.searchPriceReset') !== null, '被覆盖的内置行应可恢复内置')
  findClickable(getTree(), 'editor.save').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const posts = requests.filter(entry => entry.init?.method === 'POST')
  assert.equal(posts.length, 1)
  const body = JSON.parse(posts[0].init.body)
  assert.deepEqual(body.searchPrices, { 'deepseek-search-api': { amount: 0.004, currency: 'CNY' } })
})

await test('搜索单价图形化：删除自定义提供方 / 恢复内置后全部清空时显式发空表', async () => {
  const { exports, requests, t, mountEditor, getTree } = await loadHarness({
    fileSearchPrices: {
      'deepseek-search-api': { amount: 0.004, currency: 'CNY' },
      'deepseek-official': { amount: 0.02, currency: 'CNY' },
    },
  }, { stateful: true })
  mountEditor()
  let text = flattenText(getTree())
  assert.ok(text.includes('editor.searchPriceOverridden'), '文件层覆盖内置价时应标为已覆盖')
  assert.ok(text.includes('deepseek-official'), '应列出文件层配置的其他提供方')
  // 恢复内置：从草稿里删掉覆盖项，自定义行仍在。
  findClickable(getTree(), 'editor.searchPriceReset').props.onClick()
  text = flattenText(getTree())
  assert.ok(!text.includes('editor.searchPriceOverridden'), '恢复内置后不再标为已覆盖')
  assert.ok(text.includes('deepseek-official'), '恢复内置不应影响其他提供方')
  // 删除自定义提供方：草稿清空，内置价行回到只读的内置标记。
  findClickable(getTree(), 'editor.searchPriceRemove').props.onClick()
  text = flattenText(getTree())
  assert.ok(!text.includes('deepseek-official'), '删除后不应再出现该提供方')
  assert.ok(text.includes('editor.searchPriceBuiltin'), '内置价仍只读展示')
  assert.equal(findClickable(getTree(), 'editor.searchPriceRemove'), null, '内置且未覆盖的行不应有删除按钮')
  // 保存：文件层原本有 searchPrices、草稿全空 → 必须显式传 {}，
  // 否则 host 的「缺省保留」兜底会把删除当作旧客户端而保留旧配置。
  findClickable(getTree(), 'editor.save').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const posts = requests.filter(entry => entry.init?.method === 'POST')
  assert.equal(posts.length, 1)
  const body = JSON.parse(posts[0].init.body)
  assert.deepEqual(body.searchPrices, {}, '清空时必须显式发送空表')
})

if (failures.length > 0) {
  console.log(`\n${passed} 个用例通过，${failures.length} 个失败（组件级）`)
  process.exit(1)
}
console.log(`\n${passed} 个用例通过，0 个失败（组件级）`)
