/**
 * dsh-session-delete 浏览器半侧离线冒烟测试。
 *
 * 用假的 `window.__ModuleLoader__` 与假的 `require` 加载 bundle，再用一个极小的
 * React 替身（支持 useState / useEffect 的重放）把组件真正跑起来，断言它注册到
 * 正确的 slot、用正确的 id、并且各分支渲染出预期的元素树。
 *
 * 运行：node --test "test/*.test.mjs"
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const BUNDLE_ID = 'dsh-session-delete'
const bundleUrl = new URL('../lib/client.js', import.meta.url)

/**
 * 极小的 React 替身：createElement 产出可断言的树；useState 维护按调用序号
 * 排列的状态格；useEffect 先收集、由测试显式 flush，这样可以「渲染 → 跑副作用
 * → 再渲染」地驱动异步探针。
 */
function makeReact() {
  let cursor = 0
  let cells = []
  let effects = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => {
      const index = cursor++
      if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial
      return [
        cells[index],
        (next) => {
          cells[index] = typeof next === 'function' ? next(cells[index]) : next
        },
      ]
    },
    useEffect: (fn) => {
      effects.push(fn)
    },
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    Fragment: Symbol('Fragment'),
  }
  return {
    react,
    /** 开始一次新的渲染：重置 hook 游标与待跑副作用。 */
    begin: () => {
      cursor = 0
      effects = []
    },
    /** 跑掉本次渲染登记的副作用。 */
    flush: () => {
      const pending = effects
      effects = []
      for (const effect of pending) effect()
    },
  }
}

/** 记录访问过哪些原始组件的替身：组件本身就是它的名字，便于断言元素树。 */
function makePrimitives(used) {
  return new Proxy(
    {},
    {
      get: (_target, key) => {
        if (typeof key !== 'string') return undefined
        used.add(key)
        return key
      },
    },
  )
}

/** 加载 bundle 并返回它的导出（apply / inject）与渲染驱动器。 */
async function loadBundle() {
  const source = await readFile(bundleUrl, 'utf8')
  const used = new Set()
  const { react, begin, flush } = makeReact()
  const primitives = makePrimitives(used)
  const storeStub = {
    createSnapshotStore: (initial) => {
      let value = initial
      const listeners = new Set()
      return {
        getSnapshot: () => value,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        set: (next) => {
          value = next
          for (const listener of listeners) listener()
        },
        update: (mutator) => {
          mutator(value)
        },
      }
    },
  }
  const modules = {
    react,
    'react/jsx-runtime': { jsx: react.createElement, jsxs: react.createElement },
    '@deepseek-ai/dsh-client-store': storeStub,
    '@deepseek-ai/dsh-client-ui-primitives': primitives,
  }
  const registrations = []
  const windowStub = { __ModuleLoader__: { load: (registration) => registrations.push(registration) } }
  const requireStub = (specifier) => {
    if (specifier in modules) return modules[specifier]
    throw new Error(`unexpected require("${specifier}")`)
  }
  // 最小的 document 替身：只够面板的样式注入用。
  const documentStub = {
    styleTags: [],
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '' }),
    head: {
      appendChild(node) {
        documentStub.styleTags.push(node)
      },
    },
  }
  // bundle 是 classic script 风格：靠 window 全局注册自己。
  new Function('window', 'document', source)(windowStub, documentStub)

  assert.equal(registrations.length, 1, 'bundle 必须只注册一次')
  assert.equal(registrations[0].id, BUNDLE_ID, 'bundle 注册 id 必须等于 Loader 行 id')
  return { exported: registrations[0].factory(requireStub), used, begin, flush, documentStub }
}

/** 假的客户端 Context：记录 slot 注册、字典注册与 slot 注入。 */
function makeCtx() {
  const slotRegistrations = []
  const dictionaries = []
  const injections = []
  return {
    ctx: {
      locale: {
        bind: () => (key, params) => (params === undefined ? key : `${key}(${Object.values(params).join('|')})`),
        register: (ns, dicts) => {
          dictionaries.push({ ns, dicts })
          return () => {}
        },
      },
      effect: (callback) => {
        callback()
        return () => {}
      },
      slots: {
        inject: (name, factory) => {
          injections.push(name)
          // 真实实现两种形态都收：生成器逐个 yield，普通函数直接把返回值当注册结果。
          const produced = factory()
          if (produced !== undefined && typeof produced.next === "function") {
            for (let step = produced.next(); !step.done; step = produced.next()) void step.value
          }
          return () => {}
        },
        register: (declaration, component) => {
          slotRegistrations.push({ declaration, component })
          return () => {}
        },
      },
      get: () => undefined,
    },
    slotRegistrations,
    dictionaries,
    injections,
  }
}

/** 取出某个已注册条目的声明、组件与注入 share。 */
function entryOf(slotRegistrations, id) {
  const entry = slotRegistrations.find((candidate) => candidate.declaration.id === id)
  assert.ok(entry, `没有注册 ${id}`)
  return { ...entry, share: entry.declaration.inject() }
}

/** 用插件注册的真实中文字典做插值，任何缺键都会以原始键的形式暴露。 */
function translator(dictionaries) {
  const dict = dictionaries[0].dicts.zh
  return (key, params) => {
    const text = dict[key] ?? key
    if (params === undefined) return text
    return text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
  }
}

