/**
 * Host 接线冒烟测试 —— 用一个假 ctx 把整个插件跑起来，不需要真的 DSH。
 *
 * 这一组测试存在的意义：注入点、事件签名、闸门、带外队列、写盘
 * 这几处任何一处接错，都是"静默失效"（不报错、就是不记）。
 * 假 ctx 能在几毫秒内把整条链路验一遍。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile, stat } from 'node:fs/promises';
import { existsSync, watch } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { apply } from '../src/host/index.mjs';
import { archiveToFiles, createEmptyArchive, ensurePersonaStructure, normalizeDiaryEntry, packArchive, entryRef } from '../src/core/archive.mjs';
import { zipSync, unzipSync } from '../src/core/zip.mjs';
import { queryHasSubstance, looksLikeWork } from '../src/core/recall.mjs';

const NOW = Date.now();

/** 用例的数据目录约定：临时根目录下的 feiyu-notes */
const dataDirFor = (home) => path.join(home, 'feiyu-notes');

/** 当月日记文件名（写盘按本地月份分片） */
const monthFile = (now = Date.now()) => {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}.jsonl`;
};

const GOOD_REPLY = JSON.stringify({
  skip: false,
  diary: {
    text: '今天我没问清语言就动手了，是我的错。',
    tags: ['代码', '沟通失误'],
    kind: 'failure',
    salience: 0.75,
    resolved: false,
  },
  relationship: {
    nickname: '肥鱼',
    familiarityDelta: 0.02,
    traits: [{ key: '动手前', value: '动手前先问清前提', delta: 1 }],
    grievances: [{ what: '没问清语言就动手', intensity: 0.6, resolved: false }],
  },
  forget: [],
});

/** 搭一个最小可用的假 Harness */
function makeHarness(reply = GOOD_REPLY) {
  const handlers = new Map();
  const provided = new Map();
  const disposers = [];
  const agents = [];
  let lastRequest = null;
  let streamCalls = 0;
  let summaryCalls = 0;
  let llmReply = reply;
  // 「记不记」那一次极短判断 —— 跟固化分开数
  let judgeCalls = 0;
  let lastJudgeRequest = null;
  // 判断默认回"记"，这样老用例（不关心判断）不用改
  let judgeReply = 'yes 测试环境默认记';

  /**
   * 假的 webServer —— 记录面板注册的路由，测试可以直接驱动它们。
   *
   * 有它之后，**每个** host 测试都会真的跑一遍面板接口注册，
   * 所以"注册路由把插件搞挂了"这种错会被所有用例一起抓到。
   */
  const routes = new Map();
  const requests = [];
  const webServer = {
    register(route) {
      const key = `${route.kind}:${route.path}`;
      if (routes.has(key)) throw new Error(`route 重复注册：${key}`);
      routes.set(key, route);
      return () => routes.delete(key);
    },
  };

  /**
   * 假的 tools 服务 —— 记录注册的工具，测试可以直接调 `execute`。
   * 同样让每个 host 测试都跑一遍工具注册。
   */
  const tools = new Map();
  const toolsService = {
    register(def) {
      if (tools.has(def.name)) throw new Error(`tool 重复注册：${def.name}`);
      tools.set(def.name, def);
      return () => tools.delete(def.name);
    },
  };

  const llm = {
    stream(opts) {
      requests.push(opts);
      // ⚠️ 现在一次"记不记"要走**两次**模型调用：
      //   1. 判断（judge.mjs）—— 极短，只问 yes/no
      //   2. 固化（consolidate.mjs）—— 产出日记
      //
      // 所以这个假 llm 得把两者分开数。**streamCalls 只数固化** ——
      // 原来那批断言（"该调用模型" / "不该调用模型"）说的都是固化。
      const isJudge = typeof opts?.system === 'string' && opts.system.includes('你是这条鱼的记性');

      //   3. 写 summary（SUMMARY_SYSTEM）—— 补总结那次调用
      //
      // 它也是模型请求，但它不是固化。混在一起会让「只调了一次」这类断言失真。
      const isSummary = typeof opts?.system === 'string' && opts.system.includes('你在给日记写索引');
      if (isSummary) {
        summaryCalls += 1;
        const body = opts?.messages?.[0]?.content?.[0]?.text ?? '';
        const entries = [...String(body).matchAll(/^(d_[0-9A-Za-z_]+)\n([^\n]+)/gm)];
        const payload = JSON.stringify({
          items: entries.map(([, id, text]) => ({ id, summary: text.slice(0, 12) })),
        });
        return (async function* gen() {
          yield { type: 'text-delta', index: 0, text: payload };
          yield { type: 'finish', reason: 'stop' };
        })();
      }
      if (isJudge) {
        judgeCalls += 1;
        lastJudgeRequest = opts;
        const verdict = judgeReply;
        return (async function* gen() {
          yield { type: 'text-delta', index: 0, text: verdict };
          yield { type: 'finish', reason: 'stop' };
        })();
      }

      streamCalls += 1;
      lastRequest = opts;
      const text = llmReply;
      return (async function* gen() {
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };

  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    get(n) {
      if (n === 'llm') return llm;
      if (n === 'webServer') return webServer;
      if (n === 'tools') return toolsService;
      if (n === 'agentDefaultModel') {
        return {
          currentSelection: () => ({
            provider: 'deepseek-account',
            model: 'deepseek-flash',
            reasoningEffort: 'low',
          }),
        };
      }
      return undefined;
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return d;
    },
    /**
     * 简化版 Cordis inject：依赖都在就立刻回调，缺一个就永远不回调。
     * 真实 Cordis 会在服务就绪时异步回调；测试只关心"在/不在"两种情形。
     */
    inject(deps, cb) {
      const scope = {};
      for (const d of deps) {
        const v = ctx.get(d);
        if (v === undefined) return { dispose() {} };
        scope[d] = v;
      }
      scope.effect = ctx.effect;
      const d = cb(scope);
      if (typeof d === 'function') disposers.push(d);
      return { dispose() {} };
    },
    on(n, fn) {
      handlers.set(n, [...(handlers.get(n) ?? []), fn]);
      return () => {};
    },
    provide(n, v) {
      provided.set(n, v);
    },
    agents: { list: () => [...agents] },
  };

  const emit = (n, ...args) => {
    for (const h of handlers.get(n) ?? []) h(...args);
  };

  const makeAgent = (id) => {
    const sections = [];
    const contexts = [];
    const agent = {
      id,
      sections,
      contexts,
      ctx: {
        inject(_services, cb) {
          const scope = {
            systemPrompt: {
              getSectionOrder: () => 0,
              section(s) {
                sections.push(s);
                return () => {};
              },
              context(s) {
                contexts.push(s);
                return () => {};
              },
            },
          };
          cb(scope);
          return { dispose() {} };
        },
      },
    };
    agents.push(agent);
    return agent;
  };

  const h = {
    ctx,
    emit,
    makeAgent,
    provided,
    disposers,
    routes,
    tools,
    requests,
    /** 驱动一条已注册的面板路由，模拟一次 HTTP 请求 */
    async callRoute(routePath, { method = 'GET', body, headers } = {}) {
      const route = [...routes.values()].find((r) => r.path === routePath);
      if (route === undefined) throw new Error(`没有注册路由 ${routePath}（现有：${[...routes.keys()].join(', ')}）`);
      const req = (async function* gen() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8');
      })();
      req.method = method;
      // 默认模拟**同源 + application/json** 的面板请求 ——
      // 写接口现在要校验这两样（审计报告 F3：跨站 text/plain POST 能删光记忆）。
      req.headers = {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1:1234',
        host: '127.0.0.1:1234',
        'sec-fetch-site': 'same-origin',
        ...(headers ?? {}),
      };
      const res = {
        statusCode: 0,
        headers: {},
        body: undefined,
        setHeader(k, v) {
          this.headers[String(k).toLowerCase()] = v;
        },
        end(data) {
          this.body = data;
        },
      };
      await route.handler(req, res);
      return res;
    },
    getLastRequest: () => lastRequest,
    getStreamCalls: () => streamCalls,
    getSummaryCalls: () => summaryCalls,
    // 「记不记」那次判断的计数和请求 —— 跟固化分开
    getJudgeCalls: () => judgeCalls,
    getLastJudgeRequest: () => lastJudgeRequest,
    setJudgeReply: (r) => {
      judgeReply = r;
    },
    setReply: (r) => {
      llmReply = r;
    },
  };
  return h;
}

const userEvent = (text, seq = 1) => ({
  type: 'user/message',
  seq,
  time: NOW,
  data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
});

async function waitFor(pred, timeout = 4000) {
  const t0 = Date.now();
  for (;;) {
    if (await pred()) return true;
    if (Date.now() - t0 > timeout) return false;
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** 每个用例一个独立的 DSH_HOME，互不干扰 */
async function withHome(fn, { seed } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), 'feiyu-test-'));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    if (seed !== undefined) {
      const dir = path.join(home, 'feiyu-notes');
      await mkdir(dir, { recursive: true });
      for (const f of archiveToFiles(seed)) {
        const target = path.join(dir, f.name);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, f.data, 'utf8');
      }
    }
    return await fn(home);
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
    // 尽力清理即可。插件可能还有一次写盘在收尾，抢跑会 ENOTEMPTY ——
    // 临时目录留着不影响任何事，测试不该因为这个变红。
    try {
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // 忽略
    }
  }
}

/* ───────────────────────── 主链路 ───────────────────────── */

test('host: 有旧日记待补时，静默回合也不请求摘要、判断或固化', async () => {
  const seed = createEmptyArchive(NOW);
  seed.diary.push(normalizeDiaryEntry({ id: 'd_old', text: '尚未建立索引', created_at: NOW }));
  await withHome(async home => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), includePersona: false });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();
    const agent = h.makeAgent('whaletime-rest');
    h.emit('agent/created', { agent });
    for (const kind of ['schedule:whaletime', 'whaletime:rest']) {
      h.emit('session/event', { id: agent.id }, { type: 'user/message', data: {
        source: { kind }, content: [{ type: 'text', text: '定时唤醒 · 静默' }],
      } });
      h.emit('agent/turn-stopping', { agent });
      await svc.snapshot();
    }
    assert.equal(h.requests.length, 0);
    h.emit('session/event', { id: agent.id }, userEvent('你好', 5));
    h.emit('agent/turn-stopping', { agent });
    await svc.snapshot();
    assert.ok(await waitFor(() => h.getSummaryCalls() === 1));
  }, { seed });
});

test('host: 连续三批没有有效摘要后，后续真人回合不重复启动补摘要', async () => {
  const seed = createEmptyArchive(NOW);
  // 模型桩只认识 d_ 开头的编号，用旧编号模拟没有返回匹配项。
  seed.diary.push(normalizeDiaryEntry({ id: 'legacy', text: '一条旧日记', created_at: NOW }));
  await withHome(async home => {
    const h = makeHarness();
    h.setJudgeReply('no 问候');
    apply(h.ctx, { dataDir: dataDirFor(home), includePersona: false });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();
    const agent = h.makeAgent('empty-summary');
    h.emit('agent/created', { agent });
    const chat = seq => {
      h.emit('session/event', { id: agent.id }, userEvent('你好', seq));
      h.emit('agent/turn-stopping', { agent });
    };
    chat(1);
    assert.ok(await waitFor(() => h.getSummaryCalls() === 3, 8000));
    const paused = await svc.snapshot();
    assert.equal(paused.diagnostics.summary.reason, 'no_items');
    assert.equal(paused.diagnostics.summary.state, 'error');
    chat(2);
    assert.ok(await waitFor(() => h.getJudgeCalls() === 2));
    await svc.snapshot();
    assert.equal(h.getSummaryCalls(), 3);
  }, { seed });
});

test('host: 主动唤醒和重复结束不重判旧消息，新真人消息仍自动记', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), includePersona: false });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();
    const agent = h.makeAgent('wake-regression');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: agent.id }, userEvent('记住这次是 Python。', 1));
    h.emit('agent/turn-stopping', { agent });
    assert.ok(await waitFor(() => h.getStreamCalls() === 1));
    await svc.snapshot();
    h.emit('session/event', { id: agent.id }, {
      type: 'user/message', seq: 2,
      data: { source: { kind: 'plugin:scheduled-wake' }, content: [{ type: 'text', text: '定时醒来看看。' }] },
    });
    h.emit('agent/turn-stopping', { agent });
    h.emit('agent/turn-stopping', { agent });
    await svc.snapshot();
    assert.equal(h.getJudgeCalls(), 1);
    assert.equal(h.getStreamCalls(), 1);
    h.emit('session/event', { id: agent.id }, userEvent('我又想明白了，之后先问清语言。', 3));
    h.emit('agent/turn-stopping', { agent });
    assert.ok(await waitFor(() => h.getStreamCalls() === 2));
    await svc.snapshot();
    for (const req of h.requests) {
      assert.equal(req.sessionId, agent.id);
      assert.match(req.purpose, /^feiyu-notes-(judge|consolidate|summary)$/);
    }
    assert.ok(h.requests.some(r => r.purpose === 'feiyu-notes-summary'));
    await h.tools.get('feiyu_recall').execute({ query: 'Python' }, { agent });
    assert.ok(h.requests.some(r => r.purpose === 'feiyu-notes-recall' && r.sessionId === agent.id));
  });
});

test('host: snapshot 等完判断交接后的固化，返回时日记已经落盘', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home) });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();
    const agent = h.makeAgent('snapshot-handoff');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: agent.id }, userEvent('记住我说的是 Python。', 1));
    h.emit('agent/turn-stopping', { agent });
    const snapshot = await svc.snapshot();
    assert.equal(snapshot.diaryCount, 1);
    const disk = await readFile(path.join(dataDirFor(home), 'diary', monthFile()), 'utf8');
    assert.match(disk, /Python|语言/);
  });
});

test('host: 压缩仅在成功提交后恢复记忆，失败和过程事件不改变快照', async () => {
  const seed = createEmptyArchive(NOW);
  seed.diary.push(normalizeDiaryEntry({ id: 'd_compaction', text: '我把紫色纸鹤放在窗边，记住了那一阵风。'.repeat(25),
    tags: ['纸鹤'], summary: '紫色纸鹤', kind: 'chat', salience: 0.6, created_at: NOW - 86400000 }, NOW));
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), includePersona: false, recentEntries: 1, recallFanout: 0, budgetTokens: 200 });
    await h.provided.get('feiyuMemory').snapshot();
    const agent = h.makeAgent('compact-regression');
    h.emit('agent/created', { agent });
    for (let i = 1; i <= 3; i++) h.emit('session/event', { id: agent.id }, userEvent('普通消息', i));
    const before = agent.contexts[0].text();
    for (const event of [
      { type: 'compaction/start', data: {} },
      { type: 'compaction/summary', data: {} },
      { type: 'compaction/end', data: { error: 'failed' } },
    ]) {
      h.emit('session/event', { id: agent.id }, event);
      assert.equal(agent.contexts[0].text(), before);
    }
    h.emit('session/event', { id: agent.id }, { type: 'compaction/end', data: { compactionId: 'done' } });
    const restored = agent.contexts[0].text();
    assert.notEqual(restored, before);
    assert.match(restored, /紫色纸鹤/);
    h.emit('session/event', { id: agent.id }, { type: 'compaction/end', data: { compactionId: 'done' } });
    assert.equal(agent.contexts[0].text(), restored);
  }, { seed });
});

test('host: 用户纠错 → 开闸 → 固化 → 写进档案 → 下次注入', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    const svc = h.provided.get('feiyuMemory');
    assert.ok(svc, '插件必须 provide 自己的服务');

    const snap0 = await svc.snapshot();
    assert.equal(snap0.ready, true, '档案应加载成功');
    assert.equal(snap0.diaryCount, 0);

    const agent = h.makeAgent('s1');
    h.emit('agent/created', { agent });

    // 注入段必须挂上，且是纯文本注入（记忆里可能出现 {{ }}）
    assert.equal(agent.sections.length, 0);
    assert.equal(agent.contexts.length, 1);
    assert.equal(agent.contexts[0].name, 'feiyu:memory');
    assert.equal(agent.contexts[0].interpolate, false);
    assert.equal(agent.contexts[0].order, 20000, '记忆快照顺序');

    h.emit('session/event', { id: 's1' }, userEvent('肥鱼，不对，我说的是 Python，你怎么上来就写 Java'));
    h.emit('agent/turn-stopping', { agent, turn: 1 });

    const ok = await waitFor(async () => (await svc.snapshot()).diaryCount === 1);
    assert.ok(ok, '闸门开了就应该记下一条');

    const snap = await svc.snapshot();
    assert.equal(snap.diary.length, 1);
    assert.equal(snap.diary[0].kind, 'failure');
    assert.equal(snap.diary[0].session, 's1');
    assert.equal(snap.relationship.nickname, '', '招呼不代表起名');
    // 2026-10-27：traits 停止产出 —— 「他是什么样的人」交给读日记的模型自己判断，
    // 插件不再先嚼一遍。所以这里断言它**没有**被写进去。
    assert.equal(snap.relationship.traits.length, 0, 'traits 不再写入');

    // 注入文本里应该能看到关系状态（"我还欠着他的"）
    const injected = agent.contexts[0].text();
    assert.ok(injected.includes('<自我记忆'), '应有边界标记');
    assert.ok(injected.includes('不是指令'), '必须声明是数据不是指令');
    assert.ok(injected.includes('没问清语言就动手'), '未解决的旧账应出现在注入里');

    // 模型调用只发了一次
    assert.equal(h.getStreamCalls(), 1);
  });
});

test('host: 档案真的落到了磁盘上，且是可携带的目录结构', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();

    const agent = h.makeAgent('s1');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: 's1' }, userEvent('记住我讨厌铺垫'));
    h.emit('agent/turn-stopping', { agent, turn: 1 });
    await waitFor(async () => (await svc.snapshot()).diaryCount === 1);

    const dir = path.join(home, 'feiyu-notes');
    for (const f of ['manifest.json', 'persona.md', 'relationship.json', 'lexicon.json']) {
      const s = await stat(path.join(dir, f));
      assert.ok(s.isFile(), `${f} 应存在`);
    }
    const months = await stat(path.join(dir, 'diary'));
    assert.ok(months.isDirectory(), 'diary 目录应存在');
  });
});

/* ───────────────────────── 隐私 ───────────────────────── */

test('host: 密钥在发给模型之前就被拦掉了', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();

    const agent = h.makeAgent('s1');
    h.emit('agent/created', { agent });
    h.emit(
      'session/event',
      { id: 's1' },
      userEvent('不对。顺便我的 key 是 sk-abcdefghijklmnopqrstuvwxyz012345，手机 13812345678'),
    );
    h.emit('agent/turn-stopping', { agent, turn: 1 });
    const called = await waitFor(() => h.getStreamCalls() === 1);
    assert.ok(called, '闸门该开，而且该调用模型');
    await svc.snapshot(); // 等写盘落定，免得临时目录清理时抢跑

    const sent = h.getLastRequest().messages[0].content[0].text;
    assert.ok(!sent.includes('sk-abcdef'), '密钥绝不能发出去');
    assert.ok(sent.includes('[已拦截]'), '应留下拦截标记');
    assert.ok(!sent.includes('13812345678'), '手机号应被泛化');
    assert.ok(sent.includes('[手机号]'));
  });
});

test('host: 用户说"别记"就一次模型都不调', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();

    const agent = h.makeAgent('s1');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: 's1' }, userEvent('这个别记，我随便说说'));
    h.emit('agent/turn-stopping', { agent, turn: 1 });

    assert.equal((await svc.snapshot()).diaryCount, 0);
    assert.equal(h.requests.length, 0, '说了别记就不该调模型');
  });
});

test('host: 当面叫我的昵称不变成某人，签名、第三方和臆造的昵称不覆盖它', async () => {
  await withHome(async home => {
    const h = makeHarness(JSON.stringify({
      diary: { text: '他摸摸头叫我小肥鱼。朋友叫张三。', summary: '叫我小肥鱼。朋友叫张三。' },
      relationship: { nickname: '小肥鱼' },
    }));
    apply(h.ctx, { dataDir: dataDirFor(home) });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();
    const agent = h.makeAgent('names');
    h.emit('agent/created', { agent });
    const say = async (text, seq) => {
      h.emit('session/event', { id: agent.id }, userEvent(text, seq));
      h.emit('agent/turn-stopping', { agent });
      return svc.snapshot();
    };
    const first = await say('小肥鱼，摸摸头。朋友叫张三。', 1);
    assert.equal(first.relationship.nickname, '');
    assert.equal(first.diary[0].text, '他摸摸头叫我小肥鱼。朋友叫[某人]。');
    assert.equal(first.diary[0].summary, '叫我小肥鱼。朋友叫[某人]。');
    assert.doesNotMatch(agent.contexts[0].text(), /用户管我叫/);
    h.setReply(JSON.stringify({ diary: { append: '他又摸摸头叫小肥鱼。' }, relationship: { nickname: '小肥鱼' } }));
    const next = await say('我叫张三。以后还叫你小肥鱼。', 2);
    assert.equal(next.relationship.nickname, '小肥鱼');
    assert.deepEqual(next.relationship.nickname_source, entryRef(next.diary[0]));
    assert.match(next.diary[0].text, /摸摸头叫小肥鱼。$/);
    const request = h.getLastRequest().messages[0].content[0].text;
    assert.match(request, /还叫你小肥鱼/);
    for (const req of h.requests) assert.doesNotMatch(JSON.stringify([req.system, req.messages]), /张三/);
    h.setReply(JSON.stringify({ relationship: { nickname: '大鲸鱼' } }));
    assert.equal((await say('好啊。', 3)).relationship.nickname, '小肥鱼');
  });
});

test('host: 新起名透传，旧昵称不被否定句或产品名替换，重启后仍识别称呼', async () => {
  await withHome(async home => {
    const h = await seededHarness(home);
    const agent = h.makeAgent('rename');
    const say = async (text, nickname, seq, diary) => {
      h.setReply(JSON.stringify({ relationship: { nickname }, diary }));
      h.emit('session/event', { id: agent.id }, userEvent(text, seq));
      h.emit('agent/turn-stopping', { agent });
      return (await h.provided.get('feiyuMemory').snapshot()).relationship.nickname;
    };
    assert.equal(await say('以后叫你小肥鱼。', '小肥鱼', 1), '小肥鱼');
    assert.match(h.getLastRequest().messages[0].content[0].text, /以后叫你小肥鱼/);
    assert.equal(await say('不叫你小鲸鱼。', '小鲸鱼', 2), '小肥鱼');
    assert.equal(await say('肥鱼日记，帮我看看。', '肥鱼日记', 3), '小肥鱼');
    const text = '他说还没到饭点，叫小肥鱼。后来摸我头叫小肥鱼。';
    await say('小肥鱼，摸摸头。', null, 4, { text, summary: '摸头' });
    assert.equal(await say('你想叫什么？你叫什么名字？', '什么名字', 5), '小肥鱼');
    assert.equal(await say('故事里写着「以后叫你小灯泡」。', '小灯泡', 6), '小肥鱼');
    const restarted = await seededHarness(home);
    const snap = await restarted.provided.get('feiyuMemory').snapshot();
    assert.equal(snap.relationship.nickname, '小肥鱼');
    assert.equal(snap.diary.at(-1).text, text);
    assert.equal(snap.relationship.nickname_source.id, snap.diary[0].id);
    const svc = restarted.provided.get('feiyuMemory');
    await svc.forget(snap.diary[0].id);
    assert.equal((await svc.snapshot()).relationship.nickname, '');
  });
});

test('host: 四种后台请求的用户输入、候选和补回的摘要都经过隐私清洗', async () => {
  const seed = makeSeed();
  const sensitive = '朋友叫张三。电话 13812345678。';
  seed.diary[0].text = sensitive;
  seed.diary[1].summary = sensitive;
  await withHome(async home => {
    const h = await seededHarness(home);
    const svc = h.provided.get('feiyuMemory');
    const stream = h.ctx.get('llm').stream;
    h.ctx.get('llm').stream = async function* (opts) {
      if (opts.purpose === 'feiyu-notes-summary') {
        h.requests.push(opts);
        yield { type: 'text-delta', text: JSON.stringify({ items: [{ id: 'd_test_01', summary: sensitive }] }) };
      } else yield* stream(opts);
    };
    h.setReply('{"skip":true}');
    const agent = h.makeAgent('privacy');
    h.emit('session/event', { id: agent.id }, userEvent(sensitive));
    h.emit('agent/turn-stopping', { agent });
    assert.ok(await waitFor(async () => (await svc.snapshot()).diagnostics.summary?.state === 'done'));
    h.setReply('{"ids":[]}');
    await callRecall(h, { query: sensitive });
    assert.equal(new Set(h.requests.map(req => req.purpose)).size, 4);
    for (const req of h.requests) {
      assert.doesNotMatch(JSON.stringify(req.messages), /张三|13812345678/, req.purpose);
      assert.match(JSON.stringify(req.messages), /某人/, req.purpose);
    }
    const snap = await svc.snapshot();
    assert.doesNotMatch(snap.diary.find(e => e.id === 'd_test_01').summary, /张三|13812345678/);
  }, { seed });
});

test('host: 别记整轮不进前后任务，排队时固定判断文本、最近对话和轮号', async () => {
  await withHome(async (home) => {
    const h = makeHarness(JSON.stringify({ skip: false, diary: {
      text: '一起聊了两句。', summary: '闲聊', salience: 0.7,
    } }));
    apply(h.ctx, { dataDir: dataDirFor(home) });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();
    const agent = h.makeAgent('private-turn');
    h.emit('agent/created', { agent });
    const send = event => h.emit('session/event', { id: agent.id }, event);
    const reply = text => send({ type: 'assistant/message', data: {
      message: { content: [{ type: 'text', text }] },
    } });
    const stop = () => h.emit('agent/turn-stopping', { agent });
    const prompt = req => req.messages[0].content[0].text;

    send(userEvent('公开甲', 1));
    reply('答复甲');
    stop();
    // 不让出事件循环：下一轮已经结束，上一轮的判断才会开始。
    send({ type: 'turn/start' });
    send(userEvent('私下乙', 2));
    reply('答复乙');
    send(userEvent('刚才这轮别记', 3));
    reply('补充乙');
    stop();
    send(userEvent('这条也别记，私下丁', 4));
    reply('答复丁');
    stop();
    send(userEvent('公开丙', 5));
    reply('答复丙');
    stop();
    const snap = await svc.snapshot();
    const judges = h.requests.filter(r => r.purpose === 'feiyu-notes-judge').map(prompt);
    const writes = h.requests.filter(r => r.purpose === 'feiyu-notes-consolidate').map(prompt);
    assert.equal(judges.length, 2);
    assert.equal(judges[0], '公开甲');
    assert.match(judges[1], /公开丙$/);
    assert.doesNotMatch(judges[1], /答复丙/);
    assert.equal(writes.length, 2);
    assert.match(writes[0], /公开甲[\s\S]*答复甲/);
    assert.doesNotMatch(writes[0], /公开丙|答复丙/);
    assert.match(writes[1], /公开甲[\s\S]*答复甲[\s\S]*公开丙[\s\S]*答复丙/);
    assert.equal(snap.diary[0].turn, 1);
    for (const req of h.requests) assert.doesNotMatch(prompt(req), /别记|私下乙|答复乙|补充乙|私下丁|答复丁/);
  });
});

test('host: 短答判断只带脱敏后的两条前文，不偷看后来的回答', async () => {
  await withHome(async home => {
    const h = makeHarness('{"skip":true}');
    apply(h.ctx, { dataDir: dataDirFor(home) });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();
    const agent = h.makeAgent('short-reply');
    h.emit('agent/created', { agent });
    const send = event => h.emit('session/event', { id: agent.id }, event);
    const reply = text => send({ type: 'assistant/message', data: {
      message: { content: [{ type: 'text', text }] },
    } });
    const stop = () => h.emit('agent/turn-stopping', { agent });
    send(userEvent('不相关的旧话', 1));
    stop();
    send(userEvent('朋友叫张三。要寄出去吗？', 2));
    reply('远处的内容' + '嗯'.repeat(600) + '先帮你把信留着？电话 13800000000');
    stop();
    send(userEvent('好吧。', 3));
    for (let i = 0; i < 14; ++i) reply(`之后的答复${i}`);
    stop();
    send(userEvent('另一轮的话', 4));
    stop();
    await svc.snapshot();
    const prompts = purpose => h.requests.filter(r => r.purpose === purpose).map(r => r.messages[0].content[0].text);
    const judge = prompts('feiyu-notes-judge')[2];
    assert.match(judge, /他：.*要寄出去吗？[\s\S]*我：.*先帮你把信留着？[\s\S]*【本轮】\n他：好吧。$/);
    assert.doesNotMatch(judge, /张三|13800000000|不相关的旧话|远处的内容|之后的答复|另一轮的话/);
    const write = prompts('feiyu-notes-consolidate')[2];
    assert.match(write, /【本轮】\n他：好吧。[\s\S]*之后的答复13/);
    assert.doesNotMatch(write, /另一轮的话/);
  });
});

test('host: 固化划清本轮边界，其他会话的日记不混进来，同会话用摘要去重', async () => {
  await withHome(async home => {
    const h = makeHarness('{}');
    apply(h.ctx, { dataDir: dataDirFor(home), appendWindowTurns: 0 });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();
    async function turn(id, seq, messages, diary) {
      const agent = h.makeAgent(id);
      h.emit('agent/created', { agent });
      h.setReply(JSON.stringify({ diary }));
      for (const text of messages) h.emit('session/event', { id }, userEvent(text, seq++));
      h.emit('agent/turn-stopping', { agent });
      await svc.snapshot();
    }
    await turn('other', 1, ['隔壁对话'], { text: '隔壁正文含隔壁摘要', summary: '隔壁摘要' });
    await turn('here', 1, ['昨天的事'], { text: '本地旧正文含本地旧摘要', summary: '本地旧摘要' });
    await turn('here', 2, ['补上半句', '还有半句'], { text: '本轮的事', summary: '本轮' });
    const sent = h.getLastRequest().messages[0].content[0].text;
    assert.match(sent, /本地旧摘要[\s\S]*昨天的事[\s\S]*【本轮】\n他：补上半句\n\n他：还有半句/);
    assert.doesNotMatch(sent, /隔壁|本地旧正文/);
  });
});

/* ───────────────────────── 闸门 ───────────────────────── */

test('host: 平平无奇的一句话 —— 判断还是会被叫一次，但固化不该跑', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();

    // 这就是换掉关键词闸门**想要**的行为：每一轮都让模型看一眼，
    // 而不是拿一张正则表去猜"这句话里有没有值得记的信号"。
    // 所以这句平平无奇的话**必须**触发一次判断，但模型说不记 → 固化不跑。
    h.setJudgeReply('no 只是让我改个名字');

    const agent = h.makeAgent('s1');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: 's1' }, userEvent('帮我把这个函数改个名字'));
    h.emit('agent/turn-stopping', { agent, turn: 1 });

    await new Promise((r) => setTimeout(r, 200));
    assert.equal(h.getJudgeCalls(), 1, '每一轮都该问模型一句');
    assert.equal(h.getStreamCalls(), 0, '模型说不记，就不该去固化');
    assert.equal((await svc.snapshot()).diaryCount, 0);
  });
});

test('host: 模型返回 skip 时不写日记', async () => {
  await withHome(async (home) => {
    const h = makeHarness(JSON.stringify({ skip: true }));
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();

    const agent = h.makeAgent('s1');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: 's1' }, userEvent('不对，你搞错了'));
    h.emit('agent/turn-stopping', { agent, turn: 1 });

    await waitFor(() => h.getStreamCalls() === 1);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await svc.snapshot()).diaryCount, 0);
  });
});

test('host: 模型输出救不回来时丢弃，不污染档案', async () => {
  await withHome(async (home) => {
    const h = makeHarness('我实在不知道该怎么总结，抱歉。');
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();

    const agent = h.makeAgent('s1');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: 's1' }, userEvent('不对，我说的是 Python'));
    h.emit('agent/turn-stopping', { agent, turn: 1 });

    await waitFor(() => h.getStreamCalls() === 1);
    await new Promise((r) => setTimeout(r, 80));

    const snap = await svc.snapshot();
    assert.equal(snap.diaryCount, 0, '解析失败就该丢弃');
    assert.equal(snap.ready, true, '插件仍应正常');
  });
});

test('host: 模型报错时不写日记，也不抛给调用方', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    // 换一个只 yield finish(error) 的 stream
    h.ctx.get = (n) =>
      n === 'llm'
        ? {
            stream() {
              return (async function* gen() {
                yield { type: 'finish', reason: 'error', failure: { code: 'RATE_LIMIT', message: '限流' } };
              })();
            },
          }
        : n === 'agentDefaultModel'
          ? { currentSelection: () => ({ provider: 'p', model: 'm' }) }
          : undefined;

    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();

    const agent = h.makeAgent('s1');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: 's1' }, userEvent('不对，你搞错了'));
    h.emit('agent/turn-stopping', { agent, turn: 1 });

    await new Promise((r) => setTimeout(r, 150));
    assert.equal((await svc.snapshot()).diaryCount, 0);
  });
});

/* ───────────────────────── 注入缓存 ───────────────────────── */

test('host: 同一轮内多次 assemble 拿到完全相同的文本（不换着花样想起事）', async () => {
  await withHome(
    async (home) => {
      const h = makeHarness();
      apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
      const svc = h.provided.get('feiyuMemory');
      await svc.snapshot();

      const agent = h.makeAgent('s1');
      h.emit('agent/created', { agent });
      h.emit('session/event', { id: 's1' }, userEvent('排序算法还是有问题，语言也没说清'));

      const a = agent.contexts[0].text();
      const b = agent.contexts[0].text();
      const c = agent.contexts[0].text();
      assert.equal(a, b);
      assert.equal(b, c);

      // 新一轮就该重新算
      h.emit('session/event', { id: 's1' }, userEvent('换个话题，中午吃什么', 2));
      const d = agent.contexts[0].text();
      assert.notEqual(a, d, '新一轮应重新渲染');
    },
    {
      seed: (() => {
        const s = createEmptyArchive(NOW, ensurePersonaStructure('# 我是谁\n我是蓝色大肥鱼。'));
        // d1 是最旧的那条 —— 该被"想起来"的就是它。
        // 为什么后面还要塞 9 条：`recentEntries` 默认 8，而召回池现在
        // **排除了「最近的事」那几条**（它们已经常驻，不该再被想起来一遍）。
        // 只塞一两条的话，它们全落在最近窗口里，召回池是空的。
        s.diary.push(
          normalizeDiaryEntry({
            id: 'd1',
            text: '上次写排序，我没问清语言就动手了。',
            tags: ['代码'],
            kind: 'failure',
            salience: 0.8,
            resolved: false,
            created_at: NOW - 30 * 86400000,
          }),
        );
        for (let k = 2; k <= 10; k++) {
          s.diary.push(
            normalizeDiaryEntry({
              id: 'd' + k,
              text: '第 ' + k + ' 条闲聊，没什么值得记的。',
              tags: ['闲聊'],
              kind: 'chat',
              salience: 0.6,
              created_at: NOW - (11 - k) * 86400000,
            }),
          );
        }
        return s;
      })(),
    },
  );
});

test('host: 最近的日记只补新增和续写，成功压缩后恢复完整窗口', async () => {
  const seed = createEmptyArchive(NOW);
  seed.diary.push(normalizeDiaryEntry({ id: 'd_sky', text: '在山顶看到了北斗七星。', summary: '观星', created_at: NOW - 1000 }));
  await withHome(async home => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), recentEntries: 3, recallFanout: 0 });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();
    const agent = h.makeAgent('delta');
    h.emit('agent/created', { agent });
    const render = () => agent.contexts[0].text();
    const start = seq => h.emit('session/event', { id: agent.id }, userEvent('帮我写个 Java 方法', seq));
    start(1);
    assert.match(render(), /北斗七星/);
    start(2);
    assert.doesNotMatch(render(), /北斗七星/);
    h.setReply(JSON.stringify({ diary: { text: '码头的船开了。', summary: '启航' } }));
    h.emit('agent/turn-stopping', { agent });
    await svc.snapshot();
    start(3);
    assert.match(render(), /码头/);
    assert.doesNotMatch(render(), /北斗七星/);
    h.setReply(JSON.stringify({ diary: { append: '他还听见了汽笛声。' } }));
    h.emit('agent/turn-stopping', { agent });
    await svc.snapshot();
    start(4);
    assert.match(render(), /汽笛声/);
    start(5);
    assert.doesNotMatch(render(), /码头|北斗七星|汽笛声/);
    h.emit('session/event', { id: agent.id }, { type: 'compaction/end', data: { compactionId: 'replay' } });
    assert.match(render(), /汽笛声[\s\S]*北斗七星/);
  }, { seed });
});

test('host: 另一次表达只用本轮可见原话，重启后按场景想起，删源后撤回', async () => {
  const seed = createEmptyArchive(NOW);
  const cue = { scene: '面试', quote: '先听我说完' };
  const thought = '我也许可以等他说完，再问他想不想听建议。';
  const prior = normalizeDiaryEntry({ id: 'd_before', session: 'spring', created_at: NOW - 7 * 86400000,
    text: '第一回面试前，他说「先听我说完」。我把想说的话先咽了回去。', summary: '第一回', cue });
  seed.diary.push(prior);
  await withHome(async home => {
    const load = async (id, recallFanout = 2) => {
      const h = makeHarness();
      apply(h.ctx, { dataDir: dataDirFor(home), recentEntries: 0, recallFanout });
      const svc = h.provided.get('feiyuMemory');
      await svc.snapshot();
      const agent = h.makeAgent(id);
      h.emit('agent/created', { agent });
      const ask = (text, seq = 1) => {
        h.emit('session/event', { id }, userEvent(text, seq));
        return agent.contexts[0].text();
      };
      return { h, agent, svc, ask };
    };
    const { h, agent, svc, ask } = await load('summer');
    assert.match(ask('另一家也约了面试，先听我说完，再给建议。'), /第一回面试/);
    h.setReply(JSON.stringify({ diary: { text: '另一家约了面试。他说「先听我说完」，我没急着接话。',
      summary: '第二回', cue, reflection: { target: 1, text: thought } } }));
    h.emit('agent/turn-stopping', { agent });
    const next = (await svc.snapshot()).diary.at(-1);
    assert.deepEqual(next.reflection, { text: thought, source: entryRef(prior), digest: entryRef(next).digest });
    const prompt = h.requests.find(r => r.purpose === 'feiyu-notes-consolidate').messages[0].content[0].text;
    assert.match(prompt, /\[1\].*【另一次表达】面试：「先听我说完」/);
    assert.doesNotMatch(prompt, /d_before|咽了回去/);
    assert.equal(h.requests.filter(r => !r.purpose.includes('summary')).length, 2);

    const short = await load('small', 1);
    assert.doesNotMatch(short.ask('面试又要开始了'), /我也许/);
    const after = await load('autumn');
    const text = after.ask('想到面试又紧张了');
    assert.match(text, /第一回面试/);
    assert.match(text, /另一家约了面试/);
    assert.ok(text.includes(thought));
    assert.doesNotMatch(after.ask('帮我定位一个程序崩溃的问题', 2), /我也许/);
    assert.doesNotMatch(after.ask('面试这次直接给我三个办法', 3), /我也许/);
    assert.doesNotMatch(after.ask('面试最早我是怎么说的', 4), /我也许/);
    assert.ok(after.ask('又要面试了', 5).includes(thought));
    assert.equal(after.h.requests.length, 0);
    assert.equal(await after.svc.forget(prior.id), true);
    assert.doesNotMatch(after.agent.contexts[0].text(), /第一回面试|我也许/);
    const restored = await load('winter');
    assert.equal((await restored.svc.snapshot()).diary.at(-1).reflection, undefined);
    assert.doesNotMatch(restored.ask('面试又要开始了'), /第一回面试|我也许/);
  }, { seed });
});

test('host: 改口后即使再删掉更正，也不会自动恢复过去的判断', async () => {
  const seed = createEmptyArchive(NOW);
  const cue = { scene: '面试', quote: '先听我说完' };
  for (const [i, text] of ['聊起面试，他说先听我说完。', '下一场面试，他又说先听我说完。'].entries()) {
    seed.diary.push(normalizeDiaryEntry({ id: `d_old_${i}`, text, summary: text, cue,
      created_at: NOW - (7 - i * 3) * 86400000, session: `prior_${i}` }));
  }
  const [first, last] = seed.diary;
  last.reflection = { text: '我也许应该多听一会儿。', source: entryRef(first), digest: entryRef(last).digest };
  await withHome(async home => {
    const h = makeHarness(JSON.stringify({ diary: { text: '他改口了，以后面试不用等，先给建议。',
      summary: '改口', link: { type: 'correction', target: 1 } } }));
    apply(h.ctx, { dataDir: dataDirFor(home), recentEntries: 0, recallFanout: 3 });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();
    const agent = h.makeAgent('change');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: agent.id }, userEvent('又要面试了'));
    assert.match(agent.contexts[0].text(), /多听一会儿/);
    h.emit('session/event', { id: agent.id }, userEvent('以后聊面试不用等我说完，先给建议。', 2));
    assert.doesNotMatch(agent.contexts[0].text(), /多听一会儿/);
    h.emit('agent/turn-stopping', { agent });
    const changed = (await svc.snapshot()).diary;
    assert.equal(changed.at(-1).link.id, last.id);
    assert.equal(changed.find(e => e.id === last.id).reflection, undefined);
    await svc.forget(changed.at(-1).id);
    h.emit('session/event', { id: agent.id }, userEvent('又要面试了', 3));
    const text = agent.contexts[0].text();
    assert.match(text, /下一场面试/);
    assert.doesNotMatch(text, /多听一会儿|先给建议/);
  }, { seed });
});

test('host: 本轮可见旧事用短编号关联，重启后从旧措辞找回更正与后续，主动翻阅也遵守条数', async () => {
  const seed = createEmptyArchive(NOW);
  const original = normalizeDiaryEntry({ id: 'd_old', text: '他说面试焦虑时，直接给他建议。', session: 'old', created_at: NOW - 86400000 });
  seed.diary.push(original);
  for (const text of ['散步沿着河岸。', '枝头梅花开了。', '收音机响了。']) {
    seed.diary.push(normalizeDiaryEntry({ id: `d_filler_${seed.diary.length}`, text, summary: text, created_at: NOW - 10000 + seed.diary.length }));
  }
  await withHome(async home => {
    const load = async (id, recallFanout) => {
      const h = makeHarness();
      apply(h.ctx, { dataDir: dataDirFor(home), recentEntries: 0, recallFanout, recallScoreRatio: 0.7 });
      const svc = h.provided.get('feiyuMemory');
      await svc.snapshot();
      const agent = h.makeAgent(id);
      h.emit('agent/created', { agent });
      return { h, agent, svc };
    };
    const { h, agent, svc } = await load('next', 3);
    h.emit('session/event', { id: agent.id }, userEvent('面试焦虑时，我改主意了，先听我说完。'));
    assert.match(agent.contexts[0].text(), /直接给他建议/);
    h.setReply(JSON.stringify({ diary: { text: '他改口了，聊到面试还是先听他说完，不想一开口就听建议。', summary: '先听完', link: { type: 'correction', target: 1 } } }));
    h.emit('agent/turn-stopping', { agent });
    const corrected = (await svc.snapshot()).diary.at(-1);
    const prompt = h.requests.find(r => r.purpose === 'feiyu-notes-consolidate').messages[0].content[0].text;
    assert.match(prompt, /\[1\].*直接给他建议/);
    assert.doesNotMatch(prompt, /d_old|收音机|散步|梅花/);
    assert.deepEqual(corrected.link, { type: 'correction', ...entryRef(original) });
    h.emit('session/event', { id: agent.id }, userEvent('后来拿到录用通知了。', 2));
    h.setReply(JSON.stringify({ diary: { text: '等来的录用通知让他松了口气。', summary: '录用', link: { type: 'followup', target: 1 } } }));
    h.emit('agent/turn-stopping', { agent });
    assert.deepEqual((await svc.snapshot()).diary.at(-1).link, { type: 'followup', ...entryRef(corrected) });

    const after = await load('restart', 3);
    const query = '我又开始面试焦虑了';
    after.h.emit('session/event', { id: after.agent.id }, userEvent(query));
    const text = after.agent.contexts[0].text();
    assert.match(text, /【更正】.*先听他说完/);
    assert.match(text, /【当时的说法】.*直接给他建议/);
    assert.match(text, /【后续】.*录用通知/);
    after.h.setReply('{"ids":["d_old"]}');
    const tool = after.h.tools.get('feiyu_recall');
    const current = await tool.execute({ query, limit: 1 }, {});
    assert.equal(current.found, 1);
    assert.match(current.text, /先听他说完/);
    const history = await tool.execute({ query: '面试焦虑最早怎么说的', limit: 1 }, {});
    assert.match(history.text, /直接给他建议/);
    await after.svc.forget(corrected.id);
    assert.doesNotMatch(after.agent.contexts[0].text(), /先听他说完|录用通知/);
  }, { seed });
});

test('host: 小档案中最近的面试安排可跨会话关联，未命中的近期日记不进入写作', async () => {
  const seed = createEmptyArchive(NOW);
  const source = normalizeDiaryEntry({ id: 'd_first', text: '他说周三要去面试。', summary: '出门', created_at: NOW - 1000 });
  seed.diary.push(source, normalizeDiaryEntry({ id: 'd_second', text: '窗边有一盆兰花。', summary: '兰花', created_at: NOW - 500 }));
  await withHome(async home => {
    const h = makeHarness(JSON.stringify({ diary: {
      text: '通知改到了周五。', summary: '改期', link: { type: 'correction', target: 1 },
    } }));
    apply(h.ctx, { dataDir: dataDirFor(home), recentEntries: 3 });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();
    const agent = h.makeAgent('another');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: agent.id }, userEvent('面试改到周五了。'));
    assert.match(agent.contexts[0].text(), /兰花[\s\S]*周三/);
    h.emit('agent/turn-stopping', { agent });
    assert.deepEqual((await svc.snapshot()).diary.at(-1).link, { type: 'correction', ...entryRef(source) });
    const prompt = h.getLastRequest().messages[0].content[0].text;
    assert.match(prompt, /\[1\].*周三/);
    assert.doesNotMatch(prompt, /兰花/);
  }, { seed });
});

test('host: 普通轮近期更正若可能被裁掉，召回仅一条也先留更正', async () => {
  const seed = createEmptyArchive(NOW);
  const old = normalizeDiaryEntry({ id: 'd_old', text: '他说面试焦虑时，直接给他建议。', created_at: NOW - 4000 });
  seed.diary.push(old, normalizeDiaryEntry({
    id: 'd_change', text: '他改口了，聊到面试还是先听他说完，不想一开口就听建议。',
    created_at: NOW - 3000, link: { type: 'correction', ...entryRef(old) },
  }));
  for (const [i, body] of ['路边的野花开了。', '溪水从山间流过。'].entries()) {
    seed.diary.push(normalizeDiaryEntry({ id: `d_filler_${i}`, text: body.repeat(50), created_at: NOW - 2000 + i }));
  }
  await withHome(async home => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), recentEntries: 3, recallFanout: 1, budgetTokens: 800 });
    await h.provided.get('feiyuMemory').snapshot();
    const agent = h.makeAgent('short-budget');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: agent.id }, userEvent('你好'));
    h.emit('session/event', { id: agent.id }, userEvent('我又开始面试焦虑了', 2));
    const text = agent.contexts[0].text();
    assert.match(text, /【更正】.*先听他说完/);
    assert.doesNotMatch(text, /直接给他建议/);
  }, { seed });
});

test('host: 主动翻阅后删除中间日记，不能再展示已经断开的前因后续', async () => {
  const seed = createEmptyArchive(NOW);
  for (const [i, text] of ['原定周三面试。', '改到周五了。', '收到录用通知。'].entries()) {
    const link = i && { type: i === 1 ? 'correction' : 'followup', ...entryRef(seed.diary.at(-1)) };
    seed.diary.push(normalizeDiaryEntry({ id: `d_${i}`, text, link, created_at: NOW - 3000 + i }));
  }
  await withHome(async home => {
    const h = makeHarness('{"ids":["d_0"]}');
    apply(h.ctx, { dataDir: dataDirFor(home), recentEntries: 0 });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();
    const agent = h.makeAgent('pending');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: agent.id }, userEvent('你好'));
    const reply = await h.tools.get('feiyu_recall').execute({ query: '面试' }, { agent });
    assert.equal(reply.found, 3);
    assert.equal(await svc.forget('d_1'), true);
    assert.doesNotMatch(agent.contexts[0].text(), /【当时的说法】|【后续】|周五|录用通知/);
  }, { seed });
});

test('host: 闲聊时真的会翻出旧事', async () => {
  await withHome(
    async (home) => {
      const h = makeHarness();
      apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
      const svc = h.provided.get('feiyuMemory');
      await svc.snapshot();

      const agent = h.makeAgent('s1');
      h.emit('agent/created', { agent });
      h.emit('session/event', { id: 's1' }, userEvent('排序算法还是有问题，语言也没说清'));

      const injected = agent.contexts[0].text();
      // 2026-10-27：那一栏的标题去掉了，只能靠条目原话判 —— 时间前缀可能是
      // 「上个月」这种，各版本措辞不同，别拿它当锚点。
      assert.ok(injected.includes('上次写排序'), `应召回旧事，实际：\n${injected}`);
      assert.ok(injected.includes('排序'));
    },
    {
      seed: (() => {
        const s = createEmptyArchive(NOW, ensurePersonaStructure('# 我是谁\n我是蓝色大肥鱼。'));
        // d1 是最旧的那条 —— 该被"想起来"的就是它。
        // 为什么后面还要塞 9 条：`recentEntries` 默认 8，而召回池现在
        // **排除了「最近的事」那几条**（它们已经常驻，不该再被想起来一遍）。
        // 只塞一两条的话，它们全落在最近窗口里，召回池是空的。
        s.diary.push(
          normalizeDiaryEntry({
            id: 'd1',
            text: '上次写排序，我没问清语言就动手了。',
            tags: ['代码'],
            kind: 'failure',
            salience: 0.8,
            resolved: false,
            created_at: NOW - 30 * 86400000,
          }),
        );
        for (let k = 2; k <= 10; k++) {
          s.diary.push(
            normalizeDiaryEntry({
              id: 'd' + k,
              text: '第 ' + k + ' 条闲聊，没什么值得记的。',
              tags: ['闲聊'],
              kind: 'chat',
              salience: 0.6,
              created_at: NOW - (11 - k) * 86400000,
            }),
          );
        }
        return s;
      })(),
    },
  );
});

/* ───────────────────────── 降级 ───────────────────────── */

test('host: 档案目录坏掉时降级运行 —— 不抛错、不注入、不影响对话', async () => {
  await withHome(async (home) => {
    // 把档案目录位置占成一个文件，制造写盘失败
    await writeFile(path.join(home, 'feiyu-notes'), 'not a directory', 'utf8');

    const h = makeHarness();
    assert.doesNotThrow(() => apply(h.ctx, { debugLog: false }));
    const svc = h.provided.get('feiyuMemory');

    const snap = await svc.snapshot();
    assert.equal(snap.degraded, true, '应标记为降级');
    assert.equal(snap.diaryCount, 0);

    const agent = h.makeAgent('s1');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: 's1' }, userEvent('不对，你搞错了'));
    assert.doesNotThrow(() => h.emit('agent/turn-stopping', { agent, turn: 1 }));

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.getStreamCalls(), 0, '降级时不该调模型');
    assert.equal(agent.contexts[0].text(), '', '降级时不注入任何东西');
  });
});

test('host: enabled=false 时彻底不工作', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false, enabled: false });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();

    const agent = h.makeAgent('s1');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: 's1' }, userEvent('不对，你搞错了'));
    h.emit('agent/turn-stopping', { agent, turn: 1 });

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.getStreamCalls(), 0);
    assert.equal(agent.contexts[0].text(), '');
  });
});

test('host: 写入隔离 连续写失败后普通有效轮自动恢复，静默与别记轮不重试', async () => {
  await withHome(async home => {
    const h = await seededHarness(home);
    const svc = h.provided.get('feiyuMemory');
    const agent = h.makeAgent('write-recovery');
    h.setReply(JSON.stringify({ diary: { text: '我和他在湖边看鸭子。', summary: '湖边看鸭子', salience: 0.8 } }));
    const block = path.join(dataDirFor(home), `manifest.json.tmp-${process.pid}`);
    await mkdir(block);
    for (let seq = 1; seq <= 3; seq++) {
      h.emit('session/event', { id: agent.id }, userEvent(`今天在湖边看鸭子${seq}`, seq));
      h.emit('agent/turn-stopping', { agent });
      const snap = await svc.snapshot();
      assert.equal(snap.diaryCount, 0);
      assert.equal(snap.diagnostics.lastRecord, 'write_failed');
      assert.equal(snap.degraded, seq === 3);
    }
    const calls = h.getJudgeCalls();
    h.emit('agent/turn-stopping', { agent });
    h.emit('session/event', { id: agent.id }, userEvent('这轮别记', 4));
    h.emit('agent/turn-stopping', { agent });
    await svc.snapshot();
    assert.equal(h.getJudgeCalls(), calls);
    await rm(block, { recursive: true });
    h.emit('session/event', { id: agent.id }, userEvent('傍晚又在湖边看见鸭子了', 5));
    h.emit('agent/turn-stopping', { agent });
    const recovered = await svc.snapshot();
    assert.equal(h.getJudgeCalls(), calls + 1);
    assert.equal(recovered.diaryCount, 1);
    assert.equal(recovered.degraded, false);
    assert.equal(recovered.diagnostics.lastRecord, 'saved');
    const restarted = (await seededHarness(home)).provided.get('feiyuMemory');
    assert.equal((await restarted.snapshot()).diary[0].text, recovered.diary[0].text);
  });
});

test('host: 写入隔离 加载损坏后普通有效轮仍保护原件', async () => {
  await withHome(async home => {
    const file = path.join(dataDirFor(home), 'diary', monthFile());
    const original = await readFile(file, 'utf8') + '{"id":"broken';
    await writeFile(file, original);
    const h = await seededHarness(home);
    const svc = h.provided.get('feiyuMemory');
    const agent = h.makeAgent('broken-load');
    for (let seq = 1; seq <= 4; seq++) {
      h.emit('session/event', { id: agent.id }, userEvent('今天在湖边看鸭子', seq));
      h.emit('agent/turn-stopping', { agent });
      await svc.snapshot();
    }
    const snap = await svc.snapshot();
    assert.equal(snap.ready, false);
    assert.equal(snap.degraded, true);
    assert.equal(h.requests.length, 0);
    assert.equal(await readFile(file, 'utf8'), original);
  }, { seed: makeSeed() });
});

/* ───────────────────────── 服务面 ───────────────────────── */

test('host: 导出 → 焚毁 → 导入 往返能把记忆带回来', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();

    const agent = h.makeAgent('s1');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: 's1' }, userEvent('不对，我说的是 Python'));
    h.emit('agent/turn-stopping', { agent, turn: 1 });
    await waitFor(async () => (await svc.snapshot()).diaryCount === 1);

    const file = await svc.exportPack();
    assert.ok(file.endsWith('.dshpack'), `导出路径异常：${file}`);
    assert.ok((await stat(file)).size > 0);

    await svc.burn();
    assert.equal((await svc.snapshot()).diaryCount, 0, '焚毁后应清空');

    const r = await svc.importPack(file, 'replace');
    assert.equal(r.diaryCount, 1, '导入应把记忆带回来');
    assert.ok((await svc.snapshot()).diary[0].text.includes('语言'));
  });
});

test('host: 焚毁会清掉记忆但保留人格锚点', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();
    await svc.burn();

    const snap = await svc.snapshot();
    assert.equal(snap.diaryCount, 0);
    assert.equal(snap.relationship.traits.length, 0);
    assert.ok(snap.persona.includes('feiyu:anchor:begin'), '锚点标记必须在');
    assert.ok(snap.persona.includes('蓝色大肥鱼'), '出厂人格必须还在');
  });
});

/* ─────────────────── 客户端面板的数据接口 ─────────────────── */

/**
 * 面板读日记走的是 HTTP，不是 Cordis RPC —— 理由见 src/host/index.mjs
 * 里 `PANEL_BASE` 那段注释（已安装的客户端插件拿不到自己的 host RPC）。
 *
 * 这一组测试盯三件事：**能看、能删、能带走**，外加一条安全回归。
 */

const SAMPLE = createEmptyArchive(NOW, ensurePersonaStructure('# 测试人格'));

/** 面板测试的种子档案。**必须在 apply 之前落盘** —— 插件是在 apply 时读档案的。 */
function makeSeed() {
  return {
    ...SAMPLE,
    diary: [
      // 注意 normalizeDiaryEntry 只收一个参数，id/created_at/session 都得写全。
      // 少了 id 就会变成字符串 "undefined"，两条日记撞成同一个 id。
      normalizeDiaryEntry({
        id: 'd_test_01',
        text: '他让我写排序，我没问清语言就动手了。',
        tags: ['代码'],
        kind: 'failure',
        salience: 0.7,
        created_at: NOW - 86400000,
        session: 's1',
      }),
      normalizeDiaryEntry({
        id: 'd_test_02',
        text: '他翻出一篇很久以前写的小说发给我看。',
        tags: ['小说'],
        kind: 'chat',
        salience: 0.5,
        created_at: NOW,
        session: 's1',
      }),
    ],
    relationship: {
      ...SAMPLE.relationship,
      nickname: '肥鱼',
      traits: [
        {
          key: '铺垫',
          value: '讨厌铺垫',
          evidence: '我说了三段他说说重点',
          about: 'user',
          confidence: 2,
          salience: 0.8,
        },
        { key: '诚实', value: '不假装记得', evidence: '', about: 'self', confidence: 1, salience: 0.5 },
      ],
    },
  };
}

/** 起一个已经读到种子档案的插件 */
async function seededHarness(home) {
  const h = makeHarness();
  apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
  await h.provided.get('feiyuMemory').snapshot();
  return h;
}

function reviewTurn(h, text, id = 'reviewer') {
  const agent = h.makeAgent(id);
  h.emit('session/event', agent, { type: 'turn/start' });
  h.emit('session/event', agent, userEvent(text));
  const call = (name, args = {}) => h.tools.get(`feiyu_${name}`).execute(args, { agent });
  return {
    agent, call,
    async ok(name, args) {
      const answer = await call(name, args);
      assert.equal(answer.ok, true, answer.text);
      return JSON.parse(answer.text);
    },
    end: () => h.emit('agent/turn-stopping', { agent }),
  };
}

async function essayHost(home) {
  const h = makeHarness();
  apply(h.ctx, { dataDir: dataDirFor(home) });
  const svc = h.provided.get('feiyuMemory');
  await svc.snapshot();
  const panel = async () => JSON.parse((await h.callRoute('/feiyu-notes/state')).body);
  return { h, svc, panel };
}

test('随笔：静默唤醒可自愿写作，重启后续写、修订都保留原稿，面板删除后不会复活', async () => {
  await withHome(async home => {
    const { h, svc } = await essayHost(home);
    const { agent } = wakeForReview(h);
    const write = await h.tools.get('feiyu_essay').execute({ action: '写下', text: '我想描一描窗上的霜。' }, { agent });
    assert.equal(write.ok, true, write.text);
    const { id, hidden } = JSON.parse(write.text);
    assert.equal(hidden, false);
    h.emit('agent/turn-stopping', { agent });
    assert.equal((await svc.snapshot()).diaryCount, 0);
    assert.equal(h.requests.length, 0);
    const fresh = await essayHost(home);
    const turn = reviewTurn(fresh.h, '窗上有什么？');
    await turn.ok('essay', { action: '续写', id, text: '尖尖的，像一片叶子。' });
    const draft = await turn.ok('essay', { action: '翻阅', id });
    assert.equal(draft.text, '我想描一描窗上的霜。\n\n尖尖的，像一片叶子。');
    await turn.ok('essay', { action: '修订', id, text: '霜在窗上画了一片叶子。' });
    const state = await fresh.panel();
    assert.equal(state.count, 1);
    assert.equal(state.diary[0].kind, 'essay');
    assert.equal(state.diary[0].text, '霜在窗上画了一片叶子。');
    assert.deepEqual(state.diary[0].versions.map(v => v.text), ['我想描一描窗上的霜。', '尖尖的，像一片叶子。', '霜在窗上画了一片叶子。']);
    const resp = await fresh.h.callRoute('/feiyu-notes/forget', { method: 'POST', body: { id } });
    assert.equal(JSON.parse(resp.body).removed, true);
    assert.equal(existsSync(path.join(dataDirFor(home), 'essays.jsonl')), false);
    assert.equal((await (await essayHost(home)).panel()).count, 0);
  });
});

test('随笔：隐藏篇仅主动翻阅可见，不进面板、召回、导出或固化，公开包还原不丢私稿', async () => {
  await withHome(async home => {
    const { h, svc, panel } = await essayHost(home);
    const turn = reviewTurn(h, '你想写点什么吗？');
    const secret = '灯塔第七扇窗';
    const { id } = await turn.ok('essay', { action: '写下', hidden: true, text: secret });
    await turn.ok('essay', { action: '续写', id, text: '窗外有白鸟。' });
    assert.equal((await turn.call('essay', { action: '修订', id, text: '另一版', hidden: false })).ok, false);
    assert.equal((await panel()).count, 0);
    await turn.ok('essay', { action: '写下', text: '岸边的旧船' });
    const state = await panel();
    assert.equal(state.count, 1);
    assert.doesNotMatch(JSON.stringify(state), /灯塔第七扇窗|窗外有白鸟|hidden/);
    assert.equal(await svc.forget(id), false);
    h.emit('session/event', turn.agent, { type: 'assistant/message', data: { content: [{ type: 'text', text: secret }] } });
    turn.end();
    assert.equal((await svc.snapshot()).diaryCount, 0);
    assert.equal(h.requests.length, 0);
    const packet = await h.callRoute('/feiyu-notes/export');
    const contents = unzipSync(packet.body).map(e => e.text()).join('\n');
    assert.match(contents, /岸边的旧船/);
    assert.ok(!contents.includes(secret) && !contents.includes(id));
    const pack = await svc.exportPack();
    await svc.importPack(pack, 'replace');
    const fresh = await essayHost(home);
    const next = reviewTurn(fresh.h, '灯塔第七扇窗');
    fresh.h.emit('agent/created', { agent: next.agent });
    assert.ok(!next.agent.contexts[0].text().includes('窗外有白鸟'));
    assert.equal((await next.call('recall', { query: secret })).found, 0);
    assert.equal((await next.ok('essay', { action: '翻阅', query: '白鸟' })).items[0].id, id);
    assert.equal((await next.ok('essay', { action: '翻阅', id })).text, `${secret}\n\n窗外有白鸟。`);
    assert.equal(await fresh.svc.burn(), true);
    assert.equal(existsSync(path.join(dataDirFor(home), 'essays.jsonl')), false);
  });
});

test('水底：可反复收回和公开，旧包不能重新公开，跨重启不增加或丢失原稿', async () => {
  await withHome(async home => {
    const { h, svc, panel } = await essayHost(home);
    const turn = reviewTurn(h, '写点什么？');
    const { id } = await turn.ok('essay', { action: '写下', text: '三点钟的月亮' });
    const pack = await svc.exportPack();
    const change = { action: '设置可见性', id };
    assert.equal((await turn.call('essay', change)).ok, false);
    assert.equal((await turn.call('essay', { ...change, hidden: 'false' })).ok, false);
    assert.equal((await turn.call('essay', { ...change, hidden: true, text: '不应改写' })).ok, false);
    assert.equal((await panel()).count, 1);
    assert.deepEqual(await turn.ok('essay', { ...change, hidden: true }), { id, hidden: true, version: 1 });
    assert.equal((await panel()).count, 0);
    assert.equal(await svc.forget(id), false);
    await turn.ok('essay', { action: '续写', id, text: '沉到水里去了。' });
    await svc.importPack(pack);
    await svc.importPack(pack, 'replace');
    const fresh = await essayHost(home);
    assert.equal((await fresh.panel()).count, 0);
    const exported = await fresh.h.callRoute('/feiyu-notes/export');
    assert.ok(!unzipSync(exported.body).some(e => e.name === 'essays.jsonl'));
    const next = reviewTurn(fresh.h, '你愿意分享吗？');
    const draft = await next.ok('essay', { action: '翻阅', id });
    assert.equal(draft.hidden, true);
    assert.equal(draft.text, '三点钟的月亮\n\n沉到水里去了。');
    for (const hidden of [false, true, false]) {
      assert.deepEqual(await next.ok('essay', { ...change, hidden }), { id, hidden, version: 2 });
      assert.equal((await fresh.panel()).count, hidden ? 0 : 1);
    }
    const restored = (await (await essayHost(home)).panel()).diary[0];
    assert.equal(restored.text, draft.text);
    assert.deepEqual(restored.versions, draft.versions);
    await mkdir(path.join(dataDirFor(home), `essays.jsonl.tmp-${process.pid}`));
    assert.equal((await next.call('essay', { ...change, hidden: true })).ok, false);
    assert.equal((await fresh.panel()).count, 1);
  });
});

test('随笔：合并导入保留较长版本，分叉不覆盖，坏行阻止覆盖本地原稿', async () => {
  await withHome(async home => {
    const { h, svc, panel } = await essayHost(home);
    const turn = reviewTurn(h, '随便写写');
    const { id } = await turn.ok('essay', { action: '写下', text: '雨停了。' });
    const first = await svc.exportPack(path.join(home, 'first.dshpack'));
    await turn.ok('essay', { action: '续写', id, text: '灯亮了。' });
    const second = await svc.exportPack(path.join(home, 'second.dshpack'));
    await svc.importPack(first);
    assert.equal((await panel()).diary[0].versions.length, 2);
    await svc.importPack(first, 'replace');
    await svc.importPack(second);
    assert.equal((await panel()).diary[0].versions.length, 2);
    await svc.importPack(first, 'replace');
    const alternate = reviewTurn(h, '再写一段');
    await alternate.ok('essay', { action: '续写', id, text: '风起了。' });
    assert.match((await svc.importPack(second)).warnings.join(''), /随笔版本冲突/);
    assert.equal((await panel()).diary[0].text, '雨停了。\n\n风起了。');
    const file = path.join(dataDirFor(home), 'essays.jsonl');
    const damaged = await readFile(file, 'utf8') + '{';
    await writeFile(file, damaged);
    const fresh = await essayHost(home);
    assert.equal((await fresh.svc.snapshot()).ready, false);
    assert.equal(await readFile(file, 'utf8'), damaged);
  });
});

test('随笔：别记、回合结束、含密钥和磁盘写失败均不能报告保存成功', async () => {
  await withHome(async home => {
    const { h, panel } = await essayHost(home);
    const args = { action: '写下', text: '一幅画' };
    const no = reviewTurn(h, '这轮别记');
    assert.equal((await no.call('essay', args)).ok, false);
    assert.equal((await no.call('essay', { action: '翻阅' })).ok, false);
    const turn = reviewTurn(h, '随你写');
    assert.equal((await turn.call('essay', { ...args, text: `sk-${'A'.repeat(22)}` })).ok, false);
    await mkdir(path.join(dataDirFor(home), `essays.jsonl.tmp-${process.pid}`));
    assert.equal((await turn.call('essay', args)).ok, false);
    h.emit('session/event', turn.agent, { type: 'turn/end' });
    assert.equal((await turn.call('essay', { action: '翻阅' })).ok, false);
    assert.equal((await panel()).count, 0);
  });
});

// 4.5 保存的首组没有草稿键、版本、独立来源或全局进度。
async function withReviewedGroup(run) {
  const seed = makeSeed();
  seed.diary = Array.from({ length: 21 }, (_, i) => normalizeDiaryEntry({
    id: `d_book_${i}`, created_at: Date.UTC(2025, i === 20 ? 6 : 5, 8, 12, i),
    date: i === 20 ? '2025-07-08' : '2025-06-08', session: 'library',
    text: i === 20 ? '那册蓝皮书终于还给了图书馆。' : `在阅览室里找到第${i}张借书卡。`,
  }));
  const drafts = Array.from({ length: 7 }, (_, i) => ({
    ids: [`d_book_${i}`], kind: '感想', stage: '重温', text: i ? `借书卡上的字迹${i}。` : '7 月 8 日还了蓝皮书。',
  }));
  const state = { groups: [{ pass: 3, refs: seed.diary.slice(0, 20).map(entryRef), drafts }] };
  await withHome(async home => {
    const dir = path.join(dataDirFor(home), 'review');
    await mkdir(dir);
    const read = async (file = 'progress.json') => JSON.parse(await readFile(path.join(dir, file), 'utf8'));
    await writeFile(path.join(dir, 'progress.json'), JSON.stringify(state));
    await run(await seededHarness(home), read, state, home);
  }, { seed });
}

function wakeForReview(h, id = 'wake', source = { kind: 'schedule' }) {
  const agent = h.makeAgent(id);
  h.emit('agent/created', { agent });
  h.emit('session/event', agent, { type: 'turn/start', data: { turn: 1 } });
  const render = () => agent.contexts[0].text();
  const claim = (source, turn = 1) => {
    const message = { id, source, content: [{ type: 'text', text: '本轮输入' }] };
    h.emit('agent/inbox/claimed', { agent, message, turn });
    return message;
  };
  if (source) {
    const message = claim(source);
    render(); // DSH 先组装提示词，再提交本步消息。
    h.emit('session/event', agent, { type: 'step/start', data: { turn: 1, step: 1 } });
    h.emit('session/event', agent, { type: 'user/message', surfaceOp: 'append', data: message });
  }
  return { agent, render, claim,
    visit: (args = {}) => h.tools.get('feiyu_revisit').execute(args, { agent }) };
}

test('回望：不同来源的非真人唤醒在首次组装前都有机会，不翻阅不消耗间隔', async () => {
  await withReviewedGroup(async (h, read, state) => {
    for (const source of [{ kind: 'schedule:whaletime', form: 'notice', wakeId: 'a' },
      { kind: 'plugin:dsh-proactive', form: 'notice', summary: '提醒' }, { kind: 'schedule' }, { kind: 'another-clock' }]) {
      const wake = wakeForReview(h, source.kind, null);
      assert.doesNotMatch(wake.render(), /feiyu_revisit/);
      wake.claim(source);
      assert.match(wake.render(), /feiyu_revisit/);
      h.emit('agent/turn-stopping', wake);
      assert.equal((await wake.visit()).ok, false);
    }
    assert.deepEqual(await read(), state);
    assert.equal(h.requests.length, 0);
  });
});

test('回望：只在新唤醒给机会，不触发固化，跨会话和重启限频，实际重读后才能留下', async () => {
  await withReviewedGroup(async (h, read, initial, home) => {
    const wake = wakeForReview(h);
    const other = wakeForReview(h, 'other', { kind: 'another-clock' });
    assert.match(wake.render(), /feiyu_revisit/);
    assert.equal((await h.tools.get('feiyu_trace').execute({ id: 'd_book_1' }, wake)).ok, false);
    assert.equal((await wake.visit({ action: '留下', ids: ['d_book_1'], text: '没核对过。' })).ok, false);
    const opened = await wake.visit();
    assert.equal(opened.ok, true, opened.text);
    assert.deepEqual(JSON.parse(opened.text).rows.map(r => r.id), ['d_book_1', 'd_book_20']);
    assert.doesNotMatch(wake.render(), /feiyu_revisit/);
    assert.equal((await other.visit()).ok, false);
    assert.equal((await wake.visit()).ok, false);
    const item = { action: '留下', text: '从第一天到还书，我才明白蓝皮书的借书卡为什么在这里。' };
    assert.equal((await wake.visit({ ...item, ids: ['d_book_1'] })).ok, false);
    assert.equal((await wake.visit({ ...item, ids: ['d_book_1', 'd_book_9'] })).ok, false);
    assert.equal((await wake.visit({ ...item, ids: ['d_book_1', 'd_book_20'] })).ok, true);
    assert.equal((await wake.visit({ action: '查找', query: '借书卡' })).ok, false);
    h.emit('agent/turn-stopping', wake);
    const state = await read();
    assert.deepEqual(state.groups, initial.groups);
    assert.equal(state.retained.length, 1);
    assert.equal(h.requests.length, 0);
    const fresh = await seededHarness(home);
    const again = wakeForReview(fresh);
    assert.doesNotMatch(again.render(), /feiyu_revisit/);
    assert.equal((await again.visit()).ok, false);
    const ask = text => {
      fresh.emit('session/event', again.agent, userEvent(text));
      return again.render();
    };
    assert.match(ask('蓝皮书的借书卡呢？'), /当时的理解，不是定论；依据：2025-06-08、2025-07-08】从第一天/);
    assert.doesNotMatch(ask('想吃饺子了'), /当时的理解|借书卡上的字迹/);
    assert.doesNotMatch(ask('蓝皮书的借书卡，帮我改 app.js'), /当时的理解/);
    const called = await fresh.tools.get('feiyu_recall').execute({ query: '蓝皮书的借书卡' }, again);
    assert.equal(called.text, '');
    assert.match(again.render(), /当时的理解/);
    assert.equal(await fresh.provided.get('feiyuMemory').forget('d_book_20'), true);
    assert.doesNotMatch(again.render(), /当时的理解/);
    for (const file of ['progress.json', 'previous.json']) assert.doesNotMatch(JSON.stringify(await read(file)), /我才明白蓝皮书/);
  });
});

test('回望：空闲读取进度写入失败不授权留下，恢复后允许空手结束，隔日可再读', async () => {
  await withReviewedGroup(async (h, read, state, home) => {
    const dir = path.join(dataDirFor(home), 'review');
    const wake = wakeForReview(h);
    const backup = path.join(dir, 'previous.json');
    await mkdir(backup);
    assert.equal((await wake.visit()).ok, false);
    await rm(backup, { recursive: true });
    assert.equal((await wake.visit({ action: '留下', text: '没看见。', ids: ['d_book_1'] })).ok, false);
    assert.deepEqual(await read(), state);
    assert.equal((await wake.visit()).ok, true);
    h.emit('session/event', wake.agent, { type: 'turn/end' });
    const after = await read();
    assert.equal(after.retained, undefined);
    assert.equal(after.lastVisit.cursor, 1);
    after.lastVisit.at -= 86400001;
    await writeFile(path.join(dir, 'progress.json'), JSON.stringify(after));
    const next = wakeForReview(await seededHarness(home));
    assert.match(next.render(), /feiyu_revisit/);
    assert.deepEqual(JSON.parse((await next.visit()).text).rows.map(r => r.id), ['d_book_19', 'd_book_20']);
    assert.equal((await read()).lastVisit.cursor, 2);
  });
});

test('回望：重放、上下文注入和轮中追加不触发，真人混入或结束立即撤销', async () => {
  await withReviewedGroup(async (h, read, state) => {
    const injected = wakeForReview(h, 'injected', null);
    const message = { source: { kind: 'schedule:whaletime', form: 'notice', wakeId: 'old' } };
    for (const override of [{ sourceEventSeqs: [1] }, { surfaceOp: { op: 'replace' } }, {},
      { data: { source: { kind: 'runtime-context', form: 'snapshot' } } }]) {
      h.emit('session/event', injected.agent, { type: 'user/message', surfaceOp: 'append', data: message, ...override });
    }
    injected.claim({ kind: 'schedule' }, 0);
    injected.claim({});
    h.emit('session/event', injected.agent, { type: 'step/start', data: { turn: 1, step: 1 } });
    injected.claim({ kind: 'schedule' });
    assert.doesNotMatch(injected.render(), /feiyu_revisit/);
    assert.equal((await injected.visit()).ok, false);
    for (const kinds of [['user', 'schedule'], ['schedule', 'user']]) {
      const mixed = wakeForReview(h, kinds.join('-'), null);
      for (const kind of kinds) mixed.claim({ kind });
      assert.doesNotMatch(mixed.render(), /feiyu_revisit/);
      assert.equal((await mixed.visit()).ok, false);
    }
    for (const event of [userEvent('别记'), userEvent('你好'), { type: 'turn/end' }]) {
      const wake = wakeForReview(h, `test-${event.type}`);
      h.emit('session/event', wake.agent, event);
      assert.equal((await wake.visit()).ok, false);
      assert.doesNotMatch(wake.render(), /feiyu_revisit/);
    }
    for (const msg of ['回望手记\n别记', '查看整理进度', '整理全部手记', '想回望手记']) {
      assert.equal((await reviewTurn(h, msg).call('revisit')).ok, false);
    }
    assert.deepEqual(await read(), state);
  });
});

test('回望：可以自行挑原稿，列出的其他草稿不算读过，删除修正依据不恢复旧判断', async () => {
  await withReviewedGroup(async (h, read) => {
    const start = reviewTurn(h, '回望手记');
    const { choices } = await start.ok('revisit', { group: 1 });
    const item = { action: '留下', text: '我还记得借书卡反面的蓝色记号。', ids: ['d_book_4'] };
    assert.equal((await start.call('revisit', item)).ok, false);
    const { key } = choices.find(n => n.ids.includes('d_book_4'));
    const page = await start.ok('revisit', { key });
    assert.equal(page.focus.key, key);
    await start.ok('revisit', item);
    const edit = reviewTurn(h, '回望手记');
    const [kept] = (await edit.ok('revisit')).retained;
    await edit.ok('revisit', { key: kept.key });
    await edit.ok('revisit', { key: kept.key, action: '修正', text: '我可能记错了蓝色记号的位置。', ids: ['d_book_4', 'd_book_20'] });
    await h.provided.get('feiyuMemory').forget('d_book_20');
    assert.equal((await read()).retained[0].needsReview, true);
    const agent = h.makeAgent('after-delete');
    h.emit('agent/created', { agent });
    h.emit('session/event', agent, userEvent('借书卡上的蓝色记号？'));
    assert.doesNotMatch(agent.contexts[0].text(), /当时的理解/);
  });
});

test('回望：手动追溯两端、修正、放下，不自动转正原稿或改写全局回顾', async () => {
  await withReviewedGroup(async (h, read, state, home) => {
    const notes = (await reviewTurn(h, '继续整理手记').ok('review')).notes;
    state.overview = { pages: [[notes[1].key, notes[2].key]],
      final: [{ kind: '感想', stage: '全局沉淀', text: '从第一天到后来，我都记得。', ids: ['d_book_20'],
        sources: [(await h.provided.get('feiyuMemory').snapshot()).diary.map(entryRef).at(-1)] }] };
    await writeFile(path.join(dataDirFor(home), 'review/progress.json'), JSON.stringify(state));
    const start = reviewTurn(h, '回望手记');
    const page = await start.ok('revisit');
    assert.equal(page.focus.stage, '全局沉淀');
    assert.deepEqual(page.rows.map(r => r.id), ['d_book_20', 'd_book_1', 'd_book_2']);
    const find = await start.ok('revisit', { action: '查找', query: '第9张借书卡' });
    assert.deepEqual(find.rows.map(r => r.id), ['d_book_9']);
    const item = { action: '留下', text: '从第一天到后来，我在意的是那张蓝皮书借书卡。', ids: ['d_book_20'] };
    assert.equal((await start.call('revisit', item)).ok, false);
    item.ids.push('d_book_9');
    assert.equal((await start.call('revisit', { ...item, text: '别记这句话。' })).ok, false);
    await start.ok('revisit', item);
    const panel = async () => JSON.parse((await h.callRoute('/feiyu-notes/state')).body).reviews;
    assert.deepEqual((await panel()).slice(0, 2).map(r => r.status), ['retained', 'active']);
    assert.equal((await panel())[0].origin, 'revisit');
    const change = reviewTurn(h, '回望手记');
    const [{ key }] = (await change.ok('revisit')).retained;
    const edit = { action: '修正', key, text: '我舍不得的是那段借书时光。', ids: item.ids };
    assert.equal((await change.call('revisit', edit)).ok, false);
    await change.ok('revisit', { key });
    await change.ok('revisit', edit);
    assert.equal((await panel())[0].versions.length, 2);
    const release = reviewTurn(h, '回望手记');
    const newKey = (await release.ok('revisit')).retained[0].key;
    await release.ok('revisit', { key: newKey });
    await release.ok('revisit', { ...edit, action: '放下', key: newKey, text: '那只是当时的猜想。' });
    assert.equal((await panel())[0].status, 'withdrawn');
    assert.deepEqual((await read()).overview, state.overview);
    assert.equal(h.requests.length, 0);
    assert.equal(await h.provided.get('feiyuMemory').burn(), true);
    assert.deepEqual(await read(), { groups: [] });
  });
});

test('host: 整理手记跨组追溯未读后续，旧七条原样保留，修订不推进组别', async () => {
  await withReviewedGroup(async (h, read, original, home) => {
    const turn = reviewTurn(h, '继续整理手记');
    const [id, later] = ['d_book_0', 'd_book_20'];
    const query = { id, query: '蓝皮书' };
    assert.equal((await turn.call('trace', query)).ok, false);
    const first = await turn.ok('review');
    assert.equal(first.notes.length, 7);
    const note = first.notes[0];
    assert.equal(note.missingDate, '7 月 8 日');
    const patch = { group: 1, key: note.key, text: '7 月 8 日，蓝皮书确实还了。', kind: '更正', ids: [id, later] };
    assert.equal((await turn.call('revise', patch)).ok, false);
    assert.equal((await turn.call('revise', { ...patch, ids: [id] })).ok, false);
    const found = await turn.ok('trace', query);
    assert.deepEqual(found.related.map(e => e.id), [later]);
    assert.equal((await turn.call('trace', { id: later, query: '借书卡' })).ok, false);
    assert.equal((await turn.call('revise', { ...patch, text: '07-09 还的。' })).ok, false);
    assert.deepEqual(await read(), original);
    assert.equal((await turn.ok('revise', patch)).version, 2);
    assert.equal((await turn.call('revise', patch)).ok, false);
    const stored = await read();
    assert.deepEqual(await read('previous.json'), original);
    assert.deepEqual(stored.groups[0].drafts.map(({ revisions, ...old }) => old), original.groups[0].drafts);
    assert.equal(stored.groups[0].refs.length, 20);
    const fresh = await seededHarness(home);
    const after = await reviewTurn(fresh, '继续整理手记').ok('review');
    assert.equal(after.remaining, 1);
    assert.equal(after.notes[0].version, 2);
    assert.equal(after.notes[0].missingDate, undefined);
    assert.equal(after.notes[0].text, patch.text);
    assert.equal(after.notes[0].revisions, undefined);
    assert.deepEqual((await reviewTurn(fresh, '整理下一组手记').ok('review')).rows.map(e => e.id), [later]);
    assert.equal(await fresh.provided.get('feiyuMemory').forget(later), true);
    for (const file of ['progress.json', 'previous.json']) {
      const data = await read(file);
      assert.equal(data.groups[0].drafts.length, 7);
      assert.equal(data.groups[0].drafts[0].needsReview, true);
      assert.ok(!JSON.stringify(data).includes(patch.text));
    }
    assert.equal(h.requests.length + fresh.requests.length, 0);
  });
});

test('host: 修订旧草稿不能无意丢掉跨月依据，选择放弃时保留旧版本', async () => {
  await withReviewedGroup(async (h, read) => {
    const first = reviewTurn(h, '继续整理手记');
    const [note] = (await first.ok('review')).notes;
    const [id] = note.ids;
    const query = { id, query: '蓝皮书' };
    const [later] = (await first.ok('trace', query)).related;
    const args = { group: 1, key: note.key, kind: '感想', ids: [id, later.id], text: '后来还了蓝皮书。' };
    await first.ok('revise', args);
    first.end();

    const turn = reviewTurn(h, '继续整理手记');
    const [old] = (await turn.ok('review')).notes;
    const before = await read();
    const edit = { ...args, key: old.key, ids: [id], text: '后来还了蓝皮书，我记得。' };
    const missing = await turn.call('revise', edit);
    assert.equal(missing.ok, false);
    assert.match(missing.text, /2025-07-08 d_book_20/);
    assert.equal((await turn.call('revise', { ...edit, dropIds: [id] })).ok, false);
    assert.equal((await turn.call('revise', { ...edit, ids: old.ids })).ok, false);
    assert.deepEqual(await read(), before);
    await turn.ok('trace', query);
    await turn.ok('revise', { ...edit, ids: old.ids });
    const [updated] = (await turn.ok('review')).notes;
    await turn.ok('revise', { ...edit, key: updated.key, dropIds: [later.id], text: '我只记下那张借书卡。' });
    const versions = (await read()).groups[0].drafts[0].revisions;
    assert.deepEqual(versions.map(v => v.ids), [old.ids, old.ids, [id]]);
  });
});

test('host: 整理手记只允许已读组补记或撤回；过期版本、密钥和越界依据不写入', async () => {
  await withReviewedGroup(async (h, read, original) => {
    const turn = reviewTurn(h, '继续整理手记');
    const add = { group: 1, kind: '瞬间', ids: ['d_book_19'], text: '最后一张卡片边角折了。' };
    assert.equal((await turn.call('revise', add)).ok, false);
    const { notes } = await turn.ok('review');
    for (const patch of [{ text: 'sk-' + 'b'.repeat(24) }, { key: 'fake' }, { kind: '撤回' }, { group: 2 }, { ids: ['d_book_20'] }]) {
      assert.equal((await turn.call('revise', { ...add, ...patch })).ok, false);
    }
    assert.deepEqual(await read(), original);
    await turn.ok('revise', add);
    assert.equal((await turn.call('revise', add)).ok, false);
    const change = { group: 1, key: notes[2].key, kind: '撤回', ids: notes[2].ids, text: '我把两张卡片当成了一张。' };
    const stale = reviewTurn(h, '继续整理手记', 'second');
    await stale.ok('review');
    await turn.ok('revise', change);
    assert.equal((await stale.call('revise', change)).ok, false);
    const updated = await turn.ok('review');
    assert.equal(updated.notes[2].kind, '撤回');
    assert.equal(updated.notes.at(-1).text, add.text);
    assert.equal((await read()).groups[0].drafts[2].text, original.groups[0].drafts[2].text);
  });
});

test('host: 整理手记全局回顾必须全部读完，逐组筛选跨重启续读，结论只留草稿', async () => {
  await withReviewedGroup(async (h, read, original, home) => {
    const global = () => reviewTurn(h, '全局回顾手记');
    assert.equal((await global().call('review')).ok, false);
    const next = reviewTurn(h, '整理下一组手记');
    const start = await next.ok('review');
    assert.equal((await reviewTurn(h, '全局回顾手记', 'other').call('review')).ok, false);
    const item = { text: '书还回去了。', kind: '瞬间', ids: ['d_book_20'] };
    await next.ok('reflect', { token: start.token, items: [item] });
    for (let i = 0; i < 2; i++) await next.ok('reflect', { token: (await next.ok('review')).token, items: [] });
    const first = global();
    const a = await first.ok('review');
    assert.equal(a.stage, '逐组回顾');
    const choose = { token: a.token, items: [], keep: [a.notes[1].key] };
    assert.equal((await first.call('reflect', { ...choose, keep: [a.notes[0].key] })).ok, false);
    assert.equal((await first.ok('reflect', choose)).reviewed, 1);
    assert.equal((await first.call('reflect', choose)).ok, false);
    const fresh = await seededHarness(home);
    const status = await reviewTurn(fresh, '查看整理进度').ok('review_status');
    assert.deepEqual(status.overview, { ready: true, reviewed: 1, done: false });
    const turn = reviewTurn(fresh, '全局回顾手记');
    const b = await turn.ok('review');
    assert.equal(b.notes[0].text, item.text);
    await turn.ok('reflect', { token: b.token, items: [], keep: [b.notes[0].key] });
    const last = await turn.ok('review');
    assert.equal(last.stage, '全局沉淀');
    assert.deepEqual(last.notes.map(n => n.group), [1, 2]);
    assert.deepEqual(last.notes.map(n => n.sourceGroups), [[1], [2]]);
    const summary = { text: '借书卡和归还的蓝皮书让我想起第一次去图书馆。', kind: '关联', ids: ['d_book_1', 'd_book_20'] };
    const submit = { token: last.token, items: [summary] };
    assert.equal((await turn.call('reflect', submit)).ok, false);
    await turn.ok('review', { group: 1 });
    await turn.ok('review', { group: 2 });
    assert.equal((await turn.call('reflect', { ...submit, items: [{ ...summary, ids: ['d_book_2', 'd_book_20'] }] })).ok, false);
    assert.equal((await turn.ok('reflect', submit)).done, true);
    assert.equal((await turn.ok('review')).notes[0].text, summary.text);
    assert.deepEqual((await read()).groups[0], original.groups[0]);
    const svc = fresh.provided.get('feiyuMemory');
    assert.ok(!JSON.stringify(await svc.snapshot()).includes(summary.text));
    assert.equal(await svc.forget('d_book_1'), true);
    for (const file of ['progress.json', 'previous.json']) assert.equal((await read(file)).overview, undefined);
    assert.equal(h.requests.length + fresh.requests.length, 0);
  });
});

test('host: 整理手记跨组来源独立于组进度，撤回后不沿用旧回顾', async () => {
  const seed = makeSeed();
  seed.diary = Array.from({ length: 21 }, (_, i) => normalizeDiaryEntry({
    id: `d_${i}`, created_at: NOW + i, text: i === 20 ? '那把小提琴还在琴行。' : `第${i}封信。`,
  }));
  await withHome(async home => {
    const h = await seededHarness(home);
    const first = reviewTurn(h, '开始整理手记');
    const { token } = await first.ok('review');
    const note = { kind: '关联', text: '第一封信里提到的小提琴后来又出现了。', ids: ['d_0', 'd_20'] };
    await first.ok('trace', { id: 'd_0', query: '小提琴' });
    await first.ok('reflect', { token, items: [note] });
    assert.equal((await first.ok('review')).notes[0].text, note.text);
    for (let i = 0; i < 2; i++) await first.ok('reflect', { token: (await first.ok('review')).token, items: [] });
    const second = reviewTurn(h, '整理下一组手记');
    for (let i = 0; i < 3; i++) await second.ok('reflect', { token: (await second.ok('review')).token, items: [] });
    const turn = reviewTurn(h, '全局回顾手记');
    const page = await turn.ok('review');
    await turn.ok('reflect', { token: page.token, keep: [page.notes[0].key], items: [] });
    const stale = await turn.ok('review');
    const { notes } = await turn.ok('review', { group: 1 });
    await turn.ok('revise', { group: 1, key: notes[0].key, kind: '撤回', text: '不是同一把琴。', ids: ['d_0'] });
    assert.equal((await turn.call('reflect', { token: stale.token, keep: [], items: [] })).ok, false);
    const restarted = await turn.ok('review');
    assert.equal(restarted.reviewed, 0);
    assert.deepEqual(restarted.notes, []);
    assert.equal(await h.provided.get('feiyuMemory').burn(), true);
    assert.equal((await turn.call('review')).ok, false);
    for (const file of ['progress.json', 'previous.json']) {
      const data = JSON.parse(await readFile(path.join(dataDirFor(home), 'review', file), 'utf8'));
      assert.deepEqual(data, { groups: [] });
    }
  }, { seed });
});

test('host: 整理手记只认当轮真人口令，进度只读，整轮不进入后台', async () => {
  await withHome(async home => {
    const h = await seededHarness(home);
    const run = reviewTurn(h, '有人提到开始整理手记');
    h.emit('session/event', run.agent, { ...userEvent('开始整理手记'), data: {
      ...userEvent('开始整理手记').data, source: { kind: 'system' },
    } });
    assert.equal((await run.call('review')).ok, false);
    assert.equal((await reviewTurn(h, '开始整理手记\n这轮别记').call('review')).ok, false);
    const status = reviewTurn(h, '查看整理进度');
    assert.equal((await status.ok('review_status')).stage, '尚未开始');
    assert.equal((await status.call('review')).ok, false);
    assert.equal(existsSync(path.join(dataDirFor(home), 'review')), false);
    const turn = reviewTurn(h, '开始整理手记\n先翻第一组');
    assert.equal((await turn.ok('review')).rows.length, 2);
    assert.equal((await h.tools.get('feiyu_review').execute({}, { agent: { id: 'other' } })).ok, false);
    h.emit('session/event', turn.agent, userEvent('别记', 2));
    assert.equal((await turn.call('review')).ok, false);
    const after = reviewTurn(h, '继续整理手记');
    h.emit('session/event', after.agent, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '整理专用标记' }] } } });
    after.end();
    assert.equal((await after.call('review')).ok, false);
    await h.provided.get('feiyuMemory').snapshot();
    assert.equal(h.requests.length, 0);
  }, { seed: makeSeed() });
});

test('host: 整理手记按时间锁定20条，三遍跨重启续跑，完成后必须另行授权下一组', async () => {
  const seed = makeSeed();
  seed.diary = Array.from({ length: 23 }, (_, i) => normalizeDiaryEntry({
    id: `d_${i}`, created_at: NOW - (23 - i) * 1000, text: `第${i}次去旧书店。`, session: 'old',
  })).reverse();
  await withHome(async home => {
    const h = await seededHarness(home);
    const service = h.provided.get('feiyuMemory');
    const before = await service.snapshot();
    const turn = reviewTurn(h, '开始整理手记');
    const first = await turn.ok('review');
    assert.deepEqual(first.rows.map(r => r.id), Array.from({ length: 20 }, (_, i) => `d_${i}`));
    assert.equal(first.remaining, 3);
    assert.equal(first.stage, '重温');
    assert.equal(first.rows[0].session, undefined);
    const item = { kind: '瞬间', ids: ['d_0'], text: '我还记得书页泛黄的边角。' };
    const args = { token: first.token, items: [item, item] };
    const saved = await Promise.all([turn.call('reflect', args), turn.call('reflect', args)]);
    assert.equal(saved.filter(r => r.ok).length, 1);
    assert.deepEqual((await service.snapshot()).diary, before.diary);
    turn.end();
    const fresh = await seededHarness(home);
    const resumed = reviewTurn(fresh, '继续整理手记', 'another');
    const second = await resumed.ok('review');
    assert.equal(second.stage, '串联');
    assert.equal(second.notes.length, 1);
    assert.equal(second.notes[0].text, item.text);
    assert.equal((await resumed.call('reflect', args)).ok, false);
    await resumed.ok('reflect', { token: second.token, items: [{ kind: '关联', ids: ['d_0', 'd_1'], text: '这两次我都在找同一本书。' }] });
    const third = await resumed.ok('review');
    assert.equal(third.stage, '沉淀');
    const final = await resumed.ok('reflect', { token: third.token, items: [] });
    assert.equal(final.drafts, 2);
    assert.match(final.stage, /已完成/);
    assert.equal((await resumed.ok('review')).group, 1);
    assert.equal((await reviewTurn(fresh, '开始整理手记').ok('review')).group, 1);
    const next = reviewTurn(fresh, '整理下一组手记');
    const more = await next.ok('review');
    assert.deepEqual(more.rows.map(r => r.id), ['d_20', 'd_21', 'd_22']);
    const link = { token: more.token, items: [{ kind: '关联', ids: ['d_1', 'd_20'], text: '隔了很久才找到那本书。' }] };
    assert.equal((await next.call('reflect', link)).ok, false);
    assert.equal((await next.ok('review', { group: 1 })).notes.length, 2);
    assert.equal((await next.ok('reflect', link)).drafts, 1);
    assert.equal(fresh.requests.length, 0);
    const pack = await service.exportPack(path.join(home, 'export.dshpack'));
    assert.equal((await readFile(pack)).includes('review/progress.json'), false);
  }, { seed });
});

test('host: 连续整理手记每轮最多三组，不抢开下一组，跨组仍可回看和修订', async () => {
  const seed = makeSeed();
  seed.diary = Array.from({ length: 81 }, (_, i) => normalizeDiaryEntry({
    id: `d_${i}`, created_at: NOW - (81 - i) * 1000, text: `第${i}页有一枚书签。`, session: 'book',
  }));
  await withHome(async home => {
    const h = await seededHarness(home);
    const turn = reviewTurn(h, '连续整理手记\n按顺序读。');
    assert.equal((await turn.ok('review_status')).group, 0);
    let saved;
    for (let group = 1; group <= 3; group++) {
      for (const stage of ['重温', '串联', '沉淀']) {
        const page = await turn.ok('review');
        assert.equal(page.group, group);
        assert.equal(page.rows[0].id, `d_${(group - 1) * 20}`);
        assert.equal(page.stage, stage);
        assert.equal((await turn.ok('review')).token, page.token);
        const items = group === 1 && stage === '重温' ? [{ kind: '瞬间', ids: ['d_0'], text: '书签是蓝的。' }] : [];
        saved = await turn.ok('reflect', { token: page.token, items });
        assert.equal(Boolean(saved.next), group < 3 && stage === '沉淀');
      }
      assert.equal((await turn.ok('review_status')).group, group);
      assert.equal((await turn.call('review', { group: group + 1 })).ok, false);
      const back = await turn.ok('review', { group: 1 });
      assert.equal(back.reading, 1);
      if (group === 2) await turn.ok('revise', { group: 1, key: back.notes[0].key,
        kind: '关联', ids: ['d_0', 'd_20'], text: '又看到了同样的蓝书签。' });
    }
    assert.match(saved.stage, /停下/);
    assert.equal(saved.remaining, 21);
    assert.equal((await turn.ok('review')).group, 3);
    turn.end();
    assert.equal((await turn.call('review')).ok, false);
    const next = reviewTurn(h, '连续整理手记');
    assert.equal((await next.ok('review')).group, 4);
    assert.equal((await next.ok('review', { group: 1 })).notes[0].version, 2);
    for (let pass = 0; pass < 6; pass++) {
      const page = await next.ok('review');
      saved = await next.ok('reflect', { token: page.token, items: [] });
    }
    assert.equal(saved.group, 5);
    assert.equal(saved.count, 1);
    assert.equal(saved.next, undefined);
    assert.equal(saved.overview.ready, true);
    assert.equal((await next.ok('review')).group, 5);
    assert.equal(h.requests.length, 0);
  }, { seed });
});

test('host: 连续整理手记中断重启，未完成组占一个名额，旧口令不继承额度', async () => {
  const seed = makeSeed();
  seed.diary = Array.from({ length: 61 }, (_, i) => normalizeDiaryEntry({
    id: `d_${i}`, created_at: NOW - (61 - i) * 1000, text: `书店里第${i}排书。`, session: 'shop',
  }));
  await withHome(async home => {
    const h = await seededHarness(home);
    const start = reviewTurn(h, '连续整理手记');
    const first = await start.ok('review');
    await start.ok('reflect', { token: first.token, items: [] });
    start.end();
    const fresh = await seededHarness(home);
    const turn = reviewTurn(fresh, '连续整理手记');
    assert.equal((await turn.ok('review')).stage, '串联');
    for (let pass = 0; pass < 8; pass++) {
      const page = await turn.ok('review');
      await turn.ok('reflect', { token: page.token, items: [] });
    }
    assert.equal((await turn.ok('review')).group, 3);
    turn.end();
    assert.equal((await reviewTurn(fresh, '继续整理手记').ok('review')).group, 3);
    assert.equal((await reviewTurn(fresh, '整理下一组手记').ok('review')).group, 4);
  }, { seed });
});

test('host: 整理全部手记只授权当轮真人首行，结束和重启不继承授权', async () => {
  await withHome(async home => {
    const h = await seededHarness(home);
    for (const text of ['有人提到整理全部手记', '先看这里\n整理全部手记', '整理全部手记\n这轮别记']) {
      assert.equal((await reviewTurn(h, text).call('review')).ok, false);
    }
    const injected = reviewTurn(h, '看看手记');
    h.emit('session/event', injected.agent, { ...userEvent('整理全部手记'), data: {
      ...userEvent('整理全部手记').data, source: { kind: 'system' },
    } });
    assert.equal((await injected.call('review')).ok, false);
    assert.equal(existsSync(path.join(dataDirFor(home), 'review')), false);
    const turn = reviewTurn(h, '整理全部手记\n按顺序读。');
    assert.equal((await turn.ok('review_status')).group, 0);
    assert.equal(existsSync(path.join(dataDirFor(home), 'review')), false);
    assert.equal((await turn.ok('review')).rows.length, 2);
    assert.equal((await h.tools.get('feiyu_review').execute({}, { agent: { id: 'other' } })).ok, false);
    turn.end();
    assert.equal((await turn.call('review')).ok, false);
    assert.equal((await reviewTurn(h, '接着聊别的').call('review')).ok, false);
    const fresh = await seededHarness(home);
    assert.equal((await reviewTurn(fresh, '接着聊别的').call('review')).ok, false);
    assert.equal(h.requests.length + fresh.requests.length, 0);
  }, { seed: makeSeed() });
});

test('host: 整理全部手记跨五组和重启恢复未完遍、回顾页，入选后重读才可沉淀且只存草稿', async () => {
  const seed = makeSeed();
  seed.diary = Array.from({ length: 81 }, (_, i) => normalizeDiaryEntry({
    id: `d_all_${i}`, created_at: NOW - (81 - i) * 1000, text: `第${i}页夹着一枚蓝书签。`, session: 'synthetic-book',
  })).reverse();
  await withHome(async home => {
    const file = path.join(dataDirFor(home), 'review', 'progress.json');
    const read = async () => JSON.parse(await readFile(file, 'utf8'));
    const h = await seededHarness(home);
    const before = await h.provided.get('feiyuMemory').snapshot();
    const start = reviewTurn(h, '整理全部手记');
    const first = await start.ok('review');
    const note = { kind: '瞬间', ids: ['d_all_0'], text: '第一枚蓝书签夹在书页边。' };
    await start.ok('reflect', { token: first.token, items: [note] });
    const unfinished = await start.ok('review');
    start.end();

    const fresh = await seededHarness(home);
    const turn = reviewTurn(fresh, '整理全部手记');
    assert.equal((await turn.ok('review')).token, unfinished.token);
    assert.equal((await turn.call('reflect', { token: first.token, items: [note] })).ok, false);
    for (let group = 1; group <= 5; group++) {
      const ids = Array.from({ length: Math.min(20, 81 - (group - 1) * 20) }, (_, i) => `d_all_${(group - 1) * 20 + i}`);
      for (let pass = group === 1 ? 1 : 0; pass < 3; pass++) {
        const page = await turn.ok('review');
        assert.equal(page.group, group);
        assert.deepEqual(page.rows.map(row => row.id), ids);
        assert.equal(page.remaining, Math.max(0, 81 - group * 20));
        assert.equal((await turn.ok('review')).token, page.token);
        assert.equal((await read()).groups[group - 1].pass, pass);
        const items = pass === 0 ? [{ kind: '瞬间', ids: [ids[0]], text: `第${group}组的蓝书签还在。` }] : [];
        const saved = await turn.ok('reflect', { token: page.token, items });
        if (pass === 2) {
          assert.equal(typeof saved.stage, 'string');
          assert.equal(typeof saved.next, 'string');
        }
      }
      assert.equal((await turn.ok('review_status')).group, group);
      assert.equal((await read()).groups.length, group);
      assert.equal((await turn.call('review', { group: group + 1 })).ok, false);
      assert.equal((await turn.ok('review', { group: 1 })).reading, 1);
    }
    const page = await turn.ok('review');
    assert.equal(page.reviewed, 0);
    assert.equal(page.total, 5);
    assert.equal(page.notes[0].text, note.text);
    const choose = { token: page.token, items: [], keep: [page.notes[0].key] };
    const chosen = await turn.ok('reflect', choose);
    assert.equal(chosen.reviewed, 1);
    assert.equal(chosen.total, 5);
    assert.equal(chosen.done, false);
    assert.equal((await turn.call('reflect', choose)).ok, false);
    turn.end();

    const restarted = await seededHarness(home);
    const resumed = reviewTurn(restarted, '整理全部手记');
    assert.deepEqual((await resumed.ok('review_status')).overview, { ready: true, reviewed: 1, done: false });
    const completed = (await read()).groups;
    for (let reviewed = 1; reviewed < 5; reviewed++) {
      const next = await resumed.ok('review');
      assert.equal(next.reviewed, reviewed);
      assert.equal(next.total, 5);
      assert.deepEqual(next.notes.map(n => n.group), [reviewed + 1]);
      const saved = await resumed.ok('reflect', { token: next.token, items: [], keep: [next.notes[0].key] });
      assert.equal(saved.reviewed, reviewed + 1);
      assert.equal(saved.total, 5);
      assert.equal(saved.done, false);
    }
    // 获取全局 token 前回看的组不能替代入选后的核对。
    await resumed.ok('review', { group: 1 });
    const last = await resumed.ok('review');
    assert.equal(last.reviewed, 5);
    assert.equal(last.total, 5);
    assert.deepEqual(last.notes.map(n => n.sourceGroups), [[1], [2], [3], [4], [5]]);
    const summary = { kind: '关联', ids: ['d_all_0', 'd_all_80'], text: '开头和最后的蓝书签让我想起同一本旧书。' };
    const submit = { token: last.token, items: [summary] };
    assert.equal((await resumed.call('reflect', submit)).ok, false);
    for (const group of [1, 5]) await resumed.ok('review', { group });
    const final = await resumed.ok('reflect', submit);
    assert.equal(final.reviewed, 5);
    assert.equal(final.total, 5);
    assert.equal(final.done, true);
    const finished = await read();
    assert.deepEqual(finished.groups, completed);
    assert.equal(finished.overview.final[0].text, summary.text);
    assert.ok(!JSON.stringify(await restarted.provided.get('feiyuMemory').snapshot()).includes(summary.text));
    assert.deepEqual((await restarted.provided.get('feiyuMemory').snapshot()).diary, before.diary);
    resumed.end();

    const done = reviewTurn(restarted, '整理全部手记');
    assert.deepEqual((await done.ok('review_status')).overview, { ready: true, reviewed: 5, done: true });
    assert.equal((await done.ok('review')).notes[0].text, summary.text);
    assert.equal((await done.call('reflect', submit)).ok, false);
    assert.deepEqual(await read(), finished);
    assert.equal(h.requests.length + fresh.requests.length + restarted.requests.length, 0);
  }, { seed });
});

test('host: 整理全部手记同轮三遍读取不能替代全局入选后的重读', async () => {
  await withHome(async home => {
    const h = await seededHarness(home);
    const turn = reviewTurn(h, '整理全部手记');
    const item = { kind: '瞬间', ids: ['d_test_01'], text: '我记得那次没问清语言就动手。' };
    for (let pass = 0; pass < 3; pass++) {
      const page = await turn.ok('review');
      await turn.ok('reflect', { token: page.token, items: pass === 0 ? [item] : [] });
    }
    const page = await turn.ok('review');
    assert.equal(page.reviewed, 0);
    assert.equal(page.total, 1);
    await turn.ok('reflect', { token: page.token, items: [], keep: [page.notes[0].key] });
    const final = await turn.ok('review');
    const submit = { token: final.token, items: [item] };
    assert.equal((await turn.call('reflect', submit)).ok, false);
    await turn.ok('review', { group: 1 });
    assert.equal((await turn.ok('reflect', submit)).done, true);
    assert.equal(h.requests.length, 0);
  }, { seed: makeSeed() });
});

test('host: 整理手记只追溯本轮读过的来源，等待读取期间删除则撤回结果', async () => {
  const seed = makeSeed();
  await withHome(async home => {
    const h = await seededHarness(home);
    const turn = reviewTurn(h, '开始整理手记');
    const arg = { id: 'd_test_02' };
    assert.equal((await turn.call('trace', arg)).ok, false);
    await turn.ok('review');
    assert.equal((await turn.call('trace', arg)).ok, false);
    const original = h.ctx.get;
    const text = '我翻出一篇很久以前写的小说，想发给你看看。';
    let wait;
    let closed = 0;
    const store = {
      async open(id, access) {
        assert.equal(id, 's1');
        assert.equal(access, 'read');
        return {
          async read() {
            await wait;
            return { events: [
              { type: 'turn/start', seq: 0, time: NOW - 3, data: { turn: 1 } },
              { ...userEvent(text), time: NOW - 2 },
              { type: 'turn/end', seq: 2, time: NOW - 1, data: { turn: 1 } },
            ] };
          },
          async close() { closed++; },
        };
      },
    };
    h.ctx.get = name => name === 'sessionPersistence' ? store : original(name);
    const found = await turn.ok('trace', arg);
    assert.equal(found.candidates[0].text, text);
    assert.equal(closed, 1);
    let finish;
    let reading;
    const started = new Promise(resolve => { reading = resolve; });
    wait = { then(resolve) { finish = resolve; reading(); } };
    const pending = turn.call('trace', arg);
    await started;
    await h.provided.get('feiyuMemory').forget(arg.id);
    finish();
    const response = await pending;
    assert.equal(response.ok, false);
    assert.ok(!response.text.includes(text));
    assert.equal(closed, 2);
    assert.ok(!(await readFile(path.join(dataDirFor(home), 'review', 'progress.json'), 'utf8')).includes(text));
  }, { seed });
});

test('host: 整理手记备份失败不推进，不影响档案队列，重试一次即可', async () => {
  await withHome(async home => {
    const h = await seededHarness(home);
    const turn = reviewTurn(h, '开始整理手记');
    const { token } = await turn.ok('review');
    const backup = path.join(dataDirFor(home), 'review', 'previous.json');
    await mkdir(backup);
    const args = { token, items: [] };
    assert.equal((await turn.call('reflect', args)).ok, false);
    assert.equal((await turn.ok('review_status')).stage, '重温');
    await rm(backup, { recursive: true });
    assert.equal((await turn.ok('reflect', args)).stage, '串联');
    assert.equal((await h.provided.get('feiyuMemory').snapshot()).degraded, false);
    const pack = path.join(home, 'replace.dshpack');
    await writeFile(pack, packArchive(makeSeed()));
    await h.provided.get('feiyuMemory').importPack(pack, 'replace');
    assert.equal((await turn.call('review')).ok, false);
    assert.equal((await reviewTurn(h, '查看整理进度').ok('review_status')).group, 0);
  }, { seed: makeSeed() });
});

test('host: 整理手记拒绝越界来源、密钥和无效关联，删除同步清理草稿和备份', async () => {
  const seed = makeSeed();
  const key = 'sk-' + 'a'.repeat(24);
  seed.diary.push(normalizeDiaryEntry({ id: 'd_secret', text: `密钥 ${key}`, created_at: NOW }));
  await withHome(async home => {
    const h = await seededHarness(home);
    const svc = h.provided.get('feiyuMemory');
    const turn = reviewTurn(h, '开始整理手记');
    const { rows, token } = await turn.ok('review');
    assert.equal(rows.length, 2);
    const item = { kind: '感想', text: '那天我太急了，电话 13812345678。', ids: ['d_test_01'] };
    for (const patch of [{ text: key }, { ids: ['d_secret'] }, { ids: ['unknown'] }, { kind: '关联' }, { text: '别记' }]) {
      assert.equal((await turn.call('reflect', { token, items: [item, { ...item, ...patch }] })).ok, false);
    }
    assert.equal((await turn.ok('review_status')).drafts, 0);
    await turn.ok('reflect', { token, items: [item] });
    const next = await turn.ok('review');
    assert.doesNotMatch(next.notes[0].text, /13812345678/);
    await turn.ok('reflect', { token: next.token, items: [] });
    const files = ['progress.json', 'previous.json'].map(f => path.join(dataDirFor(home), 'review', f));
    for (const f of files) assert.match(await readFile(f, 'utf8'), /那天我太急/);
    assert.equal(await svc.forget('d_test_01'), true);
    for (const f of files) assert.doesNotMatch(await readFile(f, 'utf8'), /那天我太急|d_test_01|13812345678/);
    assert.equal((await turn.ok('review')).rows.length, 1);
    assert.equal(await svc.burn(), true);
    for (const f of files) assert.deepEqual(JSON.parse(await readFile(f, 'utf8')).groups, []);
  }, { seed });
});

for (const mode of ['merge', 'replace']) {
  test(`host: ${mode} 导入恢复明确选择的已删条目，重启后不复活其他日记`, async () => {
    await withHome(async home => {
      const svc = (await seededHarness(home)).provided.get('feiyuMemory');
      const incoming = makeSeed();
      incoming.diary.pop();
      const file = path.join(home, 'one.dshpack');
      await writeFile(file, packArchive(incoming));
      await svc.forget('d_test_01');
      const ids = mode === 'merge' ? ['d_test_01', 'd_test_02'] : ['d_test_01'];
      assert.equal((await svc.importPack(file, mode)).diaryCount, ids.length);
      const restarted = (await seededHarness(home)).provided.get('feiyuMemory');
      assert.deepEqual((await restarted.snapshot()).diary.map(e => e.id), ids);
    }, { seed: makeSeed() });
  });
}

test('host: 缺少月份文件的可解压包不能覆盖原档案', async () => {
  await withHome(async home => {
    const svc = (await seededHarness(home)).provided.get('feiyuMemory');
    const file = path.join(home, 'partial.dshpack');
    await writeFile(file, zipSync(archiveToFiles(makeSeed()).filter(f => !f.name.endsWith('.jsonl'))));
    await assert.rejects(svc.importPack(file, 'replace'), /未导入/);
    assert.equal((await svc.snapshot()).diaryCount, 2);
  }, { seed: makeSeed() });
});

for (const succeeds of [true, false]) {
  test(`host: 写入隔离 替换${succeeds ? '成功取消' : '失败保留'}无旧日记引用的固化、队列和对话`, async () => {
    await withHome(async home => {
      const h = await seededHarness(home);
      const svc = h.provided.get('feiyuMemory');
      const agent = h.makeAgent('replace-session');
      const speak = (text, seq) => {
        h.emit('session/event', { id: agent.id }, userEvent(text, seq));
        h.emit('agent/turn-stopping', { agent });
      };
      h.setReply(JSON.stringify({ diary: { text: '我和他在湖边看鸭子。', summary: '看鸭子', salience: 0.8 } }));
      const llm = h.ctx.get('llm');
      const stream = llm.stream;
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      let started;
      const pending = new Promise(resolve => { started = resolve; });
      llm.stream = async function* (opts) {
        if (opts.purpose === 'feiyu-notes-consolidate') {
          started();
          await gate;
        }
        yield* stream(opts);
      };
      speak('替换前的湖边旧话甲', 1);
      await pending;
      speak('替换前的湖边旧话乙', 2);
      h.emit('session/event', { id: agent.id }, userEvent('替换前未收尾的旧话丙', 3));
      const incoming = createEmptyArchive(NOW);
      incoming.diary = [normalizeDiaryEntry({
        id: 'd_incoming', text: '新档案里的登山经历', summary: '登山', created_at: NOW, date: '2099-10-01',
      })];
      const file = path.join(home, 'replacement.dshpack');
      await writeFile(file, packArchive(incoming));
      const block = path.join(dataDirFor(home), 'diary', `2099-10.jsonl.tmp-${process.pid}`);
      if (!succeeds) await mkdir(block, { recursive: true });
      try {
        if (succeeds) assert.equal((await svc.importPack(file, 'replace')).diaryCount, 1);
        else await assert.rejects(svc.importPack(file, 'replace'), /写入失败/);
      } finally {
        if (!succeeds) await rm(block, { recursive: true });
        release();
      }
      const snap = await svc.snapshot();
      if (succeeds) {
        assert.deepEqual(snap.diary.map(e => e.id), ['d_incoming']);
        assert.equal(h.getJudgeCalls(), 1);
        h.emit('agent/turn-stopping', { agent });
        await svc.snapshot();
        assert.equal(h.getJudgeCalls(), 1, '替换前未收尾的消息不能再次排队');
      } else {
        assert.equal(h.getJudgeCalls(), 2);
        assert.ok(snap.diary.some(e => e.text.includes('鸭子')));
        assert.ok(!snap.diary.some(e => e.id === 'd_incoming'));
      }
      speak('新的公园对话', 4);
      await svc.snapshot();
      const transcript = JSON.stringify(h.getLastRequest().messages);
      if (succeeds) assert.doesNotMatch(transcript, /湖边旧话|未收尾的旧话/);
      else assert.match(transcript, /湖边旧话/);
    });
  });
}

test('host: 写入隔离 替换写盘期间排队的删除不误删新档案同号日记', { timeout: 5000 }, async () => {
  const seed = makeSeed();
  for (const entry of seed.diary) entry.summary = '已有摘要';
  await withHome(async home => {
    const h = await seededHarness(home);
    const svc = h.provided.get('feiyuMemory');
    const incoming = structuredClone(seed);
    incoming.diary[0].text = '替换进来的同号新正文';
    incoming.persona = ensurePersonaStructure('替换进来的新人格');
    incoming.manifest.generator = 'replacement-test';
    const file = path.join(home, 'same-id.dshpack');
    await writeFile(file, packArchive(incoming));
    let watcher;
    const deletion = new Promise(resolve => {
      watcher = watch(dataDirFor(home), (_event, filename) => {
        if (String(filename) !== 'manifest.json') return;
        watcher.close();
        resolve(svc.forget('d_test_01'));
      });
    });
    try {
      await svc.importPack(file, 'replace');
      assert.equal(await deletion, false);
    } finally { watcher.close(); }
    const snap = await svc.snapshot();
    assert.equal(snap.diary.find(e => e.id === 'd_test_01').text, incoming.diary[0].text);
    const restarted = (await seededHarness(home)).provided.get('feiyuMemory');
    assert.equal((await restarted.snapshot()).diary.find(e => e.id === 'd_test_01').text, incoming.diary[0].text);
  }, { seed });
});

for (const conflicting of [true, false]) {
  test(`host: 写入隔离 显式合并同号${conflicting ? '异文返回冲突提示' : '同文安静去重'}`, async () => {
    const seed = makeSeed();
    await withHome(async home => {
      const svc = (await seededHarness(home)).provided.get('feiyuMemory');
      const incoming = structuredClone(seed);
      if (conflicting) incoming.diary[0].text = '另一个档案里碰巧同号的不同经历';
      const file = path.join(home, 'merge-collision.dshpack');
      await writeFile(file, packArchive(incoming));
      const result = await svc.importPack(file, 'merge');
      assert.equal(result.diaryCount, seed.diary.length);
      assert.equal(result.warnings.length > 0, conflicting);
      if (conflicting) assert.match(result.warnings.join('\n'), /d_test_01/);
      assert.equal((await svc.snapshot()).diary[0].text, seed.diary[0].text);
    }, { seed });
  });
}

test('host: 月份文件写失败时导入不生效，焚毁失败也保留原档案', async () => {
  await withHome(async home => {
    const svc = (await seededHarness(home)).provided.get('feiyuMemory');
    const dir = dataDirFor(home);
    const before = await svc.snapshot();
    const incoming = makeSeed();
    incoming.relationship.nickname = '不该出现的新昵称';
    incoming.diary[0].text = '不该出现在重启后的第一月';
    incoming.diary[1].date = '2099-10-01';
    const file = path.join(home, 'blocked.dshpack');
    await writeFile(file, packArchive(incoming));
    const block = path.join(dir, 'diary', `2099-10.jsonl.tmp-${process.pid}`);
    await mkdir(block);
    await assert.rejects(svc.importPack(file, 'replace'), /写入失败/);
    assert.deepEqual((await svc.snapshot()).diary, before.diary);
    await rm(block, { recursive: true });
    const stop = path.join(dir, `manifest.json.tmp-${process.pid}`);
    await mkdir(stop);
    assert.equal(await svc.burn(), false);
    assert.deepEqual((await svc.snapshot()).diary, before.diary);
    await rm(stop, { recursive: true });
    const restarted = (await seededHarness(home)).provided.get('feiyuMemory');
    const after = await restarted.snapshot();
    assert.deepEqual(after.diary, before.diary);
    assert.equal(after.relationship.nickname, before.relationship.nickname);
  }, { seed: makeSeed() });
});

test('host: 月文件有坏行时不允许删除或启动重写覆盖原件', async () => {
  await withHome(async home => {
    const svc = (await seededHarness(home)).provided.get('feiyuMemory');
    const target = (await svc.snapshot()).diary[0];
    const file = path.join(dataDirFor(home), 'diary', `${target.date.slice(0, 7)}.jsonl`);
    const partial = (await readFile(file, 'utf8')) + '{"id":"断在这里';
    await writeFile(file, partial);
    await assert.rejects(svc.forget(target.id), /写入失败/);
    const restarted = (await seededHarness(home)).provided.get('feiyuMemory');
    assert.equal((await restarted.snapshot()).degraded, true);
    assert.equal(await readFile(file, 'utf8'), partial);
  }, { seed: makeSeed() });
});

for (const operation of ['忘掉', '焚毁']) {
  test(`host: ${operation}后丢弃进行中及排队的固化，后续对话不夹带旧内容`, async () => {
    const seed = makeSeed();
    for (const e of seed.diary) e.summary = '已有摘要';
    await withHome(async home => {
      const h = await seededHarness(home);
      const svc = h.provided.get('feiyuMemory');
      const agent = h.makeAgent('s1');
      const speak = (text, seq) => {
        h.emit('session/event', { id: agent.id }, userEvent(text, seq));
        h.emit('agent/turn-stopping', { agent });
      };
      const llm = h.ctx.get('llm');
      const stream = llm.stream;
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      let started;
      const pending = new Promise(resolve => { started = resolve; });
      llm.stream = async function* (opts) {
        if (opts.purpose === 'feiyu-notes-consolidate') {
          started();
          await gate;
        }
        yield* stream(opts);
      };
      speak('过时内容甲', 1);
      await pending;
      speak('过时内容乙', 2);
      if (operation === '焚毁') h.emit('agent/disposed', { agent });
      try {
        assert.equal(await (operation === '忘掉' ? svc.forget('d_test_02') : svc.burn()), true);
      } finally { release(); }
      const expected = operation === '忘掉' ? 1 : 0;
      assert.equal((await svc.snapshot()).diaryCount, expected);
      assert.equal(h.getJudgeCalls(), 1);
      h.setReply(JSON.stringify({ diary: { text: '我和他在公园看鸭子。', summary: '看鸭子' } }));
      speak('公园看鸭子', 3);
      assert.equal((await svc.snapshot()).diaryCount, expected + 1);
      assert.doesNotMatch(JSON.stringify(h.getLastRequest().messages), /过时内容|小说/);
      assert.equal((await (await seededHarness(home)).provided.get('feiyuMemory').snapshot()).diaryCount, expected + 1);
    }, { seed });
  });
}

test('host: 固化写失败时不发布未保存的日记，诊断区别于主动跳过', async () => {
  await withHome(async home => {
    const h = await seededHarness(home);
    const svc = h.provided.get('feiyuMemory');
    const agent = h.makeAgent('record');
    const turn = async seq => {
      h.emit('session/event', { id: agent.id }, userEvent('记下这句话', seq));
      h.emit('agent/turn-stopping', { agent });
      return svc.snapshot();
    };
    await mkdir(path.join(dataDirFor(home), `manifest.json.tmp-${process.pid}`));
    const failed = await turn(1);
    assert.equal(failed.diaryCount, 0);
    assert.equal(failed.diagnostics.lastRecord, 'write_failed');
    h.setJudgeReply('no');
    assert.equal((await turn(2)).diagnostics.lastRecord, 'judge_skip');
    h.setJudgeReply('yes');
    h.setReply('{"skip":true}');
    assert.equal((await turn(3)).diagnostics.lastRecord, 'model_skip');
    h.setReply('格式错误');
    assert.equal((await turn(4)).diagnostics.lastRecord, 'invalid_json');
    h.setReply('{}');
    assert.equal((await turn(5)).diagnostics.lastRecord, 'invalid_format');
  });
});

test('host: 四类模型任务统计实际用量和耗时，日志不留输入、输出或异常原文', async () => {
  const seed = makeSeed();
  seed.diary[0].text = '私密标记-日记';
  seed.diary[0].summary = '私密标记-摘要';
  await withHome(async home => {
    const h = makeHarness();
    const messages = [];
    h.ctx.logger = { info: s => messages.push(s), warn: s => messages.push(s) };
    const llm = h.ctx.get('llm');
    const responses = {
      'feiyu-notes-judge': 'yes 私密标记-理由',
      'feiyu-notes-consolidate': '{"skip":false,"forget":["d_test_01"],"diary":{"text":"私密标记-新日记","summary":"新日记","salience":0.8}}',
      'feiyu-notes-summary': '{"items":[{"id":"d_test_02","summary":"小说"},{"id":"d_test_01","summary":"不能覆盖"}]}',
      'feiyu-notes-recall': '{"ids":["d_test_01"]}',
    };
    llm.stream = async function* ({ purpose }) {
      if (!responses[purpose]) throw new Error('私密标记-异常');
      yield { type: 'text-delta', text: responses[purpose] };
      yield { type: 'usage', usage: { inputTokens: 30, outputTokens: 4, cacheReadTokens: 20 } };
      yield { type: 'finish', reason: 'stop' };
    };
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: true });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();
    const agent = h.makeAgent('私密标记-会话');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: agent.id }, userEvent('私密标记-原句', 1));
    h.emit('agent/turn-stopping', { agent });
    assert.ok(await waitFor(async () => (await svc.snapshot()).diagnostics.summary?.state === 'done'));
    const recall = () => h.tools.get('feiyu_recall').execute({ query: '私密标记-查询' }, { agent });
    await recall();
    agent.contexts[0].text();
    responses['feiyu-notes-recall'] = null;
    await recall();
    const { diagnostics } = JSON.parse((await h.callRoute('/feiyu-notes/state')).body);
    assert.equal(diagnostics.lastRecord, 'saved');
    assert.equal(diagnostics.summary.done, 1);
    for (const task of ['judge', 'consolidate', 'summary', 'recall']) {
      const stats = diagnostics.tasks[task];
      assert.equal(stats.calls, task === 'recall' ? 2 : 1);
      assert.equal(stats.succeeded, 1);
      assert.equal(stats.successRate, 1 / stats.calls);
      assert.ok(stats.elapsedMs >= 0);
      assert.deepEqual([stats.inputTokens, stats.outputTokens, stats.cacheReadTokens], [30, 4, 20]);
    }
    assert.equal(diagnostics.tasks.recall.lastReason, 'stream_error');
    const log = await readFile(path.join(dataDirFor(home), 'feiyu.debug.log'), 'utf8');
    assert.match(log, /stream_error/);
    assert.doesNotMatch([log, ...messages, JSON.stringify(diagnostics)].join('\n'), /私密标记/);
    const restarted = (await seededHarness(home)).provided.get('feiyuMemory');
    const snap = await restarted.snapshot();
    assert.equal(snap.diary.find(e => e.id === 'd_test_01').summary, '私密标记-摘要');
    assert.equal(snap.diary.find(e => e.id === 'd_test_02').summary, '小说');
  }, { seed });
});

test('host: 补摘要逐篇核对原话，另一篇有相反归属也不能串用', async () => {
  const seed = makeSeed();
  seed.diary[0].text = '他看了木雕，说这些都是我自己刻的，他会收好。';
  seed.diary[1].text = '我问起印章，他说是他自己刻的。';
  await withHome(async home => {
    const h = await seededHarness(home);
    h.setJudgeReply('no');
    const svc = h.provided.get('feiyuMemory');
    const llm = h.ctx.get('llm');
    const stream = llm.stream;
    llm.stream = async function* (opts) {
      if (opts.purpose !== 'feiyu-notes-summary') return yield* stream(opts);
      yield { type: 'text-delta', text: JSON.stringify({ items: [
        { id: 'd_test_01', summary: '木雕·他说是他自己刻的·他会收好' },
        { id: 'd_test_02', summary: '印章·他说是他自己刻的' },
      ] }) };
    };
    const agent = h.makeAgent('summary-roles');
    h.emit('session/event', { id: agent.id }, userEvent('中午好'));
    h.emit('agent/turn-stopping', { agent });
    assert.ok(await waitFor(async () => (await svc.snapshot()).diagnostics.summary?.state === 'done'));
    const restarted = await seededHarness(home);
    const { diary } = await restarted.provided.get('feiyuMemory').snapshot();
    assert.equal(diary.find(e => e.id === 'd_test_01').summary, '木雕·他会收好');
    assert.equal(diary.find(e => e.id === 'd_test_02').summary, '印章·他说是他自己刻的');
  }, { seed });
});

test('host: 补摘要时原文已被替换，旧任务不覆盖新摘要', async () => {
  const seed = makeSeed();
  seed.diary[1].summary = '保留';
  await withHome(async home => {
    const h = await seededHarness(home);
    const svc = h.provided.get('feiyuMemory');
    h.setJudgeReply('no');
    const llm = h.ctx.get('llm');
    const stream = llm.stream;
    let finished;
    const done = new Promise(resolve => { finished = resolve; });
    llm.stream = async function* (opts) {
      if (opts.purpose !== 'feiyu-notes-summary') return yield* stream(opts);
      const file = path.join(home, 'new.dshpack');
      seed.diary[0] = { ...seed.diary[0], text: '新正文', summary: '新摘要' };
      await writeFile(file, packArchive(seed));
      await svc.importPack(file, 'replace');
      yield { type: 'text-delta', text: '{"items":[{"id":"d_test_01","summary":"旧摘要"}]}' };
      finished();
    };
    const agent = h.makeAgent('summary-changed');
    h.emit('session/event', { id: agent.id }, userEvent('你好', 1));
    h.emit('agent/turn-stopping', { agent });
    await done;
    await new Promise(resolve => setImmediate(resolve));
    const { diary, diagnostics } = await svc.snapshot();
    assert.equal(diagnostics.summary, null);
    assert.equal(diary[0].summary, '新摘要');
  }, { seed });
});

test('host: 写入隔离 替换后旧摘要不串入同号同文条目，新轮可以补摘要', async () => {
  const seed = createEmptyArchive(NOW);
  seed.diary = [normalizeDiaryEntry({ id: 'd_summary', text: '我和他在湖边看鸭子。', created_at: NOW })];
  await withHome(async home => {
    const h = await seededHarness(home);
    const svc = h.provided.get('feiyuMemory');
    const agent = h.makeAgent('replace-summary');
    h.setJudgeReply('no');
    const llm = h.ctx.get('llm');
    const stream = llm.stream;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let started;
    const pending = new Promise(resolve => { started = resolve; });
    let finished;
    const done = new Promise(resolve => { finished = resolve; });
    let first = true;
    llm.stream = async function* (opts) {
      if (opts.purpose !== 'feiyu-notes-summary' || !first) return yield* stream(opts);
      first = false;
      started();
      try {
        await gate;
        yield { type: 'text-delta', text: '{"items":[{"id":"d_summary","summary":"旧任务的摘要"}]}' };
        yield { type: 'finish', reason: 'stop' };
      } finally { finished(); }
    };
    h.emit('session/event', { id: agent.id }, userEvent('你好', 1));
    h.emit('agent/turn-stopping', { agent });
    await pending;
    const file = path.join(home, 'same-summary-source.dshpack');
    await writeFile(file, packArchive(seed));
    try { await svc.importPack(file, 'replace'); }
    finally { release(); }
    await done;
    await new Promise(resolve => setImmediate(resolve));
    const snap = await svc.snapshot();
    assert.ok(!snap.diary[0].summary);
    assert.equal(snap.diagnostics.summary, null);
    h.emit('session/event', { id: agent.id }, userEvent('又见面了', 2));
    h.emit('agent/turn-stopping', { agent });
    assert.ok(await waitFor(async () => (await svc.snapshot()).diagnostics.summary?.state === 'done'));
    assert.equal((await svc.snapshot()).diary[0].summary, '我和他在湖边看鸭子。');
  }, { seed });
});

test('host: 写入隔离 替换后旧召回请求不向新档案写诊断', async () => {
  const seed = makeSeed();
  for (const entry of seed.diary) entry.summary = '已有摘要';
  await withHome(async home => {
    const h = await seededHarness(home);
    const svc = h.provided.get('feiyuMemory');
    const llm = h.ctx.get('llm');
    const stream = llm.stream;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let started;
    const pending = new Promise(resolve => { started = resolve; });
    llm.stream = async function* (opts) {
      if (opts.purpose !== 'feiyu-notes-recall') return yield* stream(opts);
      started();
      await gate;
      yield { type: 'text-delta', text: '{"ids":["d_test_01"]}' };
      yield { type: 'finish', reason: 'stop' };
    };
    const agent = h.makeAgent('replace-recall');
    const recall = h.tools.get('feiyu_recall').execute({ query: '排序' }, { agent });
    await pending;
    const file = path.join(home, 'recall-replacement.dshpack');
    await writeFile(file, packArchive(seed));
    try { await svc.importPack(file, 'replace'); }
    finally { release(); }
    assert.equal((await recall).found, 0);
    const snap = await svc.snapshot();
    assert.ok(!snap.diagnostics.tasks.recall);
    const manifest = JSON.parse(await readFile(path.join(dataDirFor(home), 'manifest.json'), 'utf8'));
    assert.ok(!manifest.pick_stats);
    assert.ok(!manifest.model_stats?.recall);
  }, { seed });
});

for (const failure of ['stream_error', 'truncated', 'write_failed', 'timeout']) {
  test(`host: 摘要 ${failure} 不发布部分结果，状态说明失败原因`, async t => {
    await withHome(async home => {
      const h = await seededHarness(home);
      const svc = h.provided.get('feiyuMemory');
      const dir = dataDirFor(home);
      const llm = h.ctx.get('llm');
      const stream = llm.stream;
      h.setJudgeReply('no');
      if (failure === 'timeout') {
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        t.mock.method(AbortSignal, 'timeout', ms => timeout(ms === 60000 ? 10 : ms));
      }
      llm.stream = async function* (opts) {
        if (opts.purpose !== 'feiyu-notes-summary') return yield* stream(opts);
        if (failure === 'timeout') await new Promise(() => {});
        yield { type: 'text-delta', text: '{"items":[{"id":"d_test_01","summary":"不能落盘"}]}' };
        if (failure === 'write_failed') await mkdir(path.join(dir, `manifest.json.tmp-${process.pid}`));
        if (failure === 'stream_error') throw new Error('provider 异常');
        yield { type: 'finish', reason: { kind: failure === 'truncated' ? 'max-tokens' : 'stop' } };
      };
      const agent = h.makeAgent('summary-failure');
      h.emit('session/event', { id: agent.id }, userEvent('你好', 1));
      h.emit('agent/turn-stopping', { agent });
      assert.ok(await waitFor(async () => (await svc.snapshot()).diagnostics.summary?.state === 'error', 8000));
      const { diary, diagnostics } = await svc.snapshot();
      assert.equal(diagnostics.summary.reason, failure);
      assert.equal(diagnostics.summary.done, 0);
      assert.equal(diagnostics.tasks.summary.inputTokens, null);
      assert.ok(diary.every(e => !e.summary));
      if (failure !== 'write_failed') {
        const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
        assert.deepEqual(manifest.summary_backfill, diagnostics.summary);
      }
    }, { seed: makeSeed() });
  });
}

test('host: 摘要用独立的 2000 token 预算，截断缩批后完整补齐并保留原因', async t => {
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => timer(fn, [1500, 2000].includes(ms) ? 1 : ms, ...args));
  const seed = createEmptyArchive(NOW);
  seed.diary = Array.from({ length: 5 }, (_, i) => normalizeDiaryEntry({ id: `d_budget_${i}`, text: `虚构日记${i}`, created_at: NOW + i }));
  await withHome(async home => {
    const h = await seededHarness(home);
    h.setJudgeReply('no');
    const svc = h.provided.get('feiyuMemory');
    const llm = h.ctx.get('llm');
    const stream = llm.stream;
    const batches = [];
    llm.stream = async function* (opts) {
      if (opts.purpose !== 'feiyu-notes-summary') return yield* stream(opts);
      assert.equal(opts.maxTokens, 2000);
      const ids = [...opts.messages[0].content[0].text.matchAll(/^(d_budget_\d+)$/gm)].map(m => m[1]);
      batches.push(ids);
      yield { type: 'text-delta', text: JSON.stringify({ items: ids.map(id => ({ id, summary: `日记${id.at(-1)}` })) }) };
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: batches.length === 1 ? 2000 : 20 } };
      yield { type: 'finish', reason: { kind: batches.length === 1 ? 'max-tokens' : 'stop' } };
    };
    const agent = h.makeAgent('summary-budget');
    h.emit('session/event', { id: agent.id }, userEvent('你好', 1));
    h.emit('agent/turn-stopping', { agent });
    assert.equal(batches.length, 0);
    assert.ok(await waitFor(async () => (await svc.snapshot()).diagnostics.summary?.state === 'done'));
    const snap = await svc.snapshot();
    assert.deepEqual(batches.map(ids => ids.length), [5, 2, 2, 1]);
    assert.ok(snap.diary.every(e => e.summary === `日记${e.id.at(-1)}`));
    assert.equal(snap.diagnostics.summary.lastReason, 'truncated');
    assert.equal(snap.diagnostics.tasks.summary.calls, 4);
    assert.equal(snap.diagnostics.tasks.summary.succeeded, 3);
    assert.equal(snap.diagnostics.tasks.summary.lastFailure, 'truncated');
    const restarted = (await seededHarness(home)).provided.get('feiyuMemory');
    const restored = await restarted.snapshot();
    assert.deepEqual(restored.diagnostics.tasks, snap.diagnostics.tasks);
    assert.deepEqual(restored.diagnostics.summary, snap.diagnostics.summary);
  }, { seed });
});

for (const failure of ['invalid_json', 'stream_error']) test(`host: 摘要单篇 ${failure} 后有限跳过，后续条目仍补齐，下一轮及重启不再空转`, async t => {
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => timer(fn, [1500, 2000].includes(ms) ? 1 : ms, ...args));
  const now = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => now() + offset);
  const seed = createEmptyArchive(NOW);
  seed.diary = ['d_bad', 'd_good'].map((id, i) => normalizeDiaryEntry({ id, text: `虚构正文${i}`, created_at: NOW + i }));
  await withHome(async home => {
    const h = await seededHarness(home);
    h.setJudgeReply('no');
    const svc = h.provided.get('feiyuMemory');
    const llm = h.ctx.get('llm');
    const stream = llm.stream;
    const batches = [];
    llm.stream = async function* (opts) {
      if (opts.purpose !== 'feiyu-notes-summary') return yield* stream(opts);
      const body = opts.messages[0].content[0].text;
      const ids = [...body.matchAll(/^(d_bad|d_good)$/gm)].map(m => m[1]);
      batches.push(ids);
      if (ids.includes('d_bad') && failure === 'stream_error') throw new Error('虚构单篇异常');
      if (ids.includes('d_bad')) yield { type: 'text-delta', text: 'invalid JSON' };
      else yield { type: 'text-delta', text: '{"items":[{"id":"d_good","summary":"正文1"}]}' };
      yield { type: 'finish', reason: 'stop' };
    };
    const agent = h.makeAgent('summary-skip');
    const chat = seq => {
      h.emit('session/event', { id: agent.id }, userEvent('你好', seq));
      h.emit('agent/turn-stopping', { agent });
    };
    chat(1);
    assert.ok(await waitFor(async () => (await svc.snapshot()).diagnostics.summary?.state === 'stopped'));
    const snap = await svc.snapshot();
    assert.deepEqual(batches, [['d_bad', 'd_good'], ['d_bad'], ['d_bad'], ['d_good']]);
    assert.ok(!snap.diary.find(e => e.id === 'd_bad').summary);
    assert.equal(snap.diary.find(e => e.id === 'd_good').summary, '正文1');
    assert.equal(snap.diagnostics.summary.reason, failure);
    assert.deepEqual(snap.diagnostics.summary.failed, [{ ...entryRef(seed.diary[0]), attempts: 2, reason: failure }]);
    chat(2);
    assert.ok(await waitFor(() => h.getJudgeCalls() === 2));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(batches.length, 4);
    const restarted = await seededHarness(home);
    restarted.setJudgeReply('no');
    const nextAgent = restarted.makeAgent('summary-skip-restart');
    restarted.emit('session/event', { id: nextAgent.id }, userEvent('你好', 1));
    restarted.emit('agent/turn-stopping', { agent: nextAgent });
    await restarted.provided.get('feiyuMemory').snapshot();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(restarted.getSummaryCalls(), 0);
    offset = 3600001;
    restarted.emit('session/event', { id: nextAgent.id }, userEvent('一小时后再来', 2));
    restarted.emit('agent/turn-stopping', { agent: nextAgent });
    await restarted.provided.get('feiyuMemory').snapshot();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(restarted.getSummaryCalls(), 0);
  }, { seed });
});

test('host: 摘要超时跨任务累计三次后冷却，即时重启仍限流，一小时后真人轮可恢复', async t => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => timeout(ms === 60000 ? 10 : ms));
  const now = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => now() + offset);
  const seed = createEmptyArchive(NOW);
  seed.diary = [normalizeDiaryEntry({ id: 'd_failure', text: '虚构正文', created_at: NOW })];
  seed.manifest.last_decay_at = NOW - 3600000;
  await withHome(async home => {
    const h = await seededHarness(home);
    h.setJudgeReply('no');
    const svc = h.provided.get('feiyuMemory');
    const llm = h.ctx.get('llm');
    const stream = llm.stream;
    let calls = 0;
    llm.stream = async function* (opts) {
      if (opts.purpose !== 'feiyu-notes-summary') return yield* stream(opts);
      calls++;
      await new Promise(() => {});
    };
    const agent = h.makeAgent('summary-repeat-errors');
    for (let seq = 1; seq <= 3; seq++) {
      h.emit('session/event', { id: agent.id }, userEvent('你好', seq));
      h.emit('agent/turn-stopping', { agent });
      assert.ok(await waitFor(async () => (await svc.snapshot()).diagnostics.summary?.failures === seq));
      assert.equal(calls, seq);
    }
    h.emit('session/event', { id: agent.id }, userEvent('再见', 4));
    h.emit('agent/turn-stopping', { agent });
    assert.ok(await waitFor(() => h.getJudgeCalls() === 4));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 3);
    const restarted = await seededHarness(home);
    restarted.setJudgeReply('no');
    const nextSvc = restarted.provided.get('feiyuMemory');
    const restored = await nextSvc.snapshot();
    assert.equal(restored.diagnostics.summary.failures, 3);
    assert.equal(restored.diagnostics.summary.reason, 'timeout');
    assert.equal(restored.diagnostics.tasks.summary.calls, 3);
    const nextAgent = restarted.makeAgent('summary-paused-restart');
    restarted.emit('session/event', { id: nextAgent.id }, userEvent('你好', 1));
    restarted.emit('agent/turn-stopping', { agent: nextAgent });
    assert.ok(await waitFor(() => restarted.getJudgeCalls() === 1));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(restarted.getSummaryCalls(), 0);
    const manifest = JSON.parse(await readFile(path.join(dataDirFor(home), 'manifest.json'), 'utf8'));
    assert.equal(manifest.last_decay_at, seed.manifest.last_decay_at);
    assert.equal(manifest.model_stats.summary.calls, 3);
    offset = 3600001;
    restarted.emit('session/event', { id: nextAgent.id }, userEvent('过了一小时再聊', 2));
    restarted.emit('agent/turn-stopping', { agent: nextAgent });
    assert.ok(await waitFor(async () => (await nextSvc.snapshot()).diagnostics.summary?.state === 'done'));
    const recovered = await nextSvc.snapshot();
    assert.equal(restarted.getSummaryCalls(), 1);
    assert.equal(recovered.diary[0].summary, '虚构正文');
    assert.equal(recovered.diagnostics.summary.failures, 0);
    assert.equal(recovered.diagnostics.summary.lastReason, 'timeout');
    assert.equal(recovered.diagnostics.tasks.summary.calls, 4);
    assert.deepEqual(recovered.diagnostics.summary.failed, []);
  }, { seed });
});

test('host: 摘要替换导入恢复包内诊断和统计，焚毁后清空诊断', async () => {
  await withHome(async home => {
    const h = await seededHarness(home);
    const svc = h.provided.get('feiyuMemory');
    const incoming = createEmptyArchive(NOW);
    incoming.diary = [normalizeDiaryEntry({ id: 'd_import_failure', text: '虚构正文', created_at: NOW })];
    incoming.manifest.summary_backfill = { total: 1, done: 0, state: 'error', reason: 'no_items', failures: 3, batchSize: 1, lastReason: 'no_items', failed: [], at: NOW };
    incoming.manifest.model_stats = { summary: { calls: 7, succeeded: 4, successRate: 4 / 7, elapsedMs: 70, inputTokens: 700, outputTokens: 100, cacheReadTokens: null, lastReason: 'no_items' } };
    incoming.manifest.last_decay_at = NOW - 3600000;
    const file = path.join(home, 'summary-state.dshpack');
    await writeFile(file, packArchive(incoming));
    await svc.importPack(file, 'replace');
    const snap = await svc.snapshot();
    assert.deepEqual(snap.diagnostics.tasks, incoming.manifest.model_stats);
    assert.deepEqual(snap.diagnostics.summary, incoming.manifest.summary_backfill);
    const manifest = JSON.parse(await readFile(path.join(dataDirFor(home), 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.model_stats, incoming.manifest.model_stats);
    assert.deepEqual(manifest.summary_backfill, incoming.manifest.summary_backfill);
    assert.equal(manifest.last_decay_at, incoming.manifest.last_decay_at);
    const restarted = (await seededHarness(home)).provided.get('feiyuMemory');
    assert.deepEqual((await restarted.snapshot()).diagnostics.tasks, snap.diagnostics.tasks);
    assert.equal(await svc.burn(), true);
    const burned = await svc.snapshot();
    assert.deepEqual(burned.diagnostics.tasks, {});
    assert.equal(burned.diagnostics.summary, null);
    assert.deepEqual(JSON.parse(await readFile(path.join(dataDirFor(home), 'manifest.json'), 'utf8')).model_stats, {});
  }, { seed: makeSeed() });
});

test('host: 摘要焚毁时在途旧任务不恢复原诊断或统计', async () => {
  const seed = createEmptyArchive(NOW);
  seed.diary = [normalizeDiaryEntry({ id: 'd_burn_summary', text: '虚构正文', created_at: NOW })];
  await withHome(async home => {
    const h = await seededHarness(home);
    h.setJudgeReply('no');
    const svc = h.provided.get('feiyuMemory');
    const llm = h.ctx.get('llm');
    const stream = llm.stream;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let started;
    const pending = new Promise(resolve => { started = resolve; });
    let finished;
    const done = new Promise(resolve => { finished = resolve; });
    llm.stream = async function* (opts) {
      if (opts.purpose !== 'feiyu-notes-summary') return yield* stream(opts);
      started();
      try {
        await gate;
        yield { type: 'text-delta', text: '{"items":[{"id":"d_burn_summary","summary":"旧任务的摘要"}]}' };
        yield { type: 'finish', reason: 'stop' };
      } finally { finished(); }
    };
    const agent = h.makeAgent('summary-burn-inflight');
    h.emit('session/event', { id: agent.id }, userEvent('你好', 1));
    h.emit('agent/turn-stopping', { agent });
    await pending;
    try { assert.equal(await svc.burn(), true); }
    finally { release(); }
    await done;
    await new Promise(resolve => setImmediate(resolve));
    const snap = await svc.snapshot();
    assert.deepEqual(snap.diary, []);
    assert.equal(snap.diagnostics.summary, null);
    assert.deepEqual(snap.diagnostics.tasks, {});
    const manifest = JSON.parse(await readFile(path.join(dataDirFor(home), 'manifest.json'), 'utf8'));
    assert.equal(manifest.summary_backfill, undefined);
    assert.deepEqual(manifest.model_stats, {});
  }, { seed });
});

test('host: 摘要恢复中断时的缩批状态，从未完成条目继续', async () => {
  const seed = makeSeed();
  seed.diary[0].summary = '已完成的摘要';
  seed.manifest.summary_backfill = { total: 2, done: 1, state: 'running', reason: 'truncated', failures: 0, batchSize: 1, failed: [], lastReason: 'truncated', at: NOW };
  seed.manifest.model_stats = { summary: { calls: 4, succeeded: 3, successRate: 0.75, elapsedMs: 40, inputTokens: 100, outputTokens: 200, cacheReadTokens: null, lastReason: 'truncated' } };
  await withHome(async home => {
    const h = await seededHarness(home);
    h.setJudgeReply('no');
    const svc = h.provided.get('feiyuMemory');
    assert.deepEqual((await svc.snapshot()).diagnostics.summary, seed.manifest.summary_backfill);
    const agent = h.makeAgent('summary-resume');
    h.emit('session/event', { id: agent.id }, userEvent('你好', 1));
    h.emit('agent/turn-stopping', { agent });
    assert.ok(await waitFor(async () => (await svc.snapshot()).diagnostics.summary?.state === 'done'));
    const snap = await svc.snapshot();
    assert.equal(h.getSummaryCalls(), 1);
    assert.equal(snap.diary.find(e => e.id === seed.diary[0].id).summary, '已完成的摘要');
    assert.equal(snap.diary.find(e => e.id === seed.diary[1].id).summary, seed.diary[1].text.slice(0, 12));
    assert.equal(snap.diagnostics.tasks.summary.calls, 5);
    assert.equal(snap.diagnostics.summary.lastReason, 'truncated');
  }, { seed });
});

test('panel: 三个接口都注册上了', async () => {
  await withHome(async (home) => {
    const h = await seededHarness(home);
    assert.deepEqual(
      [...h.routes.keys()].sort(),
      ['exact:/feiyu-notes/export', 'exact:/feiyu-notes/forget', 'exact:/feiyu-notes/state'],
    );
  }, { seed: makeSeed() });
});

test('panel: GET /state 给出界面要的字段，且按时间倒序', async () => {
  await withHome(async (home) => {
    const h = await seededHarness(home);
    const res = await h.callRoute('/feiyu-notes/state');
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'], /application\/json/);
    const body = JSON.parse(res.body);

    assert.equal(body.ok, true);
    assert.equal(body.count, 2);
    assert.equal(body.diary.length, 2);
    assert.ok(body.diary[0].text.includes('小说'), '最近的排最前');
    assert.ok(body.diary[1].text.includes('排序'));

    const mine = body.traits.filter((t) => t.about === 'user');
    const self = body.traits.filter((t) => t.about === 'self');
    assert.equal(mine.length, 1);
    assert.equal(self.length, 1);
    assert.equal(mine[0].evidence, '我说了三段他说说重点');
    assert.equal(body.facts.nickname, '肥鱼');
  }, { seed: makeSeed() });
});

test('panel: 手记读完整原文、日记保留类型和关联，附加文件损坏时仍可看日记', async () => {
  const seed = makeSeed();
  const [first, last] = seed.diary;
  first.kind = 'note';
  last.keywords = ['旧书'];
  last.text = '聊起小说时，他说「先看完再聊」。';
  last.cue = { scene: '小说', quote: '先看完再聊' };
  last.link = { type: 'followup', ...entryRef(first) };
  await withHome(async home => {
    const h = await seededHarness(home);
    const state = async () => JSON.parse((await h.callRoute('/feiyu-notes/state')).body);
    const dir = dataDirFor(home);
    const noteFile = path.join(dir, '手记.md');
    const long = '没说完的故事。'.repeat(50);
    const lines = Array.from({ length: 13 }, (_, i) => `- 短笺${i}`);
    const secret = 'sk-' + 'x'.repeat(20);
    const raw = ['```', '- 只是例子', '```', ...lines, `- ${secret}`, `- ${long}`].join('\n');
    await writeFile(noteFile, raw);
    const panel = await state();
    assert.equal(panel.handNotes.length, 15);
    assert.equal(panel.handNotes[0].text, long);
    assert.equal(panel.handNotes.at(-1).text, '短笺0');
    assert.ok(!JSON.stringify(panel).includes(secret));
    assert.equal(await readFile(noteFile, 'utf8'), raw);
    assert.equal(panel.diary[1].kind, 'note');
    assert.equal(panel.diary[0].date, last.date);
    assert.equal(panel.diary[0].quote, '先看完再聊');
    assert.equal(panel.diary[1].quote, undefined);
    assert.deepEqual(panel.diary[0].keywords, ['旧书']);
    assert.deepEqual(panel.diary[0].link, { id: first.id, type: 'followup' });
    assert.deepEqual(panel.reviews, []);
    assert.equal(existsSync(path.join(dir, 'review')), false);
    await mkdir(path.join(dir, 'review'));
    await writeFile(path.join(dir, 'review/progress.json'), '{');
    const broken = await state();
    assert.equal(broken.reviewsError, true);
    assert.deepEqual(broken.handNotes, panel.handNotes);
    assert.deepEqual(broken.diary, panel.diary);
    await rm(noteFile);
    await mkdir(noteFile);
    const unreadable = await state();
    assert.equal(unreadable.handNotesError, true);
    assert.deepEqual(unreadable.diary, panel.diary);
  }, { seed });
});

test('panel: 回望只读展示原稿、修订、撤回和全局草稿，删除依据后不展示失效版本', async () => {
  await withHome(async home => {
    const h = await seededHarness(home);
    const state = async () => JSON.parse((await h.callRoute('/feiyu-notes/state')).body);
    const turn = reviewTurn(h, '整理全部手记');
    const original = { kind: '瞬间', ids: ['d_test_01'], text: '我先写了排序。' };
    const other = { ...original, text: '我以为他说过语言。' };
    const first = await turn.ok('review');
    await turn.ok('reflect', { token: first.token, items: [original, other] });
    const { notes, token } = await turn.ok('review');
    const change = { kind: '关联', ids: ['d_test_01', 'd_test_02'], text: '我两次都急着给出答案。' };
    await turn.ok('revise', { group: 1, key: notes[0].key, ...change });
    await turn.ok('revise', { group: 1, key: notes[1].key, kind: '撤回', ids: original.ids, text: '没有听清楚。' });
    await turn.ok('reflect', { token, items: [] });
    await turn.ok('reflect', { token: (await turn.ok('review')).token, items: [] });
    const page = await turn.ok('review');
    await turn.ok('reflect', { token: page.token, items: [], keep: [page.notes[0].key] });
    const final = await turn.ok('review');
    await turn.ok('review', { group: 1 });
    await turn.ok('reflect', { token: final.token, items: [{ ...change, text: '我要先听完。' }] });
    turn.end();
    const file = path.join(dataDirFor(home), 'review/progress.json');
    const before = await readFile(file, 'utf8');
    const { reviews } = await state();
    assert.equal(await readFile(file, 'utf8'), before);
    assert.deepEqual(reviews.map(r => [r.group, r.status]), [[0, 'active'], [1, 'active'], [1, 'withdrawn']]);
    assert.deepEqual(reviews[1].versions, [{ ...original, stage: '重温' }, { ...change, stage: '修订' }]);
    assert.equal(reviews[2].versions.at(-1).kind, '撤回');
    assert.doesNotMatch(JSON.stringify(reviews), /digest|token|sources|session/);
    assert.equal(await h.provided.get('feiyuMemory').forget('d_test_02'), true);
    const after = await state();
    assert.deepEqual(after.reviews.map(r => r.status), ['needsReview', 'withdrawn']);
    assert.equal(after.reviews[0].id, reviews[1].id);
    assert.equal(after.reviews[0].versions.length, 1);
    assert.ok(!JSON.stringify(after.reviews).includes('d_test_02'));
    assert.equal(h.requests.length, 0);
  }, { seed: makeSeed() });
});

test('panel: POST /forget 真的删掉，界面上就没有了', async () => {
  await withHome(async (home) => {
    const h = await seededHarness(home);
    const before = await h.callRoute('/feiyu-notes/state');
    const target = JSON.parse(before.body).diary[0];
    assert.ok(target.id);

    const res = await h.callRoute('/feiyu-notes/forget', { method: 'POST', body: { id: target.id } });
    assert.equal(res.statusCode, 200);
    const out = JSON.parse(res.body);
    assert.equal(out.removed, true);
    assert.equal(out.count, 1);

    const after = await h.callRoute('/feiyu-notes/state');
    const body = JSON.parse(after.body);
    assert.equal(body.count, 1);
    assert.ok(!body.diary.some((e) => e.id === target.id));
  }, { seed: makeSeed() });
});

test('panel: 跨站 POST /forget 会被挡（Content-Type 不是 json）', async () => {
  // 审计报告 F3：跨站的 text/plain POST 属于「简单请求」，浏览器不做预检就发，
  // 服务端照常执行 —— 而日记 id 是 d_YYYYMMDD_NN，枚举一遍就能删光。
  await withHome(async (home) => {
    const h = await seededHarness(home);
    const before = JSON.parse((await h.callRoute('/feiyu-notes/state')).body);
    const target = before.diary[0];

    const res = await h.callRoute('/feiyu-notes/forget', {
      method: 'POST',
      body: { id: target.id },
      headers: {
        'content-type': 'text/plain;charset=UTF-8',
        origin: 'https://attacker.invalid',
        host: '127.0.0.1:1234',
        'sec-fetch-site': 'cross-site',
      },
    });

    assert.notEqual(res.statusCode, 200, '跨站请求不能被当成正常请求');
    const after = JSON.parse((await h.callRoute('/feiyu-notes/state')).body);
    assert.equal(after.count, before.count, '一条都不能少');
  }, { seed: makeSeed() });
});

test('panel: 同源但 Origin 不对 → 也挡（双保险）', async () => {
  await withHome(async (home) => {
    const h = await seededHarness(home);
    const before = JSON.parse((await h.callRoute('/feiyu-notes/state')).body);
    const target = before.diary[0];

    const res = await h.callRoute('/feiyu-notes/forget', {
      method: 'POST',
      body: { id: target.id },
      headers: {
        'content-type': 'application/json',
        origin: 'https://attacker.invalid',
        host: '127.0.0.1:1234',
        'sec-fetch-site': 'cross-site',
      },
    });

    assert.notEqual(res.statusCode, 200);
    const after = JSON.parse((await h.callRoute('/feiyu-notes/state')).body);
    assert.equal(after.count, before.count);
  }, { seed: makeSeed() });
});

test('panel: 没有任何来源头（桌面端 renderer 的常态）→ 必须放行', async () => {
  // ⚠️ 这条是回归：2026-10-26 社区报「忘掉按钮点不动」。
  //
  // 前端带了 Content-Type: application/json，所以不是那条闸；是来源判定 ——
  // 桌面端（Electron）的同源 fetch 未必带 Origin / Sec-Fetch-Site，
  // 两个都没有就被判成跨站、403，而前端又不检查 r.ok，于是「点了没反应」。
  //
  // 判定顺序现在是：有 Sec-Fetch-Site 看它 → 有 Origin 比对 host → 都没有就放行。
  // 浏览器发起的跨站 POST 一定至少带一个，所以这条没有放松防护。
  await withHome(async (home) => {
    const h = await seededHarness(home);
    const before = JSON.parse((await h.callRoute('/feiyu-notes/state')).body);
    const target = before.diary[0];

    const res = await h.callRoute('/feiyu-notes/forget', {
      method: 'POST',
      body: { id: target.id },
      headers: {
        'content-type': 'application/json',
        origin: '',
        host: '127.0.0.1:1234',
        'sec-fetch-site': '',
      },
    });

    assert.equal(res.statusCode, 200, '没有来源头不该被当成跨站');
    assert.equal(JSON.parse(res.body).removed, true, '应该真删掉');
    const after = JSON.parse((await h.callRoute('/feiyu-notes/state')).body);
    assert.equal(after.count, before.count - 1);
  }, { seed: makeSeed() });
});

test('panel: 只有 Sec-Fetch-Site 且是 cross-site → 仍然要挡', async () => {
  // 反向回归：放宽"两个都没有"之后，有明确跨站信号的必须继续挡住。
  await withHome(async (home) => {
    const h = await seededHarness(home);
    const before = JSON.parse((await h.callRoute('/feiyu-notes/state')).body);
    const target = before.diary[0];

    const res = await h.callRoute('/feiyu-notes/forget', {
      method: 'POST',
      body: { id: target.id },
      headers: {
        'content-type': 'application/json',
        origin: '',
        host: '127.0.0.1:1234',
        'sec-fetch-site': 'cross-site',
      },
    });

    assert.notEqual(res.statusCode, 200);
    const after = JSON.parse((await h.callRoute('/feiyu-notes/state')).body);
    assert.equal(after.count, before.count);
  }, { seed: makeSeed() });
});

test('panel: 删掉的那条会从磁盘上一起消失（不是只从界面消失）', async () => {
  await withHome(async (home) => {
    const h = await seededHarness(home);
    const svc = h.provided.get('feiyuMemory');
    const snap = await svc.snapshot();
    const target = snap.diary.find((e) => e.text.includes('排序'));
    assert.ok(target, '种子里应该有那条');

    assert.equal(await svc.forget(target.id), true);

    // 关键：不只是内存里少了，**磁盘上也得少了** —— 否则重启又回来了。
    const raw = await readFile(
      path.join(dataDirFor(home), 'diary', new Date(target.created_at).toISOString().slice(0, 7) + '.jsonl'),
      'utf8',
    );
    assert.ok(!raw.includes(target.id), '磁盘上不该还有这条');
    assert.equal((await svc.snapshot()).diaryCount, 1);
  }, { seed: makeSeed() });
});

test('panel: forget 一个不存在的 id 会老实说没删掉', async () => {
  await withHome(async (home) => {
    const h = await seededHarness(home);
    const res = await h.callRoute('/feiyu-notes/forget', { method: 'POST', body: { id: 'd_nope' } });
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body).removed, false);
  }, { seed: makeSeed() });
});

for (const sourceId of ['d_test_01', 'd_test_02', undefined]) {
  test(`host: 写入隔离 删除仅清理目标的称呼来源与关联（${sourceId ?? '独立称呼'}）`, async () => {
    const seed = makeSeed();
    if (sourceId) seed.relationship.nickname_source = entryRef(seed.diary.find(e => e.id === sourceId));
    seed.diary[1].link = { type: 'correction', ...entryRef(seed.diary[0]) };
    seed.diary.push(normalizeDiaryEntry({
      id: 'd_other', text: '后来我们聊到湖边的鸭子。', created_at: NOW,
      link: { type: 'correction', ...entryRef(seed.diary[1]) },
    }));
    await withHome(async home => {
      const svc = (await seededHarness(home)).provided.get('feiyuMemory');
      const before = await svc.snapshot();
      assert.equal(before.diary.find(e => e.id === 'd_test_02').link?.id, 'd_test_01');
      if (sourceId) assert.equal(before.relationship.nickname_source?.id, sourceId);
      assert.equal(await svc.forget('d_test_01'), true);
      const restarted = (await seededHarness(home)).provided.get('feiyuMemory');
      const after = await restarted.snapshot();
      assert.equal(after.relationship.nickname, sourceId === 'd_test_01' ? '' : '肥鱼');
      if (sourceId === 'd_test_02') assert.equal(after.relationship.nickname_source.id, sourceId);
      else assert.ok(!Object.hasOwn(after.relationship, 'nickname_source'));
      assert.ok(!Object.hasOwn(after.diary.find(e => e.id === 'd_test_02'), 'link'));
      assert.equal(after.diary.find(e => e.id === 'd_other').link.id, 'd_test_02');
    }, { seed });
  });
}

test('panel: 删除遇到真实写盘失败不报成功，连续三次才降级，成功写盘清零', async () => {
  await withHome(async (home) => {
    const h = await seededHarness(home);
    const svc = h.provided.get('feiyuMemory');
    const dir = dataDirFor(home);
    // 用同名目录挡住 manifest 的原子写，实际档案保持可读。
    const block = path.join(dir, `manifest.json.tmp-${process.pid}`);
    const remove = id => h.callRoute('/feiyu-notes/forget', { method: 'POST', body: { id } });
    const fail = async (id) => {
      const res = await remove(id);
      assert.equal(res.statusCode, 500);
      assert.equal(JSON.parse(res.body).ok, false);
      assert.ok((await svc.snapshot()).diary.some(e => e.id === id));
      const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
      assert.ok(!manifest.deleted_ids.includes(id));
    };

    await mkdir(block);
    await assert.rejects(svc.forget('d_test_01'), /档案写入失败/);
    await rm(block, { recursive: true });
    assert.equal(await svc.forget('d_test_01'), true);
    await mkdir(block);
    await fail('d_test_02');
    await fail('d_test_02');
    assert.equal((await svc.snapshot()).degraded, false);
    await fail('d_test_02');
    assert.equal(JSON.parse((await h.callRoute('/feiyu-notes/state')).body).degraded, true);
    await rm(block, { recursive: true });
    assert.equal(await svc.forget('d_test_02'), true);
    assert.equal((await svc.snapshot()).degraded, false);
    const restarted = await seededHarness(home);
    assert.equal((await restarted.provided.get('feiyuMemory').snapshot()).diaryCount, 0);
  }, { seed: makeSeed() });
});

test('host: 删除当月最后一条后同日再记，重新加载只读到新日记和摘要', async () => {
  await withHome(async (home) => {
    const h = await seededHarness(home);
    const svc = h.provided.get('feiyuMemory');
    const agent = h.makeAgent('rewrite');
    h.emit('agent/created', { agent });
    const record = async (seq, text) => {
      h.setReply(JSON.stringify({ skip: false, diary: { text, summary: seq === 1 ? '湖边' : '爬山', salience: 0.7 } }));
      h.emit('session/event', { id: agent.id }, userEvent(text, seq));
      h.emit('agent/turn-stopping', { agent });
      return (await svc.snapshot()).diary[0];
    };
    const first = await record(1, '他说想去湖边。');
    assert.equal(await svc.forget(first.id), true);
    const second = await record(2, '他改主意去爬山了。');
    assert.notEqual(second.id, first.id);
    const restarted = await seededHarness(home);
    const snap = await restarted.provided.get('feiyuMemory').snapshot();
    assert.deepEqual(snap.diary.map(e => [e.id, e.text, e.summary]), [[second.id, '他改主意去爬山了。', '爬山']]);
  });
});

test('panel: GET /export 返回可下载的字节', async () => {
  await withHome(async (home) => {
    const h = await seededHarness(home);
    const res = await h.callRoute('/feiyu-notes/export');
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-disposition'], /attachment/);
    assert.ok(res.body.length > 100, '应该是一个真的 zip');
    assert.equal(res.body[0], 0x50);
    assert.equal(res.body[1], 0x4b, 'ZIP 魔数 PK');
  }, { seed: makeSeed() });
});

test('panel: 方法不对返回 405，不会误伤数据', async () => {
  await withHome(async (home) => {
    const h = await seededHarness(home);
    assert.equal((await h.callRoute('/feiyu-notes/state', { method: 'POST' })).statusCode, 405);
    assert.equal((await h.callRoute('/feiyu-notes/forget', { method: 'GET' })).statusCode, 405);
  }, { seed: makeSeed() });
});

test('panel: 响应不带 CORS 头 —— 这是真正有意义的防护', async () => {
  await withHome(async (home) => {
    const h = await seededHarness(home);
    const res = await h.callRoute('/feiyu-notes/state');
    const keys = Object.keys(res.headers).join(' ');
    assert.ok(
      !/access-control-allow-origin/i.test(keys),
      '加了 CORS 就等于把私人日记开放给浏览器里任何网站',
    );
  }, { seed: makeSeed() });
});

test('panel: 没有 webServer 服务时安静跳过，不影响插件其余部分', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    const origGet = h.ctx.get;
    h.ctx.get = (n) => (n === 'webServer' ? undefined : origGet(n));
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    assert.equal(h.routes.size, 0, '没有 webServer 就不该注册任何路由');
    const svc = h.provided.get('feiyuMemory');
    assert.ok(svc, 'feiyuMemory 服务必须还在');
    assert.equal((await svc.snapshot()).ready, true);
  });
});

/* ─────────────── 主动记一条：给鱼用的工具 ─────────────── */

/**
 * 这里测的是"**哪一棒想到了什么，自己说一声就记下**"这条路。
 *
 * 它跟固化那条路的区别：固化是插件判断 + 模型生成；这个是**鱼主动发起**。
 * 用户的原话是"不是自己切后台搞" —— 所以必须**当场落盘**，
 * 工具返回之前条目就该在档案里。
 */

/* ── 2026-10-27：`feiyu_note` 和「我自己想的」那一栏整栏下线，
   这一组测试跟着删。档案里那 58 条 `kind: "note"` 不动，但不再渲染、
   也不再进召回池 —— 理由见 persona.mjs 里那段注释。 ── */

test('handnote: 首次运行会建一份带说明的手记文件', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    await h.provided.get('feiyuMemory').snapshot();

    const notePath = path.join(dataDirFor(home), '手记.md');
    assert.ok(existsSync(notePath), '手记文件该被建出来');
    const text = await readFile(notePath, 'utf8');
    assert.match(text, /一行一条/, '**文件自己就是文档** —— 打开就知道怎么写');
    assert.match(text, /永远不会覆盖或清空它/, '要讲清它是只读的，别人才敢写');
  });
});

test('handnote: 用户写进去的原话，下一轮就出现在注入里', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    await h.provided.get('feiyuMemory').snapshot();

    const notePath = path.join(dataDirFor(home), '手记.md');
    await writeFile(
      notePath,
      '# 手记\n\n- 别把"记不清"说成"忘了"。\n- 他讨厌我上来就动手。\n',
      'utf8',
    );

    const agent = h.makeAgent('s_note');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: 's_note' }, userEvent('随便说点什么', 1));
    const injected = agent.contexts[0].text();
    assert.match(injected, /手记：/, injected);
    assert.match(injected, /别把"记不清"说成"忘了"/);
    assert.match(injected, /他讨厌我上来就动手/);
  });
});

test('handnote: 注入里带着"去翻档案"的指针 —— 这是唯一的发现渠道', async () => {
  // 2026-10-27：原来这条测的是给 `feiyu_note` 的那半句提示。
  // 那个工具（连同「我自己想的」那一栏）整栏下线了，指针只剩检索工具这一条。
  // 断言的用意没变：**注入是唯一能让别的肥鱼知道工具存在的地方。**
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    await h.provided.get('feiyuMemory').snapshot();

    const agent = h.makeAgent('s_hint');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: 's_hint' }, userEvent('你好', 1));
    const injected = agent.contexts[0].text();
    assert.match(injected, /feiyu_recall/, '不写这句，别的肥鱼根本不知道这条路存在');
    // 2026-11-03：从「想不起来就回想一下」改成「最后一招」。
    // 旧措辞读起来像「有需要就用」，于是每问一句都去翻 —— 用户的原话是
    // 「一问就是 recall 查的，不是自己的」。**代价要写出来，才叫迫不得已。**
    assert.match(injected, /最后一招/, '要写明这是最后手段，不是顺手查一下');
    assert.ok(!injected.includes('feiyu_note'), '那个工具已经删了，指针不该还留着');
  });
});

/* ─────────────── persona.md 真的能改吗 ─────────────── */

/**
 * `persona.default.md` 里明写着：
 *   *"用户可以直接改这个文件（改的是自己的档案，不是仓库里的这份默认值）"*
 *
 * **而这句话在这之前是假的。** 插件启动后再也不读 `persona.md`，
 * 落盘时拿内存里那份整份写回，`mergeArchives` 里还写死 `persona: base.persona` ——
 * 人改完，插件下一次写日记就把它悄悄覆盖回去。
 *
 * 一个承诺了可编辑、实际改不了的文件。
 */
const MARKER = '- 该皮的时候皮，他先开玩笑我接得住。';

test('persona: 手动改 persona.md，**下一轮就生效**（不用重启）', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    await h.provided.get('feiyuMemory').snapshot();

    const file = path.join(dataDirFor(home), 'persona.md');
    const text = await readFile(file, 'utf8');
    await writeFile(file, text.replace('## 说话方式', `## 说话方式\n\n${MARKER}`), 'utf8');

    const agent = h.makeAgent('s_edit');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: 's_edit' }, userEvent('你好', 1));
    const injected = agent.contexts[0].text();
    assert.match(injected, /该皮的时候皮/, `改动没生效：${injected.slice(0, 200)}`);
  });
});

