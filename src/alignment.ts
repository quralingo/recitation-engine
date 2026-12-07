import type { Decoded, ExpectedWord, Thresholds, Token, WordFeedback, WordFormKind } from './types';

export const DEFAULT_THRESHOLDS: Readonly<Thresholds> = Object.freeze({
  correctConfidence: .90, incorrectConfidence: .95, maxIncorrectEditRatio: .34,
});

// A heard segment at the live end of the stream (often a breath) only counts
// as an attempt at a word when it is reasonably close to it; otherwise it
// stays unmatched until more audio or the final result arrives.
export const TRAILING_PAIR_MAX = 0.5;
// Close an exactly matched last word once the decoder has settled it and this
// much more audio has arrived with no new tokens.
export const TRAILING_QUIET_MS = 600;
// Silence between two heard words long enough to count as a stop (waqf). Pause
// forms of a word are accepted only next to such a stop or the stream's edge.
export const PAUSE_GAP_MS = 400;

const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((p, i) => p === b[i]);
const variants = (word: ExpectedWord) => [word.phonemes, ...(word.forms ?? []).map(form => form.phonemes)];

/** Token indexes (into the bounded stream) that start or end at a stop. */
interface Pauses { after: ReadonlySet<number>; before: ReadonlySet<number> }
function pauses(decoded: Decoded, bar: number | null, endMs?: number, audioEndMs?: number): Pauses {
  const after = new Set<number>(), before = new Set<number>();
  const tokens = decoded.tokens;
  let previous = -1;
  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index]!.id === bar) continue;
    const gap = previous < 0 ? Infinity : tokens[index]!.firstMs - tokens[previous]!.lastMs;
    if (gap >= PAUSE_GAP_MS) { before.add(index); if (previous >= 0) after.add(previous); }
    previous = index;
  }
  if (previous >= 0) {
    const last = tokens[previous]!;
    const settled = decoded.settled >= tokens.length;
    if (decoded.isFinal || settled && ((endMs !== undefined && Number.isFinite(endMs) && endMs >= last.lastMs) ||
      (audioEndMs !== undefined && Number.isFinite(audioEndMs) && audioEndMs - last.lastMs >= TRAILING_QUIET_MS))) after.add(previous);
  }
  return { after, before };
}
function pauseFormFits(kind: WordFormKind, heard: HeardWord, pause: Pauses): boolean {
  const stop = pause.after.has(heard.indexes.at(-1)!), start = pause.before.has(heard.indexes[0]!);
  return kind === 'stop' ? stop : kind === 'start' ? start : stop && start;
}

export function thresholds(input: Partial<Thresholds> = {}): Thresholds {
  const t = { ...DEFAULT_THRESHOLDS, ...input };
  for (const value of Object.values(t)) {
    if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error('Thresholds must be in 0..1');
  }
  if (t.incorrectConfidence < t.correctConfidence) throw new Error('incorrectConfidence must be >= correctConfidence');
  return t;
}

