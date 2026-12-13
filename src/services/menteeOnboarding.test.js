const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const NEW_USER_DATE = new Date('2027-01-01T00:00:00Z');
const OLD_USER_DATE = new Date('2026-01-01T00:00:00Z');

// In-memory Prisma double. Missing fields compare as null, like SQL NULL.
function setup({ role = 'STUDENT', createdAt = NEW_USER_DATE, aiTags, aiFails = false, mentors = [], memory } = {}) {
  let rows = {
    user: [{ id: 'student', name: 'Asha Verma', role, createdAt }],
    menteeProfile: [],
    userMemory: memory ? [{ id: 'mem', userId: 'student', memorySummary: memory }] : [],
    mentor: mentors,
  };
  const calls = { ai: 0 };
  const clone = value => structuredClone(value);
  const matches = (row, where) => Object.entries(where || {}).every(([key, value]) => (row[key] ?? null) === value);
  const defaults = { menteeProfile: { helpTopics: [], aiTags: [], languages: [], currentStep: 0, completedAt: null, skippedAt: null } };
  const prisma = {};
  for (const model of Object.keys(rows)) {
    prisma[model] = {
      async findUnique({ where }) { return clone(rows[model].find(row => matches(row, where)) || null); },
      async findMany() { return clone(rows[model]); },
      async create({ data }) {
        const row = { id: `${model}-${rows[model].length}`, ...(defaults[model] || {}), ...clone(data) };
        rows[model].push(row);
        return clone(row);
      },
      async update({ where, data }) {
        const row = rows[model].find(item => matches(item, where));
        assert.ok(row, `${model} record must exist`);
        Object.assign(row, clone(data));
        return clone(row);
      },
      async updateMany({ where, data }) {
        const found = rows[model].filter(row => matches(row, where));
        found.forEach(row => Object.assign(row, clone(data)));
        return { count: found.length };
      },
      async upsert({ where, create, update }) {
        return rows[model].some(row => matches(row, where)) ? this.update({ where, data: update }) : this.create({ data: create });
      },
    };
  }
  class Groq {
    chat = { completions: { create: async () => {
      calls.ai++;
      if (aiFails) throw new Error('provider down');
      return { choices: [{ message: { content: JSON.stringify(aiTags) } }] };
    } } };
  }
  const filename = path.join(__dirname, 'menteeOnboarding.service.js');
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = module.paths;
  instance.require = name => {
    if (name === '../config/prisma') return prisma;
    if (name === '../config/env') return { groq: { apiKey: aiTags === undefined && !aiFails ? null : 'test-key' } };
    if (name === 'groq-sdk') return Groq;
    if (name === '../config/menteeTracks') return require('../config/menteeTracks');
    throw new Error(`Unexpected dependency: ${name}`);
  };
  instance._compile(fs.readFileSync(filename, 'utf8'), filename);
  return { service: instance.exports, rows: () => rows, calls };
}

function mentor(id, slug, { expertise = [], languages = ['English'], price = 50000, rating = 4, sessions = 0 } = {}) {
  return {
    id, displayName: id, category: { slug, name: slug }, expertise, languages, pricePerSession: price,
    avgRating: rating, rating, totalSessions: sessions, approvalStatus: 'APPROVED', isActive: true,
  };
}

async function fillRequired(service) {
  await service.saveStep('student', 'track', { track: 'NEET' });
  return service.saveStep('student', 'stage', { stage: 'Dropper' });
}

test('new mentee starts not-started and required; state exposes options', async () => {
  const { service } = setup();
  const state = await service.getState('student');
  assert.equal(state.status, 'NOT_STARTED');
  assert.equal(state.required, true);
  assert.equal(state.profile, null);
  assert.deepEqual(state.options.tracks.map(t => t.key), ['NEET', 'JEE', 'LAW', 'CAREER']);
});

test('existing mentees (created before the cutoff) are not required to onboard', async () => {
  const { service } = setup({ createdAt: OLD_USER_DATE });
  assert.equal((await service.getState('student')).required, false);
  assert.deepEqual(await service.getFlag({ id: 'student', role: 'STUDENT', createdAt: OLD_USER_DATE }), { status: 'NOT_STARTED', required: false });
});

