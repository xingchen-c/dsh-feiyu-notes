import { REVIEW_COMMANDS, SUPPRESS_RE } from '../core/gate.mjs';
import { scrub } from '../core/privacy.mjs';

const pendingReads = new WeakMap();
const WINDOW_MS = 120_000;
const EXCERPT_LIMIT = 160;
const READ_ERROR = '无法读取日记依据，请稍后重试。';

/** 只定位当前日记所属会话中的真人依据，不把日志作为可浏览的历史返回。 */
export async function traceDiary(persistence, entry, options = {}) {
  try {
    if (typeof persistence?.open !== 'function') throw new Error(READ_ERROR);
    const session = entry?.session;
    if (typeof session !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(session)) return [];
    const times = [...new Set([entry.created_at, entry.updated_at].filter(Number.isFinite))];
    if (!times.length || typeof entry.text !== 'string' || !entry.text.trim()) return [];

    const { events, inheritedEventCount } = await readSession(persistence, session);
    const { messages, turns } = collectTurns(events, inheritedEventCount, options);
    const matches = new Map();
    for (const turn of turns) {
      if (times.some((time) => turn.end <= time && time - turn.end <= WINDOW_MS)) {
        for (const message of turn.messages) {
          const overlap = findOverlap(message.text, entry.text);
          if (overlap) matches.set(message.seq, { message, overlap, end: turn.end });
        }
      }
    }

    const result = new Map();
    for (const time of times) {
      const candidates = [...matches.values()].filter(({ end }) => end <= time && time - end <= WINDOW_MS);
      if (candidates.length === 1) {
        const { message, overlap } = candidates[0];
        // 时间接近不等于来源相同；原话在整场会话中也必须能唯一定位。
        if (messages.filter((other) => other.text.includes(overlap.text)).length === 1) {
          result.set(message.seq, {
            seq: message.seq,
            time: message.time,
            text: excerpt(message.text, overlap),
          });
        }
      }
    }
    return [...result.values()].sort((a, b) => a.seq - b.seq);
  } catch {
    // 宿主/存储异常可能包含路径、会话标识或正文，不能向调用方透传。
    throw new Error(READ_ERROR);
  }
}

async function readSession(persistence, session) {
  let pending = pendingReads.get(persistence);
  if (!pending) {
    pending = new Map();
    pendingReads.set(persistence, pending);
  }
  if (pending.has(session)) return pending.get(session);
  const reading = (async () => {
    const handle = await persistence.open(session, 'read');
    try {
      const { events } = await handle.read();
      if (!Array.isArray(events)) throw new Error(READ_ERROR);
      const inheritedEventCount = handle.inheritedEventCount ?? 0;
      if (!Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0) throw new Error(READ_ERROR);
      return { events, inheritedEventCount };
    } finally {
      await handle.close();
    }
  })();
  pending.set(session, reading);
  try {
    return await reading;
  } finally {
    // 只合并进行中的大日志读取；完成后不保留历史，也不复用过期快照。
    pending.delete(session);
  }
}

function collectTurns(events, inheritedEventCount, options) {
  const messages = [];
  const turns = [];
  let active;
  let previousSeq = -1;
  for (const event of events) {
    if (!Number.isSafeInteger(event?.seq) || event.seq <= previousSeq || !Number.isFinite(event.time)) {
      throw new Error(READ_ERROR);
    }
    if (event.seq !== previousSeq + 1) active = undefined;
    previousSeq = event.seq;
    const inherited = event.seq < inheritedEventCount;
    if (event.type === 'turn/start') {
      active = !inherited && Number.isSafeInteger(event.data?.turn)
        ? { turn: event.data.turn, start: event.time, messages: [], rejected: false }
        : undefined;
    } else if (event.type === 'turn/end') {
      if (active && !inherited && !active.rejected && active.turn === event.data?.turn &&
          event.time >= active.start && active.messages.every((message) => message.time <= event.time) &&
          !['interrupted', 'forked'].includes(event.data?.reason?.kind)) {
        turns.push({ messages: active.messages, end: event.time });
      }
      active = undefined;
    } else if (event.type === 'user/message') {
      const text = (event.data?.content ?? [])
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
        .trim();
      if (active && (SUPPRESS_RE.test(text) || REVIEW_COMMANDS.some(command => text.includes(command)))) active.rejected = true;
      if (event.data?.source?.kind === 'user' && text) {
        const clean = scrub(text, { ...options, userSpeech: true });
        const message = { seq: event.seq, time: event.time, text: clean.text };
        messages.push(message);
        if (active && clean.blocked) active.rejected = true;
        if (active && !inherited && event.time >= active.start &&
            (event.surfaceOp === undefined || event.surfaceOp === 'append') &&
            !event.sourceEventSeqs?.length) {
          active.messages.push(message);
        }
      }
    }
  }
  return { messages, turns };
}

function findOverlap(text, diary) {
  let best;
  for (const run of text.matchAll(/[\p{Script=Han}]+/gu)) {
    const chars = [...run[0]];
    let offset = run.index;
    for (let start = 0; start + 6 <= chars.length; offset += chars[start].length, start += 1) {
      let length = 6;
      if (!diary.includes(chars.slice(start, start + length).join(''))) continue;
      while (length < EXCERPT_LIMIT && start + length < chars.length &&
             diary.includes(chars.slice(start, start + length + 1).join(''))) length += 1;
      const phrase = chars.slice(start, start + length).join('');
      if (!best || phrase.length > best.text.length) {
        best = { start: offset, text: phrase };
      }
    }
  }
  for (const run of text.matchAll(/[A-Za-z]+(?:['’-][A-Za-z]+)*(?:[ \t]+[A-Za-z]+(?:['’-][A-Za-z]+)*){2,}/g)) {
    const words = [...run[0].matchAll(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g)];
    for (let start = 0; start + 3 <= words.length; start += 1) {
      for (let end = start + 2; end < words.length; end += 1) {
        const phrase = run[0].slice(words[start].index, words[end].index + words[end][0].length);
        if (phrase.length > EXCERPT_LIMIT) break;
        if (phrase.replace(/[^A-Za-z]/g, '').length < 12) continue;
        const at = diary.indexOf(phrase);
        if (at >= 0 && !/[A-Za-z]/.test(diary[at - 1] ?? '') &&
            !/[A-Za-z]/.test(diary[at + phrase.length] ?? '') && (!best || phrase.length > best.text.length)) {
          best = { start: run.index + words[start].index, text: phrase };
        }
      }
    }
  }
  return best;
}

function excerpt(text, overlap) {
  const chars = [...text];
  const hitStart = [...text.slice(0, overlap.start)].length;
  const hitLength = [...overlap.text].length;
  const start = Math.max(0, hitStart - Math.floor((EXCERPT_LIMIT - hitLength) / 2));
  return chars.slice(start, start + EXCERPT_LIMIT).join('').trim();
}
