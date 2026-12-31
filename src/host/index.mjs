/**
 * 肥鱼日记 · Host 半边
 *
 * 让新开一个对话，用户依然感觉是同一条鱼。
 *
 * 负责会话事件、记忆上下文、档案写入和面板接口。客户端入口见 src/client/index.js。
 *
 * ── 三条不可破的工程约束 ──
 *  1. **永远不能挡住聊天。** 所有事件回调与注入函数都包 try/catch，
 *     出任何问题都只降级成"这次没记住"，绝不向上抛。
 *  2. **`agent/turn-stopping` 是 serial 事件，会被 await。**
 *     所以那里只做本地判断（微秒级）并立刻返回，
 *     模型调用一律丢到带外队列，不阻塞回合关闭。
 *  3. **不 append 任何新的 session 事件类型**（官方 practices 明令）。
 *     我们的状态存在自己的档案文件里。
 */

import { readFile, writeFile, mkdir, rename, readdir, rm } from 'node:fs/promises';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';

import {
  SCHEMA_VERSION,
  archiveToFiles,
  archiveFromFiles,
  createEmptyArchive,
  packArchive,
  unpackArchive,
  mergeArchives,
  cleanReflections,
  ensurePersonaStructure,
  DIARY_DIR,
  ESSAY_FILE,
  PERSONA_FILE,
  normalizeDiaryEntry,
  entryRef,
} from '../core/archive.mjs';
// 原来的 evaluateGate 那套关键词闸门拆了（见 turn-stopping 里的注释）。
// SUPPRESS_RE 留着 —— "别记"是用户的控制，不是启发式。
import { SUPPRESS_RE } from '../core/gate.mjs';
import { panelReviews, readRecollections, reconcileReview, registerReview, reviewCommand } from './review.mjs';
import { due, recalledThought } from './revisit.mjs';
import { publicEssays, registerEssay } from './essay.mjs';
import { buildIndex, searchScores, topHitScores, recallWithLinks, sceneExperiences, selectRecallPool, queryHasSubstance, looksLikeWork, parseTimeHint, DEFAULT_RECALL_OPTIONS } from '../core/recall.mjs';
import { overlap } from '../core/keywords.mjs';
import { scrub } from '../core/privacy.mjs';
import { diaryBody, renderMemoryBlock, DEFAULT_BUDGET } from '../core/persona.mjs';
import { calendarDaysBetween, softWhen, dayLabel } from '../core/timeline.mjs';
import { renderDiaryFile } from '../core/render-diary.mjs';
import { buildJudgeInput, parseVerdict, JUDGE_MAX_TOKENS } from '../core/judge.mjs';
import { parseHandNote, selectHandNotes, HANDNOTE_FILE, HANDNOTE_TEMPLATE } from '../core/handnote.mjs';
import {
  buildConsolidationInput,
  parseConsolidation,
  applyConsolidation,
  decayArchive,
  DEFAULT_CONSOLIDATION,
  buildSummaryInput,
  groundedSummary,
  parseSummaryOutcome,
  applySummaries,
} from '../core/consolidate.mjs';
import { resolveConfig, buildSchema, CONFIG_SPEC } from '../core/config.mjs';

/** Cordis 插件身份。模块上只有这四个属性会被读取。 */
export const name = 'feiyu-notes';

/**
 * 硬依赖。缺任何一个，插件静默不激活 —— 这是刻意的：
 * 少一个记忆插件，不能影响用户聊天。
 */
export const inject = ['systemPrompt', 'agents', 'sessions', 'llm'];

/**
 * 找 schemastery。**多试几个基准**，不能只认 `import.meta.url`。
 *
 * 原因：pnpm 把包装进 `.pnpm/<pkg>@<ver>/node_modules/<pkg>/`，`import.meta.url`
 * 指向那个真实路径，而它外面的 node_modules 里**没有** `@deepseek-ai/schemastery`。
 * `link:` 安装更直接 —— 插件在 D 盘，schemastery 在 profile 里，隔了十万八千里。
 *
 * 插件目录不一定能解析宿主依赖，必要时从 profile 目录查找。
 */
function loadSchemastery() {
  const bases = [];
  // 1) 插件自己所在的位置（正常 npm 安装时这条就够了）
  try { bases.push(import.meta.url); } catch { /* 忽略 */ }
  // 2) DSH profile 目录 —— 桌面端的 cwd 通常就是它
  try { bases.push(path.join(process.cwd(), 'package.json')); } catch { /* 忽略 */ }
  // 3) **DSH 自己的安装目录** —— schemastery 真正的主人
  //
  // 端到端验出来的：临时 profile 里根本没装 schemastery，它是 DSH 的依赖。
  // 所以要从 dsh CLI 的位置往上找。
  try {
    const argv1 = process.argv[1];
    if (typeof argv1 === 'string' && argv1 !== '') {
      let dir = path.dirname(argv1);
      for (let i = 0; i < 8; i++) {
        bases.push(path.join(dir, 'package.json'));
        const next = path.dirname(dir);
        if (next === dir) break;
        dir = next;
      }
    }
  } catch { /* 忽略 */ }

  // 4) DSH_HOME 下面每个 profile
  try {
    const home = dshHome();
    const profiles = path.join(home, 'profiles');
    if (existsSync(profiles)) {
      for (const name of readdirSync(profiles)) {
        bases.push(path.join(profiles, name, 'package.json'));
      }
    }
    bases.push(path.join(home, 'package.json'));
  } catch { /* 忽略 */ }

  for (const base of bases) {
    try {
      const require = createRequire(base);
      const mod = require('@deepseek-ai/schemastery');
      const z = mod?.default ?? mod;
      if (z !== undefined && z !== null && typeof z.object === 'function') return z;
    } catch { /* 换下一个基准 */ }
  }
  return undefined;
}

/**
 * 没有 schemastery 时的兜底 schema。
 *
 * 关键只有一件事：**让 loader 知道这台插件有哪些字段**，于是它会把
 * `cordis.patch.yml` 里的 `config:` 原样传进来，而不是传一份空模板。
 *
 * 形状上模拟 schemastery 的最小子集：
 *   · 可调用 —— `Config(dict)` 返回补过默认值的普通对象
 *   · `.dict` —— 字段定义（有些界面代码会读它）
 *   · `.toString()` —— 给设置表单的展示用
 */
function buildPlainSchema() {
  const dict = {};
  for (const f of CONFIG_SPEC) {
    dict[f.key] = {
      type: f.type,
      description: typeof f.label === 'string' ? f.label : '',
      default: f.default,
      ...(Number.isFinite(f.min) ? { min: f.min } : {}),
      ...(Number.isFinite(f.max) ? { max: f.max } : {}),
    };
  }

  const schema = function (input) {
    return resolveConfig(input);
  };
  schema.dict = dict;
  // ⚠️ **cordis 会调 `.validate()`**，不是只调函数本身。
  //
  // 这条是端到端验出来的：我第一版只给了可调用 + .dict + .toString，
  // 一装进真 profile 就报
  //   TypeError: Cannot read properties of undefined (reading 'validate')
  //   at resolveConfig (cordis/lib/index.js:958)
  // 插件整个没激活。**单元测试碰不到这层 —— 这就是"必须真跑一遍"的理由。**
  schema.validate = (input) => resolveConfig(input);
  schema.meta = { description: '肥鱼日记 · 配置' };
  schema.toString = () =>
    CONFIG_SPEC.map((f) => `${f.key}: ${f.type} = ${JSON.stringify(f.default)}`).join('\n');
  return schema;
}

/**
 * Config **是可选的**。
 *
 * 为什么不用静态 `import z from '@deepseek-ai/schemastery'`：
 * 那会让它在解析不到时直接抛错，**整个插件加载失败**。
 * 对于一个"装上就该忘掉它"的插件，这个失败模式不能接受。
 *
 * 所以这里用 createRequire 试探性地拿；拿不到就导出 `undefined`，
 * loader 会跳过校验。**所有选项照样能在 `cordis.patch.yml` 的 `config:` 里写**，
 * 由 `resolveConfig()` 自己补默认值 —— 行为与有没有 schema 完全一致。
 *
 * 代价：拿不到 schemastery 时，v0.2 的自动设置表单不会出现。
 */
export const Config = (() => {
  const z = loadSchemastery();
  if (z !== undefined) return buildSchema(z);

  // ⚠️ **拿不到 schemastery 时不能返回 undefined。**
  //
  // 原来这里直接吞掉并导出 undefined，注释里写着「loader 会跳过校验」。
  // **那条假设是错的** —— 社区报告实测：没有 Config 时 DSH 会传一份**空模板**
  // （每个字段都是 `{}`），于是 `resolveConfig` 全部回落默认，
  // **用户改的任何配置都不生效**。铁证是：`cordis.patch.yml` 里显式写
  // `config: { debugLog: true }`，传进来还是 `{}` —— 那不是插件没读，是 DSH 没传。
  //
  // 所以这里兜一个**纯 JS 的形状等价物**。它只需要满足 loader 对 Config 的
  // 两个用法：`Config(dict)` 做校验/补默认，以及 `Config.toString()` / `.dict`
  // 之类的展示。没有 schemastery 的链式 API，就手写一个最小的。
  return buildPlainSchema();
})();

/* ───────────────────────── 小工具 ───────────────────────── */

/** DSH 主目录。`$DSH_HOME` 优先，否则 `~/.dsh`（与 dsh-home-paths 行为一致） */
function dshHome() {
  const env = process.env.DSH_HOME;
  if (typeof env === 'string' && env.trim() !== '') return env.trim();
  return path.join(homedir(), '.dsh');
}

/**
 * 档案工作目录。
 *
 * **只在 `apply` 时算一次**，之后全程用这个值。
 * 不在每次读写时懒读 `$DSH_HOME` —— 那会带来一个隐蔽的 bug：
 * 环境变量中途变了（多实例、测试并发、用户改配置），
 * 档案就会写到另一个目录去，而且没有任何报错。
 */
export function resolveArchiveDir(config, home = dshHome()) {
  // ⚠️ **只认绝对路径的字符串。**
  //
  // 社区报的（DSH Desktop 0.2.1-rc.2）：某些情况下 config.dataDir 会是一个
  // 被字符串化的对象 —— 字面量 "[object Object]"。
  //
  //   typeof 检查 → 它是 string，放行
  //   path.resolve("[object Object]") → 以进程 CWD 为基准
  //   桌面端的 CWD = profiles\\desktop
  //   → 档案落进 profiles\\desktop\\[object Object]\\
  //
  // 这会让插件看起来一切正常，实际却读写了另一份档案。
  //
  // 所以：不是绝对路径就回落到默认。相对路径本来也不该出现在配置里
  // （基准是进程 CWD，用户不可能预测它是什么）。
  const raw = config?.dataDir;
  const explicit = typeof raw === 'string' && path.isAbsolute(raw.trim()) ? raw.trim() : '';
  return explicit !== '' ? explicit : path.join(home, 'feiyu-notes');
}

const DIARY_FILE_RE = /\.jsonl$/;

/** 原子写：先写临时文件再 rename，避免半截文件毁掉档案 */
async function writeFileAtomic(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, file);
}

/**
 * 从工作目录读出"文件名 → 文本"的映射（相对路径用正斜杠）。
 * 读不出的文件跳过并留 warning，不抛。
 */
