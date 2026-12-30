import test from 'node:test';
import assert from 'node:assert/strict';
import { traceDiary } from '../src/host/review-trace.mjs';

const BASE = Date.UTC(2026, 11, 20, 12);
const QUOTE = '拧开旋钮的那一声跟小时候一样';
const OTHER = '沿着河边慢慢走到了旧书店';
const diary = (patch = {}) => ({ session: 'synthetic-session', created_at: BASE + 60_000, text: `他说${QUOTE}。`, ...patch });

function log() {
  const events = [];
  const add = (type, time, data, meta = {}) => {
    const event = { seq: events.length, time: BASE + time, type, data, ...meta };
    events.push(event);
    return event;
  };
  const start = (turn, time = 0) => add('turn/start', time, { turn });
  const user = (text, time = 1000, source = { kind: 'user' }, meta) => add('user/message', time, {
    id: `synthetic-message-${events.length}`, role: 'user', source,
    content: Array.isArray(text) ? text : [{ type: 'text', text }],
  }, { surfaceOp: 'append', ...meta });
  const end = (turn, time = 2000, reason = { kind: 'completed' }) => add('turn/end', time, { turn, reason });
  return { events, add, start, user, end };
}

function store(events, { inheritedEventCount = 0, fail = '' } = {}) {
  const calls = [];
  return {
    calls,
    async open(id, access) {
      calls.push(['open', id, access]);
      if (fail === 'open') throw new Error('synthetic-session PRIVATE-ERROR-CONTENT');
      return {
        inheritedEventCount,
        async read() {
          calls.push(['read']);
          if (fail === 'read') throw new Error('PRIVATE-ERROR-CONTENT');
          return { events, eventState: 'owned' };
        },
        async close() {
          calls.push(['close']);
          if (fail === 'close') throw new Error('PRIVATE-ERROR-CONTENT');
        },
      };
    },
  };
}

test('只读日记所属会话，返回真人原话及真实事件位置，忽略 entry.turn', async () => {
  const l = log();
  l.start(42);
  const hit = l.user(`我修好了收音机，${QUOTE}。`);
  l.add('assistant/message', 1500, { content: [{ type: 'text', text: 'ASSISTANT-PRIVATE' }] });
  l.end(42);
  const p = store(l.events);
  const result = await traceDiary(p, diary({ turn: 999 }), { session: 'other-session', path: 'other-file' });
  assert.deepEqual(result, [{ seq: hit.seq, time: hit.time, text: hit.data.content[0].text }]);
  assert.deepEqual(p.calls, [['open', 'synthetic-session', 'read'], ['read'], ['close']]);
  assert.deepEqual(Object.keys(result[0]).sort(), ['seq', 'text', 'time']);
});

test('created_at、updated_at 各取一个窗口，按 seq 去重及排序', async () => {
  const l = log();
  l.start(1);
  const first = l.user(QUOTE);
  l.end(1);
  l.start(2, 180_000);
  const second = l.user(OTHER, 181_000);
  l.end(2, 182_000);
  const entry = diary({ updated_at: BASE + 200_000, text: `${QUOTE}。${OTHER}。` });
  assert.deepEqual((await traceDiary(store(l.events), entry)).map((r) => r.seq), [first.seq, second.seq]);
  assert.equal((await traceDiary(store(l.events), diary({ updated_at: BASE + 70_000 }))).length, 1);
});

test('窗口只依据回合结束时间，120秒边界内可用，未来及超时均排除', async () => {
  const l = log(); l.start(1); l.user(QUOTE); l.end(1);
  const p = store(l.events);
  assert.equal((await traceDiary(p, diary({ created_at: BASE + 122_000 }))).length, 1);
  assert.deepEqual(await traceDiary(p, diary({ created_at: BASE + 122_001 })), []);
  assert.deepEqual(await traceDiary(p, diary({ created_at: BASE + 1999 })), []);
});