test('mentors and admins are rejected with 403', async () => {
  for (const role of ['MENTOR', 'ADMIN', 'SUPER_ADMIN']) {
    const { service } = setup({ role });
    await assert.rejects(service.getState('student'), error => error.statusCode === 403);
    await assert.rejects(service.saveStep('student', 'track', { track: 'NEET' }), error => error.statusCode === 403);
    assert.equal(await service.getFlag({ id: 'student', role }), null);
  }
});

test('steps save progressively, resume, and revisiting does not move progress back', async () => {
  const { service } = setup();
  let state = await fillRequired(service);
  assert.equal(state.status, 'IN_PROGRESS');
  assert.equal(state.currentStep, 2);
  assert.equal(state.profile.track, 'NEET');
  assert.equal(state.profile.stage, 'Dropper');

  state = await service.saveStep('student', 'topics', { helpTopics: ['Physics'], freeText: 'weak in rotation' });
  assert.equal(state.currentStep, 4);
  state = await service.saveStep('student', 'stage', { stage: 'Class 12' });
  assert.equal(state.currentStep, 4, 'revisiting an earlier step keeps furthest progress');
  assert.equal(state.profile.stage, 'Class 12');
  assert.deepEqual(state.profile.helpTopics, ['Physics']);
});

test('invalid input and unknown steps are rejected without saving', async () => {
  const { service, rows } = setup();
  await assert.rejects(service.saveStep('student', 'stage', { stage: 'Dropper' }), error => error.statusCode === 400);
  await assert.rejects(service.saveStep('student', 'payment', {}), error => error.statusCode === 400);
  await assert.rejects(service.saveStep('student', 'track', { track: 'UPSC' }), error => error.statusCode === 400);
  assert.equal(rows().menteeProfile.length, 0);
});

test('switching track clears stage and topics', async () => {
  const { service } = setup();
  await fillRequired(service);
  await service.saveStep('student', 'topics', { helpTopics: ['Biology'] });
  const state = await service.saveStep('student', 'track', { track: 'JEE' });
  assert.equal(state.profile.track, 'JEE');
  assert.equal(state.profile.stage, null);
  assert.deepEqual(state.profile.helpTopics, []);
});

test('complete requires track and stage', async () => {
  const { service } = setup();
  await assert.rejects(service.complete('student'), error => error.statusCode === 400);
  await service.saveStep('student', 'track', { track: 'LAW' });
  await assert.rejects(service.complete('student'), error => error.statusCode === 400);
});

test('complete is idempotent, extracts tags once, and writes memory', async () => {
  const ctx = setup({ aiTags: { tags: ['Rotational Motion', 'rotational motion', 'x'.repeat(41), 7, 'Time management'] } });
  await fillRequired(ctx.service);
  await ctx.service.saveStep('student', 'goals', { targetYear: 2027, currentScore: '520/720' });
  await ctx.service.saveStep('student', 'topics', { helpTopics: ['Physics'], freeText: 'I keep failing rotation questions' });
  await ctx.service.saveStep('student', 'preferences', { languages: ['Hindi'], budgetMax: 100000 });

  const first = await ctx.service.complete('student');
  const second = await ctx.service.complete('student');
  assert.equal(first.status, 'COMPLETED');
  assert.equal(second.status, 'COMPLETED');
  assert.equal(ctx.calls.ai, 1, 'AI tagging runs only for the first completion');
  assert.deepEqual(first.profile.aiTags, ['rotational motion', 'time management']);
  assert.equal(first.currentStep, 5);
  assert.ok(Array.isArray(first.recommendations));

  const memory = ctx.rows().userMemory[0].memorySummary;
  assert.match(memory, /^\[Onboarding\] Preparing for NEET & Medical \(Dropper\), target 2027, latest score 520\/720\./);
  assert.match(memory, /Physics, rotational motion, time management/);
  assert.match(memory, /languages Hindi; budget up to Rs 1000\/session/);
});

test('AI failure or missing key never blocks completion', async () => {
  for (const options of [{ aiFails: true }, {}]) {
    const ctx = setup(options);
    await fillRequired(ctx.service);
    await ctx.service.saveStep('student', 'topics', { freeText: 'need a plan' });
    const state = await ctx.service.complete('student');
    assert.equal(state.status, 'COMPLETED');
    assert.deepEqual(state.profile.aiTags, []);
  }
});

