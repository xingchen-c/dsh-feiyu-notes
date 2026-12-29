import test from 'node:test';
import assert from 'node:assert/strict';

import { buildIndex, searchScores, topHitScores, selectRecallPool, recallWithLinks } from '../src/core/recall.mjs';
import { entryRef } from '../src/core/archive.mjs';
import { renderMemoryBlock } from '../src/core/persona.mjs';

const QUERY = '北极光 冰岛 旅行 蓝色围巾';
const MEMORY = '那次冰岛旅行，我们一起看北极光，他裹着蓝色围巾。';
const DAY = 86400000;

test('关联召回: 多次改期跨过低分中间项，条数紧张时区分现状和历史，去掉重复命中', () => {
  const a = { id: 'a', text: '面试定在周三。', created_at: 1 };
  const b = { id: 'b', text: '改到周五了。', created_at: 2, link: { type: 'correction', ...entryRef(a) } };
  const c = { id: 'c', text: '对方又把时间推到了下周一。', created_at: 3, link: { type: 'correction', ...entryRef(b) } };
  const d = { id: 'd', text: '拿到录用通知。', created_at: 4, link: { type: 'followup', ...entryRef(c) } };
  const hits = [a, b].map(entry => ({ entry, sim: 1 }));
  const recall = (query, limit, pool = [d, b, c, a]) => recallWithLinks(pool, hits, query, limit).map(x => x.entry.id);
  assert.deepEqual(recall('面试现在定在什么时候', 1), ['c']);
  assert.deepEqual(recall('面试最开始怎么说', 1), ['a']);
  assert.deepEqual(recall('面试', 10).sort(), ['a', 'b', 'c', 'd']);
  assert.deepEqual(recall('面试', 3, [a]), ['a'], '不得越过时间窗');
  const fromEnd = recallWithLinks([a, b, c, d], [{ entry: d }], '最早定的日子', 1);
  assert.equal(fromEnd[0].entry, a);
  assert.deepEqual(recallWithLinks([a, b, c, d], hits, '面试', 2, new Set(['c'])).map(x => x.entry.id), ['a', 'd']);
  const changed = { ...b, text: '另一本日记里的同号记录。' };
  assert.deepEqual(recallWithLinks([changed, c], [{ entry: changed }], '面试', 3).map(x => x.entry.id), ['b']);
});

test('关联召回: 有限预算先给更正，被裁掉的日记不算可见，临时要求保留时间限定', () => {
  const a = { id: 'a', text: '直接给建议。'.repeat(180), created_at: 1 };
  const b = { id: 'b', text: '先听他说完。', created_at: 2, link: { type: 'correction', ...entryRef(a) } };
  const c = { id: 'c', text: '只限今天，直接给一个建议。', created_at: 3, link: { type: 'followup', ...entryRef(b) } };
  const recalled = recallWithLinks([a, b, c], [{ entry: a }], '给建议', 3);
  const small = renderMemoryBlock({ recalled, recalledMax: 3, budget: 220 });
  assert.match(small.text, /【更正】先听他说完/);
  assert.ok(small.tokens <= 220);
  assert.deepEqual([...small.shownIds], ['b']);
  const full = renderMemoryBlock({ recalled, recalledMax: 3, budget: 6000 });
  assert.match(full.text, /【后续】只限当天/);
  assert.equal(full.shownIds.size, 3);
});

function makeEntries(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `diary-${i}`,
    text: `午后散步买菜，回家做饭，第 ${i} 次记下平常日子。`,
    created_at: Date.UTC(2010, 0, 1) + i * DAY,
  }));
}

function assertPool(pool, entries, limit = 1200) {
  assert.ok(pool.length <= limit);
  const positions = new Map(entries.map((entry, i) => [entry.id, i]));
  const ids = new Set();
  let previous = -1;
  for (const entry of pool) {
    assert.equal(ids.has(entry.id), false, `重复候选 ${entry.id}`);
    ids.add(entry.id);
    const position = positions.get(entry.id);
    assert.ok(position > previous, '候选应保持输入顺序且全部来自本次输入');
    assert.equal(entry, entries[position], '应返回原条目对象');
    previous = position;
  }
}

test('searchScores: 无资格高分项在计分及 limit 截断前排除', () => {
  const entries = [
    ...Array.from({ length: 80 }, (_, i) => ({ id: `note-${i}`, text: MEMORY })),
    { id: 'eligible', text: '冰岛 院子散步买菜回家做饭。' },
  ];
  const index = buildIndex(entries);
  const all = searchScores(index, QUERY, { limit: entries.length });
  const allowedIds = new Set(['eligible']);

  assert.equal(searchScores(index, QUERY, { limit: 1 }).has('eligible'), false);
  const hits = searchScores(index, QUERY, { limit: 1, allowedIds });
  assert.deepEqual([...hits.keys()], ['eligible']);
  assert.equal(hits.get('eligible'), all.get('eligible'), '资格过滤应保留全库统计下的原分数');
  assert.deepEqual([...allowedIds], ['eligible']);
});

