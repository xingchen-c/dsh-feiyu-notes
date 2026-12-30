/**
 * 客户端半边的测试 —— 用桩 React 把 bundle 在 Node 里真跑一遍。
 *
 * 为什么值得写：客户端半边是这个项目里**唯一没有自动化覆盖**的部分。
 * 它的失效方式全都是"静默"的 —— id 写错、slot 名拼错、require 了平台
 * 不提供的模块、渲染时抛错，症状都是"图标不出现"，没有任何报错指向这里。
 *
 * 这一组测试不替代真浏览器验证，但它能把上面那几类错误全部挡住，
 * 而且能在 CI 里跑。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const SRC = await readFile(new URL('../src/client/index.js', import.meta.url), 'utf8');
const PKG = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

/**
 * 一个够用的桩 React。
 *
 * 关键：**hook 槽位要跨渲染保留，游标每次渲染归零**。
 * 这两件事混在一起（每次渲染都清空槽位）会得到一个永远停在首帧的组件 ——
 * 第一版就是这么写的，结果所有渲染测试都只看到"翻档案…"。
 *
 * `useEffect` 同步执行（真实 React 是渲染后异步执行；这里只要副作用跑起来就够了）。
 */
function makeStubReact() {
  let hooks = [];
  let cursor = 0;
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const kids = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
      // 真实 React 会把 children 放进 props.children —— 必须照做，
      // 否则函数组件（Section 之类）拿不到自己的子节点，渲染出来是空的。
      return {
        type,
        props: { ...(props ?? {}), children: kids.length === 1 ? kids[0] : kids },
        children: kids,
      };
    },
    useState(init) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = typeof init === 'function' ? init() : init;
      return [
        hooks[i],
        (next) => {
          hooks[i] = typeof next === 'function' ? next(hooks[i]) : next;
        },
      ];
    },
    useRef(init) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { current: init };
      return hooks[i];
    },
    useEffect(fn, deps) {
      const i = cursor++;
      const previous = hooks[i];
      if (!previous || !deps || deps.some((value, index) => !Object.is(value, previous.deps[index]))) {
        previous?.cleanup?.();
        hooks[i] = { deps, cleanup: fn(), effect: true };
      }
    },
    /** 每次渲染前调用：只把游标归零，**保留槽位里的状态** */
    beginRender() {
      cursor = 0;
    },
    /** 换一棵全新的组件树时用：连状态一起清掉 */
    reset() {
      for (const hook of hooks) if (hook?.effect) hook.cleanup?.();
      hooks = [];
      cursor = 0;
    },
  };
  return React;
}

/** 把元素树摊平成纯文本，方便断言 */
function flat(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const n of node) flat(n, out);
    return out;
  }
  if (typeof node.type === 'function') return flat(node.type(node.props ?? {}), out);
  for (const c of node.children ?? []) flat(c, out);
  return out;
}
const textOf = (node) => flat(node).join(' ');

/** 在一个假 window 里加载客户端 bundle，拿到插件对象 */
function loadClient({ react, fetchImpl, segmenter = Intl.Segmenter } = {}) {
  const R = react ?? makeStubReact();
  const loaded = [];
  const required = [];
  const sandbox = {
    console,
    Date,
    JSON,
    Math,
    String,
    Number,
    Array,
    Object,
    Promise,
    Intl: { Segmenter: segmenter },
    fetch: fetchImpl ?? (() => Promise.reject(new Error('测试没给 fetch'))),
    window: {
      __ModuleLoader__: {
        load(spec) {
          loaded.push(spec);
        },
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'src/client/index.js' });

  assert.equal(loaded.length, 1, '客户端 bundle 必须**恰好注册一次**模块');
  const spec = loaded[0];
  const plugin = spec.factory((name) => {
    required.push(name);
    if (name === 'react') return R;
    throw new Error(`客户端 require 了平台基础表之外的模块：${name}`);
  });
  return { spec, plugin, required, react: R };
}

/** 造一个假 ctx，记录 slot 注册 */
function makeSlotCtx() {
  const registered = [];
  const injects = [];
  const ctx = {
    slots: {
      inject(key, cb) {
        injects.push(key);
        cb();
        return () => {};
      },
      register(def, component) {
        registered.push({ def, component });
        return () => {};
      },
    },
  };
  return { ctx, registered, injects };
}

/* ───────────────── 模块契约 ───────────────── */

test('client: 用 __ModuleLoader__.load 注册，且 id 等于包名', () => {
  const { spec } = loadClient();
  assert.equal(spec.id, PKG.name, 'id 必须是包名 —— 浏览器模块身份就是解析出来的包名');
  assert.equal(typeof spec.factory, 'function');
});

test('client: 只 require 平台基座里的 react，不借别的东西', () => {
  const { required } = loadClient();
  // 摊平成本 realm 的数组再比 —— vm 沙箱里造的数组跨 realm，deepEqual 判不等
  assert.deepEqual([...required], ['react'], '多 require 一个模块就要写进 dsh.client.external');
});

test('client: 返回的是合法 Cordis 插件，且声明依赖 slots', () => {
  const { plugin } = loadClient();
  assert.equal(plugin.name, PKG.name);
  assert.deepEqual([...plugin.inject], ['slots']);
  assert.equal(typeof plugin.apply, 'function');
});

test('client: package.json 里声明了客户端半边，且路径对得上', () => {
  assert.equal(PKG.dsh.client.platform, 'web');
  assert.equal(PKG.exports['./client'], './src/client/index.js');
  assert.ok(PKG.files.includes('src'), 'src 必须在发布文件里，否则 bundle 不会被打包');
});

/* ───────────────── slot 注册 ───────────────── */

test('client: 只往 sidebar.panellist 加**一个**图标', () => {
  const { plugin } = loadClient();
  const { ctx, registered } = makeSlotCtx();
  plugin.apply(ctx);
  const panelIcons = registered.filter((r) => r.def.name === 'sidebar.panellist');
  assert.equal(panelIcons.length, 1, '说好只加一个图标 —— 侧栏位置是稀缺资源');
});

test('client: 侧栏 id 与主面板 key 必须一致，否则点不动', () => {
  const { plugin } = loadClient();
  const { ctx, registered } = makeSlotCtx();
  plugin.apply(ctx);
  const icon = registered.find((r) => r.def.name === 'sidebar.panellist');
  const panel = registered.find((r) => r.def.name === 'main');
  assert.equal(icon.def.id, 'feiyu-notes', '用全新的 id —— 复用别人的会把人家顶掉');
  assert.equal(panel.def.key, icon.def.id, '侧栏按钮是靠这个 key 找面板的');
});

test('client: 图标 order 排在已有插件后面，不去抢位置', () => {
  const { plugin } = loadClient();
  const { ctx, registered } = makeSlotCtx();
  plugin.apply(ctx);
  const icon = registered.find((r) => r.def.name === 'sidebar.panellist');
  assert.ok(icon.def.order > 20, 'dsh-context 占了 order 20，我们排它后面');
});

test('client: label 是可调用的（owner 每次投影都会重新读）', () => {
  const { plugin } = loadClient();
  const { ctx, registered } = makeSlotCtx();
  plugin.apply(ctx);
  const icon = registered.find((r) => r.def.name === 'sidebar.panellist');
  assert.equal(typeof icon.def.label, 'function');
  assert.equal(icon.def.label(), '肥鱼日记');
});

/* ───────────────── 渲染 ───────────────── */

test('client: 图标渲染不抛错，且吃的是 {size, active}', () => {
  const { plugin } = loadClient();
  const { ctx, registered } = makeSlotCtx();
  plugin.apply(ctx);
  const icon = registered.find((r) => r.def.name === 'sidebar.panellist');
  const tree = icon.component({ size: 18, active: true });
  assert.equal(tree.type, 'svg');
  assert.equal(tree.props.width, 18);
  // 无 props 也不能炸 —— owner 可能什么都不传
  assert.ok(icon.component({}));
  assert.ok(icon.component(undefined));
});

test('client: 数据没到之前显示"翻档案…"，不白屏', () => {
  const react = makeStubReact();
  const { plugin } = loadClient({ react });
  const { ctx, registered } = makeSlotCtx();
  plugin.apply(ctx);
  const panel = registered.find((r) => r.def.name === 'main');
  react.reset();
  const tree = panel.component({});
  assert.match(textOf(tree), /翻档案/);
});

test('client: 日记和关系事实可读，印象和词表不显示', async () => {
  const payload = {
    ok: true,
    ready: true,
    degraded: false,
    count: 2,
    diary: [
      { id: 'd2', text: '他翻出一篇小说给我看。', kind: 'chat', tags: ['小说'], created_at: Date.now(), salience: 0.5 },
      { id: 'd1', text: '我写错了语言。', kind: 'failure', tags: ['代码'], created_at: Date.now() - 86400000, salience: 0.7 },
    ],
    traits: [
      { value: '讨厌铺垫', evidence: '他直接说"说重点"', about: 'user' },
      { value: '不假装记得', evidence: '', about: 'self' },
    ],
    facts: { days: 3, nickname: '肥鱼', lexicon: ['白饭', '摸鱼'] },
  };
  const react = makeStubReact();
  const { plugin } = loadClient({
    react,
    fetchImpl: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) }),
  });
  const { ctx, registered } = makeSlotCtx();
  plugin.apply(ctx);
  const panel = registered.find((r) => r.def.name === 'main');

  react.reset();
  react.beginRender();
  panel.component({}); // 第一次：loading，同时把 fetch 发出去
  await new Promise((r) => setTimeout(r, 0)); // 让 promise 落定
  react.beginRender(); // 重新渲染（**保留状态**，只把游标归零）
  const out = textOf(panel.component({}));

  assert.match(out, /肥鱼日记/, '标题');
  assert.match(out, /认识 3 天/, '关系事实');
  // 2026-10-27：traits（印象）和 lexicon（词表）整栏下线 ——
  // 它们只能显示砍之前的老数据，界面上挂着就是骗人。
  assert.doesNotMatch(out, /讨厌铺垫/, '印象不该再显示');
  assert.doesNotMatch(out, /我最近常说的/, '词表那一栏删了');
  assert.doesNotMatch(out, /白饭/, '词不该再显示');
  // 2026-10-27：「上一棒留下的」那一栏整栏下线（注入层、固化侧、面板一起）。
  assert.doesNotMatch(out, /上一棒留下的/, '那一栏已经删了');
  assert.doesNotMatch(out, /不假装记得/, 'self 规矩不该再显示');
  // 「我还欠着他的」那一栏随功能删除（2026-10-24）。
  assert.doesNotMatch(out, /还欠着他的/, '这一栏已经删了');
  assert.match(out, /他翻出一篇小说给我看/, '日记正文');
  // 口头禅那栏 2026-10-27 下线了 —— 上面已经断言它不该出现
  assert.match(out, /导出档案/, '带走');
});