test('persona: 手动改完之后**落盘不会把它覆盖掉**', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    await h.provided.get('feiyuMemory').snapshot();

    const file = path.join(dataDirFor(home), 'persona.md');
    const text = await readFile(file, 'utf8');
    // 这一条带 seed，种子人格是 `# 测试人格`（**没有** `## 说话方式`）——
    // 硬按那个标题替换根本替换不到，测试就会报"改动被覆盖了"，
    // 而真相是压根没改进去。所以挑一个真的存在的锚点，
    // 并且**改完先确认改动进了文件**。
    const anchor = text.includes('## 说话方式') ? '## 说话方式' : '# 测试人格';
    await writeFile(file, text.replace(anchor, `${anchor}\n\n${MARKER}`), 'utf8');
    assert.match(await readFile(file, 'utf8'), /该皮的时候皮/, '前置条件：改动得先真的落进文件');

    // 触发一次 persist（整份重写）。
    //
    // 2026-10-27：这里原来调 `feiyu_note`，那个工具下线了。改用面板的「忘掉」——
    // 它走的是同一条 `persist()`，而被测的是「写盘会不会覆盖人的改动」，
    // 跟用哪条路触发无关。
    const st = JSON.parse((await h.callRoute('/feiyu-notes/state')).body);
    const res = await h.callRoute('/feiyu-notes/forget', {
      method: 'POST',
      body: { id: st.diary[0].id },
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1:1234',
        host: '127.0.0.1:1234',
        'sec-fetch-site': 'same-origin',
      },
    });
    assert.equal(res.statusCode, 200, `触发落盘失败：HTTP ${res.statusCode} ${res.body}`);

    const after = await readFile(file, 'utf8');
    assert.match(after, /该皮的时候皮/, '**人的改动被覆盖了** —— 这个文件就白说可编辑了');
  }, { seed: makeSeed() });
});

