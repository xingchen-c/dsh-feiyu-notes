/**
 * 记忆召回 —— 完全本地、零模型 token。
 *
 * 为什么不用 SQLite / 向量库：
 *  - 向量库要下载模型 + 占几百 MB，还得开 GPU 之外的线程池，与"轻到不像插件"背道而驰
 *  - SQLite 要么引原生依赖（插件装不上），要么赌运行时有 `node:sqlite`
 *  - 倒排索引对我们这个量级（十年日记 ≈ 几千条）是**毫秒级**的，
 *    而且索引是纯派生的 —— 每次加载重建，不需要存盘，文件坏了也不影响档案本体
 *
 * 打分 = a·文本相似度 + b·salience + c·新鲜度 − d·最近刚提过的惩罚
 *
 * 分流刻意保留随机性：人本来就是"联想到什么说什么"，
 * 每次都精准翻出最相关的那条，是数据库，不是鱼。
 */

import { tokenize } from './keywords.mjs';
import { validSource } from './archive.mjs';

/** IDF 平滑，避免 df=0 时除零 */
const IDF_SMOOTH = 1;

/**
 * 建倒排索引。纯派生数据，随用随建。
 *
 * 正文保留事件细节，摘要补充别名。两者一起索引，避免只能用当时的原话搜索。
 *
 * @param {Array<{id: string, text?: string, summary?: string}>} entries
 * @returns {{postings: Map<string, Map<string, number>>, df: Map<string, number>, lengths: Map<string, number>, N: number}}
 */
export function buildIndex(entries) {
  const postings = new Map();
  const df = new Map();
  const lengths = new Map();
  const list = Array.isArray(entries) ? entries : [];

  for (const entry of list) {
    const tokens = tokenize(`${entry.text ?? ''}\n${entry.summary ?? ''}`);
    if (tokens.length === 0) continue;

    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);

    for (const [t, n] of tf) {
      let bucket = postings.get(t);
      if (bucket === undefined) {
        bucket = new Map();
        postings.set(t, bucket);
      }
      bucket.set(entry.id, n);
      df.set(t, (df.get(t) ?? 0) + 1);
    }
    lengths.set(entry.id, tokens.length);
  }

  return { postings, df, lengths, N: lengths.size };
}

/**
 * BM25-lite 检索，分数映射到 0~1（便于设阈值）。
 *
 * 归一化方式经过一次返工：最初用"命中证据 / 查询全部 token 的 idf 之和"，
 * 结果**永远匹配不上** —— 中文 bigram 会产生大量噪声 token（"序算""法还"），
 * 它们把分母顶得很大，一条明显相关的日记只能拿到 0.10 分。
 *
 * 现在改用**饱和函数**：只看命中了多少有区分度的证据，与查询长度解耦。
 *
 *     sim = 1 − exp(−Σgain / saturation)
 *
 * 好处：分数含义稳定 —— 命中 1 个实词约 0.4，命中 2 个约 0.67，完全无关是 0。
 * 阈值因此可以说人话，也不会因为用户多打几个字就掉到阈值以下。
 *
 * @param {ReturnType<typeof buildIndex>} index
 * @param {string} query
 * @param {{limit?: number, saturation?: number, allowedIds?: Set<string>}} [options]
 * @returns {Map<string, number>} id → 相似度 0~1（未命中的条目不会出现在 map 里）
 */

/**
 * 虚词 / 语气词 / 高频代词的单字表。
 *
 * **只用来判断"这句话是不是压根没内容"，不用来做分词。**
 * 一个字都不在这张表里，这句话就算有实词。
 *
 * 「好」「哈」也在里面 —— 它们单看是实词，但夹在「你好」「哈哈」这种两字里
 * 就是纯寒暄。宁可漏判（多翻一次记忆），也别把「你上次说的那个公园」挡掉：
 * **这张表只影响"整句全是这些字"的情况**。
 */