test('client: 空档案说人话，不是一片空白', async () => {
  const react = makeStubReact();
  const { plugin } = loadClient({
    react,
    fetchImpl: () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            ok: true,
            count: 0,
            diary: [],
            traits: [],
            facts: { days: 0, nickname: '', lexicon: [] },
          }),
      }),
  });
  const { ctx, registered } = makeSlotCtx();
  plugin.apply(ctx);
  const panel = registered.find((r) => r.def.name === 'main');
  react.reset();
  react.beginRender();
  panel.component({});
  await new Promise((r) => setTimeout(r, 0));
  react.beginRender();
  const out = textOf(panel.component({}));
  assert.match(out, /还没有日记/, '空状态要有话说');
});

test('client: 接口读不到时说实话，并给一次重试', async () => {
  const react = makeStubReact();
  const { plugin } = loadClient({
    react,
    fetchImpl: () => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) }),
  });
  const { ctx, registered } = makeSlotCtx();
  plugin.apply(ctx);
  const panel = registered.find((r) => r.def.name === 'main');
  react.reset();
  react.beginRender();
  panel.component({});
  await new Promise((r) => setTimeout(r, 0));
  react.beginRender();
  const out = textOf(panel.component({}));
  assert.match(out, /读不到档案/);
  assert.match(out, /503/);
  assert.match(out, /再试一次/);
});

test('client: 不 import DSH 的 UI 组件库（我们自己的抗风险设计）', () => {
  // 先剥掉注释 —— 否则会匹配到文件里"我们不 import 那个库"这句说明自己
  const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  assert.ok(
    !/dsh-client-ui-primitives/.test(CODE),
    'import 它就是跟别的插件共享运行时，别人换版本会伤到我们',
  );
  assert.ok(!/\bimport\s/.test(CODE), '没有打包器，不能有 ESM import');
  assert.ok(!/<>|<\/[A-Z]/.test(CODE), '没有 JSX 变换，不能用 JSX');
});

test('client: 只依赖主题 token 上色，不写死颜色', () => {
  const colors = SRC.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
  assert.deepEqual(colors, [], `写死颜色会在浅色/深色切换时翻车：${colors.join(', ')}`);
  assert.ok(/--dsw-alias-/.test(SRC), '要用主题 token');
});

/* ───────────────── 阅读界面：虚构数据，直接触发真实组件事件 ───────────────── */

function readingPayload() {
  return {
    ok: true, ready: true, degraded: false, count: 3,
    facts: { days: 12, nickname: '' },
    diary: [
      { id: 'd2', date: '2026-01-12', text: '后来那盏灯又亮了。\n\n我们沿着码头走回去。', kind: 'win', keywords: ['码头', '灯'], link: { id: 'd1', type: 'followup' } },
      { id: 'n1', date: '2026-01-09', text: '随手写下：明天带伞。', kind: 'note', keywords: ['带伞'] },
      { id: 'd1', date: '2026-01-05', text: '雨后的码头很安静。\n\n我记下了一盏没亮的灯。', kind: 'failure', keywords: ['码头'] },
    ],
    handNotes: [
      { id: 'h2', text: '新写的一张短笺。\n留到明天读。' },
      { id: 'h1', text: '旧纸上画着一朵云。' },
    ],
    reviews: [
      { id: 'r1', group: 1, status: 'active', versions: [
        { kind: '感想', stage: '重温', ids: ['d1'], text: '原来只是等一盏灯。\n\n当时还没下文。' },
        { kind: '关联', stage: '串联', ids: ['d1', 'd2'], text: '后来再看那盏灯。\n\n雨停以后有了下文。' },
      ] },
      { id: 'r2', group: 0, status: 'needsReview', versions: [
        { kind: '疑问', stage: '全局沉淀', ids: ['d2', 'missing'], text: '全局回顾的草稿等待核对。' },
      ] },
      { id: 'r3', group: 2, status: 'withdrawn', versions: [
        { kind: '感想', stage: '沉淀', ids: ['d1'], text: '我曾经猜得太快。' },
        { kind: '撤回', stage: '沉淀', ids: [], text: '撤回：那只是一次偶然。' },
      ] },
    ],
    diagnostics: { lastRecord: 'judge_skip', tasks: {}, summary: null },
  };
}

function nodesOf(node, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    node.forEach((child) => nodesOf(child, out));
  } else if (typeof node.type === 'function') {
    nodesOf(node.type(node.props ?? {}), out);
  } else {
    out.push(node);
    (node.children || []).forEach((child) => nodesOf(child, out));
  }
  return out;
}

async function mountReader(payload = readingPayload(), handler, { segmenter } = {}) {
  const react = makeStubReact();
  const requests = [];
  const { plugin } = loadClient({ react, segmenter, fetchImpl: (url, options) => {
    requests.push({ url, options });
    return handler ? handler(url, options) : Promise.resolve({ ok: true, status: 200, json: async () => payload });
  } });
  const { ctx, registered } = makeSlotCtx();
  plugin.apply(ctx);
  const panel = registered.find((entry) => entry.def.name === 'main');
  let tree;
  const render = () => { react.beginRender(); tree = panel.component({}); return tree; };
  const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); return render(); };
  const select = (attribute, value) => nodesOf(tree).find((node) => node.props[attribute] === value);
  const reader = {
    render, settle, requests, select,
    toggleFilters(open) {
      const node = select('data-action', 'refine');
      assert.ok(node, '当前分类提供可折叠筛选');
      node.props.onToggle({ currentTarget: { open } });
      return render();
    },
    all: (attribute) => nodesOf(tree).filter((node) => attribute in node.props),
    text: () => textOf(tree),
    entries: () => nodesOf(tree).filter((node) => 'data-entry' in node.props).map((node) => node.props['data-entry']),
    reading: () => textOf(select('aria-label', '阅读正文')),
    click(attribute, value) {
      const node = select(attribute, value);
      assert.ok(node, `应存在 ${attribute}=${value}`);
      assert.ok(!node.props.disabled, `控件 ${attribute}=${value} 不应禁用`);
      node.props.onClick();
      return render();
    },
    input(key, value) {
      const node = select('data-filter', key);
      assert.ok(node);
      assert.ok(!node.props.disabled, '禁用的筛选不能被输入');
      node.props.onChange({ target: { value } });
      return render();
    },
  };
  render();
  await settle();
  return reader;
}

test('client reading: 五个平级页签按真实分类独立计数，标题从正文提炼，不捏造标题或原话', async () => {
  const ui = await mountReader();
  assert.equal(ui.requests.length, 1, '重渲染不重复请求状态');
  assert.deepEqual(ui.entries(), ['d2', 'd1']);
  assert.deepEqual(ui.all('data-tab').map((node) => textOf(node)), ['日记 2', '手写笺 2', '随手记 1', '水底 0', '回望 3']);
  assert.equal(ui.all('data-type').length, 0, '日记没有二级类型筛选');
  assert.match(ui.reading(), /后来那盏灯又亮了/);
  assert.match(ui.reading(), /2026 年 1 月 12 日/);
  assert.match(ui.reading(), /我们沿着码头走回去/);
  assert.doesNotMatch(ui.text(), /再听它响一次|等他说完的那一会儿|当时的原话片段/);
  assert.ok(ui.select('data-reading-title', true).children.includes('后来那盏灯又亮了'));
  assert.equal(ui.select('data-action', 'export').props.href, '/feiyu-notes/export');
  assert.equal(ui.select('data-action', 'export').props.download, '');
  assert.match(ui.text(), /不含手写笺和回望草稿/);
});

