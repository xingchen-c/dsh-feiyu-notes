import test from 'node:test';
import assert from 'node:assert/strict';

import { stripTimeWords } from '../src/core/timeline.mjs';
import { diaryBody, renderRecent, renderRecalled } from '../src/core/persona.mjs';

const LIMITED = [
  ['他说今天别给方案。', '他说当天别给方案。'],
  ['只限今天，直接给一个建议。', '只限当天，直接给一个建议。'],
  ['今晚先别给建议。', '当晚先别给建议。'],
  ['他今天不想听方案。', '他当天不想听方案。'],
  ['今日不要给建议。', '当日不要给建议。'],
  ['今天，他不想听方案。', '当天，他不想听方案。'],
  ['今天下午我只想聊聊天。', '当天下午我只想聊聊天。'],
  ['仅限在今天，直接回答。', '仅限在当天，直接回答。'],
  ['今早先别给建议。', '当天早上先别给建议。'],
  ['他昨天不想听方案。', '他前一天不想听方案。'],
  ['他说今天先听我说完。', '他说当天先听我说完。'],
  ['今晚直接给我三个办法。', '当晚直接给我三个办法。'],
  ['今天就陪我聊聊。', '当天就陪我聊聊。'],
  ['他说今天你先听我说完。', '他说当天你先听我说完。'],
];

test('时间限定: 写入当天的要求保留范围，不随渲染日期漂移', () => {
  for (const [text, expected] of LIMITED) {
    assert.equal(stripTimeWords(text), expected, text);
    assert.equal(stripTimeWords(expected), expected, '重复清理不改变限定');
  }
});

test('时间限定: 有无关联、关联类型及断开来源不改变正文含义', () => {
  for (const [text, expected] of LIMITED) {
    for (const type of [undefined, 'followup', 'correction']) {
      const entry = { text };
      if (type) entry.link = { type, id: 'synthetic-source', digest: 'synthetic-digest' };
      assert.equal(diaryBody(entry), expected, `${type}: ${text}`);
      delete entry.link;
      assert.equal(diaryBody(entry), expected, `断开来源: ${text}`);
    }
  }
});

test('时间限定: 最近与召回均保留当日范围，渲染不改写原文', () => {
  const createdAt = new Date(2026, 10, 10, 12).getTime();
  for (const [text, expected] of LIMITED) {
    const entry = { id: 'synthetic-entry', text, created_at: createdAt };
    for (const now of [createdAt, new Date(2026, 10, 11, 12).getTime(), new Date(2026, 11, 10, 12).getTime()]) {
      assert.ok(renderRecent([entry], [], now).endsWith(expected), text);
      assert.ok(renderRecalled([{ entry }], now).endsWith(expected), text);
      assert.equal(entry.text, text);
    }
  }
});

test('时间限定: 普通叙事继续摘掉多余时间，逐处区分同一句里的时间词', () => {
  for (const type of [undefined, 'followup', 'correction']) {
    const link = type ? { type, id: 'synthetic-source', digest: 'synthetic-digest' } : undefined;
    for (const [text, expected] of [
      ['今天他让我写个东西，我没问清语言。', '他让我写个东西，我没问清语言。'],
      ['他今天连着追问了三次。', '他连着追问了三次。'],
      ['昨天我说错了话。', '我说错了话。'],
      ['刚才他又改口了。', '他又改口了。'],
      ['今天，他正式给了我一条规矩。', '他正式给了我一条规矩。'],
      ['今天他先把照片整理好了。', '他先把照片整理好了。'],
      ['今天他先给我看了照片。', '他先给我看了照片。'],
      ['今天他来找我，说今晚先别给建议。', '他来找我，说当晚先别给建议。'],
      ['他今天连着追问了三次，后来不想听方案。', '他连着追问了三次，后来不想听方案。'],
      ['那天他说要写小说。', '那天他说要写小说。'],
    ]) {
      assert.equal(diaryBody({ text, link }), expected, `${type}: ${text}`);
    }
  }
  assert.equal(stripTimeWords('今天'), '今天');
  assert.equal(stripTimeWords(undefined), '');
});
