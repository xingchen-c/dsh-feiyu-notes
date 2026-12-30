import { REVIEW_COMMANDS, SUPPRESS_RE } from './gate.mjs';
import { tokenize } from './keywords.mjs';
import { scrub } from './privacy.mjs';
import { buildIndex, queryHasSubstance, searchScores } from './recall.mjs';

/** 只检索锚点之后的可展示正文；授权、来源指纹和已读状态由宿主管理。 */
export function findReviewEvidence(entries, anchor, query, privacy) {
  const phrase = searchPhrase(query, privacy);
  if (!phrase || !Number.isFinite(anchor.created_at)) return [];

  const candidates = [];
  for (const entry of entries) {
    if (entry.id !== anchor.id && entry.kind !== 'note'
        && Number.isFinite(entry.created_at) && entry.created_at > anchor.created_at) {
      const clean = scrub(entry.text, privacy);
      if (!clean.blocked && clean.text.trim()
          && !SUPPRESS_RE.test(clean.text) && !REVIEW_COMMANDS.some(command => clean.text.includes(command))) {
        candidates.push({ id: entry.id, date: entry.date, text: clean.text, created_at: entry.created_at });
      }
    }
  }

  // 不把未清洗的摘要、标题或其他派生字段带入索引。
  const scores = searchScores(buildIndex(candidates), phrase, { limit: candidates.length });
  const terms = [...new Set(tokenize(phrase))];
  return candidates.map(entry => {
    const text = entry.text.toLowerCase();
    const exact = text.includes(phrase);
    const matched = terms.filter(term => text.includes(term)).length;
    return { entry, exact, matched, score: scores.get(entry.id) ?? 0 };
  }).filter(hit => hit.exact
      || hit.matched >= Math.max(Math.min(2, terms.length), Math.ceil(terms.length / 2)))
    .sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score
      || a.entry.created_at - b.entry.created_at || a.entry.id.localeCompare(b.entry.id))
    .slice(0, 5)
    .map(({ entry: { id, date, text } }) => ({ id, date, text }));
}

function searchPhrase(query, privacy) {
  if (!queryHasSubstance(query) || SUPPRESS_RE.test(query)
      || REVIEW_COMMANDS.some(command => query.includes(command))) return '';
  const clean = scrub(query, privacy);
  if (clean.blocked || clean.hits.length) return '';
  const phrase = clean.text.trim().toLowerCase();
  return tokenize(phrase).length ? phrase : '';
}