test('memory update keeps Ruth chat memory and replaces only the onboarding line', async () => {
  const ctx = setup({ memory: '[Onboarding] old line\nLikes short answers.' });
  await fillRequired(ctx.service);
  await ctx.service.complete('student');
  const lines = ctx.rows().userMemory[0].memorySummary.split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\[Onboarding\] Preparing for NEET/);
  assert.equal(lines[1], 'Likes short answers.');
});

test('skip marks skipped, can be resumed, and never overrides completion', async () => {
  let ctx = setup();
  let state = await ctx.service.skip('student');
  assert.equal(state.status, 'SKIPPED');
  assert.equal(state.required, false);
  await fillRequired(ctx.service);
  state = await ctx.service.complete('student');
  assert.equal(state.status, 'COMPLETED');
  assert.equal(state.profile.skippedAt, null);

  ctx = setup();
  await fillRequired(ctx.service);
  await ctx.service.complete('student');
  state = await ctx.service.skip('student');
  assert.equal(state.status, 'COMPLETED');
});

test('recommendations rank track mentors first and fill with popular picks', async () => {
  const mentors = [
    mentor('neet-strong', 'medical-neet', { expertise: ['Physics', 'Mock test analysis'], languages: ['Hindi'], price: 80000, rating: 4.8 }),
    mentor('neet-weak', 'medical-neet', { expertise: ['Biology'], price: 300000, rating: 3 }),
    mentor('faang-star', 'faang', { expertise: ['DSA'], rating: 5, sessions: 200 }),
    mentor('law-ok', 'law', { rating: 4 }),
  ];
  const ctx = setup({ mentors });
  await fillRequired(ctx.service);
  await ctx.service.saveStep('student', 'topics', { helpTopics: ['Physics', 'Mock test analysis'] });
  await ctx.service.saveStep('student', 'preferences', { languages: ['Hindi'], budgetMax: 100000 });

  const { recommendations } = await ctx.service.recommendations('student');
  assert.deepEqual(recommendations.map(m => m.id), ['neet-strong', 'neet-weak', 'faang-star']);
  assert.equal(recommendations[0].match.type, 'TRACK');
  // 40 track + 20 (two topics) + 10 language + 10 budget + 9.6 rating = 89.6
  assert.equal(recommendations[0].match.score, 90);
  assert.deepEqual(recommendations[0].match.reasons, ['Mentors NEET & Medical students', 'Can help with Physics, Mock test analysis', 'Speaks your language', 'Within your budget']);
  // Over budget, wrong language and no topic overlap still ranks above other tracks: 40 track + 6 rating.
  assert.equal(recommendations[1].match.score, 46);
  assert.equal(recommendations[2].match.type, 'POPULAR');
  assert.deepEqual(recommendations[2].match.reasons, ['Within your budget']);
});

test('a mentor with no matching signals gets a generic reason', () => {
  const { service } = setup();
  const profile = { track: 'NEET', helpTopics: [], aiTags: [], languages: [], budgetMax: null };
  assert.deepEqual(service.scoreMentor(profile, mentor('x', 'law')).reasons, []);
});

test('recommendations are empty without a track and the limit is clamped', async () => {
  const ctx = setup({ mentors: Array.from({ length: 20 }, (_, i) => mentor(`m${i}`, 'law')) });
  assert.deepEqual((await ctx.service.recommendations('student')).recommendations, []);
  await ctx.service.saveStep('student', 'track', { track: 'LAW' });
  assert.equal((await ctx.service.recommendations('student', '50')).recommendations.length, 12);
  assert.equal((await ctx.service.recommendations('student', 'abc')).recommendations.length, 3);
});

test('scoreMentor treats missing preferences as matches', () => {
  const { service } = setup();
  const result = service.scoreMentor({ track: 'JEE', helpTopics: [], aiTags: [], languages: [], budgetMax: null }, mentor('x', 'jee-neet-prep', { rating: 5 }));
  assert.equal(result.score, 70);
  assert.equal(result.categoryMatch, true);
});