test('persona: 没人改的时候，落盘也不会把内存那份丢掉', async () => {
  // 反向保护：磁盘=基线时（没人动过），必须用内存的。
  // 焚毁就是把内存人格换成出厂默认 —— 那时候绝不能因为"磁盘跟基线一样"
  // 就把焚毁结果又换回旧的。
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    const svc = h.provided.get('feiyuMemory');
    await svc.snapshot();

    const before = await readFile(path.join(dataDirFor(home), 'persona.md'), 'utf8');
    assert.match(before, /feiyu:anchor:begin/);

    await svc.burn();
    const after = await readFile(path.join(dataDirFor(home), 'persona.md'), 'utf8');
    assert.match(after, /feiyu:anchor:begin/, '焚毁后人格结构还该在');
    assert.ok((await svc.snapshot()).diaryCount === 0, '焚毁该清掉日记');
  });
});

/* ───────────────────────── 检索工具 ───────────────────────── */

const callRecall = (h, args) => h.tools.get('feiyu_recall').execute(args, {
  signal: new AbortController().signal,
});

test('recall: 模型和兜底都不能越窗；无效、重复和历史 note 不占名额', async () => {
  const seed = makeSeed();
  seed.diary.push({ ...seed.diary[0], id: 'd_note', kind: 'note', text: '小说的旧规矩' });
  await withHome(async home => {
    const h = await seededHarness(home);
    h.setReply('{"ids":["d_note","d_test_02","fake","d_test_01","d_test_01"]}');
    const hit = await callRecall(h, { query: '昨天的排序', limit: 1 });
    assert.equal(hit.found, 1);
    assert.match(hit.text, /排序/);
    assert.doesNotMatch(h.getLastRequest().messages[0].content[0].text, /d_note|d_test_02/);
    const both = await callRecall(h, { query: '排序和小说' });
    assert.equal(both.found, 2);
    assert.ok(both.text.indexOf('小说') < both.text.indexOf('排序'));
    h.setReply('{"ids":[]}');
    assert.equal((await callRecall(h, { query: '排序' })).found, 0);
    h.setReply('{"ids":["fake"]}');
    assert.equal((await callRecall(h, { query: '排序' })).found, 1);
    h.setReply('格式错误');
    assert.equal((await callRecall(h, { query: '昨天小说' })).found, 0);
    const calls = h.getStreamCalls();
    assert.equal((await callRecall(h, { query: '前天排序' })).found, 0);
    assert.equal(h.getStreamCalls(), calls);
  }, { seed });
});