const FILLER_CHARS = new Set(
  '的了吗呢啊吧呀哦嗯么嘛唉诶哟哇啦咯喽呗呐嗨好哈呵嘿嘻是了在有我你他她它您这那哪个就都也还又很太不要能会可说对于把被给让跟和与或但而所以如果因然后先再才刚正啥什怎样多少点些一儿'.split(
    '',
  ),
);

/**
 * 这句话有没有内容？没内容就别去翻记忆。
 *
 * ── 为什么要有这道门 ──
 *
 * 「嗯」「好」「在吗」「然后呢」这种话，字面上什么实词都没有 ——
 * 拿它去检索，最好的情况是**空手而归白跑一趟**，最坏的情况是
 * 命中一堆"他今天说了嗯"之类的噪声，然后被当成"突然想起来"塞进注入。
 *
 * 所以：**没内容的话，这一轮不翻记忆。**
 *
 * 注意这道门**只管自动召回**（`renderFor` 里那一栏）——
 * 不管 `feiyu_recall` 工具。工具是它自己发起去查的，那是它要的，不该拦。
 *
 * 判据很土但够用：去掉标点空白后，**至少有一个字不在这张虚词表里**。
 * 不做模型判断 —— 这一层要是花一次模型调用，就为了判断"嗯"要不要查，
 * 那比它省下来的还贵。
 *
 * @param {unknown} query 用户这一轮说的话
 * @returns {boolean} true = 有内容，可以翻记忆
 */
export function queryHasSubstance(query) {
  // 只认字符串。`String({})` 会变成 "[object Object]"，那里面当然"有实词"——
  // 这种输入本来就该当成没内容，不是当成有话要说。
  if (typeof query !== 'string') return false;
  const s = query.replace(/[\s\p{P}\p{S}]/gu, '');
  if (s.length < 2) return false;
  for (const ch of s) if (!FILLER_CHARS.has(ch)) return true;
  return false;
}

/**
 * 「这一轮像不像在干活」的本地信号。
 *
 * 每一条都是**具体形状**，不是"技术话题"这种模糊判断 —— 宁可判成干活
 * （干活时不打扰），也别在人家正查报错的时候突然插一句旧事。
 */
