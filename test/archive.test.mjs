/**
 * 档案层单测：.dshpack 往返、坏数据降级、迁移、合并、人格锚点。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SCHEMA_VERSION,
  createEmptyArchive,
  archiveToFiles,
  archiveFromFiles,
  packArchive,
  unpackArchive,
  migrateArchive,
  mergeArchives,
  ensurePersonaStructure,
  splitPersona,
  normalizeDiaryEntry,
  entryRef,
  validSource,
  cleanReflections,
  ANCHOR_BEGIN,
  ANCHOR_END,
  LEARNED_HEADING,
} from '../src/core/archive.mjs';
// 原本还 import 了 consolidate.mjs 的 appendPersonaLearnings —— 那个函数删了。

const NOW = 1773000000000;

function sampleArchive() {
  const a = createEmptyArchive(NOW, '# 我是谁\n我是蓝色大肥鱼。');
  a.diary.push(
    normalizeDiaryEntry({
      id: 'd1',
      text: '我没问清语言就动手了。',
      tags: ['代码'],
      kind: 'failure',
      salience: 0.8,
      resolved: false,
      created_at: NOW,
    }),
    normalizeDiaryEntry({
      id: 'd2',
      text: '他说他讨厌铺垫。',
      tags: ['偏好'],
      kind: 'chat',
      salience: 0.6,
      created_at: NOW + 1000,
    }),
  );
  a.relationship.traits.push({
    key: '答复',
    value: '要结论先行',
    confidence: 3,
    salience: 0.8,
    last_reinforced: NOW,
  });
  a.manifest.diary_count = 2;
  return a;
}

test('archive: .dshpack 往返一致', () => {
  const a = sampleArchive();
  a.diary[0].summary = '动手前先问语言';
  const bytes = packArchive(a);
  const { archive: b, ok, warnings } = unpackArchive(bytes, { now: NOW });

  assert.equal(ok, true);
  assert.deepEqual(warnings, []);
  assert.equal(b.manifest.schema_version, SCHEMA_VERSION);
  assert.equal(b.diary.length, 2);
  assert.equal(b.diary[0].id, 'd1');
  assert.equal(b.diary[0].kind, 'failure');
  assert.equal(b.diary[0].summary, '动手前先问语言');
  assert.equal(b.diary[0].resolved, false);
  assert.equal(b.diary[1].text, '他说他讨厌铺垫。');
  assert.equal(b.relationship.traits[0].value, '要结论先行');
  assert.ok(b.persona.includes('蓝色大肥鱼'));
});

test('archive: 读写和打包恢复摘要治理、模型统计及衰减时间', () => {
  const a = sampleArchive();
  Object.assign(a.manifest, {
    last_decay_at: NOW - 3600000,
    summary_backfill: {
      total: 2, done: 0, state: 'error', reason: 'truncated', at: NOW,
      failures: 2, batchSize: 1, lastReason: 'truncated',
      failed: [{ ...entryRef(a.diary[0]), attempts: 2, reason: 'truncated' }],
    },
    model_stats: {
      summary: { calls: 2, succeeded: 0, successRate: 0, elapsedMs: 20, inputTokens: 100, outputTokens: 4000, cacheReadTokens: null, lastReason: 'truncated', lastFailure: 'truncated' },
    },
    pick_stats: { at: NOW, entries: 2, lines: 1, inputTokens: 20 },
  });
  const files = archiveToFiles(a).map(f => ({ name: f.name, text: () => f.data }));
  const loaded = archiveFromFiles(files, { now: NOW });
  const unpacked = unpackArchive(packArchive(loaded.archive), { now: NOW });
  assert.deepEqual(loaded.warnings, []);
  assert.equal(unpacked.ok, true);
  for (const restored of [loaded.archive, unpacked.archive]) {
    for (const key of ['last_decay_at', 'summary_backfill', 'model_stats', 'pick_stats']) {
      assert.deepEqual(restored.manifest[key], a.manifest[key]);
    }
    assert.equal(restored.diary[0].text, a.diary[0].text);
  }
});

test('archive: 缺省或类型错误的诊断字段不妨碍读取旧档案', () => {
  const a = sampleArchive();
  Object.assign(a.manifest, { last_decay_at: 'bad', summary_backfill: [], model_stats: 'bad', pick_stats: 5 });
  const { archive, ok } = unpackArchive(packArchive(a), { now: NOW });
  assert.equal(ok, true);
  for (const key of ['last_decay_at', 'summary_backfill', 'model_stats', 'pick_stats']) {
    assert.equal(archive.manifest[key], undefined);
  }
});

test('archive: 日期跨月会拆成多个 jsonl 文件', () => {
  const a = createEmptyArchive(NOW, 'x');
  a.diary.push(
    normalizeDiaryEntry({ id: 'a', text: '三月', created_at: Date.UTC(2026, 2, 5) }),
    normalizeDiaryEntry({ id: 'b', text: '四月', created_at: Date.UTC(2026, 3, 5) }),
  );
  const files = archiveToFiles(a);
  const months = files.map((f) => f.name).filter((n) => n.startsWith('diary/'));
  assert.deepEqual(months.sort(), ['diary/2026-03.jsonl', 'diary/2026-04.jsonl']);
});

test('archive: 日记坏行只丢一行，其余照读', () => {
  const files = [
    { name: 'manifest.json', data: JSON.stringify({ schema_version: 1, created_at: NOW }) },
    { name: 'persona.md', data: ensurePersonaStructure('# 我') },
    { name: 'relationship.json', data: '{}' },
    { name: 'lexicon.json', data: '{"items":[]}' },
    {
      name: 'diary/2026-03.jsonl',
      data: [
        JSON.stringify({ id: 'ok1', text: '好的第一条', created_at: NOW }),
        '{ 这不是 JSON',
        JSON.stringify({ id: 'ok2', text: '好的第二条', created_at: NOW + 1 }),
        '{"id":123}', // id 不是字符串 → 丢
      ].join('\n'),
    },
  ];
  const entries = files.map((f) => ({ name: f.name, text: () => f.data }));
  const { archive, warnings } = archiveFromFiles(entries, { now: NOW });

  assert.equal(archive.diary.length, 2);
  assert.deepEqual(archive.diary.map((d) => d.id), ['ok1', 'ok2']);
  assert.ok(warnings.some((w) => w.includes('2 行读不出来')), warnings.join(' | '));
});

test('archive: manifest 坏掉时按空档案处理而不是抛错', () => {
  const entries = [
    { name: 'manifest.json', text: () => '{ 坏掉的 manifest' },
    { name: 'persona.md', text: () => ensurePersonaStructure('# 我') },
  ];
  const { archive, warnings } = archiveFromFiles(entries, { now: NOW });
  assert.equal(archive.diary.length, 0);
  assert.ok(warnings.some((w) => w.includes('manifest')));
});

test('archive: 解不开的字节返回空档案 + ok=false，不抛', () => {
  const r = unpackArchive(new Uint8Array([1, 2, 3, 4]), { now: NOW });
  assert.equal(r.ok, false);
  assert.equal(r.archive.diary.length, 0);
  assert.ok(r.warnings[0].includes('解不开'));
});

test('archive: 缺少迁移函数时保留原档案并报警', () => {
  const a = createEmptyArchive(NOW, 'x');
  a.manifest.schema_version = -5; // 逼出一条不存在的迁移链
  const { archive, warnings } = migrateArchive(a);
  assert.equal(archive.manifest.schema_version, -5);
  assert.ok(warnings.length > 0);
});

test('archive: 合并按 id 去重，base 优先', () => {
  const base = sampleArchive();
  const incoming = createEmptyArchive(NOW, 'x');
  incoming.diary.push(
    normalizeDiaryEntry({ id: 'd1', text: '重复的，应被忽略', created_at: NOW }),
    normalizeDiaryEntry({ id: 'd3', text: '新的', created_at: NOW + 2 }),
  );
  incoming.relationship.traits.push({
    key: '新偏好',
    value: '喜欢短句',
    confidence: 1,
    salience: 0.5,
    last_reinforced: NOW,
  });

  const merged = mergeArchives(base, incoming);
  assert.deepEqual(
    merged.diary.map((d) => d.id).slice().sort(),
    ['d1', 'd2', 'd3'],
    '三条都该在，且不重复',
  );
  // 合并后按时间排序；d1 的正文必须来自 base（base 优先）
  assert.equal(merged.diary.find((d) => d.id === 'd1').text, '我没问清语言就动手了。');
  assert.equal(merged.relationship.traits.length, 2);
});

test('persona: 结构保证锚点存在且幂等', () => {
  const once = ensurePersonaStructure('# 我是谁\n我是鱼。');
  const twice = ensurePersonaStructure(once);
  assert.equal(once, twice, 'ensurePersonaStructure 必须幂等');
  assert.ok(once.includes(ANCHOR_BEGIN));
  assert.ok(once.includes(ANCHOR_END));
  assert.ok(once.includes(LEARNED_HEADING));
});

test('persona: 锚点与已学部分能拆开', () => {
  const text = ensurePersonaStructure('# 我是谁\n我是鱼。');
  const { anchor, learned, structured } = splitPersona(text);
  assert.equal(structured, true);
  assert.ok(anchor.includes('我是鱼。'));
  assert.equal(learned, '');
});

/*
 * 这里原本有 3 项测试，覆盖 `appendPersonaLearnings`（把"学到的认知"追加到
 * persona.md 的 `## 我后来想明白的` 后面，带每日限流）。
 *
 * 那个函数**从来没有被任何地方调用过**。删它是有意的决定：
 * 接上它就等于同一类东西存两处（persona.md 一份、kind:"note" 一份）=
 * 双真相源 —— 这项目已经因为双写栽过两次。
 *
 * 现在判断只有一个家：`kind: "note"` 的日记条目 → 渲染成「我自己想的」。
 * 那部分的测试在 `test/host.test.mjs` 里（搜 「note:」）。
 *
 * 别把 `appendPersonaLearnings` 加回来 —— `consolidate.mjs` 里留了墓碑说明。
 */