/** 把元素树拍平成字符串，便于断言文案出现与否（函数替换成占位符）。 */
function flat(node) {
  return JSON.stringify(node, (key, value) => (typeof value === 'function' ? `[fn:${key}]` : value))
}

/**
 * 面板把确认框作为最后一个子元素返回，但它本身还是个组件元素；
 * 这里再渲染一层，拿到真正的 Modal 树。
 */
function renderConfirm(page) {
  const last = page.children[page.children.length - 1]
  assert.equal(typeof last?.type, 'function', '应当渲染出确认框组件')
  return last.type(last.props)
}

/** 找一个文本匹配的 Button 元素。 */
function findButton(node, label) {
  return findElement(node, (candidate) => candidate.type === 'Button' && flat(candidate.children) === JSON.stringify([label]))
}

/** 深度优先找一个满足条件的元素节点；Modal 的操作行在 props.footer 里，一并走。 */
function findElement(node, predicate) {
  if (node === null || typeof node !== 'object') return undefined
  if (!Array.isArray(node) && typeof node.type === 'string' && predicate(node)) return node
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate)
      if (found !== undefined) return found
    }
    return undefined
  }
  const children = [...(Array.isArray(node.children) ? node.children : []), ...(Array.isArray(node.props?.footer) ? node.props.footer : [])]
  for (const child of children) {
    const found = findElement(child, predicate)
    if (found !== undefined) return found
  }
  return undefined
}

const tick = () => new Promise((done) => setTimeout(done, 0))

test('bundle 以 __ModuleLoader__.load 注册，id 与包名一致', async () => {
  const { exported } = await loadBundle()
  assert.equal(typeof exported.apply, 'function')
  assert.deepEqual(exported.inject, ['slots', 'locale', 'sessions'])
})

test('apply 注册中英文字典、菜单项、确认框与通知', async () => {
  const { exported, used } = await loadBundle()
  const { ctx, slotRegistrations, dictionaries, injections } = makeCtx()
  exported.apply(ctx)

  assert.deepEqual(injections, [
    'sidebar.workspaces.session.menu.item',
    'sidebar.panellist',
    'main',
    // 批量面板是第二组「侧栏图标 + main 页面」，两处各自独立注入。
    'sidebar.panellist',
    'main',
    'shell.overlay',
  ])
  assert.equal(dictionaries.length, 1)
  assert.equal(dictionaries[0].ns, 'session-delete')
  assert.equal(typeof dictionaries[0].dicts.zh['menu.deleteSession'], 'string')
  assert.equal(typeof dictionaries[0].dicts.en['menu.deleteSession'], 'string')
  // 两个语言包的键集合必须一致，否则切语言会出现空文案。
  assert.deepEqual(Object.keys(dictionaries[0].dicts.zh).sort(), Object.keys(dictionaries[0].dicts.en).sort())

  // list slot 用 id，keyed slot 用 key：合成一张「槽位键 → 声明」的表。
  const registered = slotRegistrations.map((entry) => [entry.declaration.id ?? entry.declaration.key, entry])
  // 侧边栏图标（id）与主面板（key）共用 `session-trash`，所以这个键出现两次。
  assert.deepEqual(
    registered.map(([key]) => key).sort(),
    [
      'session-batch',
      'session-batch',
      'session-delete',
      'session-delete.confirm',
      'session-delete.toast',
      'session-trash',
      'session-trash',
    ],
  )
  const icon = slotRegistrations.find((entry) => entry.declaration.name === 'sidebar.panellist')
  assert.ok(icon, '侧边栏面板列表里要有回收站图标')
  assert.equal(icon.declaration.id, 'session-trash')
  assert.equal(typeof icon.declaration.label, 'function', '面板标题要走 locale')
  const panel = slotRegistrations.find((entry) => entry.declaration.name === 'main')
  assert.ok(panel, '回收站页面必须注册到 main keyed slot 上')
  assert.equal(panel.declaration.key, icon.declaration.id, '面板图标与页面必须共用同一个 id')
  const menu = entryOf(slotRegistrations, 'session-delete')
  assert.equal(menu.declaration.name, 'sidebar.workspaces.session.menu.item')
  assert.equal(menu.declaration.order > 400, true, '必须排在 archive(400) 之后')
  assert.equal(entryOf(slotRegistrations, 'session-delete.confirm').declaration.name, 'shell.overlay')
  assert.equal(entryOf(slotRegistrations, 'session-delete.toast').declaration.name, 'shell.overlay')

  // 组件引用到的原始组件必须都是真实存在的导出名。
  const allowed = [
    'MenuItemButton',
    'IconTrashOutlineRegular',
    'Modal',
    'Button',
    'Checkbox',
    'Toast',
    'Input',
    'IconFlatListOutlineRegular',
  ]
  for (const name of used) assert.equal(allowed.includes(name), true, `用到了未预期的原始组件 ${name}`)
})