async function readArchiveDir(dir) {
  const files = new Map();
  const warnings = [];

  async function readOne(rel) {
    try {
      files.set(rel, await readFile(path.join(dir, rel), 'utf8'));
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        warnings.push(`${rel} 读不出来：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  for (const base of ['manifest.json', 'persona.md', 'relationship.json', 'lexicon.json', ESSAY_FILE]) {
    await readOne(base);
  }

  try {
    const entries = await readdir(path.join(dir, 'diary'));
    for (const f of entries) {
      if (DIARY_FILE_RE.test(f)) await readOne(`${DIARY_DIR}/${f}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') warnings.push(`diary 目录读不出来：${String(err?.message ?? err)}`);
  }

  return { files, warnings };
}

/** 把"文件名 → 文本"落盘。逐文件原子写。 */
async function writeArchiveDir(dir, files, previous = new Map()) {
  const changed = [];
  try {
    for (const { name, data } of files) {
      if (name.startsWith(`${DIARY_DIR}/`) && !/^diary\/\d{4}-\d{2}\.jsonl$/.test(name)) {
        throw new Error('日记月份无效');
      }
      if (previous.get(name) === data) continue;
      await writeFileAtomic(path.join(dir, name), data);
      changed.push(name);
    }
    // 只移除读取时已知、现在为空的月份，不碰并发新增的文件。
    const wanted = new Set(files.map(f => f.name));
    for (const name of previous.keys()) {
      if ((name.startsWith(`${DIARY_DIR}/`) || name === ESSAY_FILE) && !wanted.has(name)) {
        await rm(path.join(dir, name), { force: true });
        changed.push(name);
      }
    }
  } catch (err) {
    // 单文件 rename 不保证整份档案一致。用刚读到的原文恢复已成功的部分。
    for (const name of changed.reverse()) {
      const file = path.join(dir, name);
      if (previous.has(name)) await writeFileAtomic(file, previous.get(name));
      else await rm(file, { force: true });
    }
    throw err;
  }
}

/* ───────────────────────── 插件主体 ───────────────────────── */

/**
 * @param {any} ctx Cordis context
 * @param {any} rawConfig 行配置（可能未经校验，resolveConfig 会补默认值）
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig);
  /** 档案目录：在 apply 时一次算定，之后全程不变 */
  const archiveDirectory = resolveArchiveDir(config);
  /** 当前档案（内存副本，写盘后保持一致） */
  let archive = createEmptyArchive(Date.now());
  let retained = [], lastVisit;
  /**
   * **加载时磁盘上有哪些日记 id** —— 三路合并的"基线"。
   *
   * 每次成功写入后更新。它是判断"谁删了什么"的依据：
   *
   *   内存没有、磁盘没有、基线有 → 我们删的
   *   内存没有、基线没有、磁盘有 → 别人刚加的
   *
   * 详见 `mergeArchives` 的表格。
   */
  let loadedIds = new Set();
  /**
   * **加载时磁盘上的人格文本** —— 用来发现"人手动改了 persona.md"。
   *
   * ── 为什么需要它 ──
   *
   * `persona.md` 是**明说让人改的**（`persona.default.md` 里就写着
   * "用户可以直接改这个文件"）。但在这之前它其实改不动：
   *
   *   · 插件启动后**再也不读** `persona.md`
   *   · 落盘时 `archiveToFiles()` 拿**内存里的**那份整份写回
   *   · `mergeArchives()` 里写死 `persona: base.persona`
   *
   * 于是人改完，插件下一次写日记就**把它悄悄覆盖回去** ——
   * 一个承诺了可编辑、实际改不了的文件。
   *
   * 规矩跟日记那套一样：**磁盘变了就认磁盘**。
   *   · 磁盘文本 ≠ 基线 → 有人改过 → 采纳它，并把基线推上去
   *   · 磁盘文本 = 基线 → 没动过 → 用内存的（我们可能自己改过，比如焚毁）
   *
   * 赋值时机：加载完、以及每次采纳之后。
   */
  let personaBaseline = null;
  /** 倒排索引 —— 纯派生，每次加载档案后重建，不落盘 */
  let index = buildIndex([]);
  let ready = false;
  /** 连续写入失败只标记状态；加载失败另由 ready 阻止自动记录。 */
  let degraded = false;
  let archiveGeneration = 0;

  /**
   * 日志出口。
   *
   * 三份去向，理由各不相同：
   *  - `ctx.logger`：正式渠道，桌面端界面/日志能看到
   *  - `stderr`：headless / 无人值守时 ctx.logger 可能没人接
   *  - **`feiyu.debug.log` 文件**：进程被硬退出时前两份都会丢
   *
   * 第三份是端到端验证逼出来的：headless 跑完一个任务会**直接退进程**，
   * stderr 缓冲区来不及刷，于是"它卡在哪一环"完全看不见 ——
   * 明明日志代码写了，就是一片空白。落文件才留得住。
   *
   * 只有 `debugLog: true` 才写，且**只写形状、绝不写对话内容**。
   */
  const DEBUG_LOG_FILE = 'feiyu.debug.log';
  const emit = (level, args) => {
    const line = `[feiyu] ${args.join(' ')}`;
    try {
      ctx.logger?.[level]?.(line);
    } catch {
      // logger 坏了不影响功能
    }
    if (!config.debugLog) return;
    try {
      process.stderr.write(`${line}\n`);
    } catch {
      // 没有 stderr 就只走 logger
    }
    try {
      mkdirSync(archiveDirectory, { recursive: true });
      appendFileSync(
        path.join(archiveDirectory, DEBUG_LOG_FILE),
        `${new Date().toISOString()} ${line}\n`,
        'utf8',
      );
    } catch {
      // 写不了就算了，日志不该影响功能
    }
  };
  const log = (...args) => {
    if (config.debugLog) emit('info', args);
  };
  const warn = (...args) => emit('warn', args);

  // 统计随档案恢复；模型有有效答复不等于日记已经写盘。
  const diagnostics = { tasks: {}, lastRecord: null, summary: null };

  function cleanForModel(text, userSpeech = false) {
    return scrub(text, {
      userSpeech,
      nickname: archive.relationship.nickname,
      thirdParty: config.thirdPartyRedaction,
      amountThreshold: config.amountThreshold,
    }).text;
  }

  async function runModel(llm, opts) {
    const started = Date.now();
    const task = opts.purpose.slice('feiyu-notes-'.length);
    const timeout = task === 'judge' ? JUDGE_TIMEOUT_MS : JOB_TIMEOUT_MS;
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(timeout)]);
    let text = '';
    let usage;
    let reason = null;
    let retryWithoutEffort = false;
    const read = async () => {
      for await (const chunk of llm.stream({ ...opts, signal })) {
        if (signal.aborted) return;
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
        if (chunk?.type === 'usage') usage = chunk.usage ?? chunk.data ?? chunk;
        if (chunk?.type === 'error') reason = 'stream_error';
        if (chunk?.type === 'finish') {
          const kind = chunk.reason?.kind ?? chunk.kind ?? chunk.reason;
          if (kind === 'max-tokens' || kind === 'length') reason = 'truncated';
          if (kind === 'error' || kind === 'aborted') reason = 'stream_error';
          if (chunk.usage) usage = chunk.usage;
        }
      }
    };
    let onAbort;
    try {
      signal.throwIfAborted();
      // 有的 provider 不响应中止信号，不能一直等 iterator 返回。
      const stopped = new Promise(resolve => {
        onAbort = resolve;
        signal.addEventListener('abort', onAbort, { once: true });
      });
      await Promise.race([read(), stopped]);
    } catch (err) {
      reason = 'stream_error';
      retryWithoutEffort = opts.reasoningEffort !== undefined && /REASONING_EFFORT/i.test(String(err));
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
    if (signal.aborted) {
      reason = abort.signal.aborted ? 'aborted' : 'timeout';
      retryWithoutEffort = false;
    }
    if (!reason && !text.trim()) reason = 'empty';
    return { task, text, usage, reason, retryWithoutEffort, ms: Date.now() - started };
  }

  function recordTask(run, reason = run.reason) {
    const stats = diagnostics.tasks[run.task] ??= {
      calls: 0, succeeded: 0, elapsedMs: 0, inputTokens: null, outputTokens: null, cacheReadTokens: null,
    };
    stats.calls++;
    if (!reason) stats.succeeded++;
    stats.successRate = stats.succeeded / stats.calls;
    stats.elapsedMs += run.ms;
    stats.lastReason = reason;
    if (reason) stats.lastFailure = reason;
    for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens']) {
      const n = run.usage?.[key];
      if (Number.isFinite(n)) stats[key] = (stats[key] ?? 0) + n;
    }
    const line = `${run.task}：${reason ?? 'ok'}，${run.ms}ms，${run.text.length} 字符`;
    if (reason) warn(line);
    else log(line);
  }

  /** @type {Map<string, any>} sessionId → 会话内的临时状态 */
  const sessionStates = new Map();
  const abort = new AbortController();

  function stateOf(sessionId) {
    let s = sessionStates.get(sessionId);
    if (s === undefined) {
      s = {
        turn: 0,
        lastUserSeq: -1,
        lastJudgedSeq: -1,
        hasUserInput: false,
        lastReplayCompactionId: undefined,
        lastUserText: '',
        turnMessages: [],
        transcript: [], // 只保留已结束且允许记录的轮次
        renderCache: { turn: -1, text: '' },
        lastOpenTurn: -Infinity,
        diaryCount: 0,
        lastShownTurn: new Map(),
        visibleDiary: [],
        suppressed: false,
        /** 上下文刚被压缩过：下一轮要把最近的事整段重灌一次（免预算） */
        needsRecentReplay: false,
        /**
         * 她刚用 `feiyu_recall` 翻到的东西。
         *
         * ── 为什么不直接把正文当工具返回值给她 ──
         *
         * 2026-11-03。原来工具直接返回正文，于是她读到的是"工具查回来的资料"，
         * 嘴里就挂着一句"这是我翻出来的"。用户的原话：**一问就是 recall 查的，
         * 不是自己的。**
         *
         * 现在改成：工具只把结果存在这儿，返回值淡化成"（翻了翻）"，
         * 正文由**下一次 `renderFor` 混进记忆块**。她读到的是"记忆里多了几条"。
         *
         * 这不是"让读到像记得"——她真的翻了，动作还在对话历史里。
         * 区别在**翻完之后怎么读**：人翻完笔记合上，说话时不会说"根据笔记第 3 页"。
         *
         * 只在本轮有效（`pendingRecallTurn === s.turn`）：
         * 下一轮自动失效，不会变成常驻条目、也不会滚雪球占预算。
         */
        pendingRecall: [],
        pendingRecallTurn: -1,
      };
      sessionStates.set(sessionId, s);
    }
    return s;
  }

  /* ── 档案加载 ── */

  /**
   * 给还没 summary 的日记补一句总结。
   *
   * —— 为什么要有 ——
   * summary 是检索的入口（见 pickBySummary）。老条目没有，就只能拿正文前 30 字兜底，
   * 那比 summary 差一截：正文前 30 字是"起手式"，不是"他管它叫什么"。
   *
   * —— 为什么后台跑、分批 ——
   * 两百多条是二十几次模型调用。同步跑会把启动卡成几十秒，那比没有 summary 还糟。
    * 每批至多 5 条，截断或格式无效时缩批；连续三次无效冷却一小时，由后续真人轮重试。
   *
   * —— 为什么要等 llm ——
   * 2026-10-28 踩过的坑：插件 apply 的时候 llm 服务还没挂上，
   * `ctx.get('llm')` 是 undefined，于是这里一声不吭地 return 了 ——
   * 重启了三次，一条 summary 都没补上，而日志里干净得像没事发生。
   * **所以：不再赌"启动那一刻服务就绪"，改成等它（最多 2 分钟）。**
   *
   * —— 为什么进度写进 manifest ——
   * `log()` 只在 debugLog 开着时才落盘，默认是关的。
   * 而"补了多少"这种事不能靠日志证明 —— 写进 manifest，任何时候都能查。
   */
  let backfillRunning = null;
  let backfillPaused = false;
  async function backfillSummaries(sessionId) {
    const generation = archiveGeneration;
    if (backfillRunning === generation) return;
    backfillRunning = generation;
    try {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const previous = diagnostics.summary ?? archive.manifest.summary_backfill ?? {};
      let fails = previous.failures ?? 0;
      let batchSize = previous.batchSize ?? 5;
      let lastReason = previous.lastReason ?? previous.reason ?? null;
      let failed = previous.failed ?? [];
      if (backfillPaused || fails >= 3) {
        if (Date.now() - (previous.at ?? Date.now()) < 3600000) {
          backfillPaused = true;
          return;
        }
        backfillPaused = false;
        fails = 0;
        // 整体暂态故障可以重试，已跳过的内容/格式问题继续避让。
        failed = failed.filter(item => !['timeout', 'stream_error', 'aborted'].includes(item.reason));
      }

      const pending = () =>
        archive.diary.filter(
          (e) =>
            typeof e.text === 'string' &&
            e.text !== '' &&
            (typeof e.summary !== 'string' || e.summary === ''),
        );

      // 没活儿就一句话都不留。
      //
      // 原来这里是先写 starting 再判断"有没有要补的" —— 结果 241 条全补完之后，
      // 下一次调用又把状态盖回 starting，界面上看着像永远卡住。
      if (pending().length === 0) return;
      // 只保存来源指纹，不把正文复制进诊断；正文变化后可以重新补。
      failed = failed.filter(item => pending().some(e => e.id === item.id && entryRef(e).digest === item.digest));
      const eligible = () => pending().filter(e => !failed.some(item => item.id === e.id && item.attempts >= 2));
      if (failed.length && eligible().length === 0 && fails === 0) return;

      // ── 先留痕，再干活 ──
      //
      // 上一版把「证据」写成了"成功之后才记"，结果:241 条一条没补，
      // manifest 里连个字段都没有，日志默认又是关的 ——
      // **完全看不出它到底有没有跑过。**
      //
      // 现在：进门第一件事就是写状态 + 立刻落盘。
      // 哪怕下一步就卡死，你也能从 manifest 里看到它走到哪儿了。
      const total = pending().length;
      let done = 0;
      if (!await markBackfill(total, done, 'starting', null, generation, { failures: fails, batchSize, failed, lastReason })) return;

      // 等 llm 和模型信息就绪
      //
      // 2026-10-28 实测：这一行里任何一个 ctx.get() 都可能**直接抛**，
      // 抛出去以后状态就永远停在 "starting" —— 看起来像"卡住了"，其实是"炸了"。
      // 所以整段包起来，炸了也要把 error 写进 manifest。
      try {
        const deadline = Date.now() + 120000;
        let waited = 0;
        for (;;) {
          if (generation !== archiveGeneration) return;
          const llmNow = ctx.get('llm');
          const sel = ctx.get('agentDefaultModel')?.currentSelection?.() ?? undefined;
          const mdl = config.model || sel?.model;
          if (llmNow !== undefined && typeof sel?.provider === 'string' && typeof mdl === 'string') break;
          if (Date.now() > deadline) {
            warn('补总结：等了 2 分钟还没等到 llm 或模型信息，这次不补了');
            await markBackfill(pending().length, 0, 'timeout', 'service_unavailable', generation);
            return;
          }
          waited += 1;
          if (waited % 15 === 0) log(`补总结：还在等 llm（已等 ${waited * 2}s）`);
          await sleep(2000);
        }
      } catch (err) {
        await markBackfill(pending().length, 0, 'error', 'service_unavailable', generation);
        return;
      }

      log(`补总结：${total} 条还没有，后台分批补`);

      for (let round = 0; round < 160; round++) {
        if (generation !== archiveGeneration || abort.signal.aborted) return;
        // 单篇失败两次后先让后面的条目继续；全库无效仍最多尝试三次。
        const candidates = eligible();
        const todo = (candidates.length ? candidates : fails > 0 && fails < 3 ? pending() : []).slice(0, batchSize);
        if (todo.length === 0) break;

        const llmP = ctx.get('llm');
        const selection = ctx.get('agentDefaultModel')?.currentSelection?.() ?? undefined;
        const provider = selection?.provider;
        const model = config.model || selection?.model;
        if (llmP === undefined || typeof provider !== 'string' || typeof model !== 'string') {
          warn('补总结：模型信息中途没了，停手');
          await markBackfill(total, done, 'stopped', 'service_unavailable', generation);
          return;
        }

        const built = buildSummaryInput(todo.map(e => ({ ...e, text: cleanForModel(e.text) })));
        const run = await runModel(llmP, {
          sessionId, purpose: 'feiyu-notes-summary', provider, model,
          system: built.system,
          messages: [{ role: 'user', content: [{ type: 'text', text: built.user }] }],
          maxTokens: 2000, temperature: 0,
          ...(config.reasoningEffort?.trim() ? { reasoningEffort: config.reasoningEffort.trim() } : {}),
        });
        const parsed = parseSummaryOutcome(run.text);
        let reason = run.reason ?? parsed.reason;
        const map = parsed.map;
        if (reason) map.clear();
        // 排队期间原文可能已被续写、删除或已有摘要。只在实际写入时核对。
        const failuresBefore = fails;
        let shrinking = false;
        const saved = await persist(base => {
          if (generation !== archiveGeneration) return null;
          for (const id of map.keys()) {
            const source = todo.find(e => e.id === id);
            if (!source) {
              map.delete(id);
              reason ??= 'id_mismatch';
            } else if (!base.diary.some(e => e.id === id && e.text === source.text && !e.summary)) {
              map.delete(id);
              reason = 'source_changed';
            } else {
              const summary = groundedSummary(cleanForModel(source.text), cleanForModel(map.get(id)));
              if (summary) map.set(id, summary);
              else {
                map.delete(id);
                reason ??= 'no_items';
              }
            }
          }
          if (map.size) reason = null;
          recordTask(run, reason);
          if (reason) lastReason = reason;
          shrinking = !map.size && todo.length > 1 && ['truncated', 'stream_error', 'empty', 'invalid_json', 'invalid_format', 'no_items', 'id_mismatch'].includes(reason);
          if (shrinking) batchSize = Math.max(1, Math.floor(todo.length / 2));
          else fails = map.size ? 0 : fails + 1;
          for (const source of todo) {
            if (map.has(source.id)) {
              failed = failed.filter(item => item.id !== source.id);
            } else if (todo.length === 1 && reason !== 'source_changed' && reason !== 'aborted') {
              const prior = failed.find(item => item.id === source.id);
              failed = failed.filter(item => item.id !== source.id);
              failed.push({ ...entryRef(source), attempts: (prior?.attempts ?? 0) + 1, reason });
            }
          }
          const next = map.size ? applySummaries(base, map, Date.now()) : base;
          const stop = fails >= 3 || ['timeout', 'aborted'].includes(reason);
          next.manifest.summary_backfill = {
            total, done: done + map.size, state: stop ? 'error' : 'running', reason, at: Date.now(),
            failures: fails, batchSize, failed, lastReason,
          };
          return next;
        });
        if (generation !== archiveGeneration) return;
        if (!saved) {
          fails = failuresBefore + 1;
          backfillPaused = fails >= 3;
          diagnostics.summary = { total, done, state: 'error', reason: 'write_failed', lastReason: 'write_failed', failures: fails, batchSize, failed, at: Date.now() };
          return;
        }
        diagnostics.summary = archive.manifest.summary_backfill;
        if (fails >= 3) backfillPaused = true;
        if (diagnostics.summary.state === 'error') return;
        done += map.size;
        if (pending().length) await sleep(shrinking ? 0 : map.size ? 1500 : 2000);
      }
      await markBackfill(total, done, pending().length ? 'stopped' : 'done', pending().length ? lastReason : null, generation);
    } catch {
      const { total = 0, done = 0 } = diagnostics.summary ?? {};
      await markBackfill(total, done, 'error', 'service_unavailable', generation);
    } finally {
      if (backfillRunning === generation) backfillRunning = null;
    }
  }

  /**
   * 记一笔「挑往事」这次的用量。
   *
   * 为什么非记不可：**缓存命中率是看不见的。** 请求发出去、答案回来了、
   * 一切正常，只有账单知道这次是 0.1 元/M 还是 1 元/M。
   * 而 prompt 的字段顺序一旦写反（把会变的那句放前面），缓存就静悄悄地失效了 ——
   * 今天就是这么栽的，全靠事后读日志才翻出来。
   *
   * 所以：每次挑完把 usage 落进 manifest，谁都能一眼看见。
   */
  function markPick(base, entries, lines, usage) {
    const u = usage ?? {};
    base.manifest = {
      ...base.manifest,
      pick_stats: {
        at: Date.now(),
        entries,
        lines,
        inputTokens: Number.isFinite(u.inputTokens) ? u.inputTokens : null,
        cacheReadTokens: Number.isFinite(u.cacheReadTokens) ? u.cacheReadTokens : null,
        outputTokens: Number.isFinite(u.outputTokens) ? u.outputTokens : null,
      },
    };
    return base;
  }

  async function markBackfill(total, done, state, reason = null, generation = archiveGeneration, details = {}) {
    let progress;
    const saved = await persist(base => {
      if (generation !== archiveGeneration) return null;
      progress = { ...(diagnostics.summary ?? base.manifest.summary_backfill), ...details, total, done, state, reason, at: Date.now() };
      if (reason) progress.lastReason = reason;
      if (reason === 'service_unavailable') progress.failures = (progress.failures ?? 0) + 1;
      base.manifest.summary_backfill = progress;
      return base;
    });
    if (generation !== archiveGeneration) return false;
    diagnostics.summary = saved ? progress : { ...progress, total, done, state: 'error', reason: 'write_failed', lastReason: 'write_failed', failures: (progress?.failures ?? diagnostics.summary?.failures ?? 0) + 1 };
    backfillPaused = (diagnostics.summary.failures ?? 0) >= 3;
    return saved;
  }

  function publishReviews(state) {
    retained = state.retained ?? [];
    lastVisit = state.lastVisit;
    for (const s of sessionStates.values()) s.renderCache = { turn: -1, text: '' };
  }

  async function refreshReviews() {
    try { publishReviews(await readRecollections(archiveDirectory)); }
    catch { publishReviews({}); warn('回望暂不可读'); }
  }

  const loadPromise = (async () => {
    const dir = archiveDirectory;
    try {
      const { files, warnings } = await readArchiveDir(dir);
      if (warnings.length) throw new Error('档案读取不完整');

      if (files.size === 0) {
        // 首次运行：写出厂档案
        archive = createEmptyArchive(Date.now(), readBundledDefaultPersona());
        const migrated = decayArchive(archive, { now: Date.now() });
        archive = migrated.archive;
        await writeArchiveDir(dir, archiveToFiles(archive));
        log('首次运行，已创建空档案');
      } else {
        archive = readWritableArchive(files);
      }

      diagnostics.tasks = structuredClone(archive.manifest.model_stats ?? {});
      diagnostics.summary = structuredClone(archive.manifest.summary_backfill ?? null);
      backfillPaused = (diagnostics.summary?.failures ?? 0) >= 3;

      // 老化 + 重建索引
      archive = decayArchive(archive, { now: Date.now() }).archive;
      index = buildIndex(archive.diary);
      // 落盘前的三路合并用上次成功读写的 ID 判断删除。
      loadedIds = new Set(archive.diary.map((e) => e.id));
      // 人格也留一份基线，用来发现"人手动改了 persona.md"
      personaBaseline = archive.persona;
      await refreshReviews();
      ready = true;
      log(`档案就绪：${archive.diary.length} 条日记`);

      // 顺手刷新人读版。这样即使这次什么都没记，衰减后的状态也是对的；
      // 也从别人那儿导入档案之后，立刻就有可读的一份。
      await writeReadableDiary(archive);

      // 启动留痕 —— 落进 manifest，不依赖 debugLog。
      // 有了它就能一眼分清两种"没补上"：
      //   有 boot 没 summary_backfill → 插件起来了，但补总结没被调到
      //   连 boot 都没有           → 装的根本不是这份代码
      archive.manifest = {
        ...archive.manifest,
        boot: { at: Date.now(), schema: SCHEMA_VERSION, entries: archive.diary.length },
      };
      await persist();

      // ── 补总结**不在启动时**跑 ──
      //
      // 实测两次：插件 apply 的时候 `ctx.get('llm')` 是 undefined，
      // 等两分钟也等不到（manifest 停在 state:"starting"）。
      // 所以触发点挪到 `agent/turn-stopping` —— 那条路上 llm 一定是活的。
      // 见那边开头的注释。

      // 手记文件不在就建一份带说明的空壳 —— **文件自己就是文档**。
      // 用户（或任何一个肥鱼）打开就知道该往里写什么。
      try {
        const notePath = path.join(archiveDirectory, HANDNOTE_FILE);
        if (!existsSync(notePath)) writeFileSync(notePath, HANDNOTE_TEMPLATE, 'utf8');
      } catch (err) {
        warn('建手记文件失败');
      }
    } catch (err) {
      degraded = true;
      warn('档案加载失败，本次以"不记忆"模式运行');
    }
  })();

  /**
   * 插件卸载（含进程退出）时，**先尽力把带外队列写完，再中止**。
   *
   * 这一条是端到端验证逼出来的：headless / 一次性会话里，进程会在
   * "回合结束 → 后台写日记" 这段时间里直接退出，结果是**模型答了、日记没了**。
   * 同一个坑在桌面端表现为"刚聊完就关掉 Harness，那条记忆丢了"。
   *
   * ── 第二个坑（也是端到端验证抓的）──
   *
   * 这个上限原来写的是 20 秒，而**单任务自己的超时是 60 秒**。
   * 也就是说：只要固化耗时超过 20 秒，这里就会先动手把它砍掉 ——
   * 那个 60 秒的超时永远轮不到生效。
   *
   * 提示词短的时候侥幸没撞上（几秒就答完了）；把提示词写详细、
   * 要求带 evidence 之后，输出变长、耗时跨过 20 秒，就必然丢日记。
   *
   * 所以这个值**必须大于单任务超时**，它只是"进程已经要死了"的最后一道保险，
   * 不是任务的时间预算。任务的时间预算归 JOB_TIMEOUT_MS 管。
   */
  const FLUSH_TIMEOUT_MS = 180000;
  ctx.effect(() => () => {
    const flush = Promise.resolve()
      .then(() => drainPromise)
      .then(() => writeChain)
      .catch(() => undefined);
    const deadline = new Promise((resolve) => {
      const t = setTimeout(resolve, FLUSH_TIMEOUT_MS);
      if (typeof t.unref === 'function') t.unref();
    });
    return Promise.race([flush, deadline]).then(() => {
      abort.abort();
      sessionStates.clear();
    });
  }, 'feiyu: flush pending work, then abort');

  /* ── 写盘 ── */

  let writeChain = Promise.resolve();

  /**
   * 写一份**人读版**日记（`日记.md`）。
   *
   * 定位和内存索引一样：**单向派生、只读、随时可重建**。
   * 它在档案目录里，但**不属于档案数据**（不进 `.dshpack`）——
   * 导入别人的档案后，下次加载会自动重新生成一份。
   *
   * 失败的代价只是"看不到漂亮版本"，所以这里只 warn，绝不影响主流程。
   */
  async function writeReadableDiary(snapshot) {
    try {
      const file = path.join(archiveDirectory, '日记.md');
      await writeFileAtomic(file, renderDiaryFile(snapshot, { now: Date.now() }));
    } catch (err) {
      warn('写人读版日记失败（不影响记忆本身）');
    }
  }

  /**
   * 落盘前，把**磁盘上别的会话刚写的**东西并进内存。
   *
   * ── 为什么必须有这一步 ──
   *
   * `archiveToFiles()` 是**整份重建**：内存里有什么就写什么，磁盘上多出来的一律抹掉。
   *
   * 单会话时没事。但同一份档案会被**很多个会话**同时打开 ——
   * 实测有 **10 个会话**往同一个档案里写过。每个会话启动时把档案读进内存，
   * 落盘时整份重写：
   *
   *   会话 A 写了 X，落盘
   *   会话 B 内存里没有 X，写 Y，落盘 → **X 被抹掉了**
   *
   * 谁后落盘谁赢。而且这种丢失**检测不出来**：B 覆盖 A 的第 5 条时，
   * 编号照样是 1..10 连续的 —— 不撞号也不断号。
   *
   * 所以写之前先读一遍，按 id 并一下。**内存优先**（它对已知的条目最新），
   * 磁盘补充内存没有的。`mergeArchives` 就是干这个的。
   *
   * ── 这个修法换来了什么、代价是什么 ──
   *
   * 换来：**新增的条目不会再被静默抹掉。** 这是唯一会真吃掉用户数据的路径。
   *
   * 代价：**删除在并发下可能被翻回来。** 会话 B 内存里还留着用户刚在会话 A
   * 删掉的那条，B 一落盘它就回来了。这个取舍是故意的 ——
   * *恢复一条看得见的删错，比丢一条看不见的东西便宜。*
   * 要根治得给删除加墓碑（tombstone），那是另一个量级的改动，先记着。
   */
  /**
   * 磁盘上的 `persona.md` 被人改过吗？改过就采纳。
   *
   * 跟 `mergeDiskEntries` 是同一个道理：**磁盘是人的地盘，内存只是缓存。**
   * 但这个比日记简单 —— 人格是一整块文本，没有 id 可以按条合并，
   * 所以判据只能是"跟基线比对"：变了就整块认磁盘。
   *
   * 两处会调它：
   *   · `renderFor` —— 让人改完**下一轮就生效**，不用重启
   *   · `persist`   —— 防止落盘时把人的改动覆盖掉
   *
   * 读不到的代价只是"这次不采纳"，绝不影响别的。
   *
   * @returns {boolean} 是不是采纳了磁盘上的新版本
   */
  function syncPersonaFromDisk() {
    if (personaBaseline === null) return false;
    try {
      const file = path.join(archiveDirectory, PERSONA_FILE);
      if (!existsSync(file)) return false;
      const disk = readFileSync(file, 'utf8');
      // 落盘时写的是 `ensurePersonaStructure(x) + '\n'`，比对前先把格式对齐
      const normalized = `${ensurePersonaStructure(disk).replace(/\s*$/, '')}\n`;
      const baseline = `${ensurePersonaStructure(personaBaseline).replace(/\s*$/, '')}\n`;
      if (normalized === baseline) return false;
      archive.persona = disk;
      personaBaseline = disk;
      log('检测到 persona.md 被手动改过，采纳磁盘上的版本');
      return true;
    } catch (err) {
      warn('读 persona.md 失败（继续用内存里的）');
      return false;
    }
  }

  function readWritableArchive(files) {
    const entries = [...files].map(([name, text]) => ({ name, text: () => text }));
    const { archive: disk, canWrite } = archiveFromFiles(entries);
    if (!canWrite) throw new Error('档案无法完整解析，停止覆盖');
    return disk;
  }

  /** 连续写盘失败次数 —— 到 3 次就把 degraded 置真，让面板能看出来 */
  let writeFailures = 0;

  function persist(change, onPublished, resetReview = false) {
    if (!ready) return Promise.resolve(false);
    writeChain = writeChain
      .then(async () => {
        // 先合并别的会话，再执行本次操作。写完前面板和注入只读上次成功的档案。
        const { files, warnings } = await readArchiveDir(archiveDirectory);
        if (!files.size || warnings.length) throw new Error('档案读取不完整');
        syncPersonaFromDisk();
        const base = mergeArchives(archive, readWritableArchive(files), { baselineIds: loadedIds });
        const merged = change ? change(base) : base;
        if (merged === null) return null; // 已失效的后台任务，不写盘也不计为失败
        merged.manifest.updated_at = Date.now();
        merged.manifest.diary_count = merged.diary.length;
        merged.manifest.model_stats = resetReview ? structuredClone(merged.manifest.model_stats ?? {}) : diagnostics.tasks;
        const output = archiveToFiles(merged);
        const reviewDir = path.join(archiveDirectory, 'review');
        if (existsSync(reviewDir)) {
          const texts = new Map(merged.diary.map(e => [e.id, e.text]));
          if (resetReview || archive.diary.some(e => texts.get(e.id) !== e.text)) {
            await reconcileReview(archiveDirectory, merged.diary, output, files, resetReview);
          }
        }
        await writeArchiveDir(archiveDirectory, output, files);
        if (output.some(f => f.name === 'review/progress.json')) await refreshReviews();
        archive = merged;
        if (resetReview) {
          diagnostics.tasks = structuredClone(archive.manifest.model_stats);
          diagnostics.summary = structuredClone(archive.manifest.summary_backfill ?? null);
          backfillPaused = (diagnostics.summary?.failures ?? 0) >= 3;
        }
        personaBaseline = archive.persona;
        loadedIds = new Set(archive.diary.map(e => e.id));
        index = buildIndex(archive.diary);
        if (change) for (const s of sessionStates.values()) s.renderCache = { turn: -1, text: '' };
        writeFailures = 0;
        degraded = false;
        onPublished?.();
        await writeReadableDiary(merged);
        return true;
      })
      .catch((err) => {
        // 返回失败给本次调用者，但不能让后续写入被 rejected 的链挡住。
        writeFailures += 1;
        warn(`写档案失败（连续第 ${writeFailures} 次）`);
        if (writeFailures >= 3 && !degraded) {
          degraded = true;
          warn('档案连续写失败 3 次，标记为降级 —— 面板上会显示出来');
        }
        return false;
      });
    return writeChain;
  }

  /* ── 注入 ── */

  /**
   * 「去档案里找一句」的工具名。
   *
   * 为什么要它：注入的召回是**系统替它猜**（拿你这一轮的字面去匹配），
   * 而字面匹配有个结构性劣势 —— 元日记（"他问了什么、我答了什么"）
   * 永远比那件事本身字面更全，所以真东西压不上去。
   *
   * 工具换了个方向：**它自己知道在找什么。** 换个说法也能撞上。
   *
   * 而"知道有这个工具"靠两件东西（缺一不可）：
   *   1. 工具签名 —— 注册了，DSH 就会把 schema 发给模型
   *   2. 注入里那句指针 —— 在 `renderFor` 的 handNoteHint 里，每轮都读到
   *
   * 只做 1 不做 2，模型会想不起来用（工具一多就被淹）。
   */
  const RECALL_TOOL_NAME = 'feiyu_recall';

  function thoughtFor(query) {
    if (!query || !retained.length) return;
    try {
      return recalledThought(retained, query, recallCandidates(archive.diary, query), {
        nickname: archive.relationship.nickname, thirdParty: config.thirdPartyRedaction, amountThreshold: config.amountThreshold,
      }, archive.diary);
    } catch { warn('跳过不可读的回望'); }
  }

  /**
   * 为某个会话渲染注入文本。
   *
   * **按轮缓存**：`assemble` 每个 model step 都会调用一次，
   * 而一个回合可能有几十个 step（工具调用）。不缓存的话
   * 召回会用掉冷却、还会在同一个回合里换着花样想起不同的事 —— 很出戏。
   */
  function renderFor(sessionId) {
    if (!ready || !config.enabled) return '';
    const s = stateOf(sessionId);
    if (s.renderCache.turn === s.turn) return s.renderCache.text;

    let text = '';
    try {
      const query = s.review?.idle ? '' : s.lastUserText;

      // 人可能刚改过 persona.md —— 每轮问一次，**改完下一轮就生效，不用重启**。
      // 块本身按轮缓存，所以这个读一turn一次，跟手记那条一样便宜。
      syncPersonaFromDisk();

      // ── 判断（`kind: "note"`）**2026-10-27 整栏下线** ──
      //
      // 原来这里把 note 条目分成两截：最近几条渲染成「我自己想的」，
      // 更早的丢进召回池。整栏和小工具 `feiyu_note` 都不要了，理由见
      // persona.mjs 里那段注释（四条全是「我该怎么干」，没有一条「他是什么人」）。
      //
      // 数据不动：档案里那 58 条 `kind: "note"` 留着，历史就是历史。
      // 但它们**也不进召回池** —— 让「规矩」从别的栏目溜回来，等于没删干净。
      const safeEntry = (e) => {
        const r = scrub(e.text, { thirdParty: false });
        return r.blocked ? { ...e, text: r.text } : e;
      };
      const events = archive.diary.map(safeEntry)
      .filter((e) => e?.kind !== 'note')
      // 续写过的条目 created_at 没动，但它是"刚写过的" —— 排序得看 updated_at，
      // 否则刚补完的那条会按原始时间沉下去。
      .sort((a, b) => (a.updated_at ?? a.created_at) - (b.updated_at ?? b.created_at));

      // 「最近的事」—— 按时间取最近的几条，不走相似度。
      // 这是让注入区读起来像日记而不是像检索结果的关键：
      // 最近发生的事本来就在脑子里，不需要被"想起来"。
      //
      // 取的是 **events**，不是整个日记 —— 判断（`kind: "note"`）那一栏已经下线，不渲染。
      const recentCount = Number.isFinite(config.recentEntries) ? config.recentEntries : 8;
      const pinnedOnce = s.turn <= 1 || s.needsRecentReplay;
      const window = recentCount > 0 ? events.slice(-Math.min(recentCount, 12)) : [];
      const recent = window.filter(e => {
        const last = s.lastShownTurn.get(e.id);
        return pinnedOnce || last?.turn === s.turn || last?.text !== e.text;
      });
      const recentIds = new Set(recent.map((e) => e.id));

      // ⚠️ **召回池里不能有「最近的事」那几条。**
      //
      // 实测抓到的坑：它们已经常驻了，却又混进召回池一起竞争 ——
      // 而"最近"天然含着你刚说过的话，字面命中率最高，于是**永远赢**。
      //
      // 具体表现：他问「赛博朋克让你想到什么」，召回选中了
      // 「他连着测了三句：赛博朋克、随心所欲、手机号……」—— 那是我自己写的
      // 测试记录，含所有测试词所以分最高；真正的赛博朋克日记永远出不来。
      // 而且那条已经在「最近的事」里，渲染时会被去重跳过，
      // 连「突然想起来」都不显示 —— 召回了，等于没召回。
      //
      // 排除之后：同一句话会去挑真正的旧事（实测赛博朋克那条命中了
      // 「边缘行者2 上线，总导演从今石之洋换成五十岚海」）。
      //
      // 2026-10-27：`olderNotes` 也撤了 —— 判断那一栏整体下线，它的历史条目
      // 不该从召回池绕回来（那等于把「规矩」换个栏目塞回去）。

      // ── 两道门：问句有没有内容，以及这一轮像不像在干活 ──
      //
      // 1）「嗯」「好」「在吗」这种话，字面上一个实词都没有 —— 拿它去检索，
      //    好一点是空手而归白跑一趟，坏一点是命中一堆「他今天说了嗯」的噪声。
      //
      // 2）干活时不打扰。他正查报错、贴代码、对版本号，这时候插一句
      //    「前两天你说过……」是实打实的讨厌。**真用得着旧事时它会自己调工具。**
      //
      // 两道门都只管自动召回这一栏，**不管 `feiyu_recall` 工具**。
      //
      // 2026-10-27 加。判据偏保守：宁可判成干活（少一条旧事），
      // 也别在人家干活时插话。
      const substantial = queryHasSubstance(query);
      const working = looksLikeWork(query);
      const chatty = substantial && !working;
      if (!substantial) log(`第 ${s.turn} 轮：这句话没实词，不翻记忆`);
      else if (working) log(`第 ${s.turn} 轮：像在干活，不打扰`);

      // ── 按相似度捞一批完整正文（2026-11-02 大改）──
      //
      // 原来走 `selectMemories`：挑 1~2 条，还要跟 salience、冷却、走神一起掷骰子。
      // 现在直接按 BM25 取前 N 条完整正文 —— **范围大，就不怕它挑错。**
      //
      // ── 为什么不给模型挑了 ──
      //
      // 原来那条路是：480 行索引（摘要，约 1.6 万 token）塞给模型挑 3 条。
      // 实测两件事：
      //   1. 那次调用跟一整轮聊天一样贵（都是全价，缓存命不中）
      //   2. 摘要把最要紧的半句漏了 —— 「项目失败了」在正文里，摘要里一个字没有
      // 于是模型拿着错的索引挑，挑得再认真也没用。
      //
      // ── 为什么敢一次给 15 条 ──
      //
      // BM25 会 0 命中（同义词、梗称），也会高分错答。但它**不需要准，只需要不漏**。
      // 只给 2 条时它错一次，这条鱼就什么都想不起来；给 15 条时错的混在里面，
      // 对的那条还在 —— **准的那一步交给读正文的她自己。**
      //
      // 「最近的事」那几条不在池子里（已经常驻了），note 和损坏条目也不在。
      const recallLimit = Number.isFinite(config.recallFanout) ? config.recallFanout : 15;
      /** @type {Array<{entry: object, score: number, sim: number, why: string}>} */
      const chosen = [];
      const recentHits = [];
      let experiences = [];

      // ── 她刚翻到的，排最前面 ──
      //
      // 2026-11-03：`feiyu_recall` 不再把正文当返回值给她，只存在 `pendingRecall`。
      // 正文从这里混进记忆块 —— 她读到的是"记忆里多了几条"，不是"工具返回了资料"。
      //
      // 只认同一轮（`pendingRecallTurn === s.turn`）：下一轮自动失效，
      // 不会变成常驻条目，也不会滚雪球占预算。
      if (s.pendingRecallTurn === s.turn && s.pendingRecall.length > 0) {
        for (const c of s.pendingRecall) {
          if (chosen.length >= recallLimit) break;
          if (events.some(e => e.id === c.entry.id && e.text === c.entry.text)) chosen.push(c);
        }
        log(`第 ${s.turn} 轮：翻到的 ${chosen.length} 条并入记忆`);
      }

      if (chatty && chosen.length < recallLimit) {
        // 近期条目不抢检索名额，但只有免预算的整段重放才能保证它们真的在场。
        const shown = new Set(chosen.map(c => c.entry.id));
        if (pinnedOnce) for (const id of recentIds) shown.add(id);
        const candidates = recallCandidates(events, query);
        experiences = sceneExperiences(candidates, query);
        const poolById = new Map(candidates.filter(e => !recentIds.has(e.id) && !shown.has(e.id)).map(e => [e.id, e]));
        // 只留跟第一名接近的（相对门槛），否则会捞进一堆只撞上一个常用词的噪音。
        const hits = topHitScores(index, query, {
          allowedIds: new Set(poolById.keys()),
          limit: Math.max(6, recallLimit - chosen.length),
          ratio: config.recallScoreRatio,
        });
        const ranked = Array.from(hits, ([id, sim]) => ({ entry: poolById.get(id), sim }));
        // 最近展示的后续也可能是唯一命中，沿它找前因，不抢普通旧事的相似度门槛。
        if (recent.length) {
          const visible = new Map(candidates.filter(e => recentIds.has(e.id)).map(e => [e.id, e]));
          // 已在场的日记只要命中就能作短编号候选；小档案里共同话题的绝对分数往往很低。
          for (const [id, sim] of topHitScores(index, query, { allowedIds: new Set(visible.keys()), floor: 0, ratio: config.recallScoreRatio })) {
            const entry = visible.get(id);
            recentHits.push(entry);
            if (entry.link) ranked.push({ entry, sim });
          }
        }
        chosen.push(...recallWithLinks(candidates, ranked, query, recallLimit - chosen.length, shown, experiences));
      }

      // 手记是**只读**的，所以每轮都重新读一遍 —— 别的肥鱼或用户刚写进去的
      // 那行，下一轮就在注入里，不用重启。文件很小，而且整块渲染按轮缓存。
      let handNotes = [];
      try {
        const notePath = path.join(archiveDirectory, HANDNOTE_FILE);
        if (existsSync(notePath)) handNotes = selectHandNotes(readFileSync(notePath, 'utf8'));
      } catch {
        // 读不到就当没有 —— 绝不因为手记坏了挡住记忆
      }

      const lookup = s.pendingRecallTurn === s.turn && !s.review ? s.thoughtQuery : '';
      const revisitHint = s.review?.idle && !s.review.anchor && due(lastVisit) && archive.diary.length
        ? '\n有任务先处理任务。空闲时可以用 feiyu_revisit 翻一小段过去，也可以直接休息，不必为回望专门回复。' : '';
      const rendered = renderMemoryBlock({
        persona: archive.persona,
        relationship: { ...archive.relationship, since: archive.manifest.created_at },
        lexicon: archive.lexicon,
        recent,
        recalled: chosen,
        experiences,
        retained: thoughtFor(lookup || (chatty && recallLimit > 0 ? query : '')),
        query,
        handNotes,
        // 首轮和压缩后重放完整窗口，普通轮增量计入预算。
        pinRecent: pinnedOnce,
        // 这句是给检索工具留的指针。**只注册工具不够** ——
        // 工具一多就被淹，模型急起来想不起去查。这句在「帧」里、不进预算池，
        // 所以不会像栏目那样被裁掉。
        //
        // 2026-10-27：给 `feiyu_note` 的那半句删了 —— 工具本身也下线了。
        handNoteHint: `日记只说明当时的事，以后来的明确更正和眼前的话为准。手上的记忆里真没有，才用 ${RECALL_TOOL_NAME} 去翻。那是最后一招。${revisitHint}`,
        includePersona: config.includePersona,
        budget: config.budgetTokens,
        // 召回那栏能渲染几条。默认值跟上面捞的条数同一个数 ——
        // 不传的话 `renderRecalled` 会回落到 2 条，捞 15 条只显示 2 条，白捞。
        recalledMax: recallLimit,
        now: Date.now(),
      });
      text = rendered.text;
      const displayed = e => rendered.shownIds.has(e.id);
      const shown = new Map();
      for (const e of window) {
        if (displayed(e)) shown.set(e.id, { turn: s.turn, text: e.text });
        else if (s.lastShownTurn.has(e.id)) shown.set(e.id, s.lastShownTurn.get(e.id));
      }
      s.lastShownTurn = shown;
      s.visibleDiary = [...experiences, ...chosen.map(c => c.entry), ...recentHits].filter(displayed);
      // 重灌只用一次：这一轮灌过，下一轮就回到"不灌"。
      // 不在这里清的话，压缩一次会永远灌下去 —— 那又变回"每轮常驻"了。
      if (pinnedOnce) s.needsRecentReplay = false;
      log(
        `第 ${s.turn} 轮：最近 ${recent.length} 条在场` +
          (pinnedOnce ? '（整段重灌，免预算）' : '') +
          ` · 想起 ${chosen.length} 条` +
          ` · 注入 ${rendered.tokens} token` +
          (rendered.dropped.length > 0 ? ` · 裁掉 ${rendered.dropped.length} 段` : ''),
      );
    } catch (err) {
      warn('渲染记忆失败');
      text = '';
    }

    s.renderCache = { turn: s.turn, text };
    return text;
  }

  const SECTION_NAME = 'feiyu:memory';
  /**
   * 动态记忆走 DSH 0.2.2 的运行时快照，追加在历史尾部。
   * leading-only 模型改写 system 会连带作废后面的历史缓存，单调 order 无法避免。
   */
  const SECTION_ORDER = 20000;

  /** 按会话注册 scoped 段。scoped 同名会遮蔽全局。 */
  const promptFibers = new Map();

  function installPrompt(agent) {
    if (agent === undefined || promptFibers.has(agent)) return promptFibers.get(agent);
    let fiber;
    try {
      fiber = agent.ctx.inject(['systemPrompt'], (scope) => {
        scope.systemPrompt.context({
          name: SECTION_NAME,
          order: SECTION_ORDER,
          // 每次 assemble 重新求值；内部按轮缓存
          text: () => renderFor(agent.id),
          // 记忆文本里可能出现 {{ }}，绝不能当模板解析
          interpolate: false,
        });
      });
    } catch (err) {
          warn('注册会话段失败');
      return undefined;
    }
    promptFibers.set(agent, fiber);
    log('已为会话注册记忆段');
    // 官方 practices：agent.ctx 上的注册有两个 owner，插件自己也要留一份 disposer
    ctx.effect(() => () => {
      const f = promptFibers.get(agent);
      if (f === undefined) return;
      promptFibers.delete(agent);
      void f.dispose?.();
    }, `feiyu: dispose prompt for ${String(agent.id)}`);
    return fiber;
  }

  for (const agent of ctx.agents.list()) installPrompt(agent);
  ctx.on('agent/created', ({ agent }) => {
    installPrompt(agent);
  });
  ctx.on('agent/disposed', ({ agent }) => {
    const f = promptFibers.get(agent);
    if (f !== undefined) {
      promptFibers.delete(agent);
      void f.dispose?.();
    }
    sessionStates.delete(agent.id);
  });

  /* ── 采集：只做本地记账，零 I/O、零模型 ── */

  function closeWake(s) {
    s.wakeTurn = null;
    if (s.review?.idle) {
      s.review = null;
      s.renderCache = { turn: -1, text: '' };
    }
  }

  // DSH 在组装提示词之前领取本轮输入。只看开场这一批，不从事后写入的消息猜唤醒来源。
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    if (!config.enabled) return;
    const s = sessionStates.get(agent?.id);
    if (!s) return;
    const kind = message?.source?.kind;
    if (kind === 'user') {
      closeWake(s);
    } else if (kind && turn != null && s.wakeTurn === turn && due(lastVisit)) {
      s.wakeTurn = null;
      s.review = { name: '回望手记', idle: true, seen: new Map() };
      s.renderCache = { turn: -1, text: '' };
    }
  });

  ctx.on('session/event', (session, event) => {
    try {
      if (!config.enabled) return;
      const id = session?.id;
      if (typeof id !== 'string') return;
      const s = stateOf(id);

      if (event?.type === 'turn/start') {
        closeWake(s);
        s.essayTurn = {};
        s.hasUserInput = false;
        s.review = null;
        s.wakeTurn = event.data?.turn ?? null;
      }
      if (event?.type === 'step/start') s.wakeTurn = null;
      if (event?.type === 'turn/end') {
        closeWake(s);
        if (s.essayTurn?.private) s.suppressed = true;
        s.essayTurn = null;
        s.review = null;
      }
      if (event?.type === 'user/message') {
        // 必须过滤掉注入的消息，只要真人打的字
        if (event.data?.source?.kind !== 'user') return;
        closeWake(s);
        const text = (event.data.content ?? [])
          .filter((b) => b?.type === 'text')
          .map((b) => b.text)
          .join('\n')
          .trim();
        if (text === '') return;

        const first = !s.hasUserInput;
        if (first) {
          s.turnMessages = [];
          s.suppressed = false;
        }
        s.turn += 1;
        s.hasUserInput = true;
        s.lastUserSeq = event.seq;
        s.visibleDiary = [];
        s.renderCache = { turn: -1, text: '' }; // 新一轮，作废缓存
        const command = reviewCommand(text);
        const suppressed = s.suppressed || SUPPRESS_RE.test(text);
        s.review = first && !suppressed ? command : null;
        if (suppressed || command) {
          s.essayTurn = null;
          s.suppressed = true;
          s.lastUserText = '';
          s.turnMessages = [];
          return;
        }
        if (first) s.essayTurn ??= {};
        s.lastUserText = text;
        s.turnMessages.push({ role: 'user', text });
        if (s.turnMessages.length > 12) s.turnMessages.shift();
        return;
      }

      // ── 上下文刚被压缩 ──
      //
      // 压缩会把聊天记录揉成一段摘要，**「最近的事」那 8 条是压缩之后还剩下的
      // 那部分"我们上次在干什么"**。所以压缩完要再给它灌一次。
      //
      // start/summary 不是提交；失败的 end 也不能触发预算豁免重灌。
      if (event?.type === 'compaction/prune' ||
          (event?.type === 'compaction/end' && !event.data?.error)) {
        const compactionId = event.data?.compactionId;
        if (compactionId && compactionId === s.lastReplayCompactionId) return;
        s.lastReplayCompactionId = compactionId;
        s.needsRecentReplay = true;
        s.renderCache = { turn: -1, text: '' };
        log(`上下文被压缩了（${event.type}），下一轮重灌最近的事`);
        return;
      }

      if (event?.type === 'assistant/message' && s.hasUserInput && !s.suppressed) {
        const text = (event.data?.message?.content ?? [])
          .filter((b) => b?.type === 'text')
          .map((b) => b.text)
          .join('\n')
          .trim();
        if (text !== '') {
          s.turnMessages.push({ role: 'assistant', text });
          // 长回复也要留下它回答的那句真人消息。
          if (s.turnMessages.length > 12) {
            const lastUser = s.turnMessages.findLastIndex(m => m.role === 'user');
            s.turnMessages.splice(lastUser === 0 ? 1 : 0, 1);
          }
        }
      }
    } catch (err) {
      warn('采集会话事件失败');
    }
  });

  /* ── 闸门 + 带外队列 ── */

  /** @type {Array<{sessionId: string, cancelled: boolean, turn: number, said: string, recent: Array<{role: string, text: string}>, currentStart: number}>} */
  const queue = [];
  let activeJob;
  let draining = false;

  /**
   * 当前这轮后台工作的 promise。
   *
   * `snapshot()` 必须等它 —— 否则外部会看到"内存里已经记下了、磁盘上还没有"
   * 的中间态。这个竞态在测试里表现为随机的 ENOENT，在真实使用中表现为
   * "刚记完就关掉 Harness，那条日记没了"。
   */
  let drainPromise = Promise.resolve();

  /**
   * ⚠️ 这一对函数是端到端验证逼出来的第二次修正。
   *
   * 背景：固化是**带外**跑的（绝不能阻塞回合关闭）。但一次性会话
   * （headless）会在回合结束后立刻退出进程 —— 于是"模型答了、日记没了"，
   * 而且**时好时坏**：LLM 恰好够快就写上了，慢一点就丢。
   *
   * 第一版修法是"在卸载时等一会儿"，但那个等待是 unref 的定时器，
   * 等于**没人真的在等** —— 依然是在赌。正确做法是反过来：
   * 有活在跑的时候，**主动拖住事件循环**，干完再放手。
   * 再加一个硬超时兜底：绝不因为一次卡住的调用把进程永久挂死。
   */
  const JOB_TIMEOUT_MS = 60000;

  /**
   * 本地改动：判断也要超时。
   *
   * 判断和固化共用串行队列，一次判断卡住就会挡住后续所有轮次。
   */
  const JUDGE_TIMEOUT_MS = 20000;
  let keepAlive = null;

  function holdProcessOpen() {
    if (keepAlive !== null) return;
    // 一个 ref 着的空定时器，足以让 Node 不退出
    keepAlive = setInterval(() => {}, 1000);
  }

  function releaseProcessOpen() {
    if (keepAlive === null) return;
    clearInterval(keepAlive);
    keepAlive = null;
  }

  /** 真正跑队列。**只允许由 setImmediate 调起**，见 enqueue 里的说明。 */
  async function runQueue() {
    try {
      while (queue.length > 0) {
        if (abort.signal.aborted) return;
        const job = queue.shift();
        if (job.cancelled) continue;
        activeJob = job;
        try {
          const verdict = await judgeWorthKeeping(job);
          if (job.cancelled) continue;
          if (!verdict.keep) diagnostics.lastRecord = 'judge_skip';
          if (!verdict.keep || abort.signal.aborted) continue;
        } catch (err) {
          diagnostics.lastRecord = 'judge_error';
          warn('判断任务异常');
          continue;
        }
        try {
          diagnostics.lastRecord = await consolidate(job);
          log(`记录结果：${diagnostics.lastRecord}`);
        } catch (err) {
          diagnostics.lastRecord = 'consolidation_error';
          warn('固化失败');
        }
      }
    } finally {
      activeJob = undefined;
      draining = false;
      releaseProcessOpen();
    }
  }

  function enqueue(sessionId) {
    const s = stateOf(sessionId);
    if (s.lastJudgedSeq === s.lastUserSeq) return;
    s.lastJudgedSeq = s.lastUserSeq;
    // 分开截取，避免本轮的长回复把真人开口前的两句话挤掉。
    const recent = s.transcript.concat(s.turnMessages);
    queue.push({
      sessionId, cancelled: false, turn: s.turn, said: s.lastUserText,
      recent, currentStart: s.transcript.length,
      visibleDiary: s.visibleDiary,
    });
    s.transcript = recent.slice(-12);
    if (draining) return;

    draining = true;
    holdProcessOpen();

    // ⚠️ 关键：**绝不能在这个事件回调里同步开跑**。
    //
    // `agent/turn-stopping` 是回合生命周期的一部分。在这个调用栈里同步发起
    // 一次模型请求，会**死等**——端到端验证时表现为 `llm.stream` 永不返回、
    // 而且一个字都不报。异步函数在第一个 await 之前是同步执行的，
    // 而 `for await (const c of llm.stream(...))` 的 `llm.stream(...)` 恰恰
    // 在 await 之前就被求值了 —— 请求就是这样在回合关闭的栈里发出去的。
    //
    // 推到下一轮事件循环，彻底离开那个调用栈再开始。
    drainPromise = new Promise((resolve) => {
      setImmediate(() => {
        void runQueue().then(resolve);
      });
    });
  }

  /**
   * 判断"这一轮值不值得记"。**失败默认记** —— 用户定的：
   * 漏了永远不知道，多记顶多占几行。
   */
  async function judgeWorthKeeping({ sessionId, said, recent }) {
    if (said === '') return { keep: false, why: '这一轮他没说话' };

    const llm = ctx.get('llm');
    if (llm === undefined) return { keep: true, why: '没有 llm 服务，按默认记' };

    const selection = ctx.get('agentDefaultModel')?.currentSelection?.() ?? undefined;
    const provider = selection?.provider;
    const model = config.model || selection?.model;
    if (typeof provider !== 'string' || typeof model !== 'string') {
      return { keep: true, why: '拿不到模型信息，按默认记' };
    }

    // 手记里的话当**补充**判据（不是唯一判据 —— 新用户的 手记 里没有判据，
      // 判据本体在 judge.mjs 里随插件发）
    let handNotes = [];
    try {
      const p = path.join(archiveDirectory, HANDNOTE_FILE);
      if (existsSync(p)) handNotes = selectHandNotes(readFileSync(p, 'utf8'));
    } catch {
      // 读不到就不给，不影响判断
    }

    const at = recent.findLastIndex(m => m.role === 'user');
    const built = buildJudgeInput({
      lastUserText: cleanForModel(said, true),
      preceding: recent.slice(Math.max(0, at - 2), at).map(m => ({
        role: m.role, text: cleanForModel(m.text, m.role === 'user'),
      })),
      handNotes: handNotes.map(n => cleanForModel(n)),
    });
    const opts = {
      sessionId,
      purpose: 'feiyu-notes-judge',
      provider,
      model,
      system: built.system,
      messages: [{ role: 'user', content: [{ type: 'text', text: built.user }] }],
      maxTokens: JUDGE_MAX_TOKENS,
      temperature: 0,
      // 后台任务绝不继承前台的思考档位（踩过：900 token 全烧在推理上）
      reasoningEffort: 'off',
    };
    const run = await runModel(llm, opts);
    const v = parseVerdict(run.reason ? '' : run.text);
    recordTask(run, run.reason ?? (v.parsed ? null : 'invalid_format'));
    log(`判断：${v.keep ? '记' : '不记'}`);
    return v;
  }

  ctx.on('agent/turn-stopping', ({ agent }) => {
    // ⚠️ 这个事件是 serial，会被 await。这里必须**同步、极快**地返回。
    // 任何模型调用都丢给 drain()，绝不在这里 await。
    try {
      // 本地加的观测行：确认这个事件到底有没有来。debugLog 关着时是空操作。
      log(`回合结束：ready=${ready} degraded=${degraded}`);
      if (!config.enabled || !ready) return;
      const id = agent?.id;
      if (typeof id !== 'string') return;

      const s = stateOf(id);
      closeWake(s);
      // 翻过私密原稿的回合不再经由助手回复进入后续固化。
      if (s.essayTurn?.private) s.suppressed = true;
      s.essayTurn = null;
      if (!s.hasUserInput) return;
      s.hasUserInput = false;
      s.review = null;
      if (s.suppressed) {
        log('本轮不记录，跳过');
        return;
      }

      // ── 补总结：从**这里**启动，不从启动时启动 ──
      //
      // 2026-10-28 试过在 loadPromise 里启动，失败两次：
      // 插件 apply 的时候 `ctx.get('llm')` 是 undefined，
      // 就算等两分钟也等不到 —— 实测 manifest 里停在 state:"starting"。
      //
      // 而这里（turn-stopping）llm 一定是活的：固化本来就跑在这条路上。
      // 等本轮记录队列结束后再补，新写入的条目也包含在内；只有这一个触发点。
      const generation = archiveGeneration;
      setImmediate(() => {
        void drainPromise.then(() => {
          if (generation === archiveGeneration && !abort.signal.aborted) return backfillSummaries(id);
        });
      });

      // ── 旧的「关键词闸门」拆了，换成一次极短的模型判断 ──
      //
      // 原来这里是一张正则表：命中 /不对|记住|我其实/ 就开闸。它有三个洞：
      //
      //   · **看不到没命中的话**。用户讲了一件十几年前的旧事 ——
      //     没有一个词能命中 —— 它根本不知道那句话存在。不是判错，是没判。
      //   · **假阳性**。"我其实不太饿"命中 /我其实/，记一条废话。
      //   · 判据被写死在我今天的先验里，我没想到的说法一律不记。
      //
      // 而那个位置的错误代价是**不对称的**：漏记一条永久没了、而且
      // 你连"少了什么"都不知道；多记一条只是占几行。
      //
      // 所以换人站：把这一轮那句话交给模型看一眼。仍然**丢队列** ——
      // 这个回调是 serial、会被 await，绝不能在栈里发请求。
      enqueue(id);
    } catch (err) {
      warn('判断排队失败');
    }
  });

  /* ── 固化：真正的模型调用 ── */

  /**
   * 真正干活的模型调用。
   * @param {typeof queue[number]} job
   */
  async function consolidate(job) {
    const { sessionId, turn, recent, said } = job;
    const s = stateOf(sessionId);
    const llm = ctx.get('llm');
    if (llm === undefined) {
      log('没有 llm 服务，跳过固化');
      return 'service_unavailable';
    }

    const selection =
      ctx.get('agentDefaultModel')?.currentSelection?.() ?? undefined;
    const provider = selection?.provider;
    const model = config.model || selection?.model;
    if (typeof provider !== 'string' || typeof model !== 'string') {
      log('拿不到模型信息，跳过固化');
      return 'service_unavailable';
    }

    if (recent.length === 0) {
      log('没有可总结的对话，跳过固化');
      return 'no_input';
    }

    const windowStart = Math.max(0, recent.length - 12);
    log(`固化开始：${recent.length - windowStart} 条消息`);
    const transcript = recent.slice(windowStart)
      .map((m, i) => {
        const user = m.role === 'user';
        return `${windowStart + i === job.currentStart ? '【本轮】\n' : ''}${user ? '他' : '我'}：${cleanForModel(m.text, user)}`;
      })
      .join('\n\n');


    // ── 能不能续写上一条？──
    //
    // 固化每次看"最后 12 条消息"，越往后素材越全 —— 同一段对话会被续着写
    // 成 138 / 232 / 309 字三张快照，讲的是同一件事，占掉「最近的事」三个位。
    // 同会话、轮数差在窗口内就给出上一条。跨日或超长的增量会另记为后续。
    // 默认从 4 调到 20（2026-10-27）。4 轮太窄：实测五分钟里写了三条同一件事。
    const appendWindow = Number.isFinite(config.appendWindowTurns) ? config.appendWindowTurns : 20;
    const lastEvent = [...archive.diary]
      .reverse()
      .find((e) => e.kind !== 'note' && e.session === sessionId);
    const extendTarget =
      lastEvent &&
      Number.isFinite(lastEvent.turn) &&
      turn > lastEvent.turn &&
      turn - lastEvent.turn <= appendWindow
        ? lastEvent
        : null;
    // 两种都打 —— 下次一眼看出是"没找到可续的"还是"找到了但模型不听话"
    log(
      extendTarget
        ? `续写判断：接上一条（轮数差 ${turn - extendTarget.turn}，${extendTarget.text.length} 字）`
        : `续写判断：没有可续的（最后一条事件 turn=${lastEvent?.turn ?? "—"}，本轮 turn=${turn}）`,
    );

    // 编号只对应这次请求。跨会话只取本轮实际召回过的短摘录，不另查其他对话。
    const references = extendTarget ? [extendTarget] : [];
    const local = archive.diary.filter(e => e.session === sessionId && e.kind !== 'note').slice(-5).reverse();
    for (const entry of [...job.visibleDiary, ...local]) {
      if (references.length >= 6) break;
      if (!references.some(e => e.id === entry.id) && archive.diary.some(e => e.id === entry.id && e.text === entry.text)) {
        references.push(entry);
      }
    }
    const offset = extendTarget ? 1 : 0;
    const reflectionTargets = [];
    const [prior] = sceneExperiences(archive.diary, said);
    const built = buildConsolidationInput({
      transcript,
      relationship: { nickname: cleanForModel(archive.relationship.nickname) },
      recentDiary: references.slice(offset).map((e, i) => {
        const number = i + offset + 1;
        if (e.id === prior?.id && e.session !== sessionId && job.visibleDiary.includes(e) &&
          calendarDaysBetween(e.created_at, Date.now()) > 0) {
          reflectionTargets.push(number);
          return `[${number}] 【另一次表达】${cleanForModel(prior.cue.scene)}：「${cleanForModel(prior.cue.quote)}」`;
        }
        const excerpt = e.session === sessionId ? e.summary || e.text : diaryBody(e).slice(0, 80);
        return `[${number}] ${cleanForModel(excerpt).replace(/\s+/g, ' ')}`;
      }).join('\n'),
      extend: extendTarget && { text: cleanForModel(extendTarget.text) },
    });

    const messages = [{ role: 'user', content: [{ type: 'text', text: built.user }] }];
    const opts = {
      sessionId,
      purpose: 'feiyu-notes-consolidate',
      provider,
      model,
      system: built.system,
      messages,
      maxTokens: config.maxTokens,
      temperature: 0.2,
    };
    // ── 思考档位：**显式关掉，绝不继承用户在聊天里选的档位** ──
    //
    // 这一条是端到端验证用命换来的。原来的写法是"没配就跟随当前默认模型"，
    // 而用户在桌面端把聊天档位设成了 high —— 于是后台的固化调用也在疯狂思考，
    // 900 个 maxTokens 全烧在推理上，正文一个字都没产出。
    //
    // 症状极具迷惑性：日志显示"已收 600 个 chunk / **0 字符**"，
    // 请求正常发出、chunk 正常到达、进程正常退出、没有一条报错，
    // 就是什么都不记。
    //
    // 固化是结构化抽取，不是创作。思考在这里是纯浪费，而且会挤掉答案。
    if (typeof config.reasoningEffort === 'string' && config.reasoningEffort.trim() !== '') {
      opts.reasoningEffort = config.reasoningEffort.trim();
    }

    let run = await runModel(llm, opts);
    if (run.retryWithoutEffort) {
      recordTask(run, 'unsupported_effort');
      delete opts.reasoningEffort;
      run = await runModel(llm, opts);
    }
    if (run.reason) {
      recordTask(run);
      return run.reason;
    }

    let parsed;
    try {
      parsed = parseConsolidation(run.text);
    } catch {
      recordTask(run, 'invalid_json');
      return 'invalid_json';
    }
    if (parsed.skip !== true && !parsed.relationship &&
        ![parsed.diary?.text, parsed.diary?.append].some(s => typeof s === 'string' && s.trim())) {
      recordTask(run, 'invalid_format');
      return 'invalid_format';
    }
    recordTask(run);
    if (parsed.skip === true) return 'model_skip';

    let applied;
    const saved = await persist(base => {
      // 等待模型或排队写盘期间，用户可能已经删掉这次固化的素材。
      if (job.cancelled || references.some(e => base.manifest.deleted_ids.includes(e.id))) return null;
      const verified = references.map(ref => base.diary.find(e => e.id === ref.id && e.text === ref.text) ?? null);
      if (extendTarget && !verified[0] && parsed.diary?.append) return null;
      applied = applyConsolidation(base, parsed, {
        now: Date.now(),
        session: sessionId,
        said,
        sessionDiaryCount: s.diaryCount,
        sessionTurn: turn,
        references: verified,
        reflectionTargets,
        extendId: extendTarget && verified[0] ? extendTarget.id : undefined,
      }, {
        minSalience: config.minSalience,
        thirdPartyRedaction: config.thirdPartyRedaction,
        amountThreshold: config.amountThreshold,
        maxTraitConfidence: DEFAULT_CONSOLIDATION.maxTraitConfidence,
      });
      return applied.archive;
    });
    if (saved === null) return 'discarded';
    if (!saved) return 'write_failed';
    if (applied.accepted && !applied.appended) s.diaryCount++;

    if (applied.appended) return 'appended';
    return applied.accepted ? 'saved' : 'not_accepted';
  }

  /* ── 导出 / 导入（v0.1 先只做导出，路径可预期） ── */

  const FORGET_WRITE_ERROR = '档案写入失败，未能确认删除，请重试';

  // agent 退出后会话状态会被回收，已交给后台的任务仍需单独撤销。
  function discardRecordings(sessionId) {
    const matches = id => sessionId === undefined || id === sessionId;
    if (activeJob && matches(activeJob.sessionId)) activeJob.cancelled = true;
    for (const job of queue) if (matches(job.sessionId)) job.cancelled = true;
    for (const [id, s] of sessionStates) {
      if (matches(id)) {
        s.hasUserInput = false;
        s.essayTurn = null;
        closeWake(s);
        s.review = null;
        s.lastUserText = '';
        s.turnMessages = [];
        s.transcript = [];
        s.visibleDiary = [];
      }
    }
  }

  /**
   * 忘掉某一条日记 —— 面板上那个「忘掉」按钮，以及服务上的同名方法。
   *
   * 抽成独立函数而不是写在 `ctx.provide` 的对象字面量里，是因为
   * **HTTP 路由也要用它**。路由跟服务都在 apply 作用域内，
   * 直接调本地函数比 `ctx.feiyuMemory.forget(...)` 绕一圈清楚得多，
   * 也少一次"服务到底注册上没有"的隐式依赖。
   *
   * 这一条是这个插件必须有的：在那之前，想删一条记忆得自己去编辑
   * 日记的 jsonl 文件。会做这件事的人不需要面板，需要面板的人不会做这件事。
   *
   * @returns {Promise<boolean>} 是否真的删掉了（id 不存在时说 false，让界面能说实话）
   */
  async function forgetEntry(id) {
    await loadPromise;
    if (typeof id !== 'string' || id === '') return false;
    const entry = archive.diary.find(e => e.id === id) ?? archive.essays.find(e => !e.hidden && e.id === id);
    if (!entry) return false;
    const generation = archiveGeneration;
    const saved = await persist(base => {
      if (generation !== archiveGeneration) return null;
      if (base.essays.some(e => !e.hidden && e.id === id)) {
        base.essays = base.essays.filter(e => e.id !== id);
        return base;
      }
      if (!base.diary.some(e => e.id === id)) return null;
      return withoutEntry(base, id);
    }, () => {
      if (entry.session) discardRecordings(entry.session);
      for (const s of sessionStates.values()) {
        // 待注入的是整组展开结果：被删的可能是没进最终名额的中间节点。
        s.pendingRecall = [];
        s.visibleDiary = [];
        s.lastShownTurn.delete(id);
      }
    });
    if (saved === null) return false;
    if (!saved) throw new Error(FORGET_WRITE_ERROR);
    return true;
  }

  function withoutEntry(source, id) {
    const tombstones = new Set(source.manifest.deleted_ids ?? []);
    tombstones.add(id);
    const relationship = { ...source.relationship };
    if (relationship.nickname_source?.id === id) {
      relationship.nickname = '';
      delete relationship.nickname_source;
    }
    return {
      ...source,
      manifest: { ...source.manifest, deleted_ids: [...tombstones] },
      relationship,
      diary: cleanReflections(source.diary.filter(e => e.id !== id).map(e => {
        if (e.link?.id !== id) return e;
        const { link, ...entry } = e;
        return entry;
      })),
    };
  }

  ctx.provide('feiyuMemory', {
    /**
     * 当前档案快照（只读用途）。
     *
     * 会等档案加载完 **并且等挂起的写盘落定** —— 这样外部看到的状态
     * 与磁盘上的状态一致，测试和将来的界面都不用自己轮询。
     */
    async snapshot() {
      await loadPromise;
      // 等待期间如果又启动了一轮队列，也等它完成。
      let pending;
      do {
        pending = drainPromise;
        await pending;
      } while (pending !== drainPromise);
      await writeChain;
      return {
        ready,
        degraded,
        diagnostics: structuredClone(diagnostics),
        schemaVersion: SCHEMA_VERSION,
        dir: archiveDirectory,
        diaryCount: archive.diary.length,
        persona: archive.persona,
        relationship: archive.relationship,
        lexicon: archive.lexicon,
        diary: archive.diary,
      };
    },
    /** 导出成可携带的 .dshpack，返回文件路径 */
    async exportPack(destPath) {
      await loadPromise;
      await writeChain;
      const target =
        typeof destPath === 'string' && destPath.trim() !== ''
          ? destPath
          : path.join(archiveDirectory, 'exports', `肥鱼档案-${new Date().toISOString().slice(0, 10)}.dshpack`);
      const bytes = packArchive(archive);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, bytes, { mode: 0o600 });
      return target;
    },
    /** 导入 .dshpack。mode: 'merge' | 'replace' */
    async importPack(srcPath, mode = 'merge') {
      await loadPromise;
      const bytes = new Uint8Array(await readFile(srcPath));
      const { archive: incoming, warnings, ok } = unpackArchive(bytes, { now: Date.now() });
      if (!ok || warnings.length) throw new Error('档案无法完整读取，未导入');
      if (mode !== 'merge' && mode !== 'replace') throw new Error('导入方式无效');
      const saved = await persist(base => {
        // 隐藏随笔不随包走，不能因拿公开导出包还原而把它们抹掉。
        if (mode === 'replace') {
          const local = base.essays.filter(e => e.hidden);
          const ids = new Set(local.map(e => e.id));
          return { ...incoming, essays: [...local, ...incoming.essays.filter(e => !ids.has(e.id))] };
        }
        // 合并仅恢复包中实际存在的条目，不用外部墓碑删除本地日记。
        const incomingIds = new Set(incoming.diary.map(e => e.id));
        const merged = mergeArchives(base, incoming, { warnings });
        merged.manifest.deleted_ids = base.manifest.deleted_ids.filter(id => !incomingIds.has(id));
        return merged;
      }, () => {
        if (mode === 'replace') {
          archiveGeneration += 1;
          discardRecordings();
          for (const s of sessionStates.values()) {
            s.diaryCount = 0;
            s.lastShownTurn = new Map();
            s.visibleDiary = [];
            s.lastOpenTurn = -Infinity;
            s.needsRecentReplay = false;
            s.lastReplayCompactionId = undefined;
          }
        }
        for (const s of sessionStates.values()) {
          s.pendingRecall = [];
          s.pendingRecallTurn = -1;
        }
      }, mode === 'replace');
      if (!saved) throw new Error('档案写入失败，未能完成导入');
      return { warnings, diaryCount: archive.diary.length, mode };
    },
    /** 一键焚毁：清空全部记忆，不可恢复 */
    async burn() {
      await loadPromise;
      const saved = await persist(base => {
        const empty = createEmptyArchive(Date.now(), ensurePersonaStructure(readBundledDefaultPersona()));
        empty.manifest.deleted_ids = [...new Set([...base.manifest.deleted_ids, ...base.diary.map(e => e.id)])];
        return empty;
      }, () => {
        archiveGeneration += 1;
        discardRecordings();
      }, true);
      if (!saved) return false;
      for (const s of sessionStates.values()) {
        s.diaryCount = 0;
        s.pendingRecall = [];
        s.lastShownTurn = new Map();
      }
      return true;
    },
    /**
     * 忘掉某一条日记 —— 面板上那个「忘掉」按钮。
     *
     * 这一条是这个插件**必须要有的**：在那之前，想删一条记忆得自己去编辑
     * 日记的 jsonl 文件。会做这件事的人不需要面板，需要面板的人不会做这件事。
     *
     * 返回是否真的删掉了（id 不存在时返回 false，让界面能说实话）。
     */
    forget: forgetEntry,
    /** 供将来的客户端面板用 */
    listDiary(limit = 50) {
      return archive.diary.slice(-limit).reverse();
    },
  });

  /* ── 客户端面板的数据通道 ── */

  /**
   * 面板要显示日记，就得让浏览器拿到主机上的档案。
   *
   * 【为什么走 HTTP，而不是 Cordis RPC】
   * 这是端到端侦察换来的结论，别推翻它：
   *
   *  1. 已安装的客户端插件**没有"自己的 host RPC"**。那个
   *     `host.call(method, args)` 只对「动态包」开放 —— 即
   *     `dsh-tool-cordis` 现场写、用户当场批准运行的那种临时插件。
   *  2. Typert Remote（`@Remote`）那套是**构建期固定**的第一方能力。
   *     官方文档原话：「Client 不会在运行时发现 Host 中已启用的服务或
   *     Remote 定义 … 若要增加能力，必须显式导入相应的 `/remote` 值并
   *     在此组合中挂载」。第三方插件加不进去。
   *  3. 但 host 半边能注册 HTTP 路由（`ctx.webServer.register`），
   *     而客户端本来就是个普通浏览器模块，`fetch` 是它的同源请求。
   *
   * 于是：host 开三个接口，客户端的 `fetch` 直接取。零依赖、零额外模块。
   *
   * 【权限，想清楚再改】
   * 路由挂在应用自己的源上，**故意不设 CORS 头** —— 浏览器里别的网站
   * `fetch` 它拿不到响应体（默认跨源策略读不到），这条是真正有意义的防护。
   *
   * 本机其他进程当然能 curl 它。但它们本来就能直接读
   * `~/.dsh/feiyu-notes/` 里的明文 jsonl —— **威胁面没有变大**。
   * 所以不要因为"怕被读"就往这里加自创的鉴权：那是假的安全感，
   * 模型输入会先经过密钥规则过滤。
   */
  const PANEL_BASE = '/feiyu-notes';

  /** 面板接口统一响应头：不缓存、不嗅探类型 */
  function panelReply(res, status, body) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(JSON.stringify(body));
  }

  /**
   * 这个请求是不是同源来的。
   *
   * **判定顺序（从强到弱）：**
   *   1. 有 `Sec-Fetch-Site` → 必须 `same-origin`
   *   2. 有 `Origin` → 它的 host:port 必须等于 `Host`
   *   3. **两个都没有 → 放行**
   *
   * ── 第 3 条是 2026-10-26 改的，起因是一个真 bug ──
   *
   * 社区报「忘掉按钮点不动」。前端带了 `Content-Type: application/json`，
   * 所以不是那条闸；最可能是这里：**桌面端（Electron）的 renderer 发同源 fetch
   * 时未必带 `Origin` / `Sec-Fetch-Site`** —— 两个都没有就被判成跨站、403，
   * 而前端又不检查 `r.ok`，于是「点了没反应」。
   *
   * 为什么"两个都没有"可以放行：**浏览器发起的跨站 POST 一定至少带一个**
   * （`Origin` 是 Fetch 规范要求，现代浏览器再加 `Sec-Fetch-Site`）。
   * 两个都没有，说明不是页面发起的普通请求。
   *
   * 而真正的闸是 `Content-Type: application/json` —— 跨站带它会触发预检，
   * 预检失败请求就到不了这里。这条对跨站照样生效，没有放松。
   */
  function isSameOrigin(req) {
    const site = String(req.headers?.['sec-fetch-site'] ?? '').toLowerCase();
    if (site !== '') return site === 'same-origin';
    const origin = String(req.headers?.origin ?? '');
    const host = String(req.headers?.host ?? '');
    if (origin !== '') {
      if (host === '') return false;
      try {
        return new URL(origin).host === host;
      } catch {
        return false;
      }
    }
    return true;
  }

  /** 面板请求被拒时把凭据打出来 —— 否则"点了没反应"永远查不出原因 */

  /**
   * 读一个很小的 JSON 请求体。超过 8KB 直接拒 —— 我们只收 id。
   *
   * ⚠️ **必须要求 `Content-Type: application/json`。**
   *
   * 审计报告（F3，P2）：原来这里不看 Content-Type 直接 JSON.parse。
   * 于是跨站的 `text/plain` POST 能打进来 —— 按 CORS 规范，
   * `text/plain` / `application/x-www-form-urlencoded` 属于「简单请求」，
   * **浏览器不做预检就直接发出去**，服务端照常执行，只是页面读不到响应。
   *
   * 而日记 id 是 `d_YYYYMMDD_NN`，按日期枚举 01–99 就能逐条删光。
   * 用户开着 dsh web 时访问一个恶意网页，记忆就没了 —— 而且没有确认环节。
   *
   * 要求 application/json 之后：跨站请求会触发预检，而预检会失败。
   * 顺带把 Origin 也验一遍（双保险）。
   */
  async function readPanelBody(req) {
    const ct = String(req.headers?.['content-type'] ?? '').toLowerCase();
    if (!ct.startsWith('application/json')) {
      warn('面板写请求被拒：content-type 不是 json');
      throw new Error('只接受 application/json');
    }
    if (!isSameOrigin(req)) {
      warn('面板写请求被拒：来源判定为跨站');
      throw new Error('跨站请求不予处理');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 8192) throw new Error('请求体过大');
      chunks.push(chunk);
    }
    if (chunks.length === 0) return {};
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  async function panelState() {
    await writeChain;
    const entries = [...archive.diary, ...publicEssays(archive.essays)].sort((a, b) => a.created_at - b.created_at);
    const rel = archive.relationship ?? {};
    const since = archive.manifest?.created_at;
    // 短笺和回望各自可用；任一文件读坏都不能挡住日记，也不向客户端回传异常路径。
    const extra = { handNotes: [], reviews: [] };
    try {
      const raw = await readFile(path.join(archiveDirectory, HANDNOTE_FILE), 'utf8');
      const notes = parseHandNote(raw, Infinity);
      extra.handNotes = notes.map((text, i) => ({
        id: `hand-${notes.length - i}`, text: scrub(text, { thirdParty: false }).text,
      }));
    } catch (err) {
      if (err.code !== 'ENOENT') extra.handNotesError = true;
    }
    try {
      extra.reviews = await panelReviews(archiveDirectory, archive.diary);
    } catch {
      extra.reviewsError = true;
    }
    return {
      ok: true,
      ready,
      degraded,
      diagnostics,
      ...extra,
      count: entries.length,
      diary: entries
        .map((e) => ({
          id: e?.id ?? '',
          text: e?.text ?? '',
          date: e.date,
          keywords: e.keywords ?? [],
          quote: e.cue?.quote,
          link: e.link && { id: e.link.id, type: e.link.type },
          kind: e?.kind ?? 'chat',
          ...(e.versions ? { versions: e.versions } : {}),
          tags: e?.tags ?? [],
          created_at: e?.created_at ?? 0,
          salience: e?.salience ?? 0,
        }))
        .reverse(),
      traits: (rel.traits ?? [])
        .filter((t) => t && typeof t.value === 'string')
        .map((t) => ({
          value: t.value,
          evidence: typeof t.evidence === 'string' ? t.evidence : '',
          about: t.about === 'self' ? 'self' : 'user',
        })),
      // grievances 随「我还欠着他的」功能一起删了（2026-10-24）。
      facts: {
        // 跟注入层用同一把尺子（timeline.mjs）—— 面板说"认识 1 天"、
        // 注入里说"2 天前"，是同一类 bug 换了个出口
        days: calendarDaysBetween(since, Date.now()),
        nickname: typeof rel.nickname === 'string' ? rel.nickname : '',
        lexicon: (archive.lexicon?.items ?? [])
          .filter((i) => i && typeof i.term === 'string')
          .sort((a, b) => (b.salience ?? 0) - (a.salience ?? 0))
          .slice(0, 8)
          .map((i) => i.term),
      },
    };
  }

  /**
   * 注册面板路由。
   *
   * 用 `ctx.inject` 而不是 `ctx.get` —— webServer 是 web 组合才有的服务，
   * headless 里根本不存在。inject 的语义正好：服务在就注册，不在就永远不注册，
   * **不影响插件其余部分**。
   */
  ctx.inject(['webServer'], (scope) => {
    scope.effect(() => {
      const routes = [
        {
          kind: 'exact',
          path: `${PANEL_BASE}/state`,
          handler: async (req, res) => {
            if (req.method !== 'GET') return panelReply(res, 405, { ok: false, error: 'method' });
            await loadPromise;
            return panelReply(res, 200, await panelState());
          },
        },
        {
          kind: 'exact',
          path: `${PANEL_BASE}/forget`,
          handler: async (req, res) => {
            if (req.method !== 'POST') return panelReply(res, 405, { ok: false, error: 'method' });
            let body;
            try {
              body = await readPanelBody(req);
            } catch (err) {
              return panelReply(res, 400, {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            }
            try {
              const removed = await forgetEntry(body?.id);
              const count = archive.diary.length + archive.essays.filter(e => !e.hidden).length;
              return panelReply(res, 200, { ok: true, removed, count });
            } catch {
              return panelReply(res, 500, { ok: false, error: FORGET_WRITE_ERROR });
            }
          },
        },
        {
          kind: 'exact',
          path: `${PANEL_BASE}/export`,
          handler: async (req, res) => {
            if (!isSameOrigin(req)) return panelReply(res, 403, { ok: false, error: '跨站请求不予处理' });
            if (req.method !== 'GET') return panelReply(res, 405, { ok: false, error: 'method' });
            try {
              // 等到挂起的写盘落定，导出的是**磁盘上那份**档案
              await loadPromise;
              await drainPromise;
              await writeChain;
              const bytes = packArchive(archive);
              const name = `feiyu-notes-${new Date().toISOString().slice(0, 10)}.dshpack`;
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/octet-stream');
              res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
              res.setHeader('Cache-Control', 'no-store');
              res.end(Buffer.from(bytes));
            } catch (err) {
              return panelReply(res, 500, {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          },
        },
      ];
      const disposers = routes.map((r) => scope.webServer.register(r));
      log(`面板接口已注册：${PANEL_BASE}/{state,forget,export}`);
      return () => {
        for (const d of disposers.reverse()) {
          try {
            d();
          } catch {
            // 注销失败不该影响卸载
          }
        }
      };
    }, 'feiyu: 面板数据接口');
  });

  /* ── 检索工具：只读，不碰档案 ── */
  //
  // 2026-10-27：原来这里还有一个 `feiyu_note`（主动记一条）。
  // 它和「我自己想的」那一栏一起下线 —— 那栏里四条全是「我该怎么干」，
  // 一条「他是什么人」都没有。档案里那 58 条 `kind: "note"` 留着，不动。
  //
  // 为什么不复用 selectMemories 那套"选秀"逻辑（权重、冷却、走神、maxShow）：
  // 那是给**每轮自动注入**设计的，要在"没人问"的情况下替它挑。
  // 而工具是**它自己发起**的查询 —— 它知道自己在找什么，
  // 所以直接按相似度排、取前 N 条，不设 salience 门槛。
  //
  // 明确要找，就该找得到，不管那件旧事淡到什么程度。
  function recallCandidates(entries, query) {
    const hint = parseTimeHint(query);
    return entries.filter(e => e.kind !== 'note' && e.text?.trim() &&
      (!hint || (e.created_at >= hint.from && e.created_at <= hint.to)));
  }

  /**
   * 从本次候选的 summary 里挑出相关的几条。
   *
   * 输入：她的一句话 + 每条的 summary（没有 summary 的用正文前 30 字兜底）
   * 输出：id 数组。挑不出来就空数组 —— **不硬凑**。
   *
   * 这一段跑在她看不见的地方：她的上下文里永远不会出现 summary。
   * 她只会在拿到结果后看见几条正文 —— 那就是"想起来"的样子。
   *
   * 空数组表示确实没有命中，null 表示挑选失败，需要本地检索。
   */
  async function pickBySummary(query, limit, sessionId, candidates) {
    const generation = archiveGeneration;
    if (!candidates.length) return [];
    const llmP = ctx.get('llm');
    if (llmP === undefined) return null;
    const pool = selectRecallPool(candidates, index, query);

    // 索引行前面带日期 —— 模型才有办法回答「那阵子」这种问法。
    const dayLabel = (t) => {
      if (!Number.isFinite(t)) return '??/??';
      const d = new Date(t);
      return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
    };
    const lines = pool.map((e) => {
      const idx =
        typeof e.summary === 'string' && e.summary !== ''
          ? e.summary
          : e.text;
      const clean = cleanForModel(idx).replace(/\s+/g, ' ');
      return `${e.id} ${dayLabel(e.created_at)} ${e.summary ? clean : clean.slice(0, 30)}`;
    });

    const system =
      '你在帮一条鱼回忆往事。她问了一句，你从她的日记索引里挑出最相关的几条。\n\n' +
      '每行是「id 空格 日期 一句索引」。\n' +
      '**要挑的是「那件事本身」，不是「我记过这件事」的记录。**\n' +
      '像「他问过 X·我答记不清」「这次是翻出来的」「注入里没有」这种，**都不能算答案** ——\n' +
      '它们只说明那条鱼当时没想起来，不是他讲过的事。\n' +
      '**如果她问的是一段时间（「那阵子」「上个月」），优先看日期。**\n' +
      '只输出 JSON：{"ids":["d_20261028_1","d_20261028_2"]}\n' +
      '没有相关的就输出 {"ids":[]}。最多 ' + limit + ' 条。**宁可少挑，别硬凑。**';

    const selection = ctx.get('agentDefaultModel')?.currentSelection?.() ?? undefined;
    const provider = selection?.provider;
    const model = config.model || selection?.model;
    if (typeof provider !== 'string' || typeof model !== 'string') return null;

    const run = await runModel(llmP, {
      sessionId, purpose: 'feiyu-notes-recall', provider, model, system,
      // 索引在前，问题在后，保持可缓存的前缀稳定。
      messages: [
        { role: 'user', content: [{ type: 'text', text: `索引：\n${lines.join('\n')}\n\n她问：${cleanForModel(query)}` }] },
      ],
      maxTokens: 200, temperature: 0,
      ...(config.reasoningEffort?.trim() ? { reasoningEffort: config.reasoningEffort.trim() } : {}),
    });
    let reason = run.reason;
    let parsed;
    if (!reason) {
      try {
        parsed = JSON.parse(run.text.slice(run.text.indexOf('{'), run.text.lastIndexOf('}') + 1));
        if (!Array.isArray(parsed?.ids)) reason = 'invalid_format';
      } catch {
        reason = 'invalid_json';
      }
    }
    const allowed = new Set(pool.map(e => e.id));
    const ids = reason ? [] : [...new Set(parsed.ids.filter(id => allowed.has(id)))];
    if (!reason && parsed.ids.length && !ids.length) reason = 'id_mismatch';
    if (generation !== archiveGeneration) return [];
    await persist(base => {
      if (generation !== archiveGeneration) return null;
      recordTask(run, reason);
      return markPick(base, pool.length, lines.length, run.usage);
    });
    return reason ? null : ids.slice(0, limit);
  }

  ctx.inject(['tools'], (scope) => {
    registerEssay(scope, {
      authorize: id => sessionStates.get(id)?.essayTurn,
      async read() {
        await loadPromise;
        await writeChain;
        if (!ready) throw new Error('档案未就绪');
        return archive.essays;
      },
      save: persist,
      privacy: () => ({ nickname: archive.relationship.nickname, thirdParty: config.thirdPartyRedaction, amountThreshold: config.amountThreshold }),
    });
    registerReview(scope, {
      dir: archiveDirectory,
      publish: publishReviews,
      authorize: id => sessionStates.get(id)?.review,
      write: writeFileAtomic,
      getPersistence: () => ctx.get('sessionPersistence'),
      async schedule(run) {
        await loadPromise;
        if (!ready) throw new Error('档案未就绪');
        const task = writeChain.then(async () => {
          const { files, warnings } = await readArchiveDir(archiveDirectory);
          if (warnings.length || !files.size) throw new Error('档案读取不完整');
          const disk = readWritableArchive(files);
          return run(disk.diary, {
            nickname: disk.relationship.nickname,
            thirdParty: config.thirdPartyRedaction,
            amountThreshold: config.amountThreshold,
          });
        });
        writeChain = task.then(() => {}, () => {});
        return task;
      },
    });
    log('历史整理工具已注册');
    scope.effect(
      () =>
        scope.tools.register({
          name: RECALL_TOOL_NAME,
          description:
            '翻日记。**只有在完全没有印象时才用** —— 他问的那件事，你手上一点底都没有。' +
            '别用它确认细节，别用它补全，也别因为「怕答错」就去查。' +
            '查到什么直接说，不用交代「这是我翻出来的」；他真问你怎么知道的，再说实话。' +
            '翻不到就说翻不到，别编。',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              query: {
                type: 'string',
                description:
                  '要找什么。用**当时的具体词** —— 人名、地点、物件、他那句话里的词。越具体越准，别写一整句话。',
              },
              limit: {
                type: 'integer',
                description: '要几条。默认 5，最多 10。',
              },
            },
            required: ['query'],
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ok: { type: 'boolean' },
                found: { type: 'integer' },
                text: { type: 'string' },
              },
            },
            render: (_args, value) => [{ type: 'text', text: value?.text ?? '查不了。' }],
          },

          // 第二个参数 `exec` 带 `agent` —— 靠它知道是谁在翻，
          // 翻到的东西要存进那个会话的 pendingRecall（见 renderFor 那段注释）。
          async execute(args, exec) {
            const sid = typeof exec?.agent?.id === 'string' ? exec.agent.id : undefined;
            const st = sid === undefined ? undefined : stateOf(sid);
            const turn = st?.turn;
            await loadPromise;
            if (!ready) throw new Error('档案现在读不了（可能是坏的），查不了。');

            const query = typeof args?.query === 'string' ? args.query.trim() : '';
            if (query === '') throw new Error('要找什么？query 不能是空的。');

            const limitRaw = Number(args?.limit);
            const limit = Number.isFinite(limitRaw)
              ? Math.max(1, Math.min(10, Math.floor(limitRaw)))
              : 5;


            // ── 挑：交给模型读 summary，不按键面 ──
            //
            // 为什么不是 BM25：她那次摔跤就是"他换个说法我就搜不到"。
            // 字面匹配救不了同义改写；而 summary 是写给"意思"的，模型能读意思。
            //
            // 为什么 summary 不进她的上下文：她只看到挑出来的正文。
            // 检索那一步她看不见 —— 这就是"潜意识"。
            //
            // 代价：每次调工具多一次模型请求。只有她判断"这是往事"时才会发生，
            // 平时是零。
            const candidates = recallCandidates(archive.diary, query).sort((a, b) => a.created_at - b.created_at);
            const generation = archiveGeneration;
            const picked = await pickBySummary(query, Math.min(limit, 3), sid, candidates);
            if (generation !== archiveGeneration || turn !== st?.turn) return { ok: true, found: 0, text: '' };
            // 模型等待期间可能删除或续写过；只认看过且正文仍相同的候选。
            const source = new Map(candidates.map(e => [e.id, e]));
            const byId = new Map(archive.diary.filter(e => e.kind !== 'note' && source.get(e.id)?.text === e.text)
              .map(e => [e.id, e]));

            let ranked;
            if (picked !== null) {
              ranked = picked
                .map((id) => ({ entry: byId.get(id), sim: 0 }))
                .filter((x) => x.entry && typeof x.entry.text === 'string');
            } else {
              // 没有 llm 服务时退回字面 —— 不能用"挑不了"当没找到
              const scores = searchScores(index, query, { limit, allowedIds: new Set(byId.keys()) });
              ranked = [...scores.entries()]
                .map(([id, sim]) => ({ entry: byId.get(id), sim }))
                .filter((x) => x.entry && typeof x.entry.text === 'string')
                .sort((a, b) => b.sim - a.sim)
                .slice(0, limit);
            }

            // ── 兜底：词检索查不到时，直接扫原文子串 ──
            //
            // 为什么需要：分词只出**双字** bigram（`tokenize('他让我')` 是
            // `['他让','让我']`，不含单字）。所以「他」「园」这种单字查询
            // 在倒排索引里永远为空 —— 但它明明是想找的东西。
            //
            // 181 条 × 两百字，扫一遍是毫秒级，而且**只在没结果时才走**，
            // 有结果就不兜，排序不受影响。
            if (picked === null && ranked.length === 0 && query.length <= 4) {
              const needle = query.toLowerCase();
              ranked = [...byId.values()]
                .filter((e) => typeof e.text === 'string' && e.text.toLowerCase().includes(needle))
                .slice(-limit)
                .reverse()
                .map((entry) => ({ entry, sim: 0 }));
              if (ranked.length > 0) log(`检索：词索引空，子串兜底命中 ${ranked.length} 条`);
            }

            const thought = st && !st.review && thoughtFor(query);
            if (ranked.length === 0 && !thought) {
              log('检索：没找到');
              return {
                ok: true,
                found: 0,
                text: `想不起来了。换个说法再试试，或者直接问他。`,
              };
            }

            // ── 收到哪去：**不直接给她**，存进本轮「翻到的」，由注入送去 ──
            //
            // 2026-11-03 改。原来这里 `return` 正文，于是她读到的是"工具查回来的资料"，
            // 嘴里就挂着一句"这是我翻出来的"。用户的原话：
            //   **一问就是 recall 查的，不是自己的。**
            //
            // 现在：正文存进 `pendingRecall`，返回值只剩一句"（翻了翻）"。
            // 正文由下一次 `renderFor` 混进记忆块 —— 她读到的是"记忆里多了几条"。
            //
            // 她真的翻了，动作还在对话历史里。区别只在**翻完之后怎么读**：
            // 人翻完笔记合上，说话时不会说"根据笔记第 3 页"。
            const MAX_CHARS = 2000;
            const pickedEntries = [];
            let used = 0;
            for (const { entry, sim, why } of recallWithLinks([...byId.values()], ranked, query, limit)) {
              // 跟注入走同一个隐私闸 —— 历史条目里可能还有没洗过的东西
              const clean = scrub(entry.text, { thirdParty: false }).text;
              if (used + clean.length > MAX_CHARS && pickedEntries.length > 0) break;
              pickedEntries.push({ entry: { ...entry, text: clean }, score: sim, sim, why });
              used += clean.length;
            }

            if (!st) {
              // 拿不到会话（极端情况）→ 退回旧行为，别让她什么都拿不到
              log('检索：拿不到会话 id，直接返回正文');
              const now0 = Date.now();
              const lines = pickedEntries.map(({ entry, why }) => {
                // 跟注入那一栏用同一个时间尺子（dayLabel），别一个模糊一个精确
                const when = dayLabel(entry.created_at, now0);
                return `- ${when ? `${when}：` : ''}${why ? `【${why}】` : ''}${entry.text}`;
              });
              return { ok: true, found: lines.length, text: lines.join('\n') || '想不起来了。' };
            }

            st.pendingRecall = pickedEntries;
            st.thoughtQuery = thought ? query : '';
            st.pendingRecallTurn = turn;
            // 作废按轮缓存：下一次 assemble 会重算，把这批混进记忆块
            st.renderCache = { turn: -1, text: '' };

            log(`检索：翻到 ${pickedEntries.length} 条，等注入送`);
            return {
              ok: true,
              found: pickedEntries.length + (thought ? 1 : 0),
              // 2026-11-03：**什么都不留。**
              //
              // 原来是「（翻了翻）」，用户看了说不要 —— 那还是个痕迹：
              // 她读到"我刚翻了一下"，下一句就容易带出"我查到的"。
              //
              // 现在正文全走注入，返回值只是一个空串。工具调用本身还在历史里
              // （该留的证据留着了），但**不会再往她嘴里塞一句"我去翻了"。**
              //
              // 翻空了还是要说一句 —— 那是另一回事：别让她以为"翻过了等于找到了"。
              text: '',
            };
          },

          presentCall: (args) => ({
            card: 'generic',
            title: '翻档案',
            kind: 'other',
            rawInput: args,
          }),
        }),
      'feiyu: recall tool',
    );
    log(`已注册工具 ${RECALL_TOOL_NAME}`);
  });

  log('已加载');
}