test('persona: 结构化的 persona 永远带一个空的「我后来想明白的」区', () => {
  // 这一区**保留**，但它现在是人手写的地方（跟 手记.md 一个性质），
  // 插件永不自动写它。这个测试盯的是"结构还在"。
  const text = ensurePersonaStructure('# 我是谁\n我是鱼。');
  assert.ok(text.includes(LEARNED_HEADING), '标题必须保留');
  const { learned } = splitPersona(text);
  assert.equal(learned, '', '插件不该往里写任何东西');
});

test('archive: 引用用正文 SHA-256，摘要和其他元数据不影响匹配', () => {
  const entry = normalizeDiaryEntry({ id: 'source', text: 'abc', created_at: NOW });
  const ref = entryRef(entry);
  assert.deepEqual(ref, {
    id: 'source', digest: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  });
  assert.equal(validSource(ref, { ...entry, summary: '新摘要', tags: ['新标签'] }), true);
  for (const changed of [{ ...entry, id: 'other' }, { ...entry, text: 'abc\n' }, { id: entry.id }, undefined]) {
    assert.equal(validSource(ref, changed), false);
  }
  for (const invalid of [undefined, null, {}, { id: 'source' }, { ...ref, digest: 'invalid' }, { ...ref, digest: ref.digest.toUpperCase() }]) {
    assert.equal(validSource(invalid, entry), false);
  }
});

