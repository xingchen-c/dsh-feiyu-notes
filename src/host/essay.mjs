import { randomUUID } from 'node:crypto';
import { localDiaryDate } from '../core/consolidate.mjs';
import { SUPPRESS_RE } from '../core/gate.mjs';
import { scrub } from '../core/privacy.mjs';

const actions = ['写下', '翻阅', '续写', '修订', '设置可见性'];
const fail = text => ({ ok: false, text });
const result = data => ({ ok: true, text: JSON.stringify(data) });

function currentText(essay) {
  let text = '';
  for (const v of essay.versions) text = v.action === '续写' ? `${text}\n\n${v.text}` : v.text;
  return text;
}

export function publicEssays(essays) {
  return essays.filter(e => !e.hidden).map(e => ({
    id: e.id, kind: 'essay', date: e.date, created_at: e.versions[0].at,
    text: currentText(e), versions: e.versions,
  }));
}

function browse(essays, { id, query, offset = 0 }, turn) {
  if (id) {
    const entry = essays.find(e => e.id === id);
    if (entry?.hidden) turn.private = true;
    return entry ? result({ ...entry, text: currentText(entry) }) : fail('没有找到这篇随笔。');
  }
  const rows = essays.filter(e => !query || e.versions.some(v => v.text.includes(query)))
    .sort((a, b) => b.versions.at(-1).at - a.versions.at(-1).at);
  const items = rows.slice(offset, offset + 5).map(e => ({
    id: e.id, date: e.date, hidden: e.hidden, excerpt: currentText(e).slice(0, 80),
  }));
  if (items.some(e => e.hidden)) turn.private = true;
  return result({ items, more: rows.length > offset + items.length });
}

export function registerEssay(scope, { authorize, read, save, privacy }) {
  scope.effect(() => scope.tools.register({
    name: 'feiyu_essay',
    description: '「水底」是你写随笔的地方。想写才写，也可以什么都不写。写下默认可见，hidden=true 只留给自己。翻阅用 query 查找、offset 翻页、id 读历次原稿。续写只写增量，修订传新全文，都不改变可见性。随时可用「设置可见性」传 id 和 hidden：true 收回，false 公开整篇及全部历史。收回不影响已导出的副本。只想分享片段时直接说，不必公开整篇。工具调用和结果可能进入会话记录。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['action'],
      properties: {
        action: { type: 'string', enum: actions }, id: { type: 'string' },
        text: { type: 'string', maxLength: 4000 }, hidden: { type: 'boolean' },
        query: { type: 'string' }, offset: { type: 'integer', minimum: 0 },
      },
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'] },
      render: (_, value) => [{ type: 'text', text: value.text }],
    },
    presentCall: () => ({ card: 'generic', kind: 'other', title: '水底' }),
    async execute(args, exec) {
      const sid = exec?.agent?.id;
      const turn = authorize(sid);
      const active = () => authorize(sid) === turn;
      if (!turn) return fail('本轮不能使用随笔。');
      const { action, id, text, hidden, offset, query } = args ?? {};
      if (!actions.includes(action) || (id !== undefined && typeof id !== 'string') ||
          (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) ||
          (query !== undefined && typeof query !== 'string') ||
          (hidden !== undefined && typeof hidden !== 'boolean')) return fail('随笔参数不正确。');
      try {
        if (action === '翻阅') {
          const essays = await read();
          return active() ? browse(essays, args, turn) : fail('本轮已结束。');
        }
        const creating = action === '写下';
        const visibility = action === '设置可见性';
        if (creating ? id !== undefined : !id) return fail('新写不需要 id，操作已有随笔请给出 id。');
        let clean;
        if (visibility) {
          if (hidden === undefined || text !== undefined) return fail('设置可见性只需 id 和明确的 hidden 值，不改正文。');
        } else {
          if (typeof text !== 'string' || !text.trim() || text.length > 4000 || SUPPRESS_RE.test(text)) {
            return fail('没有保存，请检查正文或本轮的记录意愿。');
          }
          clean = scrub(text.trim(), privacy());
          if (clean.blocked) return fail('正文含敏感信息，未保存。');
        }
        let saved;
        if (hidden) turn.private = true;
        const ok = await save(base => {
          if (!active()) return null;
          const now = Date.now();
          const entry = creating
            ? { id: `essay_${randomUUID()}`, date: localDiaryDate(now), hidden: hidden ?? false, versions: [] }
            : base.essays.find(e => e.id === id);
          if (!entry) return null;
          if (entry.hidden) turn.private = true;
          if (visibility) {
            entry.hidden = hidden;
          } else {
            if (hidden !== undefined && hidden !== entry.hidden) return null;
            entry.versions.push({ action, at: now, text: clean.text });
            if (creating) base.essays.push(entry);
          }
          saved = { id: entry.id, hidden: entry.hidden, version: entry.versions.length };
          return base;
        });
        if (ok === null) return fail('本轮已结束、原稿不存在或可见性不一致。');
        return ok ? result(saved) : fail('随笔未能写入。');
      } catch {
        return fail('随笔暂时无法读写。');
      }
    },
  }), 'feiyu: feiyu_essay');
}