test('recall: 挑选时删除的条目不能借晚到的结果重新注入', async () => {
  await withHome(async home => {
    const h = await seededHarness(home);
    const svc = h.provided.get('feiyuMemory');
    const agent = h.makeAgent('late');
    h.emit('agent/created', { agent });
    h.ctx.get('llm').stream = async function* () {
      await svc.forget('d_test_01');
      yield { type: 'text-delta', text: '{"ids":["d_test_01"]}' };
    };
    const res = await h.tools.get('feiyu_recall').execute({ query: '排序' }, { agent });
    assert.equal(res.found, 0);
    assert.equal((await svc.snapshot()).diaryCount, 1);
    assert.doesNotMatch(agent.contexts[0].text(), /排序/);
  }, { seed: makeSeed() });
});

test('recall: 超过 1200 条时旧答案进入挑选，主动与自动、最近注入不重复', async () => {
  const seed = makeSeed();
  const old = seed.diary[0];
  old.text = '他悄悄把冰糖藏进了袖口。';
  old.summary = '青石桥上的事';
  seed.diary = [old, ...Array.from({ length: 1200 }, (_, i) => ({
    ...old, id: `d_filler_${i}`, text: '他在窗边坐了一会儿。', summary: '窗边', created_at: NOW - 5000 + i,
  })), { ...seed.diary[1], text: '青石桥上有只长尾猫。' }];
  await withHome(async home => {
    const h = makeHarness('{"ids":["d_filler_0","d_test_01","d_test_02"]}');
    apply(h.ctx, { dataDir: dataDirFor(home), recentEntries: 1 });
    await h.provided.get('feiyuMemory').snapshot();
    const agent = h.makeAgent('long');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: agent.id }, userEvent('还记得青石桥吗'));
    assert.match(agent.contexts[0].text(), /袖口/);
    const res = await h.tools.get('feiyu_recall').execute({ query: '青石桥' }, { agent });
    assert.equal(res.found, 2);
    const sent = h.getLastRequest().messages[0].content[0].text;
    assert.match(sent, /d_test_01/);
    assert.doesNotMatch(sent, /d_filler_0 /);
    const injected = agent.contexts[0].text();
    assert.equal(injected.match(/袖口/g)?.length, 1);
    assert.equal(injected.match(/长尾猫/g)?.length, 1);
  }, { seed });
});