const WORK_SIGNALS = [
  /```/, // 代码块
  /`[^`\n]{2,}`/, // 行内代码
  /\b[\w.-]+\.(?:mjs|js|ts|tsx|jsx|json|yml|yaml|md|py|sh|ps1|cmd|exe|toml)\b/i, // 文件名
  /[A-Za-z]:[\\/]/, // Windows 绝对路径
  /(?:^|\s)\/(?:home|usr|tmp|var|opt|etc)\//, // POSIX 绝对路径
  /\b(?:npm|pnpm|npx|node|git|dsh|yarn|bun)\s+\S+/, // 命令行
  /\b(?:err|error|exception|stack|traceback|segfault|epipe|eacces)\b/i, // 报错
  /报错|错误|异常|崩溃|编译|打包|装不上|跑不起来|不生效|报了个|栈溢出/,
  /\bv?\d+\.\d+\.\d+\b/, // 版本号
  /\b[A-Za-z_$][\w$]*\(\)/, // 函数调用
];

/**
 * 这一轮像不像在工作。**给"要不要自动翻记忆"用，不是给内容分类用。**
 *
 * 判据是**形状**：有代码块、有路径、有命令、有报错、有版本号、有函数调用 ——
 * 命中任何一条就算干活。
 *
 * 故意偏保守（宁可判成干活）：工作时不打扰只是少一条旧事，
 * 而在他正查报错时插一句"前两天你说过……"是实打实的讨厌。
 *
 * 注意：**这只挡自动那一栏，不挡 `feiyu_recall` 工具** ——
 * 干活时真需要旧事，它自己会去查。
 *
 * @param {unknown} text 用户这一轮说的话
 * @returns {boolean} true = 像在干活
 */
export function looksLikeWork(text) {
  if (typeof text !== 'string' || text === '') return false;
  return WORK_SIGNALS.some((re) => re.test(text));
}

/**
 * BM25-lite 检索，分数映射到 0~1（便于设阈值）。
 *
 * @param {ReturnType<typeof buildIndex>} index
 * @param {string} query
 * @param {{limit?: number, saturation?: number, allowedIds?: Set<string>}} [options]
 * @returns {Map<string, number>} id → 相似度 0~1（未命中的条目不会出现在 map 里）
 */
export function searchScores(index, query, options = {}) {
  const limit = options.limit ?? 50;
  const saturation = Number.isFinite(options.saturation) && options.saturation > 0
    ? options.saturation
    : 2;
  const scores = new Map();
  if (index.N === 0) return scores;

  // 查询侧去重：bigram 噪声里重复 token 不该重复计分
  const qTokens = [...new Set(tokenize(query))];
  if (qTokens.length === 0) return scores;

  const idf = (t) => Math.log(1 + (index.N + IDF_SMOOTH) / ((index.df.get(t) ?? 0) + IDF_SMOOTH));

  const k1 = 1.2;
  const b = 0.75;
  const avgLen =
    [...index.lengths.values()].reduce((s, n) => s + n, 0) / Math.max(1, index.lengths.size);

  const raw = new Map();
  for (const t of qTokens) {
    const bucket = index.postings.get(t);
    if (bucket === undefined) continue;
    const w = idf(t);
    for (const [id, tf] of bucket) {
      if (options.allowedIds && !options.allowedIds.has(id)) continue;
      const len = index.lengths.get(id) ?? avgLen;
      const norm = 1 - b + (b * len) / Math.max(1, avgLen);
      const gain = (w * (tf * (k1 + 1))) / (tf + k1 * norm);
      raw.set(id, (raw.get(id) ?? 0) + gain);
    }
  }

  for (const [id, r] of raw) scores.set(id, Math.min(1, 1 - Math.exp(-r / saturation)));

  if (scores.size > limit) {
    const kept = [...scores.entries()].sort((a, b2) => b2[1] - a[1]).slice(0, limit);
    return new Map(kept);
  }
  return scores;
}

/**
 * 取前 N 条，但只留**跟最高分接近**的那些。
 *
 * 同时使用绝对分数下限、相对最高分的比例和条数上限，不为凑满条数引入弱匹配。
 *
 * @param {ReturnType<typeof buildIndex>} index
 * @param {string} query
 * @param {{limit?: number, ratio?: number, floor?: number, allowedIds?: Set<string>}} [options]
 * @returns {Map<string, number>} id → 相似度，已按分数降序
 */
export function topHitScores(index, query, options = {}) {
  const limit = Number.isFinite(options.limit) ? Math.max(0, Math.floor(options.limit)) : 15;
  const ratio = Number.isFinite(options.ratio) ? options.ratio : 0.85;
  const floor = Number.isFinite(options.floor) ? options.floor : 0.6;
  const out = new Map();
  if (limit === 0) return out;

  const scored = searchScores(index, query, {
    limit: Math.max(limit * 3, 30),
    allowedIds: options.allowedIds,
  });
  const ranked = [...scored.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0) return out;

  const cutoff = Math.max(floor, ranked[0][1] * ratio);
  for (const [id, sim] of ranked) {
    if (sim < cutoff) break;
    out.set(id, sim);
    if (out.size >= limit) break;
  }
  return out;
}

const HISTORY = /最早|最初|起初|一开始|最开始|原先|当时|那时|那会儿|原来怎么|以前|上次|那次/;
const OUTCOME = /结果|后来|后续|怎么样了/;

// 只认这句话点到的具体场景。不能越过中途的改口，去找两个最像的例子。
export function sceneExperiences(entries, query) {
  if (!query || HISTORY.test(query) || OUTCOME.test(query)) return [];
  const matches = entries.filter(e => e.cue && query.includes(e.cue.scene))
    .sort((a, b) => b.cue.scene.length - a.cue.scene.length || b.created_at - a.created_at);
  const [latest, previous] = matches;
  if (!latest || latest.link || entries.some(e => e.link?.id === latest.id)) return [];
  if (!previous || previous.cue.scene !== latest.cue.scene || previous.link ||
    entries.some(e => e.link?.id === previous.id) || !differentOccasions(latest, previous)) return [latest];
  return [latest, previous];
}

function differentOccasions(a, b) {
  return a.session && b.session && a.session !== b.session && a.date && b.date && a.date !== b.date && a.text !== b.text;
}

// 先检索再展开：关联不受相似度门槛影响，但不越过本次时间窗、可见范围和条数限制。
export function recallWithLinks(entries, hits, query, limit, shown = new Set(), experiences = []) {
  if ((!hits.length && !experiences.length) || limit <= 0) return [];
  const byId = new Map(entries.map(e => [e.id, e]));
  const children = new Map();
  const parents = new Map();
  for (const e of entries) {
    if (!e.link) continue;
    const parent = byId.get(e.link.id);
    if (!parent || !validSource(e.link, parent)) continue;
    if (!children.has(parent.id)) children.set(parent.id, []);
    children.get(parent.id).push(e);
    parents.set(e.id, parent);
  }

  const earliest = /最早|最初|起初|一开始|最开始|原先/.test(query);
  const historical = HISTORY.test(query);
  const broaden = !historical && !OUTCOME.test(query) && limit > 1;
  // 场景只是补充。问面试地点时，先留住直接命中的地点。
  const ranked = hits.filter(hit => byId.has(hit.entry.id));
  ranked.splice(1, 0, ...experiences.map(entry => ({ entry, sim: 0 })));
  const visited = new Set();
  const picked = [];
  for (const hit of ranked) {
    const seed = byId.get(hit.entry.id);
    if (!seed || visited.has(seed.id)) continue;
    const group = [];
    const queue = [seed];
    for (const entry of queue) {
      if (visited.has(entry.id)) continue;
      visited.add(entry.id);
      group.push(entry);
      const parent = parents.get(entry.id);
      if (parent) queue.push(parent);
      for (const child of children.get(entry.id) ?? []) queue.push(child);
    }
    // 渲染和工具按顺序裁剪，先留最不能丢的一条，再补齐起因和结果。
    group.sort((a, b) => a.created_at - b.created_at);
    const correction = group.findLast(e => parents.has(e.id) && e.link.type === 'correction');
    let first = correction ?? seed;
    if (OUTCOME.test(query)) first = group.at(-1);
    else if (historical) first = earliest ? group[0] : seed;
    for (const entry of new Set([first, seed, group.at(-1), ...group])) {
      if (shown.has(entry.id)) continue;
      let why = '';
      if (parents.has(entry.id)) why = entry.link.type === 'correction' ? '更正' : '后续';
      else if (children.has(entry.id)) why = '起初';
      if (correction && entry !== correction && entry.created_at <= correction.created_at) why = '当时的说法';
      picked.push({ entry, sim: hit.sim, score: hit.sim, why });
      if (picked.length >= limit) break;
    }
    // 普通问题先留更正，再给另一次命中的经历一个位置。不同链不等于多次确认。
    if (broaden && picked.length > 1 && picked[0].entry === first && seed.session) {
      const terms = tokenize(query).filter(t => t.length >= 2 && seed.text.includes(t));
      const other = ranked.find(({ entry: e }) => !visited.has(e.id) && !shown.has(e.id) &&
        !parents.has(e.id) && !children.has(e.id) && differentOccasions(seed, e) && terms.some(t => e.text.includes(t)));
      if (other) {
        visited.add(other.entry.id);
        picked.splice(1, 0, { ...other, score: other.sim, why: '' });
      }
    }
    if (picked.length >= limit) return picked.slice(0, limit);
  }
  return picked;
}

/**
 * 主动召回候选已由宿主筛选并按时间从旧到新排列。
 * 超限时最多留 10% 给全历史高分命中，其余取最近条目，最后恢复输入顺序。
 *
 * @param {Array<object>} entries 合格候选
 * @param {ReturnType<typeof buildIndex>} index
 * @param {string} query
 * @param {number} [limit=1200]
 * @returns {Array<object>}
 */
export function selectRecallPool(entries, index, query, limit = 1200) {
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 1200;
  if (max === 0) return [];

  const allowedIds = new Set();
  const candidates = [];
  for (const entry of entries) {
    if (!allowedIds.has(entry.id)) {
      allowedIds.add(entry.id);
      candidates.push(entry);
    }
  }
  if (candidates.length <= max) return candidates;

  const selectedIds = new Set(topHitScores(index, query, {
    limit: Math.max(1, Math.floor(max / 10)),
    allowedIds,
  }).keys());
  for (let i = candidates.length - 1; i >= 0 && selectedIds.size < max; i--) {
    selectedIds.add(candidates[i].id);
  }
  return candidates.filter((entry) => selectedIds.has(entry.id));
}

/** 新鲜度：指数衰减 */
function recencyFactor(createdAt, now, halfLifeDays) {
  if (!Number.isFinite(createdAt)) return 0.5;
  const ageDays = Math.max(0, (now - createdAt) / 86400000);
  return Math.pow(0.5, ageDays / Math.max(0.5, halfLifeDays));
}

/**
 * @typedef {object} RecallOptions
 * @property {number} [highSim]        高相似必触发（默认 0.5 ≈ 共享 2 个以上实词）
 * @property {number} [midSim]         中相似进随机池（默认 0.25 ≈ 共享 1 个实词）
 * @property {number} [minSalience]    进入随机池的最低 salience（默认 0.5）
 * @property {number} [saturation]     相似度饱和尺度（默认 2）
 * @property {number} [a]              相似度权重（默认 1）
 * @property {number} [b]              salience 权重（默认 0.45）
 * @property {number} [c]              新鲜度权重（默认 0.2）
 * @property {number} [d]              最近刚提过的惩罚（默认 0.8）
 * @property {number} [temperature]    softmax 温度（默认 0.15）
 * @property {number} [cooldownTurns]  同一条的冷却轮数（默认 20）
 * @property {number} [maxShow]        每轮最多露几条（默认 1）
 * @property {number} [wanderChance]   没有强匹配时"走神"随机想起一条的概率（默认 0.08）
 * @property {number} [halfLifeDays]   新鲜度半衰期（默认 45）
 * @property {number} [now]            当前时间戳
 * @property {() => number} [rng]      注入随机源（测试用）
 */

export const DEFAULT_RECALL_OPTIONS = Object.freeze({
  highSim: 0.5,
  midSim: 0.25,
  minSalience: 0.5,
  saturation: 2,
  a: 1,
  b: 0.45,
  c: 0.2,
  d: 0.8,
  temperature: 0.15,
  cooldownTurns: 20,
  maxShow: 1,
  wanderChance: 0.08,
  halfLifeDays: 45,
});

/**
 * @typedef {object} RecallState
 * @property {Map<string, number>} [lastShownTurn]  条目 → 上次露出的轮次
 */

/**
 * 挑出这一轮要提起的记忆。
 *
 * @param {Array<object>} entries 全部日记条目
 * @param {ReturnType<typeof buildIndex>} index
 * @param {string} query 本轮用户消息
 * @param {RecallState} state
 * @param {number} turn 当前轮次
 * @param {RecallOptions} [options]
 * @returns {{chosen: Array<{entry: object, score: number, sim: number, why: string}>, considered: number}}
 */
export function selectMemories(entries, index, query, state, turn, options = {}) {
  const opts = { ...DEFAULT_RECALL_OPTIONS, ...options };
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
  const lastShownTurn = state?.lastShownTurn ?? new Map();

  const sims = searchScores(index, query, { saturation: opts.saturation });
  /** @type {Array<{entry: object, score: number, sim: number, why: string}>} */
  const scored = [];

  for (const entry of entries) {
    const sim = sims.get(entry.id) ?? 0;
    const salience = Number.isFinite(entry.salience) ? entry.salience : 0.5;

    // 冷却：刚提过就别再提
    const last = lastShownTurn.get(entry.id);
    if (Number.isFinite(last) && turn - last < opts.cooldownTurns) continue;

    const fresh = recencyFactor(entry.created_at, now, opts.halfLifeDays);
    const score =
      opts.a * sim + opts.b * salience + opts.c * fresh - (Number.isFinite(last) ? opts.d : 0);

    if (sim < opts.midSim && salience < opts.minSalience) continue;
    scored.push({ entry, score, sim, why: '' });
  }

  // 未解决的失败记忆：稍微加权，因为它们最该被主动提起
  const addWhy = (c, reason) => {
    c.why = c.why ? `${c.why} + ${reason}` : reason;
  };
  for (const c of scored) {
    if (c.entry.kind === 'failure' && c.entry.resolved !== true) {
      c.score += 0.15;
      addWhy(c, '未解决');
    }
  }

  scored.sort((x, y) => y.score - x.score);

  const strong = scored.filter((c) => c.sim >= opts.highSim);
  const chosen = [];

  // 1) 强匹配：必触发
  for (const c of strong.slice(0, opts.maxShow)) {
    addWhy(c, '强匹配');
    chosen.push(c);
  }

  // 2) 还不够，且允许走神：从中等候选里按 softmax 随机抽
  if (chosen.length < opts.maxShow) {
    const pool = scored.filter(
      (c) => !chosen.includes(c) && c.sim >= opts.midSim && (c.entry.salience ?? 0) >= opts.minSalience,
    );
    if (pool.length > 0) {
      const picked = softmaxPick(pool, opts.temperature, rng);
      if (picked !== undefined) {
        addWhy(picked, '想起来一点');
        chosen.push(picked);
      }
    }
  }

  // 3) 走神：完全没匹配上时，小概率随机想起一条旧事。这条纯粹为了像人。
  if (chosen.length === 0 && rng() < opts.wanderChance) {
    const pool = scored.filter((c) => (c.entry.salience ?? 0) >= opts.minSalience);
    if (pool.length > 0) {
      const picked = pool[Math.floor(rng() * pool.length)];
      addWhy(picked, '走神想起来的');
      chosen.push(picked);
    }
  }

  // 记下露出时间，供冷却使用
  for (const c of chosen) lastShownTurn.set(c.entry.id, turn);

  return { chosen, considered: scored.length };
}

/**
 * 按 softmax 概率抽一个。温度越低越接近"取最高分"。
 * @template T
 * @param {T[]} items 必须已按 score 降序，且每项有 .score
 * @param {number} temperature
 * @param {() => number} rng
 * @returns {T | undefined}
 */
export function softmaxPick(items, temperature, rng) {
  if (items.length === 0) return undefined;
  if (items.length === 1) return items[0];
  const t = Math.max(1e-6, temperature);
  const max = items[0].score;
  const exps = items.map((it) => Math.exp((it.score - max) / t));
  const sum = exps.reduce((s, e) => s + e, 0);
  if (!(sum > 0)) return items[0];
  let r = rng() * sum;
  for (let i = 0; i < items.length; i++) {
    r -= exps[i];
    if (r <= 0) return items[i];
  }
  return items[items.length - 1];
}

/**
 * 从一句话里认出「他问的是哪段时间」。
 *
 * ── 为什么要它 ──
 *
 * 人问往事，一半靠内容、一半靠时间：
 *
 *      「赛博朋克那事」   内容好找
 *      「上个月那个」     一个专有名词都没有 —— 拿去做内容检索，一个字都撞不上
 *
 * 以前索引里没有时间，日期只活在条目的 created_at 上，检索根本用不着它。
 * 现在索引行前面带日期，这一层才终于有意义。
 *
 * ── 故意做得很土 ──
 *
 * 只认几种说法，认不出就返回 null，**绝不猜**。
 * 猜错的代价比认不出大：认不出只是回到老路（按内容找），
 * 猜错会把真正要的那条挡在时间窗外 —— 而且无声。
 *
 * @param {unknown} query
 * @param {number} [now]
 * @returns {{label: string, from: number, to: number} | null}
 */
export function parseTimeHint(query, now = Date.now()) {
  if (typeof query !== 'string' || query === '') return null;

  const DAY = 86400000;
  const startOfDay = (t) => {
    const d = new Date(t);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };
  const today = startOfDay(now);
  const dayRange = (fromDay, toDay) => ({ from: fromDay, to: toDay + DAY - 1 });

  // 「大前天 / 前天 / 昨天 / 今天」—— 单个自然日
  const single = [
    ['大前天', 3, '大前天'],
    ['前天', 2, '前天'],
    ['昨天', 1, '昨天'],
    ['昨儿', 1, '昨天'],
    ['今天', 0, '今天'],
    ['今儿', 0, '今天'],
  ];
  for (const [word, back, label] of single) {
    if (query.includes(word)) {
      const d = today - back * DAY;
      return { label, ...dayRange(d, d) };
    }
  }

  // 最近几天
  for (const word of ['前两天', '前几天', '这几天', '这两天']) {
    if (query.includes(word)) return { label: '最近三天', ...dayRange(today - 2 * DAY, today) };
  }
  if (query.includes('最近')) return { label: '最近一周', ...dayRange(today - 6 * DAY, today) };

  // 自然周（周一为一周之始）
  const weekday = (new Date(today).getDay() + 6) % 7; // 周一 = 0
  if (query.includes('上周') || query.includes('上星期')) {
    const thisMonday = today - weekday * DAY;
    return { label: '上周', ...dayRange(thisMonday - 7 * DAY, thisMonday - DAY) };
  }
  if (query.includes('这周') || query.includes('本星期') || query.includes('本周')) {
    const thisMonday = today - weekday * DAY;
    return { label: '这周', ...dayRange(thisMonday, today) };
  }

  // 自然月
  const d0 = new Date(today);
  if (query.includes('上个月') || query.includes('上月')) {
    const from = new Date(d0.getFullYear(), d0.getMonth() - 1, 1).getTime();
    const to = new Date(d0.getFullYear(), d0.getMonth(), 1).getTime() - 1;
    return { label: '上个月', from, to };
  }
  if (query.includes('这个月') || query.includes('本月')) {
    const from = new Date(d0.getFullYear(), d0.getMonth(), 1).getTime();
    return { label: '这个月', ...dayRange(from, today) };
  }
  if (query.includes('去年')) {
    const from = new Date(d0.getFullYear() - 1, 0, 1).getTime();
    const to = new Date(d0.getFullYear(), 0, 1).getTime() - 1;
    return { label: '去年', from, to };
  }

  // 「X 月」—— 今年的那个月；如果还没到，就当去年
  const m = query.match(/(\d{1,2})\s*月/);
  if (m !== null) {
    const month = Number(m[1]);
    if (month >= 1 && month <= 12) {
      let year = d0.getFullYear();
      if (month > d0.getMonth() + 1) year -= 1;
      const from = new Date(year, month - 1, 1).getTime();
      const to = new Date(year, month, 1).getTime() - 1;
      return { label: `${month} 月`, from, to };
    }
  }

  return null;
}