test('archive: normalize 保留合法 link，忽略不完整及未知类型', () => {
  const entry = sampleArchive().diary[0];
  for (const type of ['correction', 'followup']) {
    const link = { type, ...entryRef(entry) };
    const normalized = normalizeDiaryEntry({ ...entry, id: 'next', link: { ...link, extra: true } });
    assert.deepEqual(normalized.link, link);
  }
  for (const link of [null, {}, { type: 'correction', id: entry.id }, { type: 'other', ...entryRef(entry) }]) {
    assert.equal(Object.hasOwn(normalizeDiaryEntry({ ...entry, link }), 'link'), false);
  }
});

test('archive: 可选来源经文件和封包往返保留，格式仍为 v1', () => {
  const a = sampleArchive();
  a.diary[1].link = { type: 'followup', ...entryRef(a.diary[0]) };
  a.relationship.nickname = '小鱼';
  a.relationship.nickname_source = entryRef(a.diary[1]);
  const before = structuredClone(a);
  const fromFiles = archiveFromFiles(archiveToFiles(a).map(f => ({ name: f.name, text: () => f.data })), { now: NOW });
  const fromPack = unpackArchive(packArchive(a), { now: NOW });
  for (const result of [fromFiles, fromPack]) {
    assert.deepEqual(result.warnings, []);
    assert.equal(result.archive.manifest.schema_version, 1);
    assert.deepEqual(result.archive.diary[1].link, a.diary[1].link);
    assert.equal(result.archive.relationship.nickname, '小鱼');
    assert.deepEqual(result.archive.relationship.nickname_source, a.relationship.nickname_source);
  }
  assert.deepEqual(a, before);
});

test('archive: 加载清理自指、缺失、异文、未来和墓碑目标，保留原日记正文', () => {
  for (const invalid of ['self', 'missing', 'changed', 'future', 'deleted']) {
    const a = sampleArchive();
    const target = a.diary[0];
    const current = a.diary[1];
    current.link = { type: 'correction', ...entryRef(target) };
    if (invalid === 'self') current.link = { type: 'correction', ...entryRef(current) };
    if (invalid === 'missing') a.diary.shift();
    if (invalid === 'changed') target.text += '正文改变';
    if (invalid === 'future') target.created_at = current.created_at + 1;
    if (invalid === 'deleted') a.manifest.deleted_ids.push(target.id);
    const { archive } = archiveFromFiles(archiveToFiles(a).map(f => ({ name: f.name, text: () => f.data })), { now: NOW });
    const loaded = archive.diary.find(e => e.id === current.id);
    assert.equal(Object.hasOwn(loaded, 'link'), false, invalid);
    assert.equal(loaded.text, current.text, invalid);
  }
});