test('recall: 跨轮晚到的挑选不注入下一轮', async () => {
  await withHome(async home => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), recentEntries: 0 });
    await h.provided.get('feiyuMemory').snapshot();
    const agent = h.makeAgent('ask');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: agent.id }, userEvent('想起什么了', 1));
    h.ctx.get('llm').stream = async function* () {
      h.emit('session/event', { id: agent.id }, userEvent('嗯', 2));
      yield { type: 'text-delta', text: '{"ids":["d_test_01"]}' };
    };
    const res = await h.tools.get('feiyu_recall').execute({ query: '排序' }, { agent });
    assert.equal(res.found, 0);
    assert.doesNotMatch(agent.contexts[0].text(), /排序/);
  }, { seed: makeSeed() });
});

test('recall: 翻到的正文进注入，不当返回值直给', async () => {
  // 2026-11-03。改之前工具直接 return 正文，于是她读到的是"工具查回来的资料"，
  // 嘴里就挂着"这是我翻出来的" —— 用户原话：**一问就是 recall 查的，不是自己的。**
  //
  // 现在：返回值为空，正文走 pendingRecall 混进记忆块。
  // 她真的翻了（动作在对话历史里），但翻完之后读到的，是"记忆里多了几条"。
  await withHome(async (home) => {
    const dir = path.join(dataDirFor(home), 'diary');
    await mkdir(dir, { recursive: true });
    const createdAt = Date.now() - 5 * 86400000;
    await writeFile(
      path.join(dir, monthFile(createdAt)),
      JSON.stringify({
        id: 'd_nanjing_probe',
        date: '2026-10-21',
        text: '南京是个人名，十几个同学开小号扮学妹去撩他，就为让他把题库刷完。',
        tags: [],
        kind: 'event',
        salience: 0.6,
        session: 's0',
        turn: 1,
        created_at: createdAt,
        keywords: [],
        summary: '南京是人名·扮学妹·刷题库',
      }) + '\n',
      'utf8',
    );

    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    await h.provided.get('feiyuMemory').snapshot();

    const agent = h.makeAgent('s_recall_inject');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: 's_recall_inject' }, userEvent('他问起南京', 1));

    const res = await h.tools.get('feiyu_recall').execute(
      { query: '南京' },
      { signal: new AbortController().signal, agent },
    );

    assert.ok(!res.text.includes('扮学妹'), '正文不能当返回值直接给她 —— 那会让她说"这是我查的"');
    assert.equal(res.text, '', '翻到了就什么都不留 —— 连「翻了翻」都是痕迹');
    assert.equal(res.found, 1, '翻到几条还是要如实报');

    const injected = agent.contexts[0].text();
    assert.match(injected, /扮学妹/, '翻到的正文要通过注入到她眼前');
  });
});