test('client layout: 五页签列表预览接续标题，单句不重复，正文完整保留', async () => {
  const ui = await mountReader(essayPayload());
  for (const [tab, id, continuation] of [
    ['diary', 'd2', '我们沿着码头走回去。'],
    ['hand', 'h2', '留到明天读。'],
    ['note', 'n1', null],
    ['essay', 'e1', '修订后又补上了晚风。'],
    ['review', 'r1', '雨停以后有了下文。'],
  ]) {
    ui.click('data-tab', tab);
    const row = ui.select('data-entry', id);
    const copy = nodesOf(row).find((node) => node.props.className === 'fy-entry-copy');
    if (continuation) assert.equal(textOf(copy), continuation);
    else assert.equal(copy, undefined, '只有一句时不再重复同一段原文');
    ui.click('data-entry', id);
    assert.match(ui.reading(), new RegExp(continuation || '随手写下：明天带伞。'));
  }
});

test('client layout: 长标题与续接预览不拆开家庭、肤色、职业和旗帜 emoji', async () => {
  const payload = readingPayload();
  const beginning = '字'.repeat(27) + '👨‍👩‍👧‍👦';
  const continuation = '👩🏽‍💻🇨🇳后面的原文。';
  payload.diary[0].text = beginning + continuation;
  const ui = await mountReader(payload);
  const row = ui.select('data-entry', 'd2');
  assert.equal(textOf(nodesOf(row).find((node) => node.props.className === 'fy-entry-title')), beginning + '…');
  assert.equal(textOf(nodesOf(row).find((node) => node.props.className === 'fy-entry-copy')), continuation);
  assert.equal(textOf(ui.select('className', 'fy-body-copy')), beginning + continuation);
});

test('client layout: 500 篇长文的列表标题与预览共用解析，字符簇迭代到标题上限即停止', async () => {
  let calls = 0;
  let characters = 0;
  class CountingSegmenter extends Intl.Segmenter {
    segment(text) {
      calls++;
      const segments = super.segment(text);
      return { *[Symbol.iterator]() {
        for (const part of segments) { characters++; yield part; }
      } };
    }
  }
  const payload = { diary: Array.from({ length: 500 }, (_, index) => ({
    id: `long-${index}`, date: '2026-01-12', kind: 'chat', text: '长'.repeat(2000) + '末尾原文。',
  })) };
  const ui = await mountReader(payload, undefined, { segmenter: CountingSegmenter });
  assert.equal(ui.entries().length, 500);
  assert.ok(calls <= 502, `每条列表只解析一次，另有当前正文标题：实际 ${calls} 次`);
  assert.ok(characters <= calls * 29, `不为标题拆分全文：实际迭代 ${characters} 个字符簇`);
  assert.match(ui.reading(), /末尾原文。/);
});

test('client layout: 日期和状态默认收起，搜索在折叠区外，生效条件收起后仍有标识', async () => {
  const ui = await mountReader();
  assert.equal(ui.select('data-action', 'refine').type, 'details');
  assert.equal(ui.select('data-action', 'refine').props.open, false);
  assert.equal(nodesOf(ui.select('data-action', 'refine')).some((node) => node.props['data-filter'] === 'search'), false);
  assert.ok(ui.select('data-filter', 'search'));
  ui.toggleFilters(true);
  assert.equal(ui.select('data-action', 'refine').props.open, true);
  ui.input('from', '2026-01-12');
  ui.toggleFilters(false);
  assert.match(textOf(ui.select('data-action', 'refine-summary')), /日期筛选 已筛选/);
  assert.deepEqual(ui.entries(), ['d2']);
  ui.click('data-action', 'reset-filters');
  assert.equal(ui.select('data-action', 'refine').props.open, false);
  assert.doesNotMatch(textOf(ui.select('data-action', 'refine-summary')), /已筛选/);
  assert.deepEqual(ui.entries(), ['d2', 'd1']);
  ui.click('data-tab', 'review');
  ui.toggleFilters(true);
  ui.click('data-type', 'needsReview');
  ui.toggleFilters(false);
  assert.match(textOf(ui.select('data-action', 'refine-summary')), /日期与状态 已筛选/);
  assert.deepEqual(ui.entries(), ['r2']);
  ui.click('data-tab', 'essay');
  assert.equal(ui.select('data-action', 'refine').props.open, false);
  assert.doesNotMatch(textOf(ui.select('data-action', 'refine-summary')), /已筛选/);
  ui.click('data-tab', 'hand');
  assert.equal(ui.select('data-action', 'refine'), undefined);
});

test('client layout: 回望引用往返恢复折叠状态及条件，重置关闭筛选并清除条件', async () => {
  const ui = await mountReader();
  ui.click('data-tab', 'review');
  ui.toggleFilters(true);
  ui.input('to', '2026-01-12');
  ui.click('data-type', 'active');
  ui.click('data-version', 0);
  ui.toggleFilters(false);
  ui.click('data-source', 'd1');
  assert.equal(ui.select('data-action', 'refine').props.open, false);
  assert.doesNotMatch(textOf(ui.select('data-action', 'refine-summary')), /已筛选/);
  ui.click('data-action', 'return-review');
  assert.equal(ui.select('data-action', 'refine').props.open, false);
  assert.match(textOf(ui.select('data-action', 'refine-summary')), /已筛选/);
  assert.equal(ui.select('data-filter', 'to').props.value, '2026-01-12');
  assert.equal(ui.select('data-version', 0).props['aria-pressed'], true);
  ui.toggleFilters(true);
  ui.click('data-source', 'd1');
  ui.click('data-action', 'return-review');
  assert.equal(ui.select('data-action', 'refine').props.open, true, '展开阅读来源后返回仍保持展开');
  ui.click('data-action', 'reset-filters');
  assert.equal(ui.select('data-action', 'refine').props.open, false);
  assert.equal(ui.select('data-type', 'all').props['aria-pressed'], true);
  assert.equal(ui.select('data-filter', 'to').props.value, '');
});

test('client layout: 回望状态与来源日期分行，所有来源日期仍可阅读', async () => {
  const ui = await mountReader();
  ui.click('data-tab', 'review');
  const row = ui.select('data-entry', 'r1');
  const top = nodesOf(row).find((node) => node.props.className === 'fy-entry-top');
  const sources = nodesOf(row).find((node) => node.props.className === 'fy-entry-sources');
  assert.match(textOf(top), /第 1 组 草稿/);
  assert.doesNotMatch(textOf(top), /来源|01 \/ 05|01 \/ 12/);
  assert.equal(textOf(sources), '来源 01 / 05、01 / 12');
  const missing = ui.select('data-entry', 'r3');
  assert.match(textOf(missing), /来源 未注明日期/);
});

test('client reading: 日记页包含普通日记类型，随手记页只包含 note', async () => {
  const payload = readingPayload();
  payload.diary.push(...['chat', 'disclosure', 'grievance'].map((kind) => ({
    id: kind, kind, date: '2026-01-06', keywords: [], text: `虚构的 ${kind} 记录。`,
  })));
  const ui = await mountReader(payload);
  assert.deepEqual(ui.entries(), ['d2', 'd1', 'chat', 'disclosure', 'grievance']);
  ui.click('data-tab', 'note');
  assert.deepEqual(ui.entries(), ['n1']);
  assert.match(ui.reading(), /历史随手记，保留原文/);
  assert.equal(ui.all('data-type').length, 0);
  ui.click('data-tab', 'diary');
  assert.equal(ui.entries().length, 5);
});

function essayPayload() {
  const payload = readingPayload();
  const at = new Date('2026-01-16T08:00:00+08:00').getTime();
  payload.diary.unshift({
    id: 'e1', date: '2026-01-16', kind: 'essay', created_at: at,
    text: '修订后的河堤有一排树。\n\n修订后又补上了晚风。', keywords: ['散步'], tags: [],
    versions: [
      { action: '写下', at, text: '最早记下河堤的风。' },
      { action: '续写', at: at + 60000, text: '第一次追加的是脚步声。' },
      { action: '修订', at: at + 120000, text: '修订后的河堤有一排树。' },
      { action: '续写', at: at + 180000, text: '修订后又补上了晚风。' },
    ],
  });
  payload.count = payload.diary.length;
  return payload;
}

