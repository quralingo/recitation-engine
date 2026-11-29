const { test } = require('node:test');
const assert = require('node:assert/strict');
const { alignWords, alignFocusedWord, DEFAULT_THRESHOLDS, TRAILING_QUIET_MS } = require('../lib/alignment');

const BAR = 0;
const config = { ...DEFAULT_THRESHOLDS, maxIncorrectEditRatio: 1 };
const expected = [
  { id: 'w1', phonemes: ['b', 'i', 's'] },
  { id: 'w2', phonemes: ['m', 'i'] },
  { id: 'w3', phonemes: ['l', 'l', 'a', 'h'] },
];
const lastTwo = expected.slice(0, 2);
const decoded = (names, { settledAll = true, isFinal = false, confidence = .99 } = {}) => ({
  text: names.join(' '), settled: names.length - (settledAll ? 0 : 1), isFinal,
  tokens: names.map((name, i) => ({ id: name === '|' ? BAR : name.charCodeAt(0), name,
    firstMs: (i + 1) * 80 - 60, peakMs: (i + 1) * 80 - 30, lastMs: (i + 1) * 80,
    confidence: name === '|' ? null : confidence })),
});
const audioEnd = d => d.tokens.at(-1).lastMs + TRAILING_QUIET_MS;

test('quiet audio closes a settled exact tail with or without earlier word bars', () => {
  for (const names of [['b','i','s','|','m','i'], ['b','i','s','m','i']]) {
    const d = decoded(names);
    const result = alignWords(lastTwo, d, BAR, config, undefined, audioEnd(d));
    assert.deepEqual(result.map(w => w.state), ['correct', 'correct']);
    assert.ok(result.every(w => w.committed));
  }
});

test('quiet-tail completion still requires enough audio, settlement and confidence', () => {
  const names = ['b','i','s','|','m','i'];
  const d = decoded(names);
  assert.equal(alignWords(lastTwo, d, BAR, config, undefined, audioEnd(d) - 1)[1].state, 'pending');
  assert.equal(alignWords(lastTwo, d, BAR, config)[1].state, 'pending');
  const tentative = decoded(names, { settledAll: false });
  assert.equal(alignWords(lastTwo, tentative, BAR, config, undefined, audioEnd(d) + 5000)[1].committed, false);
  const low = decoded(names, { confidence: .5 });
  assert.equal(alignWords(lastTwo, low, BAR, config, undefined, audioEnd(low))[1].committed, false);
});

test('quiet audio cannot complete an inexact trailing word, but final output can grade it', () => {
  const d = decoded(['b','i','s','|','m','a']);
  assert.equal(alignWords(lastTwo, d, BAR, config, undefined, audioEnd(d) + 5000)[1].state, 'pending');
  assert.equal(alignWords(lastTwo, { ...d, isFinal: true }, BAR, config)[1].state, 'incorrect');
});

test('a trailing breath is not assigned to the next word or used to revise an earlier mistake', () => {
  for (const first of ['i', 'a']) for (const isFinal of [false, true]) {
    const d = decoded(['b',first,'s','|','h','|'], { isFinal });
    const result = alignWords(expected, d, BAR, config);
    assert.equal(result[0].state, first === 'i' ? 'correct' : 'incorrect');
    assert.deepEqual(result[1].recognizedPhonemes, []);
    if (!isFinal) {
      assert.equal(result[1].state, 'pending');
      assert.equal(result[1].reason, 'not_reached');
    }
  }
});

test('words after a breath still align to their expected positions', () => {
  const d = decoded(['b','i','s','|','h','|','m','i','|']);
  const result = alignWords(expected, d, BAR, config);
  assert.deepEqual(result.slice(0, 2).map(w => w.state), ['correct', 'correct']);
  assert.equal(result[2].reason, 'not_reached');
});

test('a close live attempt and a clearly attempted final word are still graded', () => {
  for (const [names, isFinal] of [[['m','a'], false], [['m','u','u'], true]]) {
    const d = decoded(['b','i','s','|',...names,'|'], { isFinal });
    const result = alignWords(expected, d, BAR, config);
    assert.deepEqual(result[1].recognizedPhonemes, names);
    assert.equal(result[1].state, 'incorrect');
  }
});

test('focused retries also close their exact settled tail after quiet audio', () => {
  const d = decoded(['m','i']);
  const result = alignFocusedWord(expected, 'w2', d, BAR, config, undefined, audioEnd(d));
  assert.equal(result.length, 1);
  assert.equal(result[0].state, 'correct');
  assert.equal(result[0].committed, true);
});