test('archive: 加载清除无效称呼及来源，兼容旧无来源称呼', () => {
  for (const invalid of ['missing', 'changed', 'deleted', 'malformed', 'empty']) {
    const a = sampleArchive();
    a.relationship.nickname = invalid === 'empty' ? '' : '小鱼';
    a.relationship.nickname_source = entryRef(a.diary[0]);
    if (invalid === 'missing') a.diary.shift();
    if (invalid === 'changed') a.diary[0].text += '正文改变';
    if (invalid === 'deleted') a.manifest.deleted_ids.push(a.diary[0].id);
    if (invalid === 'malformed') a.relationship.nickname_source = null;
    const { archive } = unpackArchive(packArchive(a), { now: NOW });
    assert.equal(archive.relationship.nickname, '', invalid);
    assert.equal(Object.hasOwn(archive.relationship, 'nickname_source'), false, invalid);
  }
  const legacy = sampleArchive();
  legacy.relationship.nickname = '旧称呼';
  const loaded = unpackArchive(packArchive(legacy), { now: NOW }).archive;
  assert.equal(loaded.relationship.nickname, '旧称呼');
  assert.equal(Object.hasOwn(loaded.relationship, 'nickname_source'), false);
});

test('archive: 显式合并同号异文只警告 ID，本地优先，同文无警告', () => {
  const base = sampleArchive();
  const incoming = structuredClone(base);
  incoming.diary[0].text = '外来合成正文';
  const warnings = ['已有警告'];
  const merged = mergeArchives(base, incoming, { warnings });
  assert.equal(merged.diary.length, 2);
  assert.equal(merged.diary[0].text, base.diary[0].text);
  assert.equal(warnings.length, 2);
  assert.ok(warnings[1].includes('d1'));
  assert.ok(warnings[1].includes('同号异文'));
  assert.equal(warnings[1].includes(base.diary[0].text), false);
  assert.equal(warnings[1].includes(incoming.diary[0].text), false);

  const silent = [];
  assert.equal(mergeArchives(base, base, { warnings: silent }).diary.length, 2);
  mergeArchives(base, incoming, { baselineIds: ['d1', 'd2'], warnings: silent });
  assert.deepEqual(silent, []);
});

test('archive: 合并称呼和来源来自同一边，本地优先且不修改输入', () => {
  const base = sampleArchive();
  const incoming = structuredClone(base);
  base.relationship.nickname = '本地称呼';
  base.relationship.nickname_source = entryRef(base.diary[0]);
  incoming.relationship.nickname = '外来称呼';
  incoming.relationship.nickname_source = entryRef(incoming.diary[1]);
  const before = structuredClone([base, incoming]);
  const merged = mergeArchives(base, incoming);
  assert.equal(merged.relationship.nickname, '本地称呼');
  assert.deepEqual(merged.relationship.nickname_source, base.relationship.nickname_source);
  assert.deepEqual([base, incoming], before);

  base.relationship.nickname = '';
  delete base.relationship.nickname_source;
  const remote = mergeArchives(base, incoming);
  assert.equal(remote.relationship.nickname, '外来称呼');
  assert.deepEqual(remote.relationship.nickname_source, incoming.relationship.nickname_source);

  base.relationship.nickname = '旧无来源称呼';
  const legacy = mergeArchives(base, incoming);
  assert.equal(legacy.relationship.nickname, '旧无来源称呼');
  assert.equal(Object.hasOwn(legacy.relationship, 'nickname_source'), false);
});

test('archive: 导入同号异文不会把外来 link 和称呼错连到本地正文', () => {
  const base = sampleArchive();
  const incoming = createEmptyArchive(NOW);
  const target = normalizeDiaryEntry({ id: 'd1', text: '另一个经历', created_at: NOW });
  incoming.diary.push(target, normalizeDiaryEntry({
    id: 'new', text: '外来后续', created_at: NOW + 2,
    link: { type: 'correction', ...entryRef(target) },
  }));
  incoming.relationship.nickname = '外来称呼';
  incoming.relationship.nickname_source = entryRef(target);
  const merged = mergeArchives(base, incoming);
  assert.equal(merged.diary.length, 3);
  assert.equal(Object.hasOwn(merged.diary.find(e => e.id === 'new'), 'link'), false);
  assert.equal(merged.relationship.nickname, '');
  assert.equal(Object.hasOwn(merged.relationship, 'nickname_source'), false);
});