test('client essay: 水底独立标识与页签，搜索和日期沿用阅读列表，历史随手记不混入', async () => {
  const ui = await mountReader(essayPayload());
  assert.deepEqual(ui.entries(), ['d2', 'd1']);
  ui.click('data-tab', 'essay');
  assert.deepEqual(ui.entries(), ['e1']);
  assert.match(textOf(ui.select('className', 'fy-list-meta')), /1 篇随笔/);
  assert.equal(ui.select('data-filter', 'search').props['aria-label'], '搜索随笔正文或关键词');
  assert.match(textOf(ui.select('data-entry', 'e1')), /水底/);
  assert.doesNotMatch(textOf(ui.select('data-entry', 'e1')), /随手记/);
  assert.match(ui.reading(), /水底 \/ 随笔/);
  assert.match(ui.reading(), /随笔最新全文/);
  ui.click('data-tab', 'diary');
  assert.deepEqual(ui.entries(), ['d2', 'd1']);
  ui.click('data-tab', 'note');
  assert.deepEqual(ui.entries(), ['n1']);
  assert.equal(ui.select('data-action', 'latest-essay'), undefined);
  ui.click('data-tab', 'essay');
  assert.deepEqual(ui.entries(), ['e1']);
  ui.input('search', '晚风');
  assert.deepEqual(ui.entries(), ['e1'], '搜索最新完整正文中的续写');
  ui.input('search', '散步');
  assert.deepEqual(ui.entries(), ['e1'], '复用关键词搜索');
  ui.input('from', '2026-01-16');
  ui.input('to', '2026-01-16');
  assert.deepEqual(ui.entries(), ['e1'], '随笔日期边界包含当天');
  ui.input('to', '2026-01-15');
  assert.deepEqual(ui.entries(), []);
  ui.click('data-action', 'reset-filters');
  assert.deepEqual(ui.entries(), ['e1']);
  assert.equal(ui.all('data-type').length, 0);
});

test('client essay: 默认最新全文，写下、续写和修订历史均按当次输入原样阅读', async () => {
  const payload = essayPayload();
  const ui = await mountReader(payload);
  ui.click('data-tab', 'essay');
  const body = () => textOf(ui.select('className', 'fy-body-copy'));
  assert.match(body(), /修订后的河堤有一排树/);
  assert.match(body(), /修订后又补上了晚风/);
  assert.doesNotMatch(body(), /最早记下|第一次追加/);
  assert.equal(ui.all('data-essay-version').length, 4, '历史包含首篇和每次后续输入');
  assert.match(ui.reading(), new RegExp(new Date(payload.diary[0].versions[0].at).toLocaleString('zh-CN', { hour12: false })));
  ui.click('data-essay-version', 0);
  assert.equal(body(), '最早记下河堤的风。');
  assert.match(ui.reading(), /写下原文 · 第 1 次记录/);
  assert.equal(ui.select('data-essay-version', 0).props['aria-pressed'], true);
  let focused = false;
  ui.select('data-essay-version', 0).props.ref({ focus: () => { focused = true; } });
  assert.equal(focused, true, '切换历史后焦点落在所读原文的控件上');
  ui.click('data-essay-version', 1);
  assert.equal(body(), '第一次追加的是脚步声。');
  assert.match(ui.reading(), /当次续写的原文，只包含追加部分/);
  ui.click('data-essay-version', 2);
  assert.equal(body(), '修订后的河堤有一排树。');
  assert.match(ui.reading(), /当次修订的原文/);
  ui.click('data-essay-version', 3);
  assert.equal(body(), '修订后又补上了晚风。', '最新一次续写的输入也不冒充完整正文');
  assert.equal(textOf(ui.select('data-entry', 'e1')).includes('修订后的河堤有一排树'), true, '列表始终保留最新全文');
  ui.click('data-action', 'latest-essay');
  assert.match(body(), /修订后的河堤有一排树/);
  assert.match(body(), /修订后又补上了晚风/);
  assert.equal(ui.select('data-action', 'latest-essay').props['aria-pressed'], true);
  assert.equal(ui.all('data-essay-version').some((node) => node.props['aria-pressed']), false);
  assert.doesNotMatch(ui.reading(), /当次续写的原文/);
  ui.click('data-essay-version', 0);
  ui.click('data-tab', 'diary');
  ui.click('data-entry', 'd2');
  ui.click('data-tab', 'essay');
  ui.click('data-entry', 'e1');
  assert.match(body(), /修订后又补上了晚风/, '重新打开随笔回到最新全文');
  assert.equal(ui.requests.length, 1, '历史阅读不发额外请求');
});

test('client essay: 只有首篇也能读原文，历史切换复用阅读滚动与窄屏返回', async () => {
  const payload = essayPayload();
  payload.diary[0].versions = payload.diary[0].versions.slice(0, 1);
  payload.diary[0].text = payload.diary[0].versions[0].text;
  const ui = await mountReader(payload);
  ui.click('data-tab', 'essay');
  ui.click('data-entry', 'e1');
  assert.equal(ui.all('data-essay-version').length, 1);
  const body = { clientHeight: 400, scrollTop: 0 };
  ui.select('data-scroll', 'reading').props.ref(body);
  body.scrollTop = 300;
  ui.click('data-essay-version', 0);
  ui.select('data-scroll', 'reading').props.ref(body);
  assert.equal(body.scrollTop, 0);
  assert.equal(ui.select('data-detail', true).props.className, 'fy-shell fy-detail');
  ui.click('data-action', 'back-list');
  assert.ok(ui.select('data-detail', false));
  assert.equal(ui.select('data-entry', 'e1').props['aria-current'], 'true');
});

test('client essay: 刷新收短历史或删除随笔后不保留越界正文和幽灵选择', async () => {
  const payload = essayPayload();
  const ui = await mountReader(payload);
  ui.click('data-tab', 'essay');
  ui.click('data-essay-version', 3);
  payload.diary[0].versions = payload.diary[0].versions.slice(0, 2);
  payload.diary[0].text = '最早记下河堤的风。\n\n第一次追加的是脚步声。';
  ui.click('data-action', 'refresh');
  await ui.settle();
  assert.equal(ui.select('data-essay-version', 1).props['aria-pressed'], true);
  assert.equal(textOf(ui.select('className', 'fy-body-copy')), '第一次追加的是脚步声。');
  payload.diary.shift();
  ui.click('data-action', 'refresh');
  await ui.settle();
  assert.match(ui.reading(), /这里还没有内容/);
  assert.match(ui.text(), /水底还没有随笔。/);
  assert.equal(ui.select('data-tab', 'essay').props['aria-current'], 'page');
  assert.equal(ui.select('data-entry', 'e1'), undefined);
  assert.equal(ui.select('data-action', 'latest-essay'), undefined);
});

test('client essay: 读历史时仍二次确认删除整篇随笔，导出沿用档案接口', async () => {
  let payload = essayPayload();
  const ui = await mountReader(payload, async (url) => {
    if (url.endsWith('/forget')) {
      payload = { ...payload, diary: payload.diary.filter((row) => row.id !== 'e1') };
      return { ok: true, status: 200, json: async () => ({ ok: true, removed: true }) };
    }
    return { ok: true, status: 200, json: async () => payload };
  });
  ui.click('data-tab', 'essay');
  ui.click('data-essay-version', 0);
  ui.click('data-action', 'forget');
  assert.equal(ui.requests.length, 1);
  assert.ok(ui.select('data-action', 'confirm-forget'));
  assert.equal(ui.select('data-action', 'export').props.href, '/feiyu-notes/export');
  ui.click('data-action', 'confirm-forget');
  await ui.settle();
  await ui.settle();
  assert.equal(ui.requests[1].options.method, 'POST');
  assert.deepEqual(JSON.parse(ui.requests[1].options.body), { id: 'e1' });
  assert.deepEqual(ui.entries(), []);
  assert.equal(textOf(ui.select('data-tab', 'diary')), '日记 2');
  assert.equal(textOf(ui.select('data-tab', 'note')), '随手记 1');
  assert.equal(textOf(ui.select('data-tab', 'essay')), '水底 0');
  assert.equal(ui.select('data-essay-version', 0), undefined);
});

test('client essay: 数量只来自可见日记投影，没有随笔时不提示隐藏内容', async () => {
  const payload = readingPayload();
  payload.count = 999;
  const ui = await mountReader(payload);
  assert.match(textOf(ui.select('className', 'fy-meta')), /本地存储 · 2 条日记/);
  assert.equal(textOf(ui.select('data-tab', 'diary')), '日记 2');
  assert.equal(textOf(ui.select('data-tab', 'essay')), '水底 0');
  ui.click('data-tab', 'essay');
  assert.deepEqual(ui.entries(), []);
  assert.match(ui.text(), /0 篇随笔/);
  assert.match(ui.text(), /水底还没有随笔。/);
  assert.equal(ui.select('data-filter', 'search').props['aria-label'], '搜索随笔正文或关键词');
  assert.doesNotMatch(ui.text(), /999|隐藏|私密|不可见随笔|保密/);
  assert.equal(ui.select('data-action', 'latest-essay'), undefined);
  assert.equal(ui.all('data-essay-version').length, 0);
});