test('排除非真人、注入、助手、工具和非文本片段', async () => {
  const l = log(); l.start(1);
  l.user(QUOTE, 100, { kind: 'inject', name: 'synthetic' });
  l.user(QUOTE, 200, { kind: 'model' });
  l.user(QUOTE, 300, undefined);
  l.events.at(-1).data.source = undefined;
  l.user([{ type: 'image', text: QUOTE }, { type: 'text', text: '  ' }], 400);
  l.add('assistant/message', 500, { content: [{ type: 'text', text: QUOTE }] });
  l.add('tool/result', 600, { content: [{ type: 'text', text: QUOTE }] });
  l.end(1);
  assert.deepEqual(await traceDiary(store(l.events), diary()), []);
});

test('别记、密钥以及非候选消息中的密钥拒绝完整回合', async () => {
  for (const extra of ['这轮别记', 'token: synthetic-secret-value-abcdef']) {
    const l = log(); l.start(1); l.user(QUOTE); l.user(extra, 1500); l.end(1);
    assert.deepEqual(await traceDiary(store(l.events), diary(), { thirdParty: false }), []);
  }
  const l = log(); l.start(1); l.user(QUOTE); l.user(`token: synthetic-secret-value-abcdef ${'填'.repeat(300)}`, 1500); l.end(1);
  assert.deepEqual(await traceDiary(store(l.events), diary()), []);
});

test('不完整、跨回合、继承前缀和合成中断结束均不能成为依据', async () => {
  for (const kind of ['unclosed', 'mismatch', 'outside', 'prefix', 'cross-prefix', 'interrupted', 'forked']) {
    const l = log();
    if (kind !== 'outside') l.start(1);
    l.user(QUOTE);
    if (kind !== 'unclosed') l.end(kind === 'mismatch' ? 2 : 1, 2000,
      { kind: ['interrupted', 'forked'].includes(kind) ? kind : 'completed' });
    const inheritedEventCount = kind === 'prefix' ? l.events.length : kind === 'cross-prefix' ? 1 : 0;
    assert.deepEqual(await traceDiary(store(l.events, { inheritedEventCount }), diary()), [], kind);
  }
});

test('新回合不拼接旧回合原话，也不跨文本片段拼接重合', async () => {
  const l = log(); l.start(1); l.user('拧开旋钮'); l.end(1);
  l.start(2, 3000); l.user('的那一声', 4000); l.end(2, 5000);
  assert.deepEqual(await traceDiary(store(l.events), diary({ text: '拧开旋钮的那一声' })), []);
  const split = log(); split.start(1);
  split.user([{ type: 'text', text: '拧开旋钮' }, { type: 'text', text: '的那一声' }]); split.end(1);
  assert.deepEqual(await traceDiary(store(split.events), diary({ text: '拧开旋钮的那一声' })), []);
});

test('同窗多个命中、同会话其他时间重复原话或仅关键词相似一律为空', async () => {
  const l = log(); l.start(1); l.user(QUOTE); l.user(OTHER, 1500); l.end(1);
  assert.deepEqual(await traceDiary(store(l.events), diary({ text: `${QUOTE}。${OTHER}。` })), []);
  const repeated = log(); repeated.start(1); repeated.user(QUOTE); repeated.end(1);
  repeated.start(2, 180_000); repeated.user(QUOTE, 181_000); repeated.end(2, 182_000);
  assert.deepEqual(await traceDiary(store(repeated.events), diary()), []);
  assert.deepEqual(await traceDiary(store(l.events), diary({ text: '修理，旋钮，童年，收音机' })), []);
});

test('插件整理口令及 surface 替换/转引消息不能成为依据', async () => {
  for (const text of ['开始整理手记', '继续整理手记', '查看整理进度', '整理下一组手记', '连续整理手记', '整理全部手记', '全局回顾手记']) {
    const l = log(); l.start(1); l.user(`${text}，${QUOTE}`); l.end(1);
    assert.deepEqual(await traceDiary(store(l.events), diary()), []);
  }
  for (const meta of [{ surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } }, { sourceEventSeqs: [0] }]) {
    const l = log(); l.start(1); l.user(QUOTE, 1000, { kind: 'user' }, meta); l.end(1);
    assert.deepEqual(await traceDiary(store(l.events), diary()), []);
  }
});