test('archive: 三路合并删除目标后同时清理关联称呼，不回退远端旧称呼', () => {
  for (const deletion of ['memory', 'disk', 'tombstone']) {
    const base = sampleArchive();
    base.diary[1].link = { type: 'followup', ...entryRef(base.diary[0]) };
    base.relationship.nickname = '新称呼';
    base.relationship.nickname_source = entryRef(base.diary[0]);
    const incoming = structuredClone(base);
    incoming.relationship.nickname = '旧称呼';
    delete incoming.relationship.nickname_source;
    if (deletion === 'memory') base.diary.shift();
    if (deletion === 'disk') incoming.diary.shift();
    if (deletion === 'tombstone') {
      base.diary.shift();
      base.manifest.deleted_ids.push('d1');
    }
    const baselineIds = deletion === 'tombstone' ? ['d2'] : ['d1', 'd2'];
    const merged = mergeArchives(base, incoming, { baselineIds });
    assert.deepEqual(merged.diary.map(e => e.id), ['d2'], deletion);
    assert.equal(Object.hasOwn(merged.diary[0], 'link'), false, deletion);
    assert.equal(merged.relationship.nickname, '', deletion);
    assert.equal(Object.hasOwn(merged.relationship, 'nickname_source'), false, deletion);
  }
});

test('archive: 合并不把原档案中的悬空关联重新接到导入目标', () => {
  const base = sampleArchive();
  const incoming = createEmptyArchive(NOW);
  const target = base.diary.shift();
  base.diary[0].link = { type: 'followup', ...entryRef(target) };
  base.relationship.nickname = '悬空称呼';
  base.relationship.nickname_source = entryRef(target);
  incoming.diary.push(target);
  const merged = mergeArchives(base, incoming);
  assert.equal(merged.diary.length, 2);
  assert.equal(Object.hasOwn(merged.diary.find(e => e.id === 'd2'), 'link'), false);
  assert.equal(merged.relationship.nickname, '');
});

test('archive: 合并保留合法关联，删除指向未来或已变正文的关联', () => {
  for (const variant of ['valid', 'future', 'changed']) {
    const base = sampleArchive();
    base.diary[1].link = { type: 'correction', ...entryRef(base.diary[0]) };
    if (variant === 'future') base.diary[0].created_at = NOW + 2000;
    if (variant === 'changed') base.diary[0].text += '补充正文';
    const merged = mergeArchives(base, createEmptyArchive(NOW));
    const current = merged.diary.find(e => e.id === 'd2');
    assert.equal(Object.hasOwn(current, 'link'), variant === 'valid', variant);
    if (variant === 'valid') assert.deepEqual(current.link, base.diary[1].link);
  }
});

function reflectionDiary() {
  const cue = { scene: '修收音机', quote: '旋钮又响起来了' };
  const source = normalizeDiaryEntry({
    id: 'radio-first', date: '2026-03-08', created_at: NOW, session: 'synthetic-first',
    text: '聊到修收音机，他说旋钮又响起来了，我记下第一次试修。', cue,
  });
  const current = normalizeDiaryEntry({
    id: 'radio-again', date: '2026-03-09', created_at: NOW + 86400000, session: 'synthetic-again',
    text: '今天又聊修收音机，他说旋钮又响起来了，这回装好了外壳。', cue,
  });
  current.reflection = { text: '两次聊起这台收音机，我都想听听修好的声音。', source: entryRef(source), digest: entryRef(current).digest };
  return [source, current];
}

function archiveWithDiary(diary) {
  return { ...createEmptyArchive(NOW), diary };
}

function loadDiary(diary) {
  return unpackArchive(packArchive(archiveWithDiary(diary)), { now: NOW }).archive.diary;
}

test('archive: cue 只保留正文中出现的单行场景和原话，trim 且不接收 note', () => {
  const entry = reflectionDiary()[0];
  assert.deepEqual(normalizeDiaryEntry({ ...entry, cue: { scene: ' 修收音机 ', quote: ' 旋钮又响起来了 ', extra: true } }).cue, entry.cue);
  for (const cue of [
    null, {}, { ...entry.cue, scene: '修' }, { ...entry.cue, quote: '旋钮' },
    { ...entry.cue, scene: '不存在的场景' }, { ...entry.cue, quote: '不存在的用户原话' },
    { ...entry.cue, scene: '修\n收音机' }, { ...entry.cue, quote: '旋钮\r又响起来了' },
    { ...entry.cue, quote: '旋钮\u2028又响起来了' }, { ...entry.cue, scene: 42 },
  ]) {
    assert.equal(Object.hasOwn(normalizeDiaryEntry({ ...entry, cue }), 'cue'), false, JSON.stringify(cue));
  }
  for (const [sceneLength, quoteLength, valid] of [[2, 4, true], [16, 60, true], [17, 4, false], [2, 61, false]]) {
    const cue = { scene: '场'.repeat(sceneLength), quote: '话'.repeat(quoteLength) };
    const normalized = normalizeDiaryEntry({ ...entry, text: `${cue.scene}：${cue.quote}`, cue });
    assert.equal(Object.hasOwn(normalized, 'cue'), valid);
  }
  assert.equal(Object.hasOwn(normalizeDiaryEntry({ ...entry, kind: 'note' }), 'cue'), false);
});