test('searchScores: 资格集合内按相关分数截断，无关合格项不补入', () => {
  const entries = [
    { id: 'weak', text: '冰岛 买菜做饭院子散步。' },
    { id: 'excluded', text: MEMORY },
    { id: 'strong', text: MEMORY },
    { id: 'unrelated', text: '午后散步买菜。' },
  ];
  const index = buildIndex(entries);
  const allowedIds = new Set(['weak', 'strong', 'unrelated']);
  assert.deepEqual([...searchScores(index, QUERY, { limit: 1, allowedIds }).keys()], ['strong']);
  const hits = searchScores(index, QUERY, { limit: 10, allowedIds });
  assert.deepEqual(new Set(hits.keys()), new Set(['weak', 'strong']));
});

test('searchScores: 空资格集合、未知 ID、空查询与空索引返回空', () => {
  const index = buildIndex([{ id: 'one', text: MEMORY }]);
  for (const allowedIds of [new Set(), new Set(['missing'])]) {
    assert.equal(searchScores(index, QUERY, { allowedIds }).size, 0);
  }
  assert.equal(searchScores(index, '', { allowedIds: new Set(['one']) }).size, 0);
  assert.equal(searchScores(buildIndex([]), QUERY, { allowedIds: new Set(['one']) }).size, 0);
});

test('索引资格过滤: 不传 allowedIds 与允许全部 ID 的结果和顺序一致', () => {
  const entries = makeEntries(100);
  entries[0].text = MEMORY;
  entries[50].summary = MEMORY;
  const index = buildIndex(entries);
  const allowedIds = new Set(entries.map((entry) => entry.id));
  for (const limit of [1, 50, 100]) {
    for (const search of [searchScores, topHitScores]) {
      assert.deepEqual(search(index, QUERY, { limit, allowedIds }), search(index, QUERY, { limit }));
    }
  }
});

test('topHitScores: 无资格最高分不会抬高相对阈值', () => {
  const query = 'quartz nebula aurora glacier cobalt';
  const entries = [
    { id: 'excluded', text: query },
    { id: 'eligible', text: 'quartz meadow forest stream hillside canyon valley orchard sunlight sunrise' },
    ...Array.from({ length: 100 }, (_, i) => ({
      id: `filler-${i}`,
      text: 'meadow forest stream hillside canyon valley orchard sunlight sunrise',
    })),
  ];
  const index = buildIndex(entries);
  const scores = searchScores(index, query);
  assert.ok(scores.get('eligible') >= 0.6);
  assert.ok(scores.get('eligible') < scores.get('excluded') * 0.85);
  assert.equal(topHitScores(index, query).has('eligible'), false);

  const hits = topHitScores(index, query, { allowedIds: new Set(['eligible']) });
  assert.deepEqual([...hits.keys()], ['eligible']);
  assert.equal(hits.get('eligible'), scores.get('eligible'));
});

test('topHitScores: 超过预取上限的无资格项不会挤走合格结果', () => {
  const entries = Array.from({ length: 200 }, (_, i) => ({
    id: i < 190 ? `recent-${i}` : `eligible-${i}`,
    text: MEMORY,
  }));
  const index = buildIndex(entries);
  const allowedIds = new Set(entries.slice(190).map((entry) => entry.id));
  assert.equal(topHitScores(index, QUERY, { limit: 5 }).has('eligible-190'), false);
  const hits = topHitScores(index, QUERY, { limit: 5, allowedIds });
  assert.deepEqual([...hits.keys()], entries.slice(190, 195).map((entry) => entry.id));
});

test('topHitScores: 过滤资格后仍遵守 floor、ratio 和 limit', () => {
  const index = buildIndex([{ id: 'one', text: '冰岛' }, { id: 'two', text: MEMORY }]);
  const allowedIds = new Set(['one']);
  assert.equal(topHitScores(index, QUERY, { allowedIds, floor: 1 }).size, 0);
  assert.equal(topHitScores(index, QUERY, { allowedIds, floor: 0, ratio: 1.1 }).size, 0);
  assert.equal(topHitScores(index, QUERY, { allowedIds, limit: 0 }).size, 0);
  assert.equal(topHitScores(index, QUERY, { allowedIds: new Set() }).size, 0);
});

for (const count of [100, 1200, 5000]) {
  test(`selectRecallPool: ${count} 条真实索引保留正文、摘要及缺摘要的旧命中`, (t) => {
    const entries = makeEntries(count);
    entries[0].text = MEMORY;
    entries[17].text = '';
    entries[17].summary = MEMORY;
    entries[95].text = MEMORY;
    const expectedIds = [entries[0].id, entries[17].id, entries[95].id];
    const started = performance.now();
    const index = buildIndex(entries);
    const buildMs = performance.now() - started;
    const queried = performance.now();
    const pool = selectRecallPool(entries, index, QUERY);
    const queryMs = performance.now() - queried;

    assertPool(pool, entries);
    assert.equal(pool.length, Math.min(count, 1200));
    const ids = new Set(pool.map((entry) => entry.id));
    assert.ok(expectedIds.every((id) => ids.has(id)), '末尾 1200 条之外的答案也应进入候选');
    if (count <= 1200) assert.deepEqual(pool, entries);
    else assert.deepEqual(pool.slice(3), entries.slice(-(1200 - 3)));
    t.diagnostic(`档案=${count} 候选=${pool.length} 目标命中=3/3 建索引=${buildMs.toFixed(2)}ms 选池=${queryMs.toFixed(2)}ms`);
  });
}