test('菜单项渲染成一行 danger 菜单按钮，选中时先关菜单再发起请求', async () => {
  const { exported } = await loadBundle()
  const { ctx, slotRegistrations } = makeCtx()
  exported.apply(ctx)
  const menu = entryOf(slotRegistrations, 'session-delete')

  let closed = 0
  const asked = []
  const tree = menu.component({
    ...menu.share,
    sessionId: 'abc',
    displayTitle: '演示',
    useMenuOpenState: () => [false, () => (closed += 1)],
    requestDelete: (sessionId, displayTitle) => asked.push([sessionId, displayTitle]),
    t: (key) => key,
  })
  assert.equal(tree.type, 'MenuItemButton')
  assert.equal(tree.props.danger, true)
  assert.equal(tree.props.separatorBefore, true)
  assert.deepEqual(tree.children, ['menu.deleteSession'])
  tree.props.onSelect()
  assert.equal(closed, 1, '选中后必须先把菜单关掉')
  assert.deepEqual(asked, [['abc', '演示']])
})

test('待处理请求为空时不渲染确认框', async () => {
  const { exported } = await loadBundle()
  const { ctx, slotRegistrations } = makeCtx()
  exported.apply(ctx)
  const dialog = entryOf(slotRegistrations, 'session-delete.confirm')
  const tree = dialog.component({
    ...dialog.share,
    useDeleteRequest: (selector) => selector(dialog.share.hooks.deleteRequest.getSnapshot()),
    settleDelete: () => {},
    probeSession: async () => ({}),
    deleteSession: async () => ({}),
    t: (key) => key,
  })
  assert.equal(tree, null)
})

test('确认框先读探针、渲染活动清单，确认后按所选模式删除', async () => {
  const { exported, begin, flush } = await loadBundle()
  const { ctx, slotRegistrations, dictionaries } = makeCtx()
  exported.apply(ctx)
  const dialog = entryOf(slotRegistrations, 'session-delete.confirm')
  dialog.share.hooks.deleteRequest.set({ sessionId: 'abc', displayTitle: '演示' })

  const probed = []
  const deleted = []
  let settled = 0
  const probeSession = async (sessionId) => {
    probed.push(sessionId)
    return {
      exists: true,
      dir: '/Users/x/.dsh/sessions/--p--/session-abc',
      sizeBytes: 4096,
      live: true,
      canRelease: true,
      activity: [{ kind: 'turn' }, { kind: 'job', items: [{ id: 'j1', label: '跑测试' }] }],
    }
  }
  const deleteSession = async (request, options) => {
    deleted.push({ sessionId: request.sessionId, ...options })
    return { mode: options.mode, trashDir: '/Users/x/.dsh/session-trash/1-abc' }
  }
  const t = translator(dictionaries)
  const props = {
    ...dialog.share,
    useDeleteRequest: (selector) => selector(dialog.share.hooks.deleteRequest.getSnapshot()),
    settleDelete: () => (settled += 1),
    probeSession,
    deleteSession,
    t,
  }

  // 第一次渲染：探针还在路上，只有加载态。
  begin()
  const shell = dialog.component(props)
  assert.equal(typeof shell.type, 'function', '外壳应把请求交给表单组件')
  const form = shell.type(shell.props)
  assert.equal(form.type, 'Modal')
  assert.deepEqual(form.props.footer.length, 2)
  assert.deepEqual(form.props.footer[1].children, ['删除'])
  assert.equal(flat(form.children).includes('（正在读取…）'), true, '探针未回时应显示读取中')

  // 跑副作用（发起探针）并等它落地，再用同一份 hook 状态重放渲染。
  begin()
  shell.type(shell.props)
  flush()
  await tick()
  begin()
  const loaded = shell.type(shell.props)
  assert.deepEqual(probed, ['abc'])
  const text = flat(loaded.children)
  assert.equal(text.includes('这个会话还有正在运行的工作'), true, '应列出活动家族')
  assert.equal(text.includes('后台任务'), true)
  assert.equal(text.includes('跑测试'), true, '活动条目应带上名字')
  assert.equal(text.includes('先停止这些工作'), true)
  assert.equal(text.includes('占用磁盘'), true)
  assert.equal(text.includes('4.0 KB'), true, '应把字节数格式化')
  assert.equal(text.includes('彻底删除（不可恢复）'), true)

  // 勾选「彻底删除」，再确认。
  begin()
  const withCheckbox = shell.type(shell.props)
  const purgeCheckbox = findElement(
    withCheckbox,
    (node) => node.type === 'Checkbox' && flat(node).includes('彻底删除（不可恢复）'),
  )
  assert.ok(purgeCheckbox, '应能勾选彻底删除')
  purgeCheckbox.props.onChange(true)
  begin()
  const purgeMode = shell.type(shell.props)
  assert.deepEqual(purgeMode.props.footer[1].children, ['彻底删除'])
  await purgeMode.props.footer[1].props.onClick()
  assert.deepEqual(deleted, [{ sessionId: 'abc', mode: 'purge', stopActivity: true, canRelease: true }])
  assert.equal(settled, 1, '成功后必须收掉确认框')
})