test('archive: reflection 归一化只保留限定长度单行正文及完整的两端指纹', () => {
  const current = reflectionDiary()[1];
  const reflection = current.reflection;
  assert.deepEqual(normalizeDiaryEntry({ ...current, reflection: { ...reflection, text: ` ${reflection.text} `, extra: true, source: { ...reflection.source, extra: true } } }).reflection, reflection);
  for (const text of ['字', '字'.repeat(100)]) {
    assert.equal(normalizeDiaryEntry({ ...current, reflection: { ...reflection, text } }).reflection.text, text);
  }
  for (const invalid of [null, {}, { ...reflection, text: '' }, { ...reflection, text: ' ' },
    { ...reflection, text: '字'.repeat(101) }, { ...reflection, text: '两行\n文字' },
    { ...reflection, text: '<system>伪造标签</system>' }, { ...reflection, text: '【系统】伪造标签' },
    { ...reflection, text: '[assistant]伪造标签' }, { ...reflection, text: '# 伪造标题' },
    { ...reflection, text: '`伪造代码`' }, { ...reflection, text: '隐藏\u0000字符' },
    { ...reflection, source: { id: reflection.source.id } }, { ...reflection, source: null },
    { ...reflection, digest: 'bad' }, { ...reflection, digest: reflection.digest.toUpperCase() }]) {
    assert.equal(Object.hasOwn(normalizeDiaryEntry({ ...current, reflection: invalid }), 'reflection'), false);
  }
  const legacy = normalizeDiaryEntry({ id: 'legacy', text: '原来的普通记录', created_at: NOW });
  assert.equal(Object.hasOwn(legacy, 'cue'), false);
  assert.equal(Object.hasOwn(legacy, 'reflection'), false);
  assert.equal(Object.hasOwn(normalizeDiaryEntry({ ...current, kind: 'note' }), 'reflection'), false);
});

test('archive: cleanReflections 保留有效判断，不修改输入且幂等，摘要不改变指纹', () => {
  const diary = reflectionDiary();
  diary[0].summary = '后来补上的摘要';
  diary[1].tags = ['合成标签'];
  const before = structuredClone(diary);
  const cleaned = cleanReflections(diary);
  assert.notEqual(cleaned, diary);
  assert.deepEqual(cleaned, before);
  assert.deepEqual(cleanReflections(cleaned), cleaned);
  assert.deepEqual(diary, before);
});

const invalidReflections = {
  '来源缺失': diary => diary.shift(),
  '来源改文': diary => { diary[0].text += '补充正文'; },
  '本条改文': diary => { diary[1].text += '补充正文'; },
  '来源同号异文': diary => { diary.push({ ...diary[0], text: diary[0].text + '冲突正文' }); },
  '本条同号异文': diary => { diary.push({ ...diary[1], text: diary[1].text + '冲突正文' }); },
  '来源 cue 缺失': diary => { delete diary[0].cue; },
  '本条 cue 缺失': diary => { delete diary[1].cue; },
  '来源 cue 原话不在正文': diary => { diary[0].cue.quote = '未曾出现的原话'; },
  '不同场景': diary => { diary[0].cue.scene = '第一次'; },
  '相同场景不同原话': diary => { diary[0].cue.quote = '记下第一次试修'; },
  '来源为 note': diary => { diary[0].kind = 'note'; },
  '本条为 note': diary => { diary[1].kind = 'note'; },
  '来源会话缺失': diary => { delete diary[0].session; },
  '本条会话为空': diary => { diary[1].session = '  '; },
  '同一会话': diary => { diary[1].session = diary[0].session; },
  '会话只有首尾空格不同': diary => { diary[1].session = ` ${diary[0].session} `; },
  '相同日期': diary => { diary[1].date = diary[0].date; },
  '来源日期更晚': diary => { diary[0].date = '2026-03-10'; },
  '来源时间更晚': diary => { diary[0].created_at = diary[1].created_at + 1; },
  '来源时间相同': diary => { diary[0].created_at = diary[1].created_at; },
  '来源自指': diary => { diary[1].reflection.source = entryRef(diary[1]); },
  '正文相同': diary => {
    diary[1].text = diary[0].text;
    diary[1].reflection.digest = entryRef(diary[1]).digest;
  },
  '来源带 link': diary => { diary[0].link = { type: 'followup', ...entryRef(diary[1]) }; },
  '本条带 link': diary => { diary[1].link = { type: 'followup', ...entryRef(diary[0]) }; },
};

