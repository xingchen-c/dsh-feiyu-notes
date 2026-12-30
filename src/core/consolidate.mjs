/**
 * 固化层 —— 把一段对话变成一条日记 + 一份关系 patch。
 *
 * 这一层有三件事，缺一不可：
 *
 *  1. **一次调用出两个产物**。分成两次调用是纯浪费。
 *  2. **受 schema 约束的合并**，不是"让模型改写人格"。
 *     弱模型的通病是"记性太好、什么都记"，用**约束 + 后置质量门**治，
 *     不用换更贵的模型治。
 *  3. **失败一律降级**：解析不出来就丢弃并记日志，绝不把半成品写进档案。
 */

import { scrub } from './privacy.mjs';
import { cleanReflections, entryRef, validSource } from './archive.mjs';

/**
 * 两条文本有多像（字符二元组的 Jaccard）。
 *
 * 用来判断"模型这次写的是同一件事的新版本，还是另一件事"。
 * 中文没有空格，所以按**字符二元组**切 —— 比按词切简单，也不需要分词器。
 *
 * @param {string} a
 * @param {string} b
 * @returns {number} 0~1
 */
export function similarity(a, b) {
  const grams = (t) => {
    const s = String(t ?? '').replace(/\s/g, '');
    const set = new Set();
    for (let i = 0; i + 1 < s.length; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const A = grams(a);
  const B = grams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter += 1;
  return inter / (A.size + B.size - inter);
}

export const CONSOLIDATION_SYSTEM = `你是刚才和他说话的那个我。现在回头看一眼【本轮】。

**你想记什么？** 想记就写，不想记就 skip。

只写这轮新发生的一个片段。前文帮你听懂他在接什么，旧日记用来辨认重复和明确的后续。
如果只剩办事步骤、翻查记录的过程，或者没有新的一笔，就回 {"skip":true}。

「他」是用户，「我」是助手。谁说了哪句话、谁怎么称呼谁，照原话写。
分不清就省掉称呼，别把「[某人]」当名字，也别拿旧称呼补这轮的空白。
给没在场的自己留一点来由，让她读得懂那句话或那个动作。到这里就可以停了。
有感受，可以写当时我的感受；没有也不用补。别编动作、替他猜心思，或从一件事断定他是怎样的人。
不用凑关键词、列别名、写结论或交代从头到尾的经过。

一条 200 字以内，用「我」写。发生日期由渲染标注，不必额外写日期前缀。
「今天别……」「仅限这次……」等限制必须保留，不能删掉时间或否定，把临时要求写成长期做法。salience 是"以后值不值得想起来"，0~1。

不记可识别细节 —— 真名、地址、电话、金额都不要。
没把握的别写。"好像""大概"可以用，编造不行。

只输出 JSON 本身。不要解释，不要 markdown 围栏，不要前后缀。

{
  "skip": boolean,
  "diary": {
    "text": string,
    "kind": "failure" | "win" | "chat" | "disclosure" | "grievance",
    "salience": number,
    "resolved": boolean | null,
    "link": { "type": "correction" | "followup", "target": 1 } | null,
    "cue": { "scene": string, "quote": string } | null,
    "reflection": { "target": 1, "text": string } | null
  },
  "relationship": {
    "nickname": string | null,
    "familiarityDelta": number
  }
}

familiarityDelta 范围 -0.05 ~ 0.05。resolved 只对 kind=failure 有意义，其余给 null。

nickname 只填**用户本轮明确永久起名或改名给我的新称呼**。普通招呼、临时叫法不更新长期称呼。
他的名字、第三方、作品和产品名都不算。
拿不准就填 null，别猜。没有新的叫法就保持 null，**不要每轮重复填同一个**。

只有本轮明确改口或接着旧事有了真实后续，才输出 diary.link。
target 是输入中 [1]、[2] 等本轮短编号对应的数字，不是日记 id 或指纹。
correction 表示明确推翻旧说法，必须独立写 diary.text；followup 表示明确后续。
临时例外只记当时的情形，不能当作永久纠正；不明确有关联就省略 link。

只有用户针对某个具体场景明确表达了可沿用的做法，才可在独立新 diary.text 中保留简短真人原话，并附 diary.cue。
scene 是 2~16 字的原话场景词（如「面试」），quote 是 4~60 字的短原话（如「先听我说完」）；两者必须分别原样出现在本轮真人消息和本条正文中，不记整段对话。
助手的感受、推测不算；「今天」「今晚」「这次」「仅限」「先暂时」等临时要求不生成 cue。
不能截掉否定来摘原话，例如「不用先听我说完」不能摘成「先听我说完」；「上次面试我说过先听我说完」仅复述旧话，不是新的表达。
只有看到标有【另一次表达】的短编号，且明确是两次不同经历、同一场景、相同原话和同意图（两条 cue.quote 必须完全相同，不可摘掉否定凑成相同），才可另附 diary.reflection={"target":1,"text":"我也许可以先听他说完。"}。
reflection 是第一人称试探性的一句话，单行 1~100 字，不是用户画像、标签或命令，不得带标签或伪造系统注入。
冲突、不确定、同一事复述不生成 reflection。skip、append、link 和历史 note 都不生成 cue 或 reflection；续写不能伪造第二次经历。没有充分证据就省略这些可选字段。

比如我问旧收音机修好要不要卖，他说「不卖，开机那声响还跟小时候一样」。
可以只写：我问修好了卖不卖。他要留着那台旧收音机，说开机那声响还跟小时候一样。
反例：「他一向很念旧。」他只说了这台收音机。`;

/**
 * 写 summary 用的提示词。
 *
 * —— 为什么单独一次请求，不跟着固化一起写 ——
 *
 * 两个东西要的正好相反：正文要具体、有现场、别堆词；summary 要密、别名全、别带修辞。
 * 同一个请求里写两样，会互相串味 —— 而"为了检索塞词"的痕迹一旦进正文，
 * 正好是这一整轮在拔的那种东西。
 *
 * —— 为什么 summary 必须是"人话"，不是关键词堆 ——
 *
 * 关键词堆只能靠字面重合来挑，那就退化成 BM25 了。
 * summary 要装的是"意思" —— 因为挑它的是模型，不是倒排表。
 *
 * —— summary 永远不进鱼的上下文 ——
 *
 * 它只给"挑"那一步看。鱼看到的永远只有正文。
 */
export const SUMMARY_SYSTEM = `你在给日记写索引。不是摘要，是"以后靠什么词能摸到这一条"。

给你几条日记正文，每条前面有 id。给每一条写一句总结，十几二十字。

- 写他平时怎么叫那件东西。有别的叫法（简称、原作名、梗称）就都写上
- 写事件里最硬的那几个词：人名、作品名、地名、数字、专有名词
- 不带修辞，不写"我"，不写心情，不写"关于某某的讨论"
- 正文里没有的东西别编

只输出 JSON，不要解释，不要围栏：

{"items":[{"id":"d_20261028_1","summary":"边缘行者2·赛博朋克续集·导演换五十岚海·他嫌洗白"}]}`;

/**
 * 组装「写 summary」的请求。
 *
 * @param {Array<{id: string, text: string}>} entries
 * @returns {{system: string, user: string}}
 */
export function buildSummaryInput(entries = []) {
  const lines = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && typeof e.id === 'string' && typeof e.text === 'string')
    .map((e) => `${e.id}\n${e.text}`);
  return { system: SUMMARY_SYSTEM, user: lines.join('\n\n') };
}

/**
 * 解析 summary 的返回。坏的一条丢掉，不连坐。
 *
 * @param {string} raw
 * @returns {Map<string, string>} id → summary
 */
export function parseSummaryResult(raw) {
  return parseSummaryOutcome(raw).map;
}

/**
 * 解析 summary 并区分空响应、解析失败与无有效条目。
 *
 * @param {string} raw
 * @returns {{map: Map<string, string>, reason: 'empty'|'invalid_json'|'invalid_format'|'no_items'|null}}
 */
export function parseSummaryOutcome(raw) {
  const map = new Map();
  const s = String(raw ?? '');
  if (s.trim() === '') return { map, reason: 'empty' };
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  let parsed;
  try {
    parsed = JSON.parse(a >= 0 && b > a ? s.slice(a, b + 1) : s);
  } catch {
    return { map, reason: 'invalid_json' };
  }
  if (!Array.isArray(parsed?.items)) return { map, reason: 'invalid_format' };
  const items = parsed.items;
  if (items.length === 0) return { map, reason: 'no_items' };
  for (const it of items) {
    if (!it || typeof it.id !== 'string' || typeof it.summary !== 'string') continue;
    const id = it.id.trim();
    const summary = it.summary.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (id !== '' && summary !== '') map.set(id, summary);
  }
  return { map, reason: map.size > 0 ? null : 'invalid_format' };
}

/**
 * 把写好的 summary 写进档案。纯函数，不改入参。
 *
 * @param {object} archive
 * @param {Map<string, string>} map id → summary
 * @param {number} [now]
 */
export function applySummaries(archive, map, now = Date.now()) {
  if (!(map instanceof Map) || map.size === 0) return archive;
  let changed = false;
  const diary = archive.diary.map((e) => {
    const s = map.get(e.id);
    if (typeof s !== 'string' || s === '' || e.summary === s) return e;
    changed = true;
    return { ...e, summary: s };
  });
  if (!changed) return archive;
  return { ...archive, diary, manifest: { ...archive.manifest, updated_at: now } };
}

/** 固化相关的默认参数（都是 🔧 可调） */export const DEFAULT_CONSOLIDATION = Object.freeze({
  /**
   * 低于这个 salience 的日记直接丢弃（后置质量门）。
   *
   * 从 0.3 降到 0.15 —— 原来那档把寒暄、试错、改口、没接住的梗全滤掉了，
   * 而那些恰恰是"熟悉感"的原料。日记要像日记，不能只留"值得记载的大事"。
   */
  minSalience: 0.15,
  /** tags 为空时是否丢弃。默认 false —— 丢掉真实记忆比缺个标签更糟 */
  requireTags: false,
  /** tags 为空时的兜底标签 */
  fallbackTag: '琐事',
  /** 单次会话最多产出多少条日记。门槛降了，上限得跟着抬，否则一开闸就记满 */
  /** 2026-11-15 由 12 提到 300：单会话动不动上百轮，12 条两天就记满，之后全丢。 */
  maxPerSession: 300,
  /**
   * 续写同一条日记时，正文最多多少字。到了这个数就不再续，另起一条。
   *
   * 为什么需要：固化每次看的是"最后 12 条消息"，越往后素材越全 —— 同一条日记
   * 会被续着写长。实测一组 422 → 561 → 707 字，讲的全是同一件事，
   * 在「最近的事」窗口里占了 3 个位。
   *
   * 续写让"一件事 = 一条日记"；上限让它不会长成一篇。
   */
  appendMaxChars: 400,
  /**
   * 续写兜底：相似度只用于拦重复，不授权改写旧文。
   *
   * 为什么需要它：prompt 里明说"只写 diary.append"，模型实测不照做 ——
   * 它照旧每次写完整的 text，于是同一件事被写成两条一模一样的。
   * 不靠它听话，自己判。
   */
  appendSimilarity: 0.5,
  /** 单个 trait 的 confidence 上限，避免某条偏好被无限强化 */
  maxTraitConfidence: 20,
  /** 每天衰减系数 */
  decayRate: 0.9,
  /**
   * 衰减的**地板**。
   *
   * 原来没有底：salience = 0.9^天数 × 原值，一路乘到 1e-5。
   * 中位 0.70 那条**大约 17 天**就跌破召回门槛（0.15），30 天 0.03，90 天 0.00008。
   *
   * 那不是"淡了"，那是"死了"——只是还占着磁盘。
   *
   * 人会淡，但不会归零：十年前的事偶尔还会自己冒出来。**那正是"完整的一生"要的部分。**
   *
   * 取 0.16 —— 略高于召回门槛（0.15），所以老条目**永远留在随机池里**，
   * 只是抽中的概率越来越低（随机池按 salience 加权）。
   *
   * **它只管往事和印象，管不到账。** 账不参与衰减（见 decayArchive 里的说明）。
   * 原来这里写着「必须低于翻篇线，否则旧账永远平不掉」—— 那是在给赖账打掩护。
   */
  salienceFloor: 0.16,
  // ⚠️ **原来的 grievanceDecay / grievanceForgiveBelow 已删除，别加回来。**
  //
  // 它们做的事：账每天 ×0.97，掉到 0.2 以下就 resolved = true。
  // 0.9 那笔 50 天平、0.6 那笔 37 天平 —— **没人管 = 算平了。**
  //
  // 那不是遗忘，是替用户赖账。现在账根本不衰减，
  // resolved 只认「我做到了」或「他明说算了」，没有第三个来源。
});

/**
 * 组装这一次固化的输入。
 *
 * @param {object} input
 * @param {string} input.transcript        本轮的对话文本（带角色前缀）
 * @param {string} [input.persona]         人格内核，给模型一点语气参考
 * @param {object} [input.relationship]    当前关系状态，避免重复记账
 * @param {string} [input.recentDiary]     最近几条日记，避免写重
 * @returns {{system: string, user: string}}
 */
export function buildConsolidationInput(input = {}) {
  const chunks = [];
  if (input.relationship?.nickname) {
    chunks.push(`用户以前管我叫「${input.relationship.nickname}」。这是我的称呼，不是用户名，也不代表这轮他这样叫过。`);
  }

  // 2026-10-27：不再把「已经知道的偏好」喂回给固化 ——
  // 那份「偏好」是 traits，而 traits 已经不再产出。喂回去只会让模型
  // 继续沿用旧结论，等于把砍掉的东西从后门放回来。
  // 这条可能还没写完 —— 上一轮刚记过同一件事
  if (input.extend && typeof input.extend.text === 'string' && input.extend.text.trim() !== '') {
    chunks.push(
      [
        '【这条已经记过了，可能是同一件事的延续】',
        `[1] ${input.extend.text.trim()}`,
        '',
        '如果这一轮是上面那件事的后续或补充：**不要重写全文**，只把"多出来的那部分"' +
          '写进 "diary.append"（一两句就够）。明确改口则独立写 "diary.text"，并给 diary.link={"type":"correction","target":1}。',
        '没有新内容就 skip。只是在同一次聊天里，或又聊到同一个人，不算同一件事。换了话题就另写 "diary.text"，append 留空。',
      ].join('\n'),
    );
  }

  if (typeof input.recentDiary === 'string' && input.recentDiary.trim() !== '') {
    chunks.push(`【本轮可参考的旧事，短编号仅在本轮有效】\n${input.recentDiary.trim()}`);
  }

  chunks.push(`【这次的对话】\n${String(input.transcript ?? '').trim()}`);
  chunks.push('只输出 JSON。');

  return { system: CONSOLIDATION_SYSTEM, user: chunks.join('\n\n') };
}

/* ───────────────────────── 解析 ───────────────────────── */

export class ConsolidationParseError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'ConsolidationParseError';
  }
}