test('selectRecallPool: 全历史相关项最多占 10%，其余保留最近条目', () => {
  const entries = makeEntries(5000);
  for (const entry of entries.slice(0, 200)) entry.text = MEMORY;
  const index = buildIndex(entries);
  const pool = selectRecallPool(entries, index, QUERY);

  assertPool(pool, entries);
  assert.deepEqual(pool, [...entries.slice(0, 120), ...entries.slice(-1080)]);
});

test('selectRecallPool: 高分项与最近项重合时去重并继续补满', () => {
  const entries = makeEntries(5000);
  entries[0].text = MEMORY;
  entries[4999].text = MEMORY;
  const index = buildIndex(entries);
  const pool = selectRecallPool(entries, index, QUERY);

  assertPool(pool, entries);
  assert.deepEqual(pool, [entries[0], ...entries.slice(-1199)]);
});

test('selectRecallPool: 时间窗外强匹配与历史 note 不占本次候选名额', () => {
  const entries = makeEntries(5000);
  for (const entry of entries.slice(0, 500)) {
    entry.text = MEMORY;
    entry.kind = 'note';
  }
  entries[1020].text = '冰岛';
  entries[3499].text = MEMORY;
  entries[4000].text = MEMORY;
  const index = buildIndex(entries);
  const from = entries[1000].created_at;
  const until = entries[3499].created_at;
  const eligible = entries.filter((entry) => entry.created_at >= from && entry.created_at <= until);
  const pool = selectRecallPool(eligible, index, QUERY);

  assertPool(pool, eligible);
  assert.equal(pool.length, 1200);
  assert.ok(pool.includes(entries[3499]), '窗口结束边界应保留');
  assert.equal(pool.includes(entries[0]), false);
  assert.equal(pool.includes(entries[4000]), false);
});

test('selectRecallPool: 时间窗内老答案可跨过最近 1200 条边界', () => {
  const entries = makeEntries(5000);
  entries[0].text = MEMORY;
  entries[1020].text = MEMORY;
  entries[4000].text = MEMORY;
  const eligible = entries.slice(1000, 3500);
  const pool = selectRecallPool(eligible, buildIndex(entries), QUERY);

  assertPool(pool, eligible);
  assert.ok(pool.includes(entries[1020]));
  assert.deepEqual(pool, [entries[1020], ...eligible.slice(-1199)]);
});

test('selectRecallPool: 高分无资格项超过相关配额时仍能找到合格旧答案', () => {
  const entries = makeEntries(5000);
  const excluded = Array.from({ length: 500 }, (_, i) => ({ id: `excluded-${i}`, text: MEMORY }));
  entries[0].text = MEMORY;
  const pool = selectRecallPool(entries, buildIndex([...excluded, ...entries]), QUERY);

  assertPool(pool, entries);
  assert.deepEqual(pool, [entries[0], ...entries.slice(-1199)]);
});

test('selectRecallPool: 无相关查询与空查询只按最近补齐，不强塞旧事', () => {
  const entries = makeEntries(5000);
  const index = buildIndex(entries);
  for (const query of ['火星登山宇航员', '']) {
    const pool = selectRecallPool(entries, index, query);
    assertPool(pool, entries);
    assert.deepEqual(pool, entries.slice(-1200));
  }
});

test('selectRecallPool: 不足配额、空输入及自定义上限', () => {
  const entries = makeEntries(100);
  entries[0].text = MEMORY;
  const index = buildIndex(entries);
  assert.deepEqual(selectRecallPool([], index, QUERY), []);
  assert.deepEqual(selectRecallPool(entries, index, QUERY, 0), []);
  assert.deepEqual(selectRecallPool(entries, index, QUERY, 1), [entries[0]]);
  assert.deepEqual(selectRecallPool(entries, index, QUERY, 10), [entries[0], ...entries.slice(-9)]);
  assert.deepEqual(selectRecallPool(entries, index, QUERY, 100), entries);
});

test('selectRecallPool: 输入 ID 重复时去重，保持第一次出现的位置与对象', () => {
  const entries = makeEntries(100);
  const repeated = { ...entries[0], text: '重复副本' };
  const input = [entries[0], repeated, ...entries.slice(1)];
  const index = buildIndex(entries);
  assert.deepEqual(selectRecallPool(input, index, ''), entries);
  assert.deepEqual(selectRecallPool(input, index, '', 10), entries.slice(-10));
  assert.equal(input.length, 101, '不得修改输入数组');
  assert.equal(input[1], repeated);
});