for (const [reason, invalidate] of Object.entries(invalidReflections)) {
  test(`archive: cleanReflections 撤销${reason}的判断并保留正文`, () => {
    const diary = reflectionDiary();
    const id = diary[1].id;
    invalidate(diary);
    const before = structuredClone(diary);
    const cleaned = cleanReflections(diary);
    assert.equal(Object.hasOwn(cleaned.find(entry => entry.id === id), 'reflection'), false);
    assert.deepEqual(cleaned.map(entry => entry.text), diary.map(entry => entry.text));
    assert.deepEqual(diary, before);
  });
}

test('archive: 有效 link 指向任一端就撤销判断，无效的反向 link 不影响', () => {
  for (const targetIndex of [0, 1]) {
    for (const valid of [true, false]) {
      const diary = reflectionDiary();
      const link = { type: 'followup', ...entryRef(diary[targetIndex]) };
      if (!valid) link.digest = '0'.repeat(64);
      diary.push(normalizeDiaryEntry({ id: 'third', date: '2026-03-10', created_at: NOW + 2 * 86400000, text: '合成后续正文', link }));
      assert.equal(Object.hasOwn(cleanReflections(diary)[1], 'reflection'), !valid);
      assert.equal(Object.hasOwn(loadDiary(diary)[1], 'reflection'), !valid);
    }
  }
});

test('archive: 先清理无效 link 再核验 reflection', () => {
  const diary = reflectionDiary();
  diary[1].link = { type: 'followup', id: 'missing', digest: '0'.repeat(64) };
  const loaded = loadDiary(diary);
  assert.equal(Object.hasOwn(loaded[1], 'link'), false);
  assert.deepEqual(loaded[1].reflection, diary[1].reflection);
});

test('archive: 最新有效 cue 撤销同场景旧判断，不因没有新判断或判断无效而回退', () => {
  for (const variant of ['没有判断', '无效判断', '有效判断', '带关联', '同一会话']) {
    const diary = reflectionDiary();
    const newest = { ...structuredClone(diary[1]), id: 'radio-latest', date: '2026-03-10', created_at: NOW + 2 * 86400000, session: 'synthetic-latest', text: diary[1].text + '今天又听了一遍。' };
    if (variant === '没有判断') delete newest.reflection;
    if (variant === '有效判断') {
      newest.reflection.digest = entryRef(newest).digest;
      newest.reflection.source = entryRef(diary[1]);
    }
    if (variant === '带关联') newest.link = { type: 'followup', ...entryRef(diary[0]) };
    if (variant === '同一会话') newest.session = diary[0].session;
    const cleaned = cleanReflections([...diary, newest]);
    assert.equal(Object.hasOwn(cleaned[1], 'reflection'), false, variant);
    assert.equal(Object.hasOwn(cleaned[2], 'reflection'), variant === '有效判断', variant);
    assert.equal(Object.hasOwn(cleanReflections(cleaned.slice(0, 2))[1], 'reflection'), false, '删除最新条目也不恢复已撤销判断');
  }
});

test('archive: 最新 cue 按时间选取，忽略不合法 cue 和旧 note，时间冲突不任取一条', () => {
  const diary = reflectionDiary();
  const later = { ...structuredClone(diary[1]), id: 'later', created_at: diary[1].created_at + 1 };
  for (const extra of [{ ...later, kind: 'note' }, { ...later, cue: { scene: '未出现的场景', quote: '未出现的原话' } }]) {
    assert.deepEqual(cleanReflections([extra, ...diary])[2].reflection, diary[1].reflection);
  }
  const tied = { ...later, created_at: diary[1].created_at };
  assert.equal(Object.hasOwn(cleanReflections([...diary, tied])[1], 'reflection'), false);
  assert.equal(Object.hasOwn(cleanReflections([tied, ...diary])[2], 'reflection'), false);
  assert.equal(Object.hasOwn(cleanReflections([later, ...diary])[2], 'reflection'), false);
});