interface HeardWord { tokens: Token[]; indexes: number[]; closed: boolean; settled: boolean }
function split(decoded: Decoded, bar: number | null): HeardWord[] {
  const result: HeardWord[] = [];
  let tokens: Token[] = [], indexes: number[] = [];
  const flush = (closed: boolean, boundaryIndex: number) => {
    if (tokens.length) result.push({ tokens, indexes, closed,
      settled: decoded.isFinal || (closed && boundaryIndex < decoded.settled) });
    tokens = []; indexes = [];
  };
  decoded.tokens.forEach((t, i) => {
    if (t.id === bar) flush(true, i);
    else { tokens.push(t); indexes.push(i); }
  });
  flush(decoded.isFinal, decoded.tokens.length - 1);
  return result;
}
export function editDistance(a: readonly string[], b: readonly string[]): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < b.length; j++) next[j + 1] = Math.min(
      next[j]! + 1, row[j + 1]! + 1, row[j]! + (a[i] === b[j] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}

/** Global word alignment with a free unrecited suffix. Equal-cost paths suppress judgments. */
function align(expected: readonly ExpectedWord[], decoded: Decoded,
  bar: number | null, config: Thresholds, pause: Pauses): WordFeedback[] {
  const heard = split(decoded, bar);
  const n = expected.length, m = heard.length;
  const costs = Array.from({length: n + 1}, () => new Array<number>(m + 1).fill(Infinity));
  const ways = Array.from({length: n + 1}, () => new Array<number>(m + 1).fill(0));
  const ops = Array.from({length: n + 1}, () => new Array<string>(m + 1).fill(''));
  costs[0]![0] = 0; ways[0]![0] = 1;
  // Pairing uses connected phonemes: a pause form is within a sound or two of its word, so
  // it pairs the same way, and comparing every form here would double the per-chunk cost.
  const heardNames = heard.map(h => h.tokens.map(t => t.name));
  const distance = (i: number, j: number) => editDistance(expected[i]!.phonemes, heardNames[j]!) /
    Math.max(expected[i]!.phonemes.length, heardNames[j]!.length, 1);
  // How many expected words can be pronounced as each exact sequence (connected or pause form).
  const spellings = new Map<string, number>();
  for (const word of expected) for (const key of new Set(variants(word).map(v => v.join('\u0001'))))
    spellings.set(key, (spellings.get(key) ?? 0) + 1);
  for (let i = 0; i <= n; i++) for (let j = 0; j <= m; j++) {
    if (!i && !j) continue;
    const candidates: [number, string, number][] = [];
    if (i) candidates.push([costs[i - 1]![j]! + 1, 'delete', ways[i - 1]![j]!]);
    if (j) candidates.push([costs[i]![j - 1]! + 1, 'insert', ways[i]![j - 1]!]);
    if (i && j) {
      const d = distance(i - 1, j - 1);
      // A one-sound trailing segment (a breath) stays unmatched even in the final result.
      if (j < m || d <= TRAILING_PAIR_MAX || (decoded.isFinal && heard[j - 1]!.tokens.length > 1))
        candidates.push([costs[i - 1]![j - 1]! + d, 'pair', ways[i - 1]![j - 1]!]);
    }
    const best = Math.min(...candidates.map(c => c[0]));
    const winners = candidates.filter(c => Math.abs(c[0] - best) < 1e-9);
    costs[i]![j] = best; ops[i]![j] = winners[0]![1];
    ways[i]![j] = Math.min(2, winners.reduce((s, c) => s + c[2], 0));
  }
  const endpoints = Array.from({length: n + 1}, (_, i) => i);
  const best = Math.min(...endpoints.map(i => costs[i]![m]!));
  const winners = endpoints.filter(i => Math.abs(costs[i]![m]! - best) < 1e-9);
  let i = winners[0]!, j = m;
  const ambiguous = winners.length > 1 || ways[i]![j]! > 1;
  const pairs = new Map<number, number>();
  const deleted = new Set<number>();
  while (i || j) {
    const op = ops[i]![j];
    if (op === 'pair') { pairs.set(--i, --j); }
    else if (op === 'delete') deleted.add(--i);
    else if (op === 'insert') --j;
    else break;
  }
  return expected.map((word, wi): WordFeedback => {
    const hi = pairs.get(wi), h = hi === undefined ? undefined : heard[hi];
    const base = { id: word.id, text: word.text, expectedPhonemes: word.phonemes,
      recognizedPhonemes: h?.tokens.map(t => t.name) ?? [],
      startMs: h?.tokens[0]?.firstMs ?? null, endMs: h?.tokens.at(-1)?.lastMs ?? null,
      confidence: h && h.tokens.every(t => t.confidence !== null && Number.isFinite(t.confidence))
        ? Math.min(...h.tokens.map(t => t.confidence!)) : null };
    if (!h) return { ...base, state: deleted.has(wi) || decoded.isFinal ? 'uncertain' : 'pending', committed: false,
      reason: deleted.has(wi) || decoded.isFinal ? 'missing_audio' : 'not_reached' };
    const heardNames = base.recognizedPhonemes;
    // A pause form counts only beside the matching pause; otherwise judge the connected form,
    // so dropping a vowel inside connected recitation is still a mistake.
    const matchedForm = same(word.phonemes, heardNames) ? undefined
      : word.forms?.find(form => same(form.phonemes, heardNames) && pauseFormFits(form.kind, h, pause))?.kind;
    const ratio = matchedForm ? 0 : editDistance(word.phonemes, heardNames) / Math.max(word.phonemes.length, 1);
    const exactUnique = ratio === 0 && spellings.get(heardNames.join('\u0001')) === 1;
    const state = ambiguous && !exactUnique ? 'uncertain' : base.confidence === null ? 'uncertain'
      : ratio === 0 && base.confidence >= config.correctConfidence ? 'correct'
      : ratio > 0 && ratio <= config.maxIncorrectEditRatio && base.confidence >= config.incorrectConfidence ? 'incorrect' : 'uncertain';
    const form = matchedForm && state === 'correct' ? { matchedForm } : {};
    if (!h.settled) return { ...base, ...form, state: 'pending', committed: false, provisionalState: state, reason: 'provisional' };
    return { ...base, ...form, state, committed: state !== 'uncertain', reason: ambiguous && !exactUnique ? 'alignment_ambiguous'
      : state === 'correct' ? 'match' : state === 'incorrect' ? 'substitution' : 'low_confidence' };
  });
}

/** Recover boundaries from exact reference anchors and actual pauses, never
 * from a guessed Arabic transcription. An error must not disable later anchors.
 * endMs is supplied only after SDK VAD reports an utterance end. A settled,
 * exact tail may also close after enough subsequent audio without new phones;
 * internal timestamp gaps alone can be sustained vowels, not silence.
 */
function exactBoundaries(expected: readonly ExpectedWord[], decoded: Decoded, bar: number | null, endMs?: number,
  audioEndMs?: number): Decoded {
  if (bar === null || !decoded.tokens.length) return decoded;
  // SDK VAD has already established silence. Do not require a second delay.
  const paused = endMs !== undefined && Number.isFinite(endMs) &&
    endMs >= decoded.tokens.at(-1)!.lastMs && decoded.settled >= decoded.tokens.length;
  // Also handle absent/delayed VAD events while audio continues arriving.
  const lastToken = decoded.tokens.at(-1)!;
  const quiet = audioEndMs !== undefined && Number.isFinite(audioEndMs) && lastToken.id !== bar &&
    decoded.settled >= decoded.tokens.length && audioEndMs - lastToken.lastMs >= TRAILING_QUIET_MS;
  if (decoded.tokens.some(t => t.id === bar)) {
    const last = decoded.tokens.at(-1)!;
    let lastBar = -1;
    decoded.tokens.forEach((t, i) => { if (t.id === bar) lastBar = i; });
    const tail = decoded.tokens.slice(lastBar + 1).map(t => t.name);
    const tailExact = quiet && expected.some(word => [word.phonemes, ...(word.forms ?? [])
      .filter(form => form.kind !== 'start').map(form => form.phonemes)].some(v => same(v, tail)));
    if ((!paused && !tailExact) || last.id === bar) return decoded;
    return { ...decoded, tokens: [...decoded.tokens, { ...last, id: bar, name: '|', confidence: null }],
      settled: decoded.settled + 1 };
  }
  const boundaries = new Set<number>();
  const names = decoded.tokens.map(token => token.name);
  const phones = expected.flatMap(word => word.phonemes);
  const wholePrefix = names.length <= phones.length && names.every((name, i) => name === phones[i]);
  for (const word of expected) {
    if (word.phonemes.length < 2 && !wholePrefix) continue;
    for (let start = 0; start + word.phonemes.length <= names.length; start++) {
      if (!word.phonemes.every((phone, i) => phone === names[start + i])) continue;
      // Do not cut a longer reference word at an embedded shorter word.
      const end = start + word.phonemes.length;
      // That includes a pause form such as a start form ءa + word: the whole form was said.
      const embedded = expected.some(other => variants(other).some(outer => outer.length > word.phonemes.length &&
        outer.some((_, offset) => {
          const outerStart = start - offset;
          return outerStart >= 0 && outerStart + outer.length <= names.length &&
            outer.every((phone, i) => phone === names[outerStart + i]);
        })));
      if (!embedded) { if (start > 0) boundaries.add(start); boundaries.add(end); }
    }
  }
  if (paused) boundaries.add(decoded.tokens.length);
  const closeTail = paused || (quiet && boundaries.has(decoded.tokens.length));
  const tokens: Token[] = [];
  let settled = 0;
  decoded.tokens.forEach((token, i) => {
    tokens.push(token);
    if (i < decoded.settled) settled++;
    if (boundaries.has(i + 1) && (i + 1 < decoded.tokens.length || decoded.isFinal || closeTail)) {
      tokens.push({ ...token, id: bar, name: '|', confidence: null });
      if (i + 1 < decoded.settled || decoded.isFinal || closeTail) settled++;
    }
  });
  return { ...decoded, tokens, settled };
}

/** Tentative phones cannot influence a committed alignment. */
export function alignWords(expected: readonly ExpectedWord[], decoded: Decoded,
  bar: number | null, config: Thresholds = DEFAULT_THRESHOLDS, endMs?: number, audioEndMs?: number): WordFeedback[] {
  return alignStream(expected, decoded, bar, config, endMs, audioEndMs);
}

function alignStream(expected: readonly ExpectedWord[], decoded: Decoded, bar: number | null, config: Thresholds,
  endMs?: number, audioEndMs?: number, pausesFor?: (bounded: Decoded) => Pauses): WordFeedback[] {
  decoded = exactBoundaries(expected, decoded, bar, endMs, audioEndMs);
  const pause = pausesFor ? pausesFor(decoded) : pauses(decoded, bar, endMs, audioEndMs);
  const full = align(expected, decoded, bar, config, pause);
  if (decoded.isFinal) return full;
  let lastBoundary = -1;
  for (let i = 0; i < decoded.settled; i++) if (decoded.tokens[i]?.id === bar) lastBoundary = i;
  const settled = align(expected, { ...decoded, tokens: decoded.tokens.slice(0, lastBoundary + 1),
    settled: lastBoundary + 1 }, bar, config, pause);
  return full.map((word, i) => {
    const stable = settled[i]!;
    if (stable.state !== 'pending') return stable;
    return { ...word, state: 'pending', committed: false, provisionalState: word.provisionalState ??
      (word.state === 'pending' ? undefined : word.state), reason: word.reason === 'not_reached' ? 'not_reached' : 'provisional' };
  });
}

/** Locate one retry word among optional spoken neighbours; never grade neighbours. */
export function alignFocusedWord(expected: readonly ExpectedWord[], targetId: string,
  decoded: Decoded, bar: number | null, config: Thresholds = DEFAULT_THRESHOLDS, endMs?: number,
  audioEndMs?: number): WordFeedback[] {
  const target = expected.find(word => word.id === targetId)!;
  const bounded = exactBoundaries(expected, decoded, bar, endMs, audioEndMs);
  const heard = split(bounded, bar);
  if (!heard.length) return alignWords([target], decoded, bar, config, endMs, audioEndMs);
  const candidates = heard.map(word => ({ word, cost: Math.min(...variants(target).map(phonemes =>
    editDistance(phonemes, word.tokens.map(t => t.name)) / Math.max(phonemes.length, word.tokens.length, 1))) }));
  const best = Math.min(...candidates.map(candidate => candidate.cost));
  const winners = candidates.filter(candidate => candidate.cost === best);
  const selected = winners[0]!.word;
  // Pauses come from the whole take: the retry word's neighbours decide whether it was said alone.
  const pause = pauses(bounded, bar, endMs, audioEndMs);
  const pausesFor = (sub: Decoded): Pauses => {
    const after = new Set<number>(), before = new Set<number>();
    let k = 0;
    sub.tokens.forEach((token, i) => {
      if (token.id === bar) return;
      const index = selected.indexes[k++]!;
      if (pause.after.has(index)) after.add(i);
      if (pause.before.has(index)) before.add(i);
    });
    return { after, before };
  };
  const result = alignStream([target], { ...decoded, tokens: selected.tokens,
    settled: selected.settled ? selected.tokens.length : 0,
    isFinal: decoded.isFinal || selected.settled }, bar, config, undefined, undefined, pausesFor)[0]!;
  if (winners.length > 1) return [{ ...result, state: 'uncertain', committed: false,
    provisionalState: undefined, reason: 'alignment_ambiguous' }];
  return [result];
}