test('client reading: 五页签切换不带入搜索、日期或回望状态，重置只恢复当前分类', async () => {
  const ui = await mountReader(essayPayload());
  const cases = [
    ['diary', ['d2', 'd1'], '码头', '2026-01-05', ['d1']],
    ['note', ['n1'], '带伞', '2026-01-09', ['n1']],
    ['essay', ['e1'], '晚风', '2026-01-16', ['e1']],
    ['review', ['r1', 'r2', 'r3'], '雨后的码头', '2026-01-05', ['r1']],
    ['hand', ['h2', 'h1'], '云', null, ['h1']],
  ];
  for (const [tab, entries, query, date, filtered] of cases) {
    ui.click('data-tab', tab);
    assert.deepEqual(ui.entries(), entries);
    for (const key of ['search', ...(tab === 'hand' ? [] : ['from', 'to'])]) assert.equal(ui.select('data-filter', key).props.value, '');
    assert.equal(ui.all('data-type').length, tab === 'review' ? 5 : 0);
    ui.input('search', query);
    if (date) {
      ui.input('from', date);
      ui.input('to', date);
    }
    assert.deepEqual(ui.entries(), filtered);
    ui.click('data-action', 'reset-filters');
    assert.deepEqual(ui.entries(), entries, '重置不混入其他页签内容');
    ui.input('search', '下一页不能沿用这个搜索');
    if (date) ui.input('from', '2099-01-01');
    if (tab === 'review') ui.click('data-type', 'withdrawn');
  }
  ui.click('data-tab', 'review');
  assert.equal(ui.select('data-type', 'all').props['aria-pressed'], true);
  assert.deepEqual(ui.entries(), ['r1', 'r2', 'r3']);
  assert.deepEqual(ui.all('data-tab').map((node) => textOf(node)), ['日记 2', '手写笺 2', '随手记 1', '水底 1', '回望 3']);
});

test('client reading: 跨分类关联进入所属页签，随手记来源返回保留回望筛选和原稿', async () => {
  const payload = readingPayload();
  payload.diary[1].link = { id: 'd1', type: 'followup' };
  payload.reviews[0].versions.forEach((version) => version.ids.push('n1'));
  const ui = await mountReader(payload);
  ui.click('data-diary', 'd1');
  ui.click('data-diary', 'n1');
  assert.equal(ui.select('data-tab', 'note').props['aria-current'], 'page');
  assert.deepEqual(ui.entries(), ['n1']);
  assert.match(ui.reading(), /随手记 \/ 历史原文/);
  ui.click('data-diary', 'd1');
  assert.equal(ui.select('data-tab', 'diary').props['aria-current'], 'page');
  ui.click('data-review', 'r1');
  ui.input('search', '带伞');
  ui.input('from', '2026-01-09');
  ui.input('to', '2026-01-09');
  ui.click('data-type', 'active');
  ui.click('data-version', 0);
  ui.click('data-source', 'n1');
  assert.equal(ui.select('data-tab', 'note').props['aria-current'], 'page');
  assert.equal(ui.select('data-filter', 'search').props.value, '');
  assert.equal(ui.select('data-filter', 'from').props.value, '');
  ui.click('data-action', 'return-review');
  assert.equal(ui.select('data-tab', 'review').props['aria-current'], 'page');
  assert.equal(ui.select('data-filter', 'search').props.value, '带伞');
  assert.equal(ui.select('data-filter', 'to').props.value, '2026-01-09');
  assert.equal(ui.select('data-type', 'active').props['aria-pressed'], true);
  assert.equal(ui.select('data-version', 0).props['aria-pressed'], true);
});

test('client reading: 随手记删除复用确认与档案刷新，独立计数不影响日记', async () => {
  const payload = readingPayload();
  const ui = await mountReader(payload, async (url) => {
    if (url.endsWith('/forget')) {
      payload.diary = payload.diary.filter((entry) => entry.id !== 'n1');
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: true, status: 200, json: async () => payload };
  });
  ui.click('data-tab', 'note');
  ui.click('data-action', 'forget');
  assert.equal(ui.requests.length, 1);
  ui.click('data-tab', 'diary');
  assert.equal(ui.select('data-action', 'confirm-forget'), undefined, '切页取消待删除确认');
  ui.click('data-tab', 'note');
  ui.click('data-action', 'forget');
  ui.click('data-action', 'confirm-forget');
  await ui.settle();
  await ui.settle();
  assert.deepEqual(JSON.parse(ui.requests[1].options.body), { id: 'n1' });
  assert.deepEqual(ui.entries(), []);
  assert.match(ui.text(), /还没有随手记/);
  assert.equal(ui.select('data-tab', 'note').props['aria-current'], 'page');
  assert.equal(textOf(ui.select('data-tab', 'note')), '随手记 0');
  assert.equal(textOf(ui.select('data-tab', 'diary')), '日记 2');
});

