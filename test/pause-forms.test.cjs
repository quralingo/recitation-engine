const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { alignWords, alignFocusedWord, PAUSE_GAP_MS } = require('../lib/alignment');
const { createHafsReferenceProvider } = require('../lib/reference');
const { RecitationEngine } = require('../lib/engine');

const BAR = 1;
const root = path.resolve(__dirname, '../mobile-reference');
const fatiha = JSON.parse(fs.readFileSync(path.join(root, 'surahs/001.json')));
const model = { version: '4.0.0', build: 'test', tokens: fatiha.vocabulary, blank: 0, wordBar: 1, referenceAvailable: false, calibration: null };
const provider = createHafsReferenceProvider(fatiha);
const ayah = n => provider.resolveAyah({ surah: 1, ayah: n }, model);
const split = text => text.match(/aa|ii|uu|./gu);

/** Heard words as tj3 strings; pausesAfter lists word positions followed by a stop. */
function heard(words, { pausesAfter = [], isFinal = true, confidence = .99 } = {}) {
  const tokens = [];
  let ms = 0;
  words.forEach((word, w) => {
    if (w) {
      const last = tokens.at(-1);
      tokens.push({ ...last, id: BAR, name: '|', confidence: null });
      ms += pausesAfter.includes(w - 1) ? PAUSE_GAP_MS + 100 : 20;
    }
    for (const name of split(word)) {
      tokens.push({ id: fatiha.vocabulary.indexOf(name), name, firstMs: ms, peakMs: ms + 30, lastMs: ms + 60, confidence });
      ms += 80;
    }
  });
  return { text: tokens.map(t => t.name).join(' '), tokens, settled: tokens.length, isFinal };
}

test('the bundled reference carries G2P-rendered stop and start forms', () => {
  const [rahman, raheem] = ayah(3);
  assert.equal(rahman.phonemes.join(''), 'ءaرaحمaaنi');
  assert.deepEqual(rahman.forms, [{ kind: 'stop', phonemes: split('ءaرaحمaaن') }]);
  assert.equal(raheem.phonemes.join(''), 'رaحiiم');
  assert.deepEqual(raheem.forms, [{ kind: 'start', phonemes: split('ءaرaحiiم') }]);
  // Waqf can restore what connected speech shortens: ٱهْدِنَا ends in a long vowel at a stop.
  assert.equal(ayah(6)[0].forms.find(f => f.kind === 'stop').phonemes.at(-1), 'aa');
});

test('every bundled form decodes and the totals match the manifest', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json')));
  const totals = { stop: 0, start: 0, isolated: 0 };
  for (let s = 1; s <= 114; s++) {
    const b = JSON.parse(fs.readFileSync(path.join(root, 'surahs', `${String(s).padStart(3, '0')}.json`)));
    const p = createHafsReferenceProvider(b);
    for (const n of Object.keys(b.ayahs)) for (const word of p.resolveAyah({ surah: s, ayah: Number(n) }, model)) {
      for (const form of word.forms ?? []) {
        totals[form.kind]++;
        assert.notDeepEqual(form.phonemes, word.phonemes);
      }
    }
  }
  assert.deepEqual(totals, { stop: manifest.counts.stopForms, start: manifest.counts.startForms, isolated: manifest.counts.isolatedForms });
});

test('a focused retry said on its own is correct in its stop or start form', () => {
  const words = ayah(3);
  const [stop] = alignFocusedWord(words, '1:3:1', heard(['ءaرaحمaaن']), BAR);
  assert.equal(stop.state, 'correct'); assert.equal(stop.matchedForm, 'stop'); assert.equal(stop.committed, true);
  const [start] = alignFocusedWord(words, '1:3:2', heard(['ءaرaحiiم']), BAR);
  assert.equal(start.state, 'correct'); assert.equal(start.matchedForm, 'start');
  // Before pause forms, the same correct retry could not be judged correct.
  const plain = words.map(({ forms, ...w }) => w);
  assert.notEqual(alignFocusedWord(plain, '1:3:1', heard(['ءaرaحمaaن']), BAR)[0].state, 'correct');
});

test('an isolated form needs a stop on both sides of the retry word', () => {
  const words = ayah(1);
  const allah = words[1];
  const isolated = allah.forms.find(f => f.kind === 'isolated').phonemes.join('');
  const [alone] = alignFocusedWord(words, allah.id, heard([isolated]), BAR);
  assert.equal(alone.state, 'correct'); assert.equal(alone.matchedForm, 'isolated');
  const [joined] = alignFocusedWord(words, allah.id, heard(['بiسمi', isolated]), BAR);
  assert.notEqual(joined.state, 'correct');
  const [paused] = alignFocusedWord(words, allah.id, heard(['بiسمi', isolated], { pausesAfter: [0] }), BAR);
  assert.equal(paused.state, 'correct'); assert.equal(paused.matchedForm, 'isolated');
});

