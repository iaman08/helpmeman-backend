const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { setup, loadController, response } = require('../services/onboardingTestFixture');

function loadMenteeController(service) {
  const filename = path.join(__dirname, 'menteeOnboarding.controller.js');
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = module.paths;
  instance.require = name => {
    if (name === '../services/menteeOnboarding.service') return service;
    throw new Error(`Unexpected dependency: ${name}`);
  };
  instance._compile(fs.readFileSync(filename, 'utf8'), filename);
  return instance.exports;
}

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

test('mentee controller passes step data through and returns service state', async () => {
  const calls = [];
  const controller = loadMenteeController({
    async saveStep(userId, step, data) { calls.push([userId, step, data]); return { status: 'IN_PROGRESS' }; },
    async recommendations(userId, limit) { calls.push([userId, limit]); return { recommendations: [] }; },
  });
  let res = response();
  await controller.saveStep({ user: { id: 'u1' }, body: { step: 'track', data: { track: 'NEET' } } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { status: 'IN_PROGRESS' });
  res = response();
  await controller.recommendations({ user: { id: 'u1' }, query: { limit: '5' } }, res);
  assert.deepEqual(calls, [['u1', 'track', { track: 'NEET' }], ['u1', '5']]);
});

test('mentee controller maps validation and role errors to their status codes', async () => {
  const controller = loadMenteeController({
    async saveStep() { throw httpError(400, 'Choose your current stage'); },
    async getState() { throw httpError(403, 'Mentee onboarding is only available to mentee accounts'); },
  });
  let res = response();
  await controller.saveStep({ user: { id: 'u1' }, body: {} }, res);
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, { error: 'Choose your current stage' });
  res = response();
  await controller.status({ user: { id: 'u1' } }, res);
  assert.equal(res.statusCode, 403);
});

test('mentee controller hides internal error details', async (t) => {
  t.mock.method(console, 'error', () => {});
  const controller = loadMenteeController({ async complete() { throw new Error('connection refused at 10.0.0.5'); } });
  const res = response();
  await controller.complete({ user: { id: 'u1' } }, res);
  assert.equal(res.statusCode, 500);
  assert.doesNotMatch(res.body.error, /10\.0\.0\.5/);
});

async function studentSignup(menteeService) {
  const ctx = setup();
  ctx.rows().user.length = 0;
  const extra = menteeService ? { '../services/menteeOnboarding.service': menteeService } : {};
  const controller = loadController('auth', ctx, {
    '../config/supabase': { auth: {
      admin: { createUser: async () => ({ data: { user: { id: 'student' } } }) },
      signInWithPassword: async () => ({ data: { user: { id: 'student' }, session: { access_token: 'access', refresh_token: 'refresh' } } }),
    } },
    ...extra,
  });
  const res = response();
  await controller.verifySignupOTP({ body: { name: 'Asha Verma', email: 'asha@example.test', password: 'Example123', otp: '123456' } }, res);
  return res;
}

test('student signup response includes the mentee onboarding flag', async () => {
  const res = await studentSignup({ async getFlag(user) { return user.role === 'STUDENT' ? { status: 'NOT_STARTED', required: true } : null; } });
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.user.role, 'STUDENT');
  assert.deepEqual(res.body.user.menteeOnboarding, { status: 'NOT_STARTED', required: true });
});

test('signup still succeeds when the mentee onboarding lookup is unavailable', async () => {
  const res = await studentSignup(null);
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.user.menteeOnboarding, null);
});
