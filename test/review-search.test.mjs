import test from 'node:test';
import assert from 'node:assert/strict';

import { REVIEW_COMMANDS } from '../src/core/gate.mjs';
import { findReviewEvidence } from '../src/core/review-search.mjs';

const DAY = 86400000;
const fakeKey = 'sk-' + 'x'.repeat(24);
const anchor = { id: 'anchor', date: '2020-01-01', created_at: Date.UTC(2020, 0, 1), text: '那天聊过旧物。' };
const entry = (id, text, days = 1, extra = {}) => ({
  id, date: new Date(anchor.created_at + days * DAY).toISOString().slice(0, 10),
  created_at: anchor.created_at + days * DAY, text, ...extra,
});

test('只找锚点之后的日记，跨多年和未读组，不受输入顺序、date 或 updated_at 影响', () => {
  const far = entry('far', '那台收音机还是舍不得卖。', 2200);
  const entries = [
    far, entry('before', '舍不得。', -1, { updated_at: far.created_at }),
    entry('same', '舍不得。', 0), { ...anchor, text: '舍不得。' },
    entry('wrong-date', '舍不得。', -2, { date: '2099-01-01' }),
    entry('bad-time', '舍不得。', 1, { created_at: NaN }),
    entry('missing-time', '舍不得。', 1, { created_at: undefined }),
    entry('unrelated', '今天买了面包。', 1),
  ];
  assert.deepEqual(findReviewEvidence(entries, anchor, '舍不得'), [
    { id: far.id, date: far.date, text: far.text },
  ]);
  assert.deepEqual(findReviewEvidence(entries, { ...anchor, created_at: undefined }, '舍不得'), []);
});

test('精确短语优先，其次合理词语相关性，不让单个零散重合凑数', () => {
  const exact = entry('exact', '他说猜错了就改，不必怕猜错。' + '后来我们散步。'.repeat(40), 100);
  const related = entry('related', '猜错了，愿意认真改正。', 2);
  const noisy = entry('noisy', '吃饱了就去公园。', 3);
  assert.deepEqual(findReviewEvidence([related, noisy, exact], anchor, '猜错了就改')
    .map(row => row.id), ['exact', 'related']);
  assert.deepEqual(findReviewEvidence([entry('forced', '他不得不出门买菜。')], anchor, '舍不得'), []);
});

test('最多五条，结果确定且不修改输入，只返回 id、date、清洗后的 text', () => {
  const entries = Array.from({ length: 9 }, (_, i) => entry(`item-${i}`, '舍不得那本旧书。', i + 1));
  for (const value of entries) Object.freeze(value);
  Object.freeze(entries);
  const rows = findReviewEvidence(entries, Object.freeze({ ...anchor }), '舍不得');
  assert.equal(rows.length, 5);
  assert.deepEqual(rows, findReviewEvidence([...entries].reverse(), anchor, '舍不得'));
  assert.deepEqual(rows.map(row => row.id), ['item-0', 'item-1', 'item-2', 'item-3', 'item-4']);
  for (const row of rows) assert.deepEqual(Object.keys(row), ['id', 'date', 'text']);
});

test('先清洗正文再检索与展示，不借摘要、标题或原始姓名命中', () => {
  const named = entry('named', '王总说舍不得那只杯子。');
  const decoy = entry('decoy', '今天买了面包。', 2, { summary: '舍不得那只杯子', title: '舍不得', keywords: ['舍不得'] });
  const rows = findReviewEvidence([named, decoy], anchor, '舍不得', { thirdParty: true });
  assert.deepEqual(rows, [{ id: named.id, date: named.date, text: '[某人]说舍不得那只杯子。' }]);
  assert.deepEqual(findReviewEvidence([named], anchor, '王总', { thirdParty: true }), []);
  assert.equal(findReviewEvidence([named], anchor, '王总', { thirdParty: false })[0].text, named.text);
});

test('排除拒记、密钥、整理口令、空正文及历史 note；不读取摘要填补正文', () => {
  const blocked = [
    entry('suppress', '舍不得，但这轮别记。'),
    entry('secret', `舍不得，${fakeKey}`),
    entry('redacted', '舍不得，密码：[已拦截]'),
    ...REVIEW_COMMANDS.map(command => entry(command, `${command}\n舍不得旧物。`)),
    entry('blank', '  \n', 1, { summary: '舍不得' }),
    entry('missing', undefined, 1, { summary: '舍不得' }),
    entry('note', '舍不得旧物。', 1, { kind: 'note' }),
  ];
  assert.deepEqual(findReviewEvidence(blocked, anchor, '舍不得', { thirdParty: false }), []);
});

test('空、无意义、拒记、敏感及整理命令均不触发检索', () => {
  const entries = [entry('match', '舍不得。王总有个邮箱，今天只是随便聊聊。')];
  for (const query of [undefined, null, {}, '', ' \n ', '!!!', '嗯', '然后呢', 'the and',
    '别记舍不得', ...REVIEW_COMMANDS, `舍不得 ${fakeKey}`,
    '王总 舍不得', 'nobody@example.invalid 舍不得']) {
    assert.deepEqual(findReviewEvidence(entries, anchor, query), [], `应忽略 query: ${JSON.stringify(query)}`);
  }
  assert.deepEqual(findReviewEvidence([], anchor, '舍不得'), []);
});

test('具体场景按原词检索，不把早期、晚期或后来泛化为时间选择器', () => {
  const later = entry('later', '早期的那只杯子，现在仍然舍不得。', 500);
  const first = entry('first', '晚期复诊时聊到了那只杯子。', 1);
  assert.deepEqual(findReviewEvidence([later, first], anchor, '早期').map(row => row.id), ['later']);
  assert.deepEqual(findReviewEvidence([later, first], anchor, '晚期').map(row => row.id), ['first']);
  assert.deepEqual(findReviewEvidence([later, first], anchor, '后来'), []);
});
