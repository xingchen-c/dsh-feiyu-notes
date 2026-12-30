import { createHash } from 'node:crypto';
import { validSource } from '../core/archive.mjs';
import { SUPPRESS_RE } from '../core/gate.mjs';
import { scrub } from '../core/privacy.mjs';

export const KINDS = ['瞬间', '更正', '关联', '感想', '疑问'];

export function latest(draft) {
  return draft.revisions?.at(-1) ?? draft;
}

// 旧草稿没有主键。按原稿和版本定位，删掉相邻草稿不会让修订落到另一条上。
export function draftKey(group, draft) {
  const value = JSON.stringify([group, draft.text, draft.ids, draft.revisions]);
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

// 只能核对明确的日历日期，不能把同一天发生的事当作因果证明。
export function missingDate(text, dates) {
  const pattern = /(?<!\d)(?:(\d{4})[-年])?(\d{1,2})(?:\s*月(?:\s*(\d{1,2})\s*[日号])?|-(\d{2})(?!\d))/g;
  for (const [label, year, month, cnDay, isoDay] of text.matchAll(pattern)) {
    const day = cnDay ?? isoDay;
    if (+month < 1 || +month > 12 || (day && (+day < 1 || +day > 31))) continue;
    if (!dates.some(date => {
      const [y, m, d] = date.split('-');
      return (!year || year === y) && +month === +m && (!day || +day === +d);
    })) return label;
  }
}

export function visibleNotes(group, number, diary, privacy) {
  const notes = [];
  for (const draft of group.drafts) {
    const { kind, ids, text, stage } = latest(draft);
    const clean = scrub(text, privacy);
    if (clean.blocked) continue;
    const dates = ids.map(id => diary.get(id).date);
    notes.push({ key: draftKey(number, draft), group: number, version: 1 + (draft.revisions?.length ?? 0),
      kind, ids, dates, stage, text: clean.text, missingDate: missingDate(clean.text, dates),
      needsReview: draft.needsReview });
  }
  return notes;
}

export function validateDrafts(items, stage, anchors, seen, diary, privacy, revising = false) {
  if (!Array.isArray(items) || items.length > 8) return;
  const drafts = [];
  for (const { kind, ids, text } of items) {
    const withdrawing = revising && kind === '撤回';
    if ((!KINDS.includes(kind) && !withdrawing) || !Array.isArray(ids) || ids.length > 6 || typeof text !== 'string'
        || !text.trim() || text.length > 300 || SUPPRESS_RE.test(text)) return;
    const sources = [...new Set(ids)];
    if (!sources.some(id => anchors.has(id)) || !sources.every(id => validSource(seen.get(id), diary.get(id)))
        || (kind === '关联' && sources.length < 2)) return;
    const clean = scrub(text.trim(), privacy);
    if (clean.blocked || (!withdrawing && missingDate(clean.text, sources.map(id => diary.get(id).date)))) return;
    drafts.push({ kind, ids: sources, text: clean.text, stage, sources: sources.map(id => seen.get(id)) });
  }
  return drafts;
}

export function prune(state, diary) {
  const valid = new Set();
  const matches = ref => validSource(ref, diary.get(ref.id));
  // 4.5 的草稿从已读组取依据；跨组查到但尚未轮读的依据只挂在草稿上。
  const supported = d => d.sources ? d.sources.every(matches) : d.ids.every(id => valid.has(id));
  function pruneDrafts(list, invalidateOverview = false) {
    const drafts = list.filter(supported);
    for (const draft of drafts) {
      if (!draft.revisions?.length) continue;
      if (!supported(latest(draft))) {
        draft.needsReview = true;
        if (invalidateOverview) delete state.overview;
      }
      draft.revisions = draft.revisions.filter(supported);
    }
    return drafts;
  }
  for (const group of state.groups) {
    const count = group.refs.length + group.drafts.length;
    group.refs = group.refs.filter(matches);
    for (const ref of group.refs) valid.add(ref.id);
    group.drafts = pruneDrafts(group.drafts, true);
    if (count !== group.refs.length + group.drafts.length) delete state.overview;
  }
  if (state.overview?.final && !state.overview.final.every(supported)) delete state.overview;
  if (state.retained) state.retained = pruneDrafts(state.retained);
}