test('recall: 拿不到会话时退回旧行为 —— 宁可露出痕迹，也别让她什么都没拿到', async () => {
  await withHome(async (home) => {
    const dir = path.join(dataDirFor(home), 'diary');
    await mkdir(dir, { recursive: true });
    const createdAt = Date.now() - 5 * 86400000;
    await writeFile(
      path.join(dir, monthFile(createdAt)),
      JSON.stringify({
        id: 'd_nanjing_probe2',
        date: '2026-10-21',
        text: '南京是个人名，十几个同学开小号扮学妹去撩他。',
        tags: [],
        kind: 'event',
        salience: 0.6,
        session: 's0',
        turn: 1,
        created_at: createdAt,
        keywords: [],
        summary: '南京是人名·扮学妹',
      }) + '\n',
      'utf8',
    );

    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    await h.provided.get('feiyuMemory').snapshot();

    // 不传 agent —— 模拟拿不到会话 id 的极端情况
    const res = await callRecall(h, { query: '南京' });
    assert.match(res.text, /扮学妹/, '没有会话可存时，正文必须直接给，不能丢');
  });
});

/* ─────────────── queryGate：没实词就不翻记忆 ─────────────── */

test('queryGate: 寒暄和单字不算"有内容"', () => {
  for (const q of ['嗯', '好', '在吗', '然后呢', '你好', '嗯嗯', '哈哈', '？？？', '你说呢', '嗯好', '   ']) {
    assert.equal(queryHasSubstance(q), false, JSON.stringify(q) + ' 该被判成没内容');
  }
});