test('client reading: 五页签窄屏详情可返回列表，切页退出详情且保持唯一当前分类', async () => {
  const ui = await mountReader(essayPayload());
  for (const [tab, id] of [['diary', 'd1'], ['hand', 'h1'], ['note', 'n1'], ['essay', 'e1'], ['review', 'r1']]) {
    ui.click('data-tab', tab);
    assert.ok(ui.select('data-detail', false));
    assert.equal(ui.all('data-tab').filter((node) => node.props['aria-current'] === 'page').length, 1);
    ui.click('data-entry', id);
    assert.ok(ui.select('data-detail', true));
    ui.click('data-action', 'back-list');
    assert.ok(ui.select('data-detail', false));
    assert.equal(ui.select('data-entry', id).props['aria-current'], 'true');
    ui.click('data-entry', id);
    ui.select('data-feiyu-reader', true).props.onKeyDown({ key: 'Escape' });
    ui.render();
    assert.ok(ui.select('data-detail', false));
    ui.click('data-entry', id);
  }
  assert.match(SRC, /\.fy-nav\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(SRC, /\.fy-nav button\s*\{[^}]*white-space:\s*nowrap/);
});

test('client reading: 正文、关键词、双边日期共同筛选，空结果和日期倒置可恢复', async () => {
  const payload = readingPayload();
  payload.diary[0].keywords.push('不会出现在正文里的词');
  const ui = await mountReader(payload);
  ui.input('search', '不会出现在正文里的词');
  assert.deepEqual(ui.entries(), ['d2']);
  ui.input('search', '码头');
  ui.input('from', '2026-01-05');
  ui.input('to', '2026-01-05');
  assert.deepEqual(ui.entries(), ['d1'], '日期边界包含当天');
  ui.input('from', '2026-01-15');
  assert.deepEqual(ui.entries(), []);
  assert.match(ui.text(), /开始日期应不晚于结束日期/);
  assert.match(ui.text(), /没有找到这段记录/);
  ui.click('data-action', 'reset-filters');
  assert.equal(ui.entries().length, 2);
  assert.equal(ui.select('data-filter', 'search').props.value, '');
  assert.equal(ui.select('data-filter', 'from').props.value, '');
  assert.equal(ui.select('data-filter', 'to').props.value, '');
});

test('client reading: 点关键词回到筛选列表；换分类清除前一类的筛选', async () => {
  const ui = await mountReader();
  ui.click('data-entry', 'd2');
  ui.input('from', '2026-01-12');
  ui.click('data-keyword', '码头');
  assert.equal(ui.select('data-detail', false).props.className, 'fy-shell');
  assert.equal(ui.select('data-filter', 'search').props.value, '码头');
  assert.equal(ui.select('data-filter', 'from').props.value, '');
  assert.deepEqual(ui.entries(), ['d2', 'd1']);
  ui.click('data-tab', 'hand');
  assert.equal(ui.select('data-filter', 'search').props.value, '');
  assert.deepEqual(ui.entries(), ['h2', 'h1']);
});

test('client reading: 手写笺仅改显示名，按后端文件倒序展示，无日期、不显示日记删除控件', async () => {
  const ui = await mountReader();
  ui.click('data-tab', 'hand');
  assert.equal(textOf(ui.select('data-tab', 'hand')), '手写笺 2');
  assert.deepEqual(ui.entries(), ['h2', 'h1']);
  assert.equal(ui.select('data-filter', 'from'), undefined, '没有日期的手写笺不占用日期筛选空间');
  assert.equal(ui.select('data-filter', 'to'), undefined);
  assert.match(ui.reading(), /未注明日期/);
  assert.match(ui.reading(), /来自 手记.md/);
  assert.match(ui.reading(), /新写的一张短笺/);
  assert.equal(ui.select('data-action', 'forget'), undefined);
  ui.input('search', '云');
  assert.deepEqual(ui.entries(), ['h1']);
  assert.match(ui.reading(), /旧纸上画着一朵云/);
});

test('client reading: 日记正反向关联与后来回望可直接打开', async () => {
  const ui = await mountReader();
  assert.ok(ui.select('data-diary', 'd1'), '后续篇能回原篇');
  ui.click('data-diary', 'd1');
  assert.match(ui.reading(), /后来的日记/);
  assert.ok(ui.select('data-diary', 'd2'), '原篇能读后续');
  assert.ok(ui.select('data-review', 'r1'));
  assert.ok(ui.select('data-review', 'r3'), '旧版引用过原篇的已撤回回望仍能找到');
  ui.click('data-review', 'r1');
  assert.match(ui.reading(), /后来再看那盏灯/);
  assert.match(ui.reading(), /修订历史/);
});

test('client reading: 更正和缺失关联不混淆，来源缺失不会抛错', async () => {
  const payload = readingPayload();
  payload.diary[0].link.type = 'correction';
  const ui = await mountReader(payload);
  assert.match(ui.reading(), /更正了这篇/);
  ui.click('data-diary', 'd1');
  assert.match(ui.reading(), /后来更正/);
  payload.diary[2].link = { id: 'absent', type: 'followup' };
  ui.render();
  assert.match(ui.reading(), /关联日记已不可用/);
  ui.click('data-tab', 'review');
  ui.click('data-entry', 'r2');
  assert.match(ui.reading(), /来源日记已不可用/);
  assert.equal(ui.select('data-source', 'missing'), undefined);
});

test('client reading: 阅读原稿与最新修订时，正文与引用来源同时切换', async () => {
  const ui = await mountReader();
  ui.click('data-tab', 'review');
  assert.match(ui.reading(), /后来再看那盏灯/);
  assert.ok(ui.select('data-source', 'd2'));
  ui.click('data-version', 0);
  assert.match(ui.reading(), /原来只是等一盏灯/);
  assert.match(ui.reading(), /正在阅读旧版本/);
  assert.equal(ui.select('data-source', 'd2'), undefined);
  assert.equal(ui.select('data-version', 0).props['aria-pressed'], true);
  ui.click('data-history-version', 1);
  assert.match(ui.reading(), /后来再看那盏灯/);
  assert.doesNotMatch(ui.reading(), /正在阅读旧版本/);
  assert.equal(ui.select('data-version', 1).props['aria-pressed'], true);
});

test('client reading: 回望来源往返保留筛选与原稿位置，来源正文参与关键词和日期筛选', async () => {
  const ui = await mountReader();
  ui.click('data-tab', 'review');
  ui.input('search', '雨后的码头');
  ui.input('from', '2026-01-05');
  ui.input('to', '2026-01-05');
  assert.deepEqual(ui.entries(), ['r1']);
  ui.click('data-version', 0);
  ui.click('data-source', 'd1');
  assert.match(ui.reading(), /雨后的码头很安静/);
  assert.ok(ui.select('data-action', 'return-review'));
  assert.equal(ui.select('data-tab', 'diary').props['aria-current'], 'page');
  ui.click('data-action', 'return-review');
  assert.equal(ui.select('data-tab', 'review').props['aria-current'], 'page');
  assert.match(ui.reading(), /原来只是等一盏灯/);
  assert.equal(ui.select('data-version', 0).props['aria-pressed'], true);
  assert.equal(ui.select('data-filter', 'search').props.value, '雨后的码头');
  assert.equal(ui.select('data-filter', 'to').props.value, '2026-01-05');
});

test('client reading: 待复核、撤回、全局回顾有明确状态，撤回仍可读原稿', async () => {
  const ui = await mountReader();
  ui.click('data-tab', 'review');
  ui.click('data-type', 'needsReview');
  assert.deepEqual(ui.entries(), ['r2']);
  assert.match(ui.reading(), /全局回顾/);
  assert.doesNotMatch(ui.reading(), /第 0 组/);
  assert.match(ui.reading(), /旧稿待复核/);
  ui.click('data-type', 'withdrawn');
  assert.deepEqual(ui.entries(), ['r3']);
  assert.match(ui.reading(), /这条回望已撤回/);
  assert.match(ui.reading(), /撤回：那只是一次偶然/);
  ui.click('data-version', 0);
  assert.match(ui.reading(), /我曾经猜得太快/);
  assert.equal(ui.select('data-action', 'forget'), undefined);
});

test('client reading: 窄面板有详情、返回列表和 Escape，焦点目标随导航变化', async () => {
  const ui = await mountReader();
  ui.click('data-entry', 'd1');
  assert.ok(ui.select('data-detail', true));
  let focused = 0;
  ui.select('data-reading-title', true).props.ref({ focus() { focused++; } });
  assert.equal(focused, 1);
  ui.click('data-action', 'back-list');
  assert.ok(ui.select('data-detail', false));
  ui.select('data-entry', 'd1').props.ref({ focus() { focused++; } });
  assert.equal(focused, 2);
  ui.click('data-entry', 'd2');
  ui.select('data-feiyu-reader', true).props.onKeyDown({ key: 'Escape' });
  ui.render();
  assert.ok(ui.select('data-detail', false));
  assert.match(SRC, /@container\(max-width:880px\)/);
  assert.match(SRC, /prefers-reduced-motion:no-preference/);
});

test('client reading: 手记和回望读取异常不妨碍日记，切页显示读取失败而非空档案', async () => {
  const payload = readingPayload();
  payload.handNotes = [];
  payload.reviews = [];
  payload.handNotesError = true;
  payload.reviewsError = true;
  const ui = await mountReader(payload);
  assert.match(ui.reading(), /后来那盏灯又亮了/);
  assert.match(ui.text(), /手写笺暂时读不到/);
  assert.match(ui.text(), /回望暂时读不到/);
  ui.click('data-tab', 'hand');
  assert.match(ui.reading(), /暂时读不到这部分/);
  assert.doesNotMatch(ui.text(), /还没有手写笺/);
  ui.click('data-tab', 'review');
  assert.match(ui.reading(), /暂时读不到这部分/);
  ui.click('data-tab', 'diary');
  assert.match(ui.reading(), /后来那盏灯又亮了/);
});

test('client reading: 刷新失败保留已读内容，恢复后保留有效选择并刷新真实正文', async () => {
  const payload = readingPayload();
  let offline = false;
  const ui = await mountReader(payload, async () => ({ ok: !offline, status: offline ? 503 : 200, json: async () => payload }));
  ui.click('data-entry', 'd1');
  offline = true;
  ui.click('data-action', 'refresh');
  await ui.settle();
  assert.match(ui.text(), /读不到档案：HTTP 503/);
  assert.match(ui.reading(), /雨后的码头很安静/);
  offline = false;
  payload.diary[2].text = '刷新后出现的真实正文。';
  ui.click('data-action', 'refresh');
  await ui.settle();
  assert.match(ui.reading(), /刷新后出现的真实正文/);
  assert.doesNotMatch(ui.text(), /读不到档案/);
  assert.equal(ui.requests.length, 3);
});

test('client reading: 刷新后版本缩短或条目删除，不保留越界版本和幽灵选中项', async () => {
  const payload = readingPayload();
  const ui = await mountReader(payload);
  ui.click('data-tab', 'review');
  ui.click('data-version', 1);
  payload.reviews[0].versions.pop();
  ui.click('data-action', 'refresh');
  await ui.settle();
  assert.match(ui.reading(), /原来只是等一盏灯/);
  payload.reviews.shift();
  ui.click('data-action', 'refresh');
  await ui.settle();
  assert.match(ui.reading(), /全局回顾/);
  assert.equal(ui.select('data-entry', 'r1'), undefined);
});

test('client reading: 删除需要二次确认，切换记录取消确认，写入失败原文仍在', async () => {
  const payload = readingPayload();
  const ui = await mountReader(payload, async (url) => url.endsWith('/forget')
    ? { ok: false, status: 500, json: async () => ({ error: '虚构写入失败' }) }
    : { ok: true, status: 200, json: async () => payload });
  ui.click('data-action', 'forget');
  assert.equal(ui.requests.length, 1, '第一次点击不得发删除请求');
  assert.ok(ui.select('data-action', 'confirm-forget'));
  ui.click('data-entry', 'd1');
  assert.equal(ui.select('data-action', 'confirm-forget'), undefined);
  ui.click('data-action', 'forget');
  ui.click('data-action', 'confirm-forget');
  await ui.settle();
  assert.match(ui.text(), /删不掉：虚构写入失败/);
  assert.match(ui.reading(), /雨后的码头很安静/);
  assert.ok(ui.select('data-entry', 'd1'));
  assert.equal(ui.requests[1].options.method, 'POST');
  assert.deepEqual(JSON.parse(ui.requests[1].options.body), { id: 'd1' });
  assert.ok(ui.select('data-action', 'confirm-forget'), '失败后允许重试');
});

test('client reading: 删除进行中禁重复提交，成功后以宿主刷新结果更新正文与回望', async () => {
  let payload = readingPayload();
  let complete;
  const ui = await mountReader(payload, (url) => url.endsWith('/forget')
    ? new Promise((resolve) => { complete = resolve; })
    : Promise.resolve({ ok: true, status: 200, json: async () => payload }));
  ui.click('data-action', 'forget');
  ui.click('data-action', 'confirm-forget');
  assert.equal(ui.select('data-action', 'confirm-forget').props.disabled, true);
  assert.equal(ui.select('data-action', 'refresh').props.disabled, true);
  payload = { ...payload, count: 2, diary: payload.diary.filter((entry) => entry.id !== 'd2'), reviews: [] };
  complete({ ok: true, status: 200, json: async () => ({ ok: true, removed: true }) });
  await ui.settle();
  await ui.settle();
  assert.deepEqual(ui.entries(), ['d1']);
  assert.equal(ui.select('data-entry', 'd2'), undefined);
  assert.equal(ui.select('data-review', 'r1'), undefined);
  assert.equal(ui.requests.length, 3, '初读、删除、重新获取服务端状态');
});

test('client reading: 删除非 JSON 错误仍明确报 HTTP 状态，只读态禁删除而保留导出诊断', async () => {
  const payload = readingPayload();
  const ui = await mountReader(payload, async (url) => url.endsWith('/forget')
    ? { ok: false, status: 502, json: async () => { throw new SyntaxError('虚构代理响应'); } }
    : { ok: true, status: 200, json: async () => payload });
  ui.click('data-action', 'forget');
  ui.click('data-action', 'confirm-forget');
  await ui.settle();
  assert.match(ui.text(), /删不掉：HTTP 502/);
  payload.degraded = true;
  ui.click('data-action', 'refresh');
  await ui.settle();
  assert.equal(ui.select('data-action', 'confirm-forget').props.disabled, true);
  assert.match(ui.text(), /档案处于只读状态/);
  assert.ok(ui.select('data-action', 'export'));
  assert.match(textOf(ui.select('data-action', 'diagnostics')), /judge_skip/);
});

test('client reading: 无内容分类为空状态，长正文和 HTML 字符以文本节点保留', async () => {
  const payload = readingPayload();
  payload.handNotes = [];
  payload.reviews = [];
  payload.diary[0].text = '<img onerror="虚构字符">\n\n' + '一段很长的虚构正文'.repeat(80);
  const ui = await mountReader(payload);
  assert.match(ui.reading(), /<img onerror="虚构字符">/);
  assert.match(ui.reading(), new RegExp('一段很长的虚构正文'.repeat(80)));
  assert.equal(nodesOf(ui.render()).some((node) => node.type === 'img' || node.props.dangerouslySetInnerHTML), false);
  ui.click('data-tab', 'hand');
  assert.match(ui.text(), /还没有手写笺/);
  ui.click('data-tab', 'review');
  assert.match(ui.text(), /还没有回望草稿/);
});

test('client reading: 502 条日记中切换正文回顶，列表位置不随正文或普通重渲染改变', async () => {
  const payload = readingPayload();
  payload.diary.push(...Array.from({ length: 500 }, (_, index) => ({
    id: `bulk-${index}`, date: '2026-01-10', kind: 'chat', keywords: [],
    text: `虚构日记第 ${index} 篇。\n\n${'这是用于滚动验证的虚构段落。\n\n'.repeat(25)}`,
  })));
  payload.count = payload.diary.length;
  const ui = await mountReader(payload);
  assert.equal(ui.entries().length, 502);
  let selected = { offsetTop: 0, offsetHeight: 90 };
  const list = { clientHeight: 300, scrollTop: 0, querySelector: () => selected };
  const body = { clientHeight: 400, scrollTop: 0 };
  ui.select('data-scroll', 'list').props.ref(list);
  ui.select('data-scroll', 'reading').props.ref(body);
  list.scrollTop = 18000;
  ui.select('data-scroll', 'list').props.onScroll({ currentTarget: list });
  selected = { offsetTop: 18020, offsetHeight: 90 };
  body.scrollTop = 900;
  ui.click('data-entry', 'bulk-430');
  ui.select('data-scroll', 'list').props.ref(list);
  ui.select('data-scroll', 'reading').props.ref(body);
  assert.equal(list.scrollTop, 18000);
  assert.equal(body.scrollTop, 0);

  body.scrollTop = 800;
  list.scrollTop = 18400;
  ui.select('data-scroll', 'list').props.onScroll({ currentTarget: list });
  ui.render();
  ui.select('data-scroll', 'list').props.ref(list);
  ui.select('data-scroll', 'reading').props.ref(body);
  assert.equal(list.scrollTop, 18400, '普通重渲染不把列表拉回旧选中条目');
  assert.equal(body.scrollTop, 800, '普通重渲染不清空阅读进度');

  selected = { offsetTop: 18420, offsetHeight: 90 };
  ui.click('data-entry', 'bulk-431');
  ui.select('data-scroll', 'list').props.ref(list);
  ui.select('data-scroll', 'reading').props.ref(body);
  assert.equal(list.scrollTop, 18400);
  assert.equal(body.scrollTop, 0);
  ui.input('search', '虚构日记第 499 篇');
  selected = { offsetTop: 6, offsetHeight: 90 };
  ui.select('data-scroll', 'list').props.ref(list);
  assert.deepEqual(ui.entries(), ['bulk-499']);
  assert.equal(list.scrollTop, 0, '筛选后从可见结果开始');
});

test('client reading: 窄屏隐藏不丢列表位置，返回后原条目可见，返回栏不随正文滚动', async () => {
  const ui = await mountReader();
  let selected = { offsetTop: 0, offsetHeight: 90 };
  const list = { clientHeight: 240, scrollTop: 0, querySelector: () => selected };
  ui.select('data-scroll', 'list').props.ref(list);
  list.scrollTop = 12000;
  ui.select('data-scroll', 'list').props.onScroll({ currentTarget: list });
  selected = { offsetTop: 12030, offsetHeight: 90 };
  ui.click('data-entry', 'd1');
  const reading = ui.select('aria-label', '阅读正文');
  assert.ok(nodesOf(reading.children[0]).some((node) => node.props['data-action'] === 'back-list'));
  assert.equal(nodesOf(ui.select('data-scroll', 'reading')).some((node) => node.props['data-action'] === 'back-list'), false);
  list.clientHeight = 0;
  list.scrollTop = 0;
  ui.select('data-scroll', 'list').props.onScroll({ currentTarget: list });
  ui.select('data-scroll', 'list').props.ref(list);
  ui.click('data-action', 'back-list');
  list.clientHeight = 240;
  ui.select('data-scroll', 'list').props.ref(list);
  assert.equal(list.scrollTop, 12000);
  assert.ok(selected.offsetTop >= list.scrollTop);
  assert.ok(selected.offsetTop + selected.offsetHeight <= list.scrollTop + list.clientHeight);
  let focused = false;
  ui.select('data-entry', 'd1').props.ref({ focus(options) { focused = options.preventScroll; } });
  assert.equal(focused, true, '焦点归还不滚动宿主或覆盖恢复位置');
});

test('client reading: 从回望到来源再返回，恢复回望列表的原滚动位置', async () => {
  const ui = await mountReader();
  ui.click('data-tab', 'review');
  const list = { clientHeight: 240, scrollTop: 0, querySelector: () => ({ offsetTop: 120, offsetHeight: 80 }) };
  ui.select('data-scroll', 'list').props.ref(list);
  list.scrollTop = 100;
  ui.select('data-scroll', 'list').props.onScroll({ currentTarget: list });
  ui.click('data-source', 'd1');
  ui.select('data-scroll', 'list').props.ref(list);
  ui.click('data-action', 'return-review');
  ui.select('data-scroll', 'list').props.ref(list);
  assert.equal(list.scrollTop, 100);
  assert.equal(ui.select('data-tab', 'review').props['aria-current'], 'page');
});

test('client reading: 原话仅在契约有 quote 时提供默认折叠的原文片段', async () => {
  const payload = readingPayload();
  payload.diary[0].quote = '我们沿着码头走回去。';
  const ui = await mountReader(payload);
  const quote = ui.select('data-action', 'quote');
  assert.equal(quote.type, 'details');
  assert.notEqual(quote.props.open, true, '默认折叠');
  assert.match(textOf(quote), /当时的原话片段/);
  assert.equal(nodesOf(quote).find((node) => node.type === 'blockquote').children[0], payload.diary[0].quote);
  ui.click('data-entry', 'd1');
  assert.equal(ui.select('data-action', 'quote'), undefined);
  assert.doesNotMatch(ui.reading(), /当时的原话片段/);
});

function retainedPayload() {
  const payload = readingPayload();
  payload.reviews.push({ id: 'r4', group: 0, status: 'retained', versions: [
    { kind: '感想', stage: '留给以后', ids: ['d1', 'd2'], text: '我想记得先听完一件事，再下判断。' },
  ] });
  return payload;
}

test('client retained: 已留下独立筛选且不计入草稿数，原稿和其余状态全部保留', async () => {
  const ui = await mountReader(retainedPayload());
  ui.click('data-tab', 'review');
  assert.deepEqual(ui.entries(), ['r1', 'r2', 'r3', 'r4']);
  assert.equal(textOf(ui.select('data-tab', 'review')), '回望 4', '导航角标表示回望总数');
  assert.equal(ui.select('data-tab', 'review').props.title, '4 条回望：3 条草稿，1 条已留下');
  assert.match(textOf(ui.select('className', 'fy-list-meta')), /3 条草稿 · 1 条已留下/);
  assert.match(textOf(ui.select('data-entry', 'r4')), /已留下/);
  ui.click('data-type', 'retained');
  assert.deepEqual(ui.entries(), ['r4']);
  assert.match(textOf(ui.select('className', 'fy-list-meta')), /1 条已留下/);
  ui.click('data-type', 'active');
  assert.deepEqual(ui.entries(), ['r1']);
  assert.match(ui.reading(), /回望是草稿/);
  ui.click('data-version', 0);
  assert.match(ui.reading(), /原来只是等一盏灯/);
  ui.click('data-type', 'needsReview');
  assert.deepEqual(ui.entries(), ['r2']);
  ui.click('data-type', 'withdrawn');
  assert.deepEqual(ui.entries(), ['r3']);
});

test('client retained: 阅读说明保留当时性和可改变性，关联来源可往返且无编辑请求', async () => {
  const ui = await mountReader(retainedPayload());
  ui.click('data-tab', 'review');
  ui.click('data-type', 'retained');
  assert.match(ui.reading(), /回望 \/ 已留下/);
  assert.match(ui.reading(), /留给以后/);
  assert.match(ui.reading(), /我当时的理解/);
  assert.match(ui.reading(), /相关时会想起/);
  assert.match(ui.reading(), /修正或放下/);
  assert.match(ui.reading(), /不是定论/);
  assert.doesNotMatch(ui.reading(), /整理草稿|回望是草稿/);
  assert.equal(ui.select('data-action', 'forget'), undefined);
  assert.ok(ui.select('data-source', 'd1'));
  assert.ok(ui.select('data-source', 'd2'));
  ui.input('search', '雨后的码头');
  ui.input('from', '2026-01-05');
  ui.input('to', '2026-01-05');
  assert.deepEqual(ui.entries(), ['r4']);
  ui.click('data-source', 'd1');
  assert.match(ui.reading(), /雨后的码头很安静/);
  ui.click('data-action', 'return-review');
  assert.equal(ui.select('data-type', 'retained').props['aria-pressed'], true);
  assert.equal(ui.select('data-filter', 'search').props.value, '雨后的码头');
  assert.equal(ui.select('data-filter', 'to').props.value, '2026-01-05');
  assert.match(ui.reading(), /我想记得先听完一件事/);
  assert.equal(ui.requests.length, 1);
  assert.equal(ui.requests[0].url, '/feiyu-notes/state');
});

test('client retained: 日记关联角标同步为已留下，原组和修订历史仍可读', async () => {
  const payload = retainedPayload();
  payload.reviews[3].group = 1;
  payload.reviews[3].versions.push({ kind: '感想', stage: '留给以后', ids: ['d1'], text: '我想先听完整，再慢慢确认。' });
  const ui = await mountReader(payload);
  const related = ui.select('aria-label', '关联与历史');
  const keptLink = nodesOf(related).find((node) => node.props['data-review'] === 'r4');
  assert.ok(keptLink);
  const keptRow = nodesOf(related).find((node) => node.props.className === 'fy-side-item'
    && nodesOf(node).some((child) => child.props['data-review'] === 'r4'));
  assert.match(textOf(keptRow), /已留下/);
  assert.doesNotMatch(textOf(keptRow), /草稿/);
  ui.click('data-review', 'r4');
  assert.match(ui.reading(), /第 1 组/);
  assert.match(ui.reading(), /我想先听完整/);
  ui.click('data-version', 0);
  assert.match(ui.reading(), /正在阅读旧版本/);
  assert.match(ui.reading(), /我想记得先听完一件事/);
  assert.match(ui.reading(), /不是定论/);
  assert.equal(ui.select('data-version', 0).props['aria-pressed'], true);
});

test('client retained: 无已留下记录时可筛选空集，不生成虚假理解，原草稿统计不变', async () => {
  const ui = await mountReader();
  ui.click('data-tab', 'review');
  assert.equal(ui.select('data-tab', 'review').props.title, '3 条回望：3 条草稿，0 条已留下');
  assert.match(textOf(ui.select('className', 'fy-list-meta')), /3 条回望/);
  ui.click('data-type', 'retained');
  assert.deepEqual(ui.entries(), []);
  assert.match(ui.text(), /没有找到这段记录/);
  assert.match(textOf(ui.select('className', 'fy-list-meta')), /0 条已留下/);
  assert.doesNotMatch(ui.reading(), /这是我当时的理解/);
  ui.click('data-type', 'all');
  assert.deepEqual(ui.entries(), ['r1', 'r2', 'r3']);
});

function revisitPayload() {
  const payload = retainedPayload();
  payload.reviews[3].origin = 'revisit';
  payload.reviews[3].versions.push({ kind: '感想', stage: '留给以后', ids: ['d1'], text: '后来，我把这份理解改成先问清楚。' });
  payload.reviews.push(
    { id: 'r5', group: 0, origin: 'revisit', status: 'needsReview', versions: [
      { kind: '感想', stage: '留给以后', ids: ['d2'], text: '这份理解需要重新看过再说。' },
    ] },
    { id: 'r6', group: 0, origin: 'revisit', status: 'withdrawn', versions: [
      { kind: '感想', stage: '留给以后', ids: ['d2'], text: '我曾以为每盏灯都会等人。' },
      { kind: '撤回', stage: '留给以后', ids: ['d2'], text: '这次先放下关于灯的猜测。' },
    ] },
  );
  return payload;
}

test('client revisit: 同为 group 0，列表、详情和历史按 origin 区分自主回望与全局回顾', async () => {
  const ui = await mountReader(revisitPayload());
  ui.click('data-tab', 'review');
  assert.match(textOf(ui.select('data-entry', 'r2')), /全局回顾/);
  for (const id of ['r4', 'r5', 'r6']) {
    assert.match(textOf(ui.select('data-entry', id)), /自主回望/);
    assert.doesNotMatch(textOf(ui.select('data-entry', id)), /全局回顾/);
  }
  ui.click('data-entry', 'r4');
  assert.match(ui.reading(), /回望 \/ 自主回望/);
  assert.match(ui.reading(), /后来，我把这份理解改成先问清楚/);
  assert.match(ui.reading(), /回望来源 自主回望/);
  assert.doesNotMatch(ui.reading(), /全局回顾|整理位置|整理草稿/);
  ui.click('data-version', 0);
  assert.match(ui.reading(), /自主回望/);
  assert.match(ui.reading(), /正在阅读旧版本/);
  assert.match(ui.reading(), /我想记得先听完一件事/);
  ui.click('data-entry', 'r2');
  assert.match(ui.reading(), /全局回顾/);
  assert.match(ui.reading(), /整理草稿/);
  assert.doesNotMatch(ui.reading(), /自主回望/);
});

test('client revisit: 待复核和已放下的理解不混入整理草稿统计或说明', async () => {
  const ui = await mountReader(revisitPayload());
  ui.click('data-tab', 'review');
  assert.equal(ui.select('data-tab', 'review').props.title, '6 条回望：3 条草稿，1 条已留下');
  assert.match(textOf(ui.select('className', 'fy-list-meta')), /6 条回望 · 3 条草稿/);
  ui.click('data-type', 'needsReview');
  assert.deepEqual(ui.entries(), ['r2', 'r5']);
  ui.click('data-entry', 'r5');
  assert.match(ui.reading(), /这份理解待复核/);
  assert.match(ui.reading(), /暂不作为当前判断/);
  assert.doesNotMatch(ui.reading(), /草稿|旧稿|全局回顾/);
  ui.click('data-type', 'withdrawn');
  assert.deepEqual(ui.entries(), ['r3', 'r6']);
  assert.match(textOf(ui.select('data-entry', 'r6')), /已放下/);
  ui.click('data-entry', 'r6');
  assert.match(ui.reading(), /这份理解已放下/);
  assert.match(ui.reading(), /不再作为当前判断/);
  assert.match(textOf(ui.select('data-history-version', 1)), /放下理由/);
  assert.doesNotMatch(ui.reading(), /草稿|全局回顾|已撤回|撤回理由/);
  ui.click('data-version', 0);
  assert.match(ui.reading(), /我曾以为每盏灯都会等人/);
  assert.match(ui.reading(), /自主回望/);
  ui.click('data-entry', 'r3');
  assert.match(ui.reading(), /已撤回/);
  assert.match(textOf(ui.select('data-history-version', 1)), /撤回理由/);
});

test('client revisit: 日记关联角标和来源往返保持自主回望身份', async () => {
  const ui = await mountReader(revisitPayload());
  const related = ui.select('aria-label', '关联与历史');
  for (const [id, status] of [['r4', '已留下'], ['r5', '待复核'], ['r6', '已放下']]) {
    const row = nodesOf(related).find((node) => node.props.className === 'fy-side-item'
      && nodesOf(node).some((child) => child.props['data-review'] === id));
    assert.match(textOf(row), /自主回望/);
    assert.match(textOf(row), new RegExp(status));
    assert.doesNotMatch(textOf(row), /全局回顾|草稿/);
  }
  ui.click('data-review', 'r5');
  ui.click('data-source', 'd2');
  ui.click('data-action', 'return-review');
  assert.match(ui.reading(), /自主回望/);
  assert.match(ui.reading(), /这份理解待复核/);
  assert.doesNotMatch(ui.reading(), /全局回顾|整理草稿/);
  assert.equal(ui.requests.length, 1, '仅从已获取的虚构状态中导航');
});