test('a mid-ayah stop is accepted only when the audio actually pauses', () => {
  const words = ayah(2);
  const spoken = ['ءaلحaمدu', 'لiلaaه', 'رaبi', 'لعaaلaمiiن'];
  const stopped = alignWords(words, heard(spoken, { pausesAfter: [1] }), BAR);
  assert.deepEqual(stopped.map(w => w.state), ['correct', 'correct', 'correct', 'correct']);
  assert.equal(stopped[1].matchedForm, 'stop');
  assert.equal(stopped[0].matchedForm, undefined);
  // Without a pause, dropping the final vowel is still a mistake in connected recitation.
  const connected = alignWords(words, heard(spoken), BAR);
  assert.equal(connected[1].state, 'incorrect');
  assert.equal(connected[1].matchedForm, undefined);
});

test('a start form in connected speech is not accepted', () => {
  const words = ayah(1);
  const start = words[1].forms.find(f => f.kind === 'start').phonemes.join('');
  const rest = words.slice(2).map(w => w.phonemes.join(''));
  assert.notEqual(alignWords(words, heard(['بiسمi', start, ...rest]), BAR)[1].state, 'correct');
  const resumed = alignWords(words, heard(['بiسمi', start, ...rest], { pausesAfter: [0] }), BAR);
  assert.equal(resumed[1].state, 'correct'); assert.equal(resumed[1].matchedForm, 'start');
});

test('a stop form at the live edge waits for the stream to settle', () => {
  const words = ayah(3);
  const live = heard(['ءaرaحمaaن'], { isFinal: false });
  const [pending] = alignFocusedWord(words, '1:3:1', live, BAR);
  assert.equal(pending.state, 'pending'); assert.equal(pending.committed, false);
  const [vad] = alignFocusedWord(words, '1:3:1', live, BAR, undefined, live.tokens.at(-1).lastMs);
  assert.equal(vad.state, 'correct'); assert.equal(vad.matchedForm, 'stop');
});

test('the provider rejects malformed form entries', () => {
  const withForms = forms => ({ ...fatiha, forms: { 3: forms } });
  for (const bad of [[[0, 0, 9, 1]], [[0, 3, 0, 0, 2]], [[0, 0, 0, 0, 37]], [[0, 0, 8, 0], [0, 0, 7, 0]],
    [[0, 0, 9, 0]], [[0, 0, 0, 0]], [[5, 0, 0, 0, 2]], 'nope']) {
    assert.throws(() => createHafsReferenceProvider(withForms(bad)), /form/i, JSON.stringify(bad));
  }
  assert.throws(() => createHafsReferenceProvider({ ...fatiha, forms: { 99: [] } }), /unknown ayah/);
});

test('the engine validates caller-supplied forms and keeps valid ones', async () => {
  const info = { version: '4.0.0', build: 'test', tokens: ['blank', '|', 'a', 'b'], blank: 0, wordBar: 1, referenceAvailable: false, calibration: null };
  const bridge = { configure: async () => {}, loadModel: async () => info, reference: async () => [],
    start: async () => {}, pushAudio: async () => {}, cancel: async () => {}, stop: async () => undefined, showSharingSettings: async () => {} };
  const engine = new RecitationEngine(bridge, { referenceProvider: 'sdk' });
  await engine.configure({ apiKey: 'test' });
  const word = forms => [{ id: 'w', phonemes: ['b', 'a'], forms }];
  for (const forms of [[{ kind: 'stop', phonemes: [] }], [{ kind: 'pause', phonemes: ['b'] }],
    [{ kind: 'stop', phonemes: ['b'] }, { kind: 'stop', phonemes: ['b', 'a', 'a'] }], [{ kind: 'stop', phonemes: ['|'] }], 'stop']) {
    await assert.rejects(engine.start({ expected: word(forms) }), /forms/, JSON.stringify(forms));
  }
  const id = await engine.start({ expected: word([{ kind: 'stop', phonemes: ['b'] }]) });
  let result; engine.onResult(r => { result = r; });
  engine.acceptChunk({ sessionId: id, index: 0, startMs: 0, endMs: 40, backend: 'cpu', heads: [],
    decoded: { text: 'b', settled: 1, isFinal: true, tokens: [{ id: 3, name: 'b', firstMs: 0, peakMs: 0, lastMs: 40, confidence: .99 }] } });
  assert.equal(result.words[0].state, 'correct'); assert.equal(result.words[0].matchedForm, 'stop');
});