test('删除失败时把错误留在对话框里，不关闭', async () => {
  const { exported, begin, flush } = await loadBundle()
  const { ctx, slotRegistrations, dictionaries } = makeCtx()
  exported.apply(ctx)
  const dialog = entryOf(slotRegistrations, 'session-delete.confirm')
  dialog.share.hooks.deleteRequest.set({ sessionId: 'abc', displayTitle: '演示' })

  let settled = 0
  const props = {
    ...dialog.share,
    useDeleteRequest: (selector) => selector(dialog.share.hooks.deleteRequest.getSnapshot()),
    settleDelete: () => (settled += 1),
    probeSession: async () => ({ exists: false, sizeBytes: 0, live: false, canRelease: false }),
    deleteSession: async () => {
      const error = new Error('busy')
      error.code = 'session-delete/live'
      throw error
    },
    t: translator(dictionaries),
  }
  begin()
  const shell = dialog.component(props)
  shell.type(shell.props)
  flush()
  await tick()
  begin()
  const rendered = shell.type(shell.props)
  assert.equal(flat(rendered.children).includes('还没有落盘文件'), true, '没有落盘文件时应说明只清记账')
  await rendered.props.footer[1].props.onClick()
  begin()
  const failed = shell.type(shell.props)
  assert.equal(flat(failed.children).includes('没能把这个会话从内存里放掉'), true, '失败原因应显示在框里')
  assert.equal(settled, 0, '失败时不能关闭确认框')
})

test('通知组件按序号渲染 Toast，结束时按同一序号清空', async () => {
  const { exported } = await loadBundle()
  const { ctx, slotRegistrations } = makeCtx()
  exported.apply(ctx)
  const toast = entryOf(slotRegistrations, 'session-delete.toast')
  assert.equal(
    toast.component({
      ...toast.share,
      useDeleteToast: (selector) => selector(null),
      dismissDeleteToast: () => {},
    }),
    null,
  )
  toast.share.hooks.deleteToast.set({ seq: 7, text: '已把「演示」移入回收站', tone: 'success' })
  const dismissed = []
  const tree = toast.component({
    ...toast.share,
    useDeleteToast: (selector) => selector(toast.share.hooks.deleteToast.getSnapshot()),
    dismissDeleteToast: (seq) => dismissed.push(seq),
  })
  assert.equal(tree.type, 'Toast')
  assert.equal(tree.props.text, '已把「演示」移入回收站')
  assert.equal(tree.props.tone, 'success')
  tree.props.onDone()
  assert.deepEqual(dismissed, [7])
})

test('回收站面板：加载条目、恢复、彻底删除、清空', async () => {
  const { exported, begin, flush, documentStub } = await loadBundle()
  const { ctx, slotRegistrations, dictionaries } = makeCtx()
  exported.apply(ctx)
  const panel = slotRegistrations.find((entry) => entry.declaration.name === 'main')
  const share = panel.declaration.inject()
  const t = translator(dictionaries)

  const calls = []
  const notices = []
  let entries = [
    { trashDir: '/trash/1', sessionId: 'a', displayTitle: '会话 A', sizeBytes: 2048, deletedAt: '2026-10-08T03:00:00.000Z', originalDir: '/sessions/--p--/a' },
    { trashDir: '/trash/2', sessionId: 'b', displayTitle: '会话 B', sizeBytes: 1024, deletedAt: '2026-10-08T04:00:00.000Z', originalDir: '/sessions/--p--/b' },
  ]
  const api = {
    list: async () => {
      calls.push('list')
      return { trashRoot: '/trash', entries }
    },
    restore: async (entry) => {
      calls.push(['restore', entry])
      entries = entries.filter((candidate) => candidate.trashDir !== entry)
    },
    purge: async (entry) => {
      calls.push(['purge', entry])
      entries = entries.filter((candidate) => candidate.trashDir !== entry)
    },
    empty: async () => {
      calls.push('empty')
      const removed = entries.length
      entries = []
      return { removed, freedBytes: 3072 }
    },
  }
  const props = { ...share, api, notifyTrash: (text, tone) => notices.push([text, tone]), t }

  // 第一次渲染：还在读。
  begin()
  const loading = panel.component(props)
  assert.equal(flat(loading).includes('正在读取…'), true)
  flush()
  await tick()

  // 读完后：两行 + 计数 + 样式注入一次。
  begin()
  const loaded = panel.component(props)
  assert.equal(documentStub.styleTags.length, 1, '样式只注入一次')
  const text = flat(loaded)
  assert.equal(text.includes('会话 A'), true)
  assert.equal(text.includes('会话 B'), true)
  assert.equal(text.includes('2 项'), true)
  assert.equal(text.includes('2.0 KB'), true, '大小要格式化')

  // 恢复第二行。
  begin()
  const beforeRestore = panel.component(props)
  await findButton(beforeRestore, '恢复').props.onClick()
  await tick()
  assert.deepEqual(calls.filter((call) => Array.isArray(call)), [['restore', '/trash/1']])
  assert.deepEqual(notices.at(-1), ['已恢复「会话 A」', 'success'])

  // 彻底删除剩下一行：先弹确认框，确认后才真的删。
  begin()
  const beforePurge = panel.component(props)
  assert.equal(flat(beforePurge).includes('会话 A'), false, '恢复后这一行应当已经不在列表里')
  findButton(beforePurge, '彻底删除').props.onClick()
  begin()
  const confirming = panel.component(props)
  const purgeDialog = renderConfirm(confirming)
  assert.equal(flat(purgeDialog).includes('彻底删除这一项？'), true)
  assert.equal(flat(purgeDialog).includes('会话 B'), true, '确认框要点名是哪一项')
  assert.equal(calls.some((call) => Array.isArray(call) && call[0] === 'purge'), false, '确认前不能动手')
  await findButton(purgeDialog, '确定').props.onClick()
  await tick()
  assert.deepEqual(calls.filter((call) => Array.isArray(call) && call[0] === 'purge'), [['purge', '/trash/2']])
  assert.deepEqual(notices.at(-1), ['已彻底删除「会话 B」', 'success'])

  // 清空回收站。
  entries = [{ trashDir: '/trash/3', sessionId: 'c', displayTitle: '会话 C', sizeBytes: 1, deletedAt: '2026-10-08T05:00:00.000Z' }]
  begin()
  panel.component(props)
  flush()
  await tick()
  begin()
  const withOne = panel.component(props)
  findButton(withOne, '清空回收站').props.onClick()
  begin()
  const emptyDialog = renderConfirm(panel.component(props))
  assert.equal(flat(emptyDialog).includes('清空回收站？'), true)
  assert.equal(flat(emptyDialog).includes('1 项会被永久删除'), true)
  await findButton(emptyDialog, '确定').props.onClick()
  await tick()
  assert.equal(calls.includes('empty'), true)
  assert.deepEqual(notices.at(-1), ['回收站已清空（1 项）', 'success'])
})