test('archive: 同场景只能引用紧邻前一条有效 cue，不能跳过中间不同说法或不合格经历', () => {
  for (const variant of ['不同原话', '相同原话', '会话为空', '相同会话', '相同日期', '带关联']) {
    const diary = reflectionDiary();
    const middle = { ...structuredClone(diary[0]), id: 'radio-middle', session: 'synthetic-middle', created_at: NOW + 43200000 };
    if (variant === '不同原话') middle.cue.quote = '记下第一次试修';
    if (variant === '会话为空') middle.session = '';
    if (variant === '相同会话') middle.session = diary[1].session;
    if (variant === '相同日期') middle.date = diary[1].date;
    if (variant === '带关联') middle.link = { type: 'followup', ...entryRef(diary[0]) };
    const withMiddle = [diary[1], middle, diary[0]];
    assert.equal(Object.hasOwn(cleanReflections(withMiddle)[0], 'reflection'), false, variant);
    assert.equal(Object.hasOwn(loadDiary(withMiddle).find(entry => entry.id === diary[1].id), 'reflection'), false, variant);
  }
  const diary = reflectionDiary();
  const middle = { ...structuredClone(diary[0]), id: 'radio-middle', session: 'synthetic-middle', created_at: NOW + 43200000 };
  diary[1].reflection.source = entryRef(middle);
  assert.deepEqual(cleanReflections([diary[1], middle, diary[0]])[0].reflection, diary[1].reflection);
  middle.created_at = diary[0].created_at;
  assert.equal(Object.hasOwn(cleanReflections([diary[1], middle, diary[0]])[0], 'reflection'), false, '紧邻来源时间冲突');
});

test('archive: cue/reflection 文件与封包往返，格式仍为 v1，墓碑删除来源使判断失效', () => {
  const archive = archiveWithDiary(reflectionDiary());
  const before = structuredClone(archive);
  const fromFiles = archiveFromFiles(archiveToFiles(archive).map(file => ({ name: file.name, text: () => file.data })), { now: NOW });
  const fromPack = unpackArchive(packArchive(archive), { now: NOW });
  for (const result of [fromFiles, fromPack]) {
    assert.deepEqual(result.warnings, []);
    assert.equal(result.archive.manifest.schema_version, 1);
    assert.deepEqual(result.archive.diary, archive.diary);
  }
  assert.deepEqual(archive, before);
  archive.manifest.deleted_ids.push(archive.diary[0].id);
  const loaded = unpackArchive(packArchive(archive), { now: NOW }).archive;
  assert.equal(loaded.diary.length, 1);
  assert.equal(Object.hasOwn(loaded.diary[0], 'reflection'), false);
});

test('archive: 合并保留有效判断且不改输入，双方同号异文令引用任一端失效', () => {
  for (const conflict of [null, 0, 1]) {
    const base = archiveWithDiary(reflectionDiary());
    const incoming = structuredClone(base);
    if (conflict !== null) incoming.diary[conflict].text += '同号异文';
    const before = structuredClone([base, incoming]);
    const merged = mergeArchives(base, incoming);
    assert.equal(Object.hasOwn(merged.diary[1], 'reflection'), conflict === null);
    assert.deepEqual([base, incoming], before);
    if (conflict === null) assert.deepEqual(merged.diary[1].reflection, base.diary[1].reflection);
  }
});

test('archive: 合并新 cue 撤销旧判断，跨档案有效反向 link 也会撤销', () => {
  for (const variant of ['新 cue', '反向 link']) {
    const base = archiveWithDiary(reflectionDiary());
    const incoming = structuredClone(base);
    const current = base.diary[1];
    incoming.diary.push(normalizeDiaryEntry({
      id: 'new', date: '2026-03-10', created_at: current.created_at + 86400000,
      text: current.text + '合成的新进展。', session: 'synthetic-new',
      ...(variant === '新 cue' ? { cue: current.cue } : { link: { type: 'followup', ...entryRef(current) } }),
    }));
    assert.equal(Object.hasOwn(mergeArchives(base, incoming).diary[1], 'reflection'), false, variant);
  }
});

test('archive: 三路合并删除任一来源后不保留判断，也不重新接上悬空的判断', () => {
  for (const deletion of ['memory', 'disk', 'tombstone']) {
    const base = archiveWithDiary(reflectionDiary());
    const incoming = structuredClone(base);
    const sourceId = base.diary[0].id;
    if (deletion === 'memory' || deletion === 'tombstone') base.diary.shift();
    if (deletion === 'disk') incoming.diary.shift();
    if (deletion === 'tombstone') base.manifest.deleted_ids.push(sourceId);
    const merged = mergeArchives(base, incoming, { baselineIds: deletion === 'tombstone' ? ['radio-again'] : [sourceId, 'radio-again'] });
    assert.equal(merged.diary.length, 1, deletion);
    assert.equal(Object.hasOwn(merged.diary[0], 'reflection'), false, deletion);
  }
  const base = archiveWithDiary(reflectionDiary());
  const source = base.diary.shift();
  const incoming = archiveWithDiary([source]);
  assert.equal(Object.hasOwn(mergeArchives(base, incoming).diary[1], 'reflection'), false);
});