test('保留至少六个连续汉字或合理英文原话，英文子串和短词不算依据', async () => {
  for (const [text, saved, expected] of [
    ['旧收音机修好了', '旧收音机修好了', 1],
    ['旧收音机修', '旧收音机修', 0],
    ['𠀀𠀁𠀂', '𠀀𠀁𠀂', 0],
    ['Please keep the old radio forever.', 'keep the old radio forever', 1],
    ['keep old radio', 'keep old radio', 1],
    ['I am ok', 'I am ok', 0],
    ['keep old radio', 'bookkeep old radios', 0],
  ]) {
    const l = log(); l.start(1); l.user(text); l.end(1);
    assert.equal((await traceDiary(store(l.events), diary({ text: saved }))).length, expected, text);
  }
});

test('先清洗完整真人消息再截取，隐私配置生效且命中靠后的摘录不超过160字', async () => {
  const l = log(); l.start(1);
  l.user(`${'前'.repeat(250)}，王总说${QUOTE}，联系 synth@example.test。${'后'.repeat(250)}`); l.end(1);
  const entry = diary();
  const redacted = (await traceDiary(store(l.events), entry))[0];
  assert.ok([...redacted.text].length <= 160);
  assert.ok(redacted.text.includes(QUOTE));
  assert.ok(redacted.text.includes('[某人]'));
  assert.ok(redacted.text.includes('[邮箱]'));
  assert.ok(!redacted.text.includes('王总') && !redacted.text.includes('synth@example.test'));
  const visible = (await traceDiary(store(l.events), entry, { thirdParty: false }))[0];
  assert.ok(visible.text.includes('王总') && visible.text.includes('synth@example.test'));
  const naming = log(); naming.start(1); naming.user('以后就叫你小鱼，拧开旋钮的那一声跟小时候一样。'); naming.end(1);
  assert.ok((await traceDiary(store(naming.events), entry))[0].text.includes('叫你小鱼'));
});

test('安全错误不带原错误正文，读取失败和关闭失败也释放 handle', async () => {
  for (const fail of ['open', 'read', 'close']) {
    const p = store([], { fail });
    await assert.rejects(traceDiary(p, diary()), (error) => {
      assert.equal(error.message, '无法读取日记依据，请稍后重试。');
      assert.equal(error.cause, undefined);
      assert.ok(!String(error.stack).includes('PRIVATE-ERROR-CONTENT'));
      return true;
    });
    assert.equal(p.calls.filter(([name]) => name === 'close').length, fail === 'open' ? 0 : 1);
  }
  await assert.rejects(traceDiary(undefined, diary()), { message: '无法读取日记依据，请稍后重试。' });
});

test('同会话并发只读一次，完成后重新读取，不缓存历史或失败', async () => {
  const l = log(); l.start(1); l.user(QUOTE); l.end(1);
  const p = store(l.events);
  const pair = await Promise.all([traceDiary(p, diary()), traceDiary(p, diary())]);
  assert.deepEqual(pair[0], pair[1]);
  assert.equal(p.calls.filter(([name]) => name === 'read').length, 1);
  l.user('这条不在回合内', 3000);
  await traceDiary(p, diary());
  assert.equal(p.calls.filter(([name]) => name === 'read').length, 2);
  const failing = store([], { fail: 'read' });
  await assert.rejects(traceDiary(failing, diary()));
  await assert.rejects(traceDiary(failing, diary()));
  assert.equal(failing.calls.filter(([name]) => name === 'read').length, 2);
});

test('路径、缺少时间或正文不会触发存储读取', async () => {
  const p = store([]);
  for (const session of ['../other', 'C:\\private\\history', '/private/history', 'https://example.test/log']) {
    assert.deepEqual(await traceDiary(p, diary({ session })), []);
  }
  assert.deepEqual(await traceDiary(p, diary({ created_at: undefined })), []);
  assert.deepEqual(await traceDiary(p, diary({ text: '' })), []);
  assert.deepEqual(p.calls, []);
});