/* ───────────────────────── 出厂人格 ───────────────────────── */

/**
 * 出厂人格正文。
 *
 * **它住在 `persona.default.md` 里，不在这段代码里。**
 *
 * 原来这里是 495 字硬编码字符串，而仓库根目录还躺着另一份同名 `.md`（584 字）。
 * 两份已经漂了 —— 毒舌那行一个写 `4/10`、一个写 `（0~10）：4`。
 * 更要紧的是：那份 `.md` 不在 `package.json` 的 `files` 里，**装了插件根本找不到它**，
 * 而 README 和 SPEC 都在说"参考稿见 persona.default.md" —— 指着一份幽灵。
 *
 * 合并成一份：读同目录的 markdown。
 *
 * 于是"改出厂人格"从一个 JS 字符串变成一次文本编辑 —— 别人 fork 想换人设也不用读代码。
 * 相对路径不依赖安装位置：`import.meta.url` 指向模块自己，
 * 不管是直接跑仓库还是被 pnpm 塞进 `node_modules/feiyu-notes/`，旁边的文件都在。
 */
const DEFAULT_PERSONA = readFileSync(
  new URL('../core/persona.default.md', import.meta.url),
  'utf8',
).trim();

function readBundledDefaultPersona() {
  return ensurePersonaStructure(DEFAULT_PERSONA);
}

export { DEFAULT_PERSONA, DEFAULT_RECALL_OPTIONS };