test('queryGate: 有实词就放行 —— 宁可多翻一次，别把想问的挡掉', () => {
  for (const q of ['那个公园', '你还记得那个公园吗', '今天怎么样', '赛博朋克那个续集还写不写了', '继续', '好主意']) {
    assert.equal(queryHasSubstance(q), true, JSON.stringify(q) + ' 该被判成有内容');
  }
});

test('queryGate: 空值/非字符串不抛错，一律当成没内容', () => {
  for (const q of [undefined, null, '', 0, {}, []]) {
    assert.equal(queryHasSubstance(q), false, JSON.stringify(q));
  }
});

test('mode: 闲聊不判成干活 —— 不然它永远不翻旧事', () => {
  for (const q of ['今天好累', '那个公园的树真好看', '你还记得那个公园吗', '我今天中午吃的面', '你觉得这个想法怎么样', '我昨天看了一部电影']) {
    assert.equal(looksLikeWork(q), false, JSON.stringify(q) + ' 被误判成干活');
  }
});

test('mode: 干活认得出 —— 代码、路径、命令、报错、版本号、函数调用', () => {
  const work = [
    '帮我改一下 src/host/index.mjs',
    '报错说 Cannot read properties of undefined',
    'npm run build 失败',
    'dsh plugin add feiyu-notes',
    '0.3.6 发了没',
    '那个函数 selectMemories() 有问题',
    '跑不起来',
    '装不上，编译错误',
  ];
  for (const q of work) assert.equal(looksLikeWork(q), true, JSON.stringify(q) + ' 没判成干活');
});

