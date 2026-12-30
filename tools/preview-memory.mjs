#!/usr/bin/env node
/**
 * 预览「此刻注入给模型的是什么」。
 *
 * 这是开发这个插件时最该有的工具 —— 因为你平时**看不到**注入内容，
 * 只能从模型的反应去猜。而"读起来像日记还是像用户说明书"这件事，
 * 光看代码是判断不了的，必须把渲染结果打出来看。
 *
 * 用法：
 *   node tools/preview-memory.mjs [档案目录] [--query "模拟这一轮用户说了什么"]
 *
 * 默认档案目录 = %USERPROFILE%\.dsh\feiyu-notes
 *
 * ⚠️ 它会把你的记忆内容打到终端上。这是本地工具，只在你主动跑的时候发生。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { archiveFromFiles, DIARY_DIR } from '../src/core/archive.mjs';
import { buildIndex, parseTimeHint, topHitScores, recallWithLinks, sceneExperiences, queryHasSubstance, looksLikeWork } from '../src/core/recall.mjs';
import { renderMemoryBlock } from '../src/core/persona.mjs';
import { resolveConfig } from '../src/core/config.mjs';
import { selectHandNotes, HANDNOTE_FILE } from '../src/core/handnote.mjs';

const argv = process.argv.slice(2);
const queryIdx = argv.indexOf('--query');
const query = queryIdx >= 0 ? (argv[queryIdx + 1] ?? '') : '';
// 只剔除 --query 和它的值。
// 注意 queryIdx 为 -1 时不能按 -1/0 去过滤 —— 那会把第一个位置参数（档案目录）也吃掉。
const positional = argv.filter(
  (_, i) => !(queryIdx >= 0 && (i === queryIdx || i === queryIdx + 1)),
);

const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
const dir = path.resolve(positional[0] ?? path.join(home, 'feiyu-notes'));

if (!fs.existsSync(dir)) {
  console.error(`找不到档案目录：${dir}`);
  process.exit(1);
}

const READ_ORDER = ['manifest.json', 'persona.md', 'relationship.json', 'lexicon.json'];
/** @type {Array<{name: string, text: () => string}>} */
const entries = [];
for (const name of READ_ORDER) {
  const file = path.join(dir, name);
  if (fs.existsSync(file)) entries.push({ name, text: () => fs.readFileSync(file, 'utf8') });
}
const diaryDir = path.join(dir, 'diary');
if (fs.existsSync(diaryDir)) {
  for (const f of fs.readdirSync(diaryDir)) {
    if (!f.endsWith('.jsonl')) continue;
    const file = path.join(diaryDir, f);
    entries.push({ name: `${DIARY_DIR}/${f}`, text: () => fs.readFileSync(file, 'utf8') });
  }
}

if (entries.length === 0) {
  console.error(`${dir} 里没有档案文件。`);
  process.exit(1);
}

const { archive, warnings } = archiveFromFiles(entries, { now: Date.now() });
for (const w of warnings) console.warn(`警告：${w}`);

// 使用安装包的人设开关，不读取运行中的会话配置。
const config = resolveConfig({ includePersona: false });

const index = buildIndex(archive.diary);

// 单次本地查询不模拟会话中的已展示记录。
const events = archive.diary.filter((e) => e?.kind !== 'note');
const recallLimit = Number.isFinite(config.recallFanout) ? config.recallFanout : 15;
const recentCount = config.recentEntries;
const recent = recentCount > 0 ? events.slice(-recentCount) : [];
const recentIds = new Set(recent.map((e) => e.id));
const hint = parseTimeHint(query);
const recallPool = events.filter((e) => e.text?.trim() &&
  (!hint || (e.created_at >= hint.from && e.created_at <= hint.to)));

const chosen = [];
let experiences = [];
if (recallLimit > 0 && queryHasSubstance(query) && !looksLikeWork(query)) {
  experiences = sceneExperiences(recallPool, query);
  const poolById = new Map(recallPool.filter(e => !recentIds.has(e.id)).map((e) => [e.id, e]));
  const hits = topHitScores(index, query, {
    allowedIds: new Set(poolById.keys()), limit: Math.max(6, recallLimit), ratio: config.recallScoreRatio,
  });
  const ranked = Array.from(hits, ([id, sim]) => ({ entry: poolById.get(id), sim }));
  chosen.push(...recallWithLinks(recallPool, ranked, query, recallLimit, recentIds, experiences));
}

// 手记 —— 也读进来，否则预览出来的东西跟线上注入不是一回事
// （预览的全部价值就在于"跟真的一样"）
const notePath = path.join(dir, HANDNOTE_FILE);
const handNotes = fs.existsSync(notePath) ? selectHandNotes(fs.readFileSync(notePath, 'utf8')) : [];

const rendered = renderMemoryBlock({
  persona: archive.persona,
  relationship: { ...archive.relationship, since: archive.manifest.created_at },
  lexicon: archive.lexicon,
  recent,
  recalled: chosen,
  experiences,
  query,
  recalledMax: recallLimit,
  handNotes,
  handNoteHint: '日记只说明当时的事，以后来的明确更正和眼前的话为准。手上的记忆里真没有，才用 feiyu_recall 去翻。那是最后一招。',
  includePersona: config.includePersona,
  budget: config.budgetTokens,
  now: Date.now(),
});

const line = (s) => console.log(s);
line('');
line(`档案：${dir}`);
line(`日记 ${events.length} 条 · 手记 ${handNotes.length} 条`);
line(`模拟查询：${query === '' ? '（空 —— 等于"没有相关旧事"）' : query}`);
line(`召回命中：${chosen.length} 条${chosen.length > 0 ? `（${chosen.map((c) => c.why || c.sim.toFixed(2)).join('、')}）` : ''}`);
line(`预算：${config.budgetTokens} token · 实际：${rendered.tokens} token`);
if (rendered.dropped.length > 0) line(`因预算裁掉：${rendered.dropped.join('、')}`);
if (rendered.trimmed.length > 0) line(`被截断：${rendered.trimmed.join('、')}`);
line('');
line('─'.repeat(64));
line(rendered.text === '' ? '（什么都没注入）' : rendered.text);
line('─'.repeat(64));
line('');
