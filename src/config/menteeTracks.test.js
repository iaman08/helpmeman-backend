const test = require('node:test');
const assert = require('node:assert/strict');
const { TRACKS, TRACK_KEYS, validateStep, isReadyToComplete } = require('./menteeTracks');

const NOW = new Date('2026-12-13T00:00:00Z');
const KNOWN_CATEGORIES = ['medical-neet', 'jee-neet-prep', 'law', 'general-mentorship', 'campus-placements', 'faang'];
const rejects = (fn, pattern) => assert.throws(fn, error => error.statusCode === 400 && (!pattern || pattern.test(error.message)));

test('every track maps to existing categories and has unique options', () => {
  assert.deepEqual(TRACK_KEYS, ['NEET', 'JEE', 'LAW', 'CAREER']);
  for (const [key, track] of Object.entries(TRACKS)) {
    assert.ok(track.categorySlugs.length, `${key} needs a category`);
    for (const slug of track.categorySlugs) assert.ok(KNOWN_CATEGORIES.includes(slug), `${key}: unknown category ${slug}`);
    for (const list of ['stages', 'topics']) {
      assert.ok(track[list].length, `${key} needs ${list}`);
      assert.equal(new Set(track[list]).size, track[list].length, `${key} has duplicate ${list}`);
    }
  }
});

test('track step accepts known tracks and resets track-specific answers on switch', () => {
  rejects(() => validateStep('track', { track: 'UPSC' }), /preparing for/);
  assert.deepEqual(validateStep('track', { track: 'JEE' }, { track: 'NEET', stage: 'Dropper' }), { track: 'JEE', stage: null, helpTopics: [] });
  assert.deepEqual(validateStep('track', { track: 'NEET' }, { track: 'NEET', stage: 'Dropper' }), { track: 'NEET' });
  assert.deepEqual(validateStep('track', { track: 'LAW' }), { track: 'LAW', stage: null, helpTopics: [] });
});

test('stage step requires a track and a stage from that track', () => {
  rejects(() => validateStep('stage', { stage: 'Class 12' }, {}), /track first/);
  rejects(() => validateStep('stage', { stage: 'Law student' }, { track: 'NEET' }), /stage/);
  assert.deepEqual(validateStep('stage', { stage: 'Dropper' }, { track: 'NEET' }), { stage: 'Dropper' });
});

test('goals step validates the target year range and score length', () => {
  assert.deepEqual(validateStep('goals', {}, { track: 'NEET' }, NOW), { targetYear: null, currentScore: null });
  assert.deepEqual(validateStep('goals', { targetYear: '', currentScore: '   ' }, {}, NOW), { targetYear: null, currentScore: null });
  assert.deepEqual(validateStep('goals', { targetYear: '2027', currentScore: ' 540/720 ' }, {}, NOW), { targetYear: 2027, currentScore: '540/720' });
  rejects(() => validateStep('goals', { targetYear: 2025 }, {}, NOW), /2026 and 2032/);
  rejects(() => validateStep('goals', { targetYear: 2033 }, {}, NOW), /2026 and 2032/);
  rejects(() => validateStep('goals', { targetYear: 2027.5 }, {}, NOW));
  rejects(() => validateStep('goals', { currentScore: 'x'.repeat(101) }, {}, NOW), /under 100/);
  rejects(() => validateStep('goals', { currentScore: 540 }, {}, NOW), /text/);
});

test('topics step only accepts topics from the chosen track', () => {
  assert.deepEqual(
    validateStep('topics', { helpTopics: ['Physics', ' Physics', 'Biology'], freeText: ' weak in organic ' }, { track: 'NEET' }),
    { helpTopics: ['Physics', 'Biology'], freeText: 'weak in organic' },
  );
  assert.deepEqual(validateStep('topics', {}, { track: 'CAREER' }), { helpTopics: [], freeText: null });
  rejects(() => validateStep('topics', { helpTopics: ['Legal reasoning'] }, { track: 'NEET' }), /available options/);
  rejects(() => validateStep('topics', { helpTopics: 'Physics' }, { track: 'NEET' }), /list/);
  rejects(() => validateStep('topics', { helpTopics: [1] }, { track: 'NEET' }), /list/);
  rejects(() => validateStep('topics', { helpTopics: [] }, {}), /track first/);
  rejects(() => validateStep('topics', { freeText: 'x'.repeat(1001) }, { track: 'NEET' }), /under 1000/);
});

test('preferences step validates budget and languages', () => {
  assert.deepEqual(validateStep('preferences', {}), { languages: [], budgetMax: null });
  assert.deepEqual(validateStep('preferences', { languages: ['Hindi', 'English'], budgetMax: 100000 }), { languages: ['Hindi', 'English'], budgetMax: 100000 });
  assert.deepEqual(validateStep('preferences', { budgetMax: null }), { languages: [], budgetMax: null });
  rejects(() => validateStep('preferences', { budgetMax: 75000 }), /budget/);
  rejects(() => validateStep('preferences', { budgetMax: '100000' }), /budget/);
  rejects(() => validateStep('preferences', { languages: ['Klingon'] }), /available options/);
});

test('unknown steps and non-object input are rejected', () => {
  rejects(() => validateStep('payment', {}), /Unknown/);
  rejects(() => validateStep('track', null), /Invalid/);
  rejects(() => validateStep('track', ['NEET']), /Invalid/);
  rejects(() => validateStep('track', 'NEET'), /Invalid/);
});

test('onboarding is ready only with a track and a stage from that track', () => {
  assert.equal(isReadyToComplete(null), false);
  assert.equal(isReadyToComplete({}), false);
  assert.equal(isReadyToComplete({ track: 'NEET' }), false);
  assert.equal(isReadyToComplete({ track: 'NEET', stage: 'Law student' }), false);
  assert.equal(isReadyToComplete({ track: 'LAW', stage: 'Law student' }), true);
});