test('回收站面板：空态、读取失败与条目已消失的处理', async () => {
  const { exported, begin, flush } = await loadBundle()
  const { ctx, slotRegistrations, dictionaries } = makeCtx()
  exported.apply(ctx)
  const panel = slotRegistrations.find((entry) => entry.declaration.name === 'main')
  const share = panel.declaration.inject()
  const t = translator(dictionaries)

  let failFirst = true
  const api = {
    list: async () => {
      if (failFirst) {
        failFirst = false
        throw new Error('回环断了')
      }
      return { entries: [] }
    },
    restore: async () => {
      const error = new Error('missing')
      error.code = 'session-delete/trash-missing'
      throw error
    },
    purge: async () => ({}),
    empty: async () => ({ removed: 0 }),
  }
  const props = { ...share, api, notifyTrash: () => {}, t }

  begin()
  panel.component(props)
  flush()
  await tick()
  begin()
  const failed = panel.component(props)
  assert.equal(flat(failed).includes('读取回收站失败'), true)

  // 点刷新 → 这次成功，且空态文案出现。
  await findButton(failed, '刷新').props.onClick()
  await tick()
  begin()
  const empty = panel.component(props)
  assert.equal(flat(empty).includes('回收站是空的。'), true)
})

test('删除成功后刷新会话目录，并给出回收站收据', async () => {
  const { exported } = await loadBundle()
  const { ctx, slotRegistrations } = makeCtx()
  const requested = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    requested.push({ url, body: JSON.parse(init.body) })
    return { status: 200, json: async () => ({ ok: true, value: { mode: 'trash', trashDir: '/tmp/trash/1' } }) }
  }
  try {
    let refreshed = 0
    const sessions = { list: { getSnapshot: () => ({ byId: {} }) }, refresh: async () => (refreshed += 1) }
    ctx.get = (key) => (key === 'sessions' ? sessions : undefined)
    exported.apply(ctx)
    const dialog = entryOf(slotRegistrations, 'session-delete.confirm')
    const result = await dialog.share.deleteSession(
      { sessionId: 'abc', displayTitle: '演示' },
      { mode: 'trash', stopActivity: false },
    )
    assert.deepEqual(requested, [
      {
        url: '/session-delete/delete',
        body: { sessionId: 'abc', mode: 'trash', stopActivity: false, displayTitle: '演示' },
      },
    ])
    assert.equal(refreshed, 1, '删除后必须刷新会话目录')
    assert.equal(result.trashDir, '/tmp/trash/1')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Host 半侧没起来时给出可读的错误码', async () => {
  const { exported } = await loadBundle()
  const { ctx, slotRegistrations } = makeCtx()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch')
  }
  try {
    exported.apply(ctx)
    const dialog = entryOf(slotRegistrations, 'session-delete.confirm')
    await assert.rejects(
      () => dialog.share.deleteSession({ sessionId: 'abc' }, { mode: 'trash' }),
      (error) => error.code === 'session-delete/unreachable',
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

/** 批量面板的取用方式：main keyed slot 里 key 为 session-batch 的那一条。 */
function batchEntry(slotRegistrations) {
  const entry = slotRegistrations.find(
    (candidate) => candidate.declaration.name === 'main' && candidate.declaration.key === 'session-batch',
  )
  assert.ok(entry, '批量面板必须注册到 main keyed slot 的 session-batch 键上')
  return entry
}

/** 造一份会话快照：`rows` 是 [{id, displayTitle, running?, parentId?, origin?}]。 */
function sessionSnapshot(rows) {
  const byId = {}
  for (const row of rows) byId[row.id] = row
  return { ids: rows.map((row) => row.id), byId, phase: 'ready' }
}

test('批量面板注册成第二个侧栏图标 + 同名 main 页面', async () => {
  const { exported } = await loadBundle()
  const { ctx, slotRegistrations, dictionaries } = makeCtx()
  exported.apply(ctx)
  const entry = batchEntry(slotRegistrations)
  assert.equal(entry.declaration.locale, 'session-delete')
  const share = entry.declaration.inject()
  assert.equal(typeof share.batchApi.archive, 'function')
  assert.equal(typeof share.batchApi.unarchive, 'function')
  assert.equal(typeof share.batchApi.remove, 'function')
  // 中英两套批量文案必须对称，否则切语言会出现原始键。
  const dict = dictionaries[0].dicts
  const zhBatch = Object.keys(dict.zh).filter((key) => key.startsWith('batch.'))
  const enBatch = Object.keys(dict.en).filter((key) => key.startsWith('batch.'))
  assert.deepEqual(zhBatch.sort(), enBatch.sort())
  assert.equal(zhBatch.length > 0, true)
})

test('批量面板列出会话并按归档状态打标，搜索按标题过滤', async () => {
  const { exported, begin } = await loadBundle()
  const { ctx, slotRegistrations, dictionaries } = makeCtx()
  exported.apply(ctx)
  const entry = batchEntry(slotRegistrations)
  const t = translator(dictionaries)
  const sessions = sessionSnapshot([
    { id: 'a', displayTitle: '修登录' },
    { id: 'b', displayTitle: '写文档', running: true },
    { id: 'c', displayTitle: '子任务', parentId: 'a' },
  ])
  const props = {
    ...entry.declaration.inject(),
    useSessions: (selector) => selector(sessions),
    useWorkspaces: (selector) => selector({ archivedSessionIds: ['b'], pinnedSessionIds: [] }),
    t,
  }

  begin()
  const tree = entry.component(props)
  const text = flat(tree)
  assert.equal(text.includes('修登录'), true)
  assert.equal(text.includes('写文档'), true)
  assert.equal(text.includes('子任务'), true)
  assert.equal(text.includes('已归档'), true, '归档的会话要有标记')
  assert.equal(text.includes('运行中'), true, '正在跑的会话要有标记')
  assert.equal(text.includes('子会话'), true, '子会话要有标记')
  assert.equal(text.includes('共 3 个会话'), true)

  // 搜索：只剩匹配的行。
  begin()
  const searched = entry.component({ ...props })
  const searchInput = findElement(searched, (node) => node.type === 'Input')
  assert.ok(searchInput, '批量面板要有搜索框')
  searchInput.props.onChange({ target: { value: '文档' } })
  begin()
  const filtered = entry.component(props)
  const filteredText = flat(filtered)
  assert.equal(filteredText.includes('写文档'), true)
  assert.equal(filteredText.includes('修登录'), false, '不匹配的行要被过滤掉')
  assert.equal(filteredText.includes('共 1 个会话'), true)
})

test('批量面板：没勾选就操作会提示，勾选后按批量路由发请求', async () => {
  const { exported, begin, flush } = await loadBundle()
  const { ctx, slotRegistrations, dictionaries } = makeCtx()
  const requested = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    requested.push({ url, body: JSON.parse(init.body) })
    return { status: 200, json: async () => ({ ok: true, value: { total: 2, succeeded: 2, failed: 0, results: [] } }) }
  }
  try {
    exported.apply(ctx)
    const entry = batchEntry(slotRegistrations)
    const t = translator(dictionaries)
    let refreshed = 0
    const props = {
      ...entry.declaration.inject(),
      useSessions: (selector) => selector(sessionSnapshot([{ id: 'a', displayTitle: '甲' }, { id: 'b', displayTitle: '乙' }])),
      useWorkspaces: (selector) => selector({ archivedSessionIds: [], pinnedSessionIds: [] }),
      t,
    }
    props.batchApi = {
      ...props.batchApi,
      refresh: () => {
        refreshed += 1
      },
    }

    begin()
    const empty = entry.component(props)
    await findButton(empty, '归档所选').props.onClick()
    begin()
    const warned = entry.component(props)
    assert.equal(flat(warned).includes('先勾选至少一个会话'), true, '空选时要提示')
    assert.deepEqual(requested, [], '空选时不该发请求')

    // 勾上第一行（点整行即可）。
    begin()
    const listed = entry.component(props)
    const firstRow = findElement(listed, (node) => node.props?.['data-selected'] === 'false')
    assert.ok(firstRow)
    firstRow.props.onClick()
    begin()
    const selected = entry.component(props)
    assert.equal(flat(selected).includes('已选 1 项'), true)
    await findButton(selected, '归档所选').props.onClick()
    await tick()
    assert.deepEqual(requested, [
      { url: '/session-delete/batch-archive', body: { sessionIds: ['a'], stopActivity: false } },
    ])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('批量面板：删除要先确认，勾选「直接销毁」才走 purge', async () => {
  const { exported, begin } = await loadBundle()
  const { ctx, slotRegistrations, dictionaries } = makeCtx()
  const originalFetch = globalThis.fetch
  const requested = []
  globalThis.fetch = async (url, init) => {
    requested.push({ url, body: JSON.parse(init.body) })
    return { status: 200, json: async () => ({ ok: true, value: { total: 1, succeeded: 1, failed: 0, results: [] } }) }
  }
  try {
    exported.apply(ctx)
    const entry = batchEntry(slotRegistrations)
    const t = translator(dictionaries)
    const props = {
      ...entry.declaration.inject(),
      useSessions: (selector) => selector(sessionSnapshot([{ id: 'a', displayTitle: '甲' }])),
      useWorkspaces: (selector) => selector({ archivedSessionIds: [], pinnedSessionIds: [] }),
      t,
    }

    begin()
    const listed = entry.component(props)
    findElement(listed, (node) => node.props?.['data-selected'] === 'false').props.onClick()
    begin()
    const selected = entry.component(props)
    // 删除按钮先弹确认框，不能直接发请求。
    await findButton(selected, '删除所选').props.onClick()
    assert.deepEqual(requested, [], '确认前不能动手')
    begin()
    const confirming = entry.component(props)
    const dialog = renderConfirm(confirming)
    assert.equal(flat(dialog).includes('删除所选的 1 个会话'), true)
    assert.equal(flat(dialog).includes('移入回收站'), true)

    await findButton(dialog, '删除').props.onClick()
    await tick()
    assert.deepEqual(requested, [
      { url: '/session-delete/batch-delete', body: { sessionIds: ['a'], mode: 'trash', stopActivity: false } },
    ])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('批量面板：部分失败时列出失败原因，成功项仍算数', async () => {
  const { exported, begin } = await loadBundle()
  const { ctx, slotRegistrations, dictionaries } = makeCtx()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    status: 200,
    json: async () => ({
      ok: true,
      value: {
        total: 2,
        succeeded: 1,
        failed: 1,
        results: [
          { sessionId: 'a', ok: true },
          { sessionId: 'b', ok: false, code: 'session-delete/active', message: '还在跑' },
        ],
      },
    }),
  })
  try {
    exported.apply(ctx)
    const entry = batchEntry(slotRegistrations)
    const t = translator(dictionaries)
    const props = {
      ...entry.declaration.inject(),
      useSessions: (selector) => selector(sessionSnapshot([{ id: 'a', displayTitle: '甲' }, { id: 'b', displayTitle: '乙' }])),
      useWorkspaces: (selector) => selector({ archivedSessionIds: [], pinnedSessionIds: [] }),
      t,
    }

    begin()
    const selectAll = entry.component(props)
    // 用「全选」把两行都选上。
    await findButton(selectAll, '全选').props.onClick()
    begin()
    const selected = entry.component(props)
    await findButton(selected, '归档所选').props.onClick()
    await tick()
    begin()
    const done = entry.component(props)
    const text = flat(done)
    assert.equal(text.includes('1 项成功'), true)
    assert.equal(text.includes('1 项失败'), true)
    assert.equal(text.includes('失败原因'), true)
    assert.equal(text.includes('乙'), true, '失败项要点名')
    assert.equal(text.includes('这个会话还有正在运行的工作'), true, '要把错误码翻成人话')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('批量面板：宿主抛的 WorkspaceArchiveError 也能翻成人话', async () => {
  const { exported, begin } = await loadBundle()
  const { ctx, slotRegistrations, dictionaries } = makeCtx()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    const error = new Error('workspace/session-active')
    error.name = 'WorkspaceArchiveError'
    throw error
  }
  try {
    exported.apply(ctx)
    const entry = batchEntry(slotRegistrations)
    const t = translator(dictionaries)
    const props = {
      ...entry.declaration.inject(),
      useSessions: (selector) => selector(sessionSnapshot([{ id: 'a', displayTitle: '甲' }])),
      useWorkspaces: (selector) => selector({ archivedSessionIds: [], pinnedSessionIds: [] }),
      t,
    }
    begin()
    const listed = entry.component(props)
    await findButton(listed, '全选').props.onClick()
    begin()
    const selected = entry.component(props)
    await findButton(selected, '归档所选').props.onClick()
    await tick()
    begin()
    const failed = entry.component(props)
    assert.equal(flat(failed).includes('这个会话还有正在运行的工作'), true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('批量面板：超时与断连都归成 unreachable', async () => {
  const { exported } = await loadBundle()
  const { ctx, slotRegistrations } = makeCtx()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch')
  }
  try {
    exported.apply(ctx)
    const entry = batchEntry(slotRegistrations)
    await assert.rejects(
      () => entry.declaration.inject().batchApi.archive(['a', 'b'], { stopActivity: true }),
      (error) => error.code === 'session-delete/unreachable',
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('批量面板：会话目录还没就绪时渲染成加载态而不是崩溃', async () => {
  const { exported, begin } = await loadBundle()
  const { ctx, slotRegistrations, dictionaries } = makeCtx()
  exported.apply(ctx)
  const entry = batchEntry(slotRegistrations)
  const t = translator(dictionaries)
  // 根槽位的 hook 缺席（未安装会话目录 / 归档控制器）时传下来的是 undefined。
  begin()
  const tree = entry.component({ ...entry.declaration.inject(), useSessions: undefined, useWorkspaces: undefined, t })
  const text = flat(tree)
  assert.equal(text.includes('正在读取会话列表'), true, '没有快照时说的是「还在读」')
  assert.equal(text.includes('还没有任何会话'), false, '不能把加载中误报成「一条都没有」')
})

test('批量面板：空态区分「搜索没命中」与「确实没有会话」', async () => {
  const { exported, begin } = await loadBundle()
  const { ctx, slotRegistrations, dictionaries } = makeCtx()
  exported.apply(ctx)
  const entry = batchEntry(slotRegistrations)
  const t = translator(dictionaries)
  const props = {
    ...entry.declaration.inject(),
    useSessions: (selector) => selector(sessionSnapshot([{ id: 'a', displayTitle: '修登录' }])),
    useWorkspaces: (selector) => selector({ archivedSessionIds: [], pinnedSessionIds: [] }),
    t,
  }
  begin()
  const searchInput = findElement(entry.component(props), (node) => node.type === 'Input')
  searchInput.props.onChange({ target: { value: '根本没有这个' } })
  begin()
  const noMatch = flat(entry.component(props))
  assert.equal(noMatch.includes('没有匹配的会话'), true)

  // 清掉搜索词再看空列表：这时才是「确实没有会话」。
  begin()
  const again = findElement(entry.component(props), (node) => node.type === 'Input')
  again.props.onChange({ target: { value: '' } })
  begin()
  const empty = entry.component({ ...props, useSessions: (selector) => selector(sessionSnapshot([])) })
  assert.equal(flat(empty).includes('还没有任何会话'), true, '真的没有会话时说的是「还没有」')
})

test('批量面板：成功后只保留失败项，方便直接重试', async () => {
  const { exported, begin } = await loadBundle()
  const { ctx, slotRegistrations, dictionaries } = makeCtx()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    status: 200,
    json: async () => ({
      ok: true,
      value: {
        total: 2,
        succeeded: 1,
        failed: 1,
        results: [
          { sessionId: 'a', ok: true },
          { sessionId: 'b', ok: false, code: 'session-delete/active', message: '还在跑' },
        ],
      },
    }),
  })
  try {
    exported.apply(ctx)
    const entry = batchEntry(slotRegistrations)
    const t = translator(dictionaries)
    const props = {
      ...entry.declaration.inject(),
      useSessions: (selector) => selector(sessionSnapshot([{ id: 'a', displayTitle: '甲' }, { id: 'b', displayTitle: '乙' }])),
      useWorkspaces: (selector) => selector({ archivedSessionIds: [], pinnedSessionIds: [] }),
      t,
    }
    begin()
    await findButton(entry.component(props), '全选').props.onClick()
    begin()
    await findButton(entry.component(props), '归档所选').props.onClick()
    await tick()
    begin()
    const done = entry.component(props)
    assert.equal(flat(done).includes('已选 1 项'), true, '只应留下失败的那一条')
    const stillChecked = findElement(done, (node) => node.props?.['data-selected'] === 'true')
    assert.ok(stillChecked, '失败项要保持勾选')
    assert.equal(flat(stillChecked).includes('乙'), true, '留下的应是失败项')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('批量面板：失败清单里的名字按全量会话查，不受搜索框影响', async () => {
  const { exported, begin } = await loadBundle()
  const { ctx, slotRegistrations, dictionaries } = makeCtx()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    status: 200,
    json: async () => ({
      ok: true,
      value: { total: 1, succeeded: 0, failed: 1, results: [{ sessionId: 'b', ok: false, code: 'session-delete/active', message: '还在跑' }] },
    }),
  })
  try {
    exported.apply(ctx)
    const entry = batchEntry(slotRegistrations)
    const t = translator(dictionaries)
    const props = {
      ...entry.declaration.inject(),
      useSessions: (selector) => selector(sessionSnapshot([{ id: 'a', displayTitle: '甲' }, { id: 'b', displayTitle: '乙' }])),
      useWorkspaces: (selector) => selector({ archivedSessionIds: [], pinnedSessionIds: [] }),
      t,
    }
    // 先全选（此时两行都在），再用搜索框把「乙」过滤掉，然后归档。
    begin()
    await findButton(entry.component(props), '全选').props.onClick()
    begin()
    const searchInput = findElement(entry.component(props), (node) => node.type === 'Input')
    searchInput.props.onChange({ target: { value: '甲' } })
    begin()
    const filtered = entry.component(props)
    assert.equal(flat(filtered).includes('乙'), false, '乙 已被搜索过滤掉')
    await findButton(filtered, '归档所选').props.onClick()
    await tick()
    begin()
    const done = entry.component(props)
    assert.equal(flat(done).includes('乙'), true, '失败清单仍应显示 乙 的名字而不是裸 id')
    assert.equal(flat(done).includes('session-delete/'), false, '不该把内部错误码漏给用户')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('批量面板：全选只选当前可见（过滤后）的行，不是偷偷全选', async () => {
  const { exported, begin } = await loadBundle()
  const { ctx, slotRegistrations, dictionaries } = makeCtx()
  const originalFetch = globalThis.fetch
  const requested = []
  globalThis.fetch = async (url, init) => {
    requested.push({ url, body: JSON.parse(init.body) })
    return { status: 200, json: async () => ({ ok: true, value: { total: 1, succeeded: 1, failed: 0, results: [] } }) }
  }
  try {
    exported.apply(ctx)
    const entry = batchEntry(slotRegistrations)
    const t = translator(dictionaries)
    const props = {
      ...entry.declaration.inject(),
      useSessions: (selector) =>
        selector(sessionSnapshot([{ id: 'a', displayTitle: '修登录' }, { id: 'b', displayTitle: '写文档' }])),
      useWorkspaces: (selector) => selector({ archivedSessionIds: [], pinnedSessionIds: [] }),
      t,
    }
    begin()
    const searchInput = findElement(entry.component(props), (node) => node.type === 'Input')
    searchInput.props.onChange({ target: { value: '文档' } })
    begin()
    const filtered = entry.component(props)
    await findButton(filtered, '全选').props.onClick()
    begin()
    const selected = entry.component(props)
    assert.equal(flat(selected).includes('已选 1 项'), true, '搜索过滤后只该选中看得见的那一个')
    await findButton(selected, '归档所选').props.onClick()
    await tick()
    assert.deepEqual(requested, [
      { url: '/session-delete/batch-archive', body: { sessionIds: ['b'], stopActivity: false } },
    ])
  } finally {
    globalThis.fetch = originalFetch
  }
})