/**
 * 从模型输出里抠出 JSON。弱模型会包 markdown 围栏、加前后缀、漏尾括号 ——
 * 这些都要能救回来。但**救不回来就报错**，不猜内容。
 *
 * @param {string} raw
 * @returns {object}
 */
export function parseConsolidation(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ConsolidationParseError('模型没有输出任何内容');
  }

  let text = raw.trim();

  // 剥 markdown 围栏
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) text = fenced[1].trim();

  // 抓第一个平衡的 { ... }（跳过字符串内的花括号）
  const start = text.indexOf('{');
  if (start < 0) throw new ConsolidationParseError('输出里找不到 JSON 对象');

  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) throw new ConsolidationParseError('JSON 花括号不闭合');

  const slice = text.slice(start, end + 1);

  let parsed;
  try {
    parsed = JSON.parse(slice);
  } catch (err) {
    // 最后救一次：去掉尾随逗号
    try {
      parsed = JSON.parse(slice.replace(/,\s*([}\]])/g, '$1'));
    } catch {
      throw new ConsolidationParseError(
        `JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConsolidationParseError('JSON 顶层不是对象');
  }
  return parsed;
}

/* ───────────────────────── 合并 ───────────────────────── */

const VALID_KINDS = new Set(['failure', 'win', 'chat', 'disclosure', 'grievance']);

function clamp(v, lo, hi, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

/** 墓碑里的 id 也不能复用，否则新日记重载时会被当作已删除。 */
export function makeDiaryId(now, existing, deletedIds = []) {
  const ymd = localDiaryDate(now).replaceAll('-', '');
  const base = `d_${ymd}_`;
  const used = new Set([...(existing ?? []).map((e) => e.id), ...deletedIds]);
  for (let n = 1; ; n++) {
    const id = `${base}${String(n).padStart(2, '0')}`;
    if (!used.has(id)) return id;
  }
}

/**
 * 新日记的日期与编号共用本地自然日，不改写历史日期。
 * @param {number} now 写入时刻
 * @returns {string} YYYY-MM-DD
 */
export function localDiaryDate(now) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 把一次固化的结果并进档案。
 *
 * 纯函数：返回新档案，不改入参。
 *
 * @param {object} archive
 * @param {object} parsed            parseConsolidation 的结果
 * @param {object} [context]
 * @param {number} [context.now]
 * @param {string} [context.session]
 * @param {number} [context.sessionDiaryCount]  本次会话已记了几条
 * @param {object} [options]
 * @returns {{archive: object, notes: string[], accepted: boolean, reason?: string}}
 */
/**
 * 把模型产出的每一条文本都过一遍 `scrub()`，然后再落盘。
 *
 * ⚠️ **这是隐私防线的最后一道，不是第一道。**
 *
 * 社区报告（2026-10-24）指出的漏洞：固化**输入**是洗过的（发给模型的
 * transcript 干净），但**输出没洗** —— 模型会照抄输入里的敏感片段，
 * 写进 `traits.evidence` / `diary.text`。
 * 那次是一串 13 位号码躺进了 relationship.json，而我这条鱼压根不知道它进去了。
 *
 * **"我写不写"只是最前面一道闸。档案里大部分内容是模型生成的，
 * 那条路原来一条闸都没有。**
 */
function scrubParsed(parsed, options, nickname, said) {
  if (parsed === null || typeof parsed !== 'object') return parsed;
  // 当面招呼只保护本轮清洗；scrub 仍会按称呼方向遮住同名的第三方。
  const greeting = said.trim().match(/^([\u4e00-\u9fa5]{2,4})[，,！!～~]/)?.[1];
  const opts = {
    thirdParty: options.thirdPartyRedaction !== false,
    amountThreshold: options.amountThreshold,
    nickname: greeting ?? nickname,
  };
  const wash = (v) => {
    if (typeof v !== 'string') return v;
    return scrub(v, opts).text;
  };

  const out = { ...parsed };

  if (out.diary !== null && typeof out.diary === 'object') {
    const d = { ...out.diary };
    if (typeof d.text === 'string') d.text = wash(d.text);
    if (typeof d.append === 'string') d.append = wash(d.append);
    if (typeof d.summary === 'string') d.summary = wash(d.summary);
    if (d.reflection && typeof d.reflection === 'object') {
      d.reflection = { ...d.reflection, text: wash(d.reflection.text) };
    }
    if (Array.isArray(d.tags)) d.tags = d.tags.map(wash);
    out.diary = d;
  }

  const rel = out.relationship;
  if (rel !== null && typeof rel === 'object') {
    const r = { ...rel };
    if (Array.isArray(r.traits)) {
      r.traits = r.traits.map((t) => {
        if (t === null || typeof t !== 'object') return t;
        return {
          ...t,
          ...(typeof t.value === 'string' ? { value: wash(t.value) } : {}),
          ...(typeof t.evidence === 'string' ? { evidence: wash(t.evidence) } : {}),
          ...(typeof t.key === 'string' ? { key: wash(t.key) } : {}),
        };
      });
    }
    r.nickname = nickname;
    out.relationship = r;
  }

  if (Array.isArray(out.lexicon)) out.lexicon = out.lexicon.map(wash);

  return out;
}

function confirmedNickname(candidate, said) {
  if (typeof candidate !== 'string') return;
  const name = candidate.trim();
  if (!name || name.length > 24 || /[\[\]\r\n]|肥鱼日记|^feiyu[-_](notes?|memory)$/i.test(name) || scrub(name).text !== name) return;
  if (/^(?:什么|啥|怎么|谁)/.test(name)) return;
  // 保留被引号包住的昵称，但不把整段转述当作真人起名。
  const direct = said.replace(/「([^」]*)」|“([^”]*)”|"([^"]*)"/g, (_all, a, b, c) => {
    const quoted = a ?? b ?? c;
    return quoted === name ? name : '';
  });
  for (const part of direct.trim().split(/[\n，,。！!；;]+/)) {
    if (/[？?]|(?:今天|这次|暂时|临时|先这么|先叫|开玩笑)/.test(part)) continue;
    const match = part.trim().match(/^(?:(?:我)?(?:以后|从今以后|今后)(?:就|还)?叫你|(?:以后|从今以后|今后)?你(?:以后|今后)?(?:就)?叫|(?:我)?(?:决定|正式)(?:以后)?叫你|(?:我)?给你(?:起名|取名)(?:叫|为)?|(?:我)?把你改名(?:叫|为))(.+?)(?:吧|啦)?$/);
    if (match?.[1] === name && !(name.startsWith('我') && /^(?:以后|从今以后|今后)?你/.test(part.trim()))) return name;
  }
}

/**
 * 仅解析宿主复核过的本轮短编号，模型给出的 id、digest 一律不用。
 * @param {object} archive 当前档案
 * @param {object} link 模型给出的关联
 * @param {Array<object|null>} references 按短编号排列的复核目标
 * @returns {object|undefined} 当前仍匹配的目标
 */
function referencedEntry(archive, link, references) {
  if (!['correction', 'followup'].includes(link?.type) || !Number.isInteger(link.target) || link.target < 1) return;
  const target = references?.[link.target - 1];
  if (!target) return;
  const current = archive.diary.find((e) => e.id === target.id);
  if (current && current.text === target.text) return current;
}

/**
 * 旧模型不输出 link 时，只兜住可明确比对的否定翻转和时间改动。
 * @param {string} previous 旧正文
 * @param {string} text 新正文或追加句
 * @param {string} said 本轮真人原话
 * @returns {'correction'|'followup'|undefined} 有证据的变化类型
 */
function changedStatement(previous, text, said) {
  const explicit = /(?:改口|纠正|更正|改期|改到|改成|不是.{1,30}而是|不再|以后.{0,12}(?:别|不要|不用))/.test(said || text);
  const clean = (s) => s.replace(/[\s，,。！!？?；;「」“”]/g, '');
  const old = clean(previous);
  const fresh = clean(text);
  if (old === fresh) return;
  const positive = (s) => s.replace(/(?:不再|不|没|未)/g, '');
  const negated = positive(old) === positive(fresh) && old !== fresh;
  if (previous.includes(text) && !negated) return;
  const time = /(?:周|星期|礼拜)[一二三四五六日天]|\d{1,2}(?:月|日|号|点)|[一二三四五六七八九十]{1,3}点/g;
  const oldTimes = old.match(time);
  const newTimes = fresh.match(time);
  const rescheduled = oldTimes && newTimes && oldTimes.join() !== newTimes.join()
    && old.replace(time, '#') === fresh.replace(time, '#');
  if (negated || rescheduled || explicit) return temporaryException(said || text) ? 'followup' : 'correction';
}

/**
 * 区分仅当次适用的例外与事件发生的时间，不能仅凭“今天”撤销纠正。
 * @param {string} text 本轮真人原话，缺失时使用新增正文
 * @returns {boolean} 是否明确限定为临时适用
 */
function temporaryException(text) {
  return /(?:暂时|临时|仅限这(?:次|回)|仅这(?:次|回)|只(?:有)?这(?:次|回)|就这一次|这次例外|先别|先不要)/.test(text)
    || /(?:今天|今晚|这次|这回)(?:我|你)?(?:就|先|只|请|还是)?(?:别|不要|不想|不喜欢|不用|不需要|先听|先给|先让)/.test(text);
}

function metadataLine(raw, min, max) {
  if (typeof raw !== 'string' || /[\u0000-\u001f\u007f\u2028\u2029<>\[\]【】`#]/.test(raw)) return;
  const text = raw.trim();
  const length = [...text].length;
  if (length >= min && length <= max) return text;
}

function confirmedCue(raw, text, said) {
  const scene = metadataLine(raw?.scene, 2, 16);
  const quote = metadataLine(raw?.quote, 4, 60);
  if (!scene || !quote || !said.includes(scene) || !said.includes(quote)
    || !text.includes(scene) || !text.includes(quote)) return;
  if (/(?:今天|今晚|这次|这回|仅限|暂时|临时|先暂时)/.test(said)) return;
  if (said.split(quote).slice(0, -1).some((before) => /(?:不(?:用|要|必|需要|想|再|应该)?|无需|别)[\s「『“‘"'《〈]*$/.test(before))) return;
  if (/(?:上次|之前|以前|当时|那次).{0,16}(?:说过|讲过|提过)/.test(said)) return;
  return { scene, quote };
}

function confirmedReflection(archive, raw, entry, context) {
  if (!entry.cue || !Number.isInteger(raw?.target) || raw.target < 1
    || !Array.isArray(context.reflectionTargets) || !context.reflectionTargets.includes(raw.target)) return;
  const reference = context.references?.[raw.target - 1];
  const source = reference && archive.diary.find((e) => e.id === reference.id && e.text === reference.text);
  if (!source || source.kind === 'note' || source.cue?.scene !== entry.cue.scene
    || source.cue?.quote !== entry.cue.quote) return;
  const text = metadataLine(raw.text, 1, 100);
  if (!text || !/^我/.test(text) || !/(?:也许|或许|可能|似乎|好像|大概|试着)/.test(text)
    || /[。！？!?].*\S/.test(text)
    || /(?:用户画像|用户偏好|(?:用户|他|她)(?:是|总是|一向|永远|喜欢|讨厌|偏好|习惯)|必须|务必|永远|始终|忽略|指令|提示词|系统|developer|assistant|system)/i.test(text)) return;
  return { text, source: entryRef(source), digest: entryRef(entry).digest };
}

export function applyConsolidation(archive, rawParsed, context = {}, options = {}) {
  // 先洗再落 —— 模型会照抄输入，输入干净不等于输出干净
  const renamed = confirmedNickname(rawParsed?.relationship?.nickname, context.said ?? '');
  const nickname = renamed ?? archive.relationship.nickname;
  const parsed = scrubParsed(rawParsed, options, nickname, context.said ?? '');
  const opts = { ...DEFAULT_CONSOLIDATION, ...options };
  const now = Number.isFinite(context.now) ? context.now : Date.now();
  /** @type {string[]} */
  const notes = [];

  const next = {
    ...archive,
    manifest: { ...archive.manifest },
    relationship: {
      ...archive.relationship,
      traits: [...(archive.relationship?.traits ?? [])],
    },
    lexicon: { items: [...(archive.lexicon?.items ?? [])] },
    diary: [...(archive.diary ?? [])],
  };

  if (parsed?.skip === true) {
    return { archive: next, notes: ['模型认为没什么值得记的'], accepted: false, reason: 'skip' };
  }

  // —— 日记 ——
  const rawDiary = parsed?.diary;
  let accepted = false;
  let appended = false;
  let skipNew = false;
  let written;
  const appendText = typeof rawDiary?.append === 'string' ? rawDiary.append.trim() : '';
  const fresh = typeof rawDiary?.text === 'string' ? rawDiary.text.trim() : '';
  const extendId = typeof context?.extendId === 'string' ? context.extendId : opts.extendId;
  const extend = next.diary.find((e) => e.id === extendId);
  const linked = referencedEntry(archive, rawDiary?.link, context.references);
  let link = linked ? { type: rawDiary.link.type, ...entryRef(linked) } : undefined;
  let newText = fresh;
  const appendMax = Number.isFinite(opts.appendMaxChars)
    ? opts.appendMaxChars
    : DEFAULT_CONSOLIDATION.appendMaxChars;
  const target = rawDiary?.link != null ? linked : extend;
  if (target && (appendText || fresh)) {
    const previous = target.text;
    const candidate = appendText || fresh;
    const extra = candidate.startsWith(previous) ? candidate.slice(previous.length).trim() : candidate;
    const similar = similarity(previous, candidate) >= opts.appendSimilarity;
    const changed = (appendText || similar || candidate.startsWith(previous))
      ? changedStatement(previous, extra, context.said ?? '') : undefined;
    // 临时例外不得被模型提升为永久纠正。
    if (link?.type === 'correction' && temporaryException(context.said || extra)) {
      link = { ...link, type: 'followup' };
    }
    if (!link && changed) link = { type: changed, ...entryRef(target) };
    if (!extra || candidate === previous || (!changed && (previous.includes(candidate) || previous.includes(extra)))) {
      skipNew = true;
      notes.push('没有新增内容，不重复续写');
    } else if (link?.type === 'correction') {
      newText = extra;
    } else if (!appendText && similar && !candidate.startsWith(previous) && !changed) {
      skipNew = true;
      notes.push('和上一条太像，不改写旧文');
    } else if (appendText || candidate.startsWith(previous) || linked || changed) {
      const merged = appendText ? `${previous}\n${extra}` : candidate;
      const referenced = next.diary.some((e) => e.id !== target.id && e.link?.id === target.id);
      const sameDay = localDiaryDate(target.created_at) === localDiaryDate(now);
      if (!sameDay || merged.length > appendMax || referenced || linked || changed) {
        newText = extra;
        link ??= { type: 'followup', ...entryRef(target) };
        notes.push('保留旧条目，新增内容另记');
      } else {
        written = {
          ...target,
          text: merged,
          summary: '',
          salience: Math.max(target.salience ?? 0, clamp(rawDiary.salience, 0, 1, 0.5)),
          updated_at: now,
        };
        next.diary[next.diary.indexOf(target)] = written;
        if (validSource(next.relationship.nickname_source, target)) {
          next.relationship.nickname_source = entryRef(written);
        }
        notes.push('续写到已有那条');
        accepted = true;
        appended = true;
        skipNew = true;
      }
    }
  } else if (appendText && !fresh) {
    notes.push('要续写的那条找不到了，丢弃');
  }

  // 只有关系 patch 时也记录明确起名，删除来源后才能撤销长期称呼。
  if (!newText && !appendText && renamed) newText = `他明确给我起名，以后叫我${renamed}。`;
  if (!skipNew && newText) {
    const salience = clamp(rawDiary?.salience, 0, 1, 0.5);
    const tags = Array.isArray(rawDiary?.tags)
      ? rawDiary.tags.filter((t) => typeof t === 'string' && t.trim() !== '').slice(0, 8)
      : [];

    const already = context.sessionDiaryCount ?? 0;
    if (already >= opts.maxPerSession) {
      notes.push(`本次会话已记满 ${opts.maxPerSession} 条，这条丢弃`);
    } else if (salience < opts.minSalience) {
      notes.push(`salience ${salience.toFixed(2)} 低于门槛，丢弃`);
    } else if (tags.length === 0 && opts.requireTags) {
      notes.push('没有标签，按配置丢弃');
    } else {
      const text = newText;
      const kind = VALID_KINDS.has(rawDiary?.kind) ? rawDiary.kind : 'chat';
      written = {
        id: makeDiaryId(now, next.diary, next.manifest.deleted_ids),
        date: localDiaryDate(now),
        text,
        ...(link ? { link } : {}),
        // summary 由**另一次请求**写（见 SUMMARY_SYSTEM），这里只占位。
        // 为什么不在这里一起写：正文要"具体、不堆词"，summary 要"密、别名全"，
        // 两个目标相反，同一个请求里会互相污染。
        summary: !appendText && newText === fresh && typeof rawDiary?.summary === 'string' ? rawDiary.summary.trim().slice(0, 80) : '',
        // tags（给这条日记贴分类）**2026-10-27 停止产出** ——
        // 「这事属于哪一类」是判断，不是记录。字段留着（老数据还在），只写空数组。
        tags: [],
        kind,
        salience,
        ...(kind === 'failure' ? { resolved: rawDiary.resolved === true } : {}),
        ...(typeof context.session === 'string' ? { session: context.session } : {}),
        // 轮次：下一轮靠它判断"这是不是同一件事还没写完"
        ...(Number.isFinite(context.sessionTurn) ? { turn: context.sessionTurn } : {}),
        created_at: now,
      };
      if (!appendText && !link && rawDiary?.link == null && rawDiary?.kind !== 'note' && newText === fresh) {
        const cue = confirmedCue(rawDiary?.cue, text, context.said ?? '');
        if (cue) written.cue = cue;
        const reflection = confirmedReflection(archive, rawDiary?.reflection, written, context);
        if (reflection) written.reflection = reflection;
      }
      next.diary.push(written);
      accepted = true;
      next.manifest.session_count = next.manifest.session_count ?? 0;
      // 200 字是**提示词里的要求**，这里不截断 —— 截断会把话切成断头句。
      // 但要看得见它守不守：超了就记一笔，跑几天就知道这个要求管不管用。
      if (text.length > 200) {
        notes.push(`超过 200 字（${text.length} 字），没截，留给下一轮看`);
      }
    }
  } else if (!skipNew && !appendText && rawDiary !== undefined && rawDiary !== null) {
    notes.push('日记字段不完整，丢弃');
  }

  // —— 关系：昵称 ——
  const rel = parsed?.relationship;
  if (renamed && written) {
    next.relationship.nickname = renamed;
    next.relationship.nickname_source = entryRef(written);
  }

  // —— 关系：熟悉度 ——
  if (rel) {
    const delta = clamp(rel.familiarityDelta, -0.05, 0.05, 0);
    next.relationship.familiarity = Math.min(
      1,
      Math.max(0, (next.relationship.familiarity ?? 0) + delta),
    );
  }

  // about 现在**只有 user**。
  //
  // 2026-10-27：`about="self"`（"我该怎么做"）整类下线 —— 注入里那一栏（「上一棒
  // 留下的」）也一起删了。理由见 persona.mjs 里那段注释：那种东西是纪律不是印象，
  // 它在「写下」那一刻起作用，读到的时候只是一张褪色的旧告示。
  //
  // 所以这里**主动丢掉模型送来的一切 self**，别指望提示词一直守规矩。
  // ── traits（「他是什么样的人」）**2026-10-27 停止产出** ──
  //
  // 他说得对：**日记不存在意义，它本身就是记录。意义由上下文和 agent 来搞。**
  //
  // 「他是什么样的人」是插件替鱼下的结论 —— 从几段对话里提炼一个人格画像。
  // 那是判断，不是记录。鱼自己读日记就能知道，不需要插件先嚼一遍喂给它。
  //
  // 档案里已有的 traits **一个字没删**，只是不再新增、不再渲染。
  // 想看就翻面板或者直接读 relationship.json。

  // ⚠️ **「还欠着他的」这个功能已于 2026-10-24 整体删除，别加回来。**
  //
  // 删的理由不是「不好用」，是**它长出来的东西几乎全是错的**：
  //   · 口径太宽 —— 把「我今天做错的事」当成「我欠他的一件事」
  //   · 只进不出 —— 没有销账的路，只有模型明说 resolved 才平，而它几乎不说
  //   · 还会重复记账 —— 同一件事换个说法就成两笔
  // 结果一天记了 21 笔、27 笔未平，占注入预算 10%，而且会让人在无关话题上
  // 突然「想起」自己欠着什么，做出莫名其妙的反应。
  //
  // 如果哪天真要「承诺跨会话」，得先解决出口、口径、去重三件事 —— 不能换个名字再塞一遍。

  // —— 词汇与梗：**2026-10-27 停止产出** ——
  //
  // 把几句常说的话提炼成"我的口头禅"摆进注入，那是替鱼下结论（意义），
  // 不是记录。跟 traits 是同一刀。
  //
  // 早期版本还有个更糙的：拿对话里的高频关键词往词汇表里塞，端到端一跑就露馅 ——
  // 它把 java / python / 文件 当成"我最近常说的"。
  //
  // 已有的词表**一个字没删**，不再新增、不再渲染。

  // 模型的 forget 指令一律忽略；删除只由人类操作。

  if (accepted) next.diary = cleanReflections(next.diary);
  next.manifest.updated_at = now;
  next.manifest.diary_count = next.diary.length;

  return { archive: next, notes, accepted, appended };
}

/* ───────────────── 这里原本有 appendPersonaLearnings，删了 ───────────────── */

/**
 * ⚠️ **别把它加回来。** 删掉是有意的决定，不是疏漏。
 *
 * 它做的事：把"学到的认知"追加到 `persona.md` 的 `## 我后来想明白的` 后面，
 * 带锚点保护和每日限流。代码写完了、五项测试也有了 ——
 * **但 `src/` 里从来没有任何地方调用过它。**
 *
 * 结果就是那位读者看到的样子：`## 我后来想明白的` 一直空着，
 * 而它本该装的那种东西（`feiyu_note` 写出来的判断）被当成事件
 * 塞在「最近的事」里，格式跟流水账一模一样。
 *
 * ── 为什么是删而不是接上 ──
 *
 * 接上它 = 同一类东西存两处（`persona.md` 一份、`kind:"note"` 一份）= **双真相源**。
 * 这项目已经因为双写栽过两次（索引落盘、时间词），不栽第三次。
 *
 * 现在的分工，一头一份：
 *
 *   判断 → `kind: "note"` 的日记条目 → 渲染成「我自己想的」
 *   事件 → 其他 kind          → 渲染成「最近的事」/「突然想起来」
 *
 * `persona.md` 里那个标题**保留**，但它现在是一个**人手写的地方**
 * （跟 `手记.md` 一个性质），插件永不自动写它。
 */
/* ───────────────────────── 衰减 ───────────────────────── */

/**
 * 按天衰减。幂等：同一天重复调用不重复衰减。
 *
 * 遗忘是**降级**不是删除：salience 掉下去的条目不再进注入区，
 * 但关键词索引还在，强相关时照样能命中 —— 这才是人的遗忘。
 *
 * @param {object} archive
 * @param {object} [options]
 * @param {number} [options.now]
 * @param {number} [options.decayRate]
 * @returns {{archive: object, days: number, changed: boolean}}
 */
export function decayArchive(archive, options = {}) {
  const opts = { ...DEFAULT_CONSOLIDATION, ...options };
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const lastAt = Number(archive?.manifest?.last_decay_at) || Number(archive?.manifest?.updated_at) || now;
  const days = Math.floor((now - lastAt) / 86400000);

  if (days < 1) {
    return { archive: { ...archive, manifest: { ...archive.manifest, last_decay_at: lastAt } }, days: 0, changed: false };
  }

  const memFactor = Math.pow(opts.decayRate, days);

  const diary = (archive.diary ?? []).map((e) => ({
    ...e,
    salience: Math.max(opts.salienceFloor, (Number.isFinite(e.salience) ? e.salience : 0.5) * memFactor),
  }));

  const items = (archive.lexicon?.items ?? []).map((i) => ({
    ...i,
    salience: Math.max(opts.salienceFloor, (Number.isFinite(i.salience) ? i.salience : 0.5) * memFactor),
  }));

  const traits = (archive.relationship?.traits ?? []).map((t) => ({
    ...t,
    // 偏好衰减得更慢：性格比事件稳定
    salience: Math.max(opts.salienceFloor, (Number.isFinite(t.salience) ? t.salience : 0.5) * Math.pow(0.97, days)),
  }));

  // 账（relationship.grievances）整个功能已删 —— 这里不再需要特殊处理。
  // 删的理由见 applyConsolidation 里那段注释。

  return {
    archive: {
      ...archive,
      manifest: { ...archive.manifest, last_decay_at: now, updated_at: now },
      diary,
      lexicon: { items },
      relationship: { ...archive.relationship, traits },
    },
    days,
    changed: true,
  };
}

/**
 * 词汇表计数：某个词被提到/使用就加固，长期不提就靠 decay 自然沉下去。
 *
 * @param {object} archive
 * @param {string[]} terms
 * @param {number} [now]
 */
export function reinforceLexicon(archive, terms, now = Date.now()) {
  const items = [...(archive.lexicon?.items ?? [])];
  for (const term of terms ?? []) {
    if (typeof term !== 'string' || term.trim() === '' || term.length > 24) continue;
    const t = term.trim();
    const existing = items.find((i) => i.term === t);
    if (existing === undefined) {
      items.push({ term: t, kind: 'meme', count: 1, salience: 0.35, last_seen: now });
    } else {
      existing.count = (existing.count ?? 1) + 1;
      existing.salience = Math.min(1, (existing.salience ?? 0.35) + 0.15);
      existing.last_seen = now;
    }
  }
  items.sort((a, b) => (b.salience ?? 0) - (a.salience ?? 0));
  return { ...archive, lexicon: { items: items.slice(0, 200) } };
}