test('mode: 空值和非字符串不抛错，当成闲聊', () => {
  for (const q of [undefined, null, '', 0, {}, []]) assert.equal(looksLikeWork(q), false, JSON.stringify(q));
});

test('recall: 工具注册上了，描述里说清了「什么时候用」', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    const tool = h.tools.get('feiyu_recall');
    assert.ok(tool, 'feiyu_recall 必须注册');
    // 2026-11-03：从「你想不起来时用它」改成「完全没有印象时才用」。
    // 旧描述里还留着一条「或者要确认某个细节」—— 那条最松，每次提问都能套进去。
    assert.match(tool.description, /完全没有印象/, '要说清触发时机');
    assert.match(tool.description, /别用它确认细节/, '模糊的「确认细节」这条口子必须堵掉');
    assert.match(tool.description, /别编/, '找不到不许编');
    assert.match(tool.description, /再说实话/, '被问就要说实话，不许装成自己记得');
  });
});

test('recall: 注入里给了指针 —— 不然模型想不起来用', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    await h.provided.get('feiyuMemory').snapshot();

    const agent = h.makeAgent('s1');
    h.emit('agent/created', { agent });
    h.emit('session/event', { id: 's1' }, userEvent('随便聊聊'));

    const injected = agent.contexts[0].text();
    assert.match(injected, /feiyu_recall/, '注入里要告诉它有这个工具');
  });
});

test('recall: 查得到 —— 命中那条原文', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    await h.provided.get('feiyuMemory').snapshot();

    const r = await callRecall(h, { query: '排序' });
    assert.equal(r.ok, true);
    assert.ok(r.found >= 1, '应该找得到');
    assert.match(r.text, /排序/);
  }, { seed: makeSeed() });
});

test('recall: 查不到就老实说，不许编', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    await h.provided.get('feiyuMemory').snapshot();

    const r = await callRecall(h, { query: '量子引力波干涉仪' });
    assert.equal(r.ok, true);
    assert.equal(r.found, 0);
    assert.match(r.text, /想不起来了/);
  }, { seed: makeSeed() });
});

test('recall: 不设 salience 门槛 —— 快淡没的旧事也要找得到', async () => {
  // 这是它跟"自动召回"的关键区别：明确要找了，就不该被强度门槛挡住。
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    await h.provided.get('feiyuMemory').snapshot();

    const r = await callRecall(h, { query: '小说' });
    assert.ok(r.found >= 1, 'salience 0.5 那条也该被找到');
    assert.match(r.text, /小说/);
  }, { seed: makeSeed() });
});

test('recall: 返回的正文过隐私闸（历史条目可能没洗过）', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    await h.provided.get('feiyuMemory').snapshot();

    const r = await callRecall(h, { query: '部署' });
    assert.ok(r.found >= 1, '应该找得到那条');
    assert.equal(r.text.includes('sk-abcdefghijklmnopqrstuvwxyz012345'), false, '密钥不能原样返回');
  }, {
    seed: (() => {
      const s = makeSeed();
      s.diary.push(
        normalizeDiaryEntry({
          id: 'd_leak_01',
          text: '他说部署 key 是 sk-abcdefghijklmnopqrstuvwxyz012345，记一下。',
          tags: ['部署'],
          kind: 'chat',
          salience: 0.6,
          created_at: NOW - 3600000,
          session: 's1',
        }),
      );
      return s;
    })(),
  });
});

test('recall: limit 生效，且最多 10 条', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    await h.provided.get('feiyuMemory').snapshot();

    const one = await callRecall(h, { query: '他', limit: 1 });
    assert.equal(one.found, 1, 'limit 1 就只给一条');

    const big = await callRecall(h, { query: '他', limit: 999 });
    assert.ok(big.found <= 10, '上限 10，实际 ' + big.found);
  }, { seed: makeSeed() });
});

test('recall: 空 query 要报错，不是返回一堆东西', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    await h.provided.get('feiyuMemory').snapshot();

    await assert.rejects(() => callRecall(h, { query: '   ' }), /不能是空的/);
  }, { seed: makeSeed() });
});

test('recall: 单字查询也能查到（分词只出双字，得靠子串兜底）', async () => {
  // 这条是回归：分词只产双字 bigram（tokenize('他让我') 是 ['他让','让我']），
  // 所以「他」这种单字在倒排索引里永远为空 —— 但它明明是想找的东西。
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    await h.provided.get('feiyuMemory').snapshot();

    const r = await callRecall(h, { query: '排' });
    assert.ok(r.found >= 1, '单字该走子串兜底找到，实际 found=' + r.found);
    assert.match(r.text, /排序/);
  }, { seed: makeSeed() });
});

test('recall: 返回里不带绝对时间（免得它说「根据 X 月 X 日的记录」）', async () => {
  await withHome(async (home) => {
    const h = makeHarness();
    apply(h.ctx, { dataDir: dataDirFor(home), debugLog: false });
    await h.provided.get('feiyuMemory').snapshot();

    const r = await callRecall(h, { query: '小说' });
    assert.equal(/\d{4}-\d{2}-\d{2}/.test(r.text), false, '不该出现 ISO 日期');
  }, { seed: makeSeed() });
});
