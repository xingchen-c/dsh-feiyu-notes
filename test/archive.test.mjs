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
