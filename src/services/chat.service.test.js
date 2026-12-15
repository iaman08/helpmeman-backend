const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks: load, mockResponse: response } = require('../testUtils/loadWithMocks');

const SUPABASE_URL = 'https://proj.supabase.co';
const env = { supabase: { url: SUPABASE_URL, bucketName: 'helpmeman' } };
const chatUrl = (name) => `${SUPABASE_URL}/storage/v1/object/public/helpmeman/chat-attachments/${name}`;

// ── Chat attachments ──────────────────────────────────────────────────────────

function chatCtx({ storedAttachments = null, otherReferences = 0 } = {}) {
  const deleted = [];
  const created = [];
  const upload = load('services/upload.service.js', {
    '../config/env': env,
    '@supabase/supabase-js': { createClient: () => ({}) },
  });
  const prisma = {
    chatThread: {
      findUnique: async () => ({ id: 't1', status: 'OPEN', userMsgCount: 0, mentorMsgCount: 1 }),
      update: async () => ({ id: 't1', status: 'OPEN' }),
    },
    chatMessage: {
      create: async ({ data }) => { created.push(data); return { id: 'm1', ...data }; },
      findFirst: async () => ({ id: 'm1', attachments: storedAttachments }),
      update: async ({ data }) => data,
      count: async () => 0,
    },
    $queryRaw: async () => [{ count: otherReferences }],
    $transaction: (ops) => Promise.all(ops),
  };
  const chat = load('services/chat.service.js', {
    '../config/prisma': prisma,
    './notification.service': { sendNotification: async () => {} },
    './responseTime.service': { recordMentorResponse: async () => {} },
    './upload.service': { ...upload, deleteFile: async (url) => { deleted.push(url); } },
  });
  return { chat, upload, deleted, created };
}

test('chatAttachmentPath accepts only our chat uploads', () => {
  const { upload } = chatCtx();
  assert.equal(upload.chatAttachmentPath(chatUrl('1700000000000-abc123.png')), 'chat-attachments/1700000000000-abc123.png');
  for (const bad of [
    `${SUPABASE_URL}/storage/v1/object/public/helpmeman/docs/1700000000000-abc123.pdf`,
    `${SUPABASE_URL}/storage/v1/object/public/helpmeman/avatars/1700000000000-abc123.png`,
    chatUrl('..%2Fdocs%2Fsecret.pdf'),
    chatUrl('1700000000000-abc123.png?x=1'),
    'https://evil.test/storage/v1/object/public/helpmeman/chat-attachments/1700000000000-abc123.png',
    'javascript:alert(1)',
    42,
  ]) {
    assert.equal(upload.chatAttachmentPath(bad), null, String(bad));
  }
});

test('sending a message with a non-chat attachment URL is rejected', async () => {
  const { chat, created } = chatCtx();
  await assert.rejects(
    chat.sendMessage('t1', 'u1', 'USER', '', false, { attachments: [{ url: `${SUPABASE_URL}/storage/v1/object/public/helpmeman/docs/1-a.pdf`, name: 'x' }] }),
    (e) => e.message === 'INVALID_ATTACHMENT' && e.status === 400,
  );
  assert.equal(created.length, 0);
});

test('sending a valid chat attachment stores a rebuilt entry', async () => {
  const { chat, created } = chatCtx();
  await chat.sendMessage('t1', 'u1', 'USER', '', false, {
    attachments: [{ url: chatUrl('1-a.png'), name: 'pic.png', type: 'image/png', size: 10, isImage: false, extra: 'x' }],
  });
  assert.deepEqual(created[0].attachments, [{ url: chatUrl('1-a.png'), name: 'pic.png', type: 'image/png', size: 10, isImage: true }]);
});

test('deleting a message never deletes files outside the chat folder', async () => {
  const docUrl = `${SUPABASE_URL}/storage/v1/object/public/helpmeman/docs/1-a.pdf`;
  const { chat, deleted } = chatCtx({ storedAttachments: [{ url: docUrl }] });
  await chat.deleteMessage('m1', 'u1');
  assert.deepEqual(deleted, []);
});

test('deleting a message keeps a chat file another message still shows', async () => {
  const { chat, deleted } = chatCtx({ storedAttachments: [{ url: chatUrl('1-a.png') }], otherReferences: 1 });
  await chat.deleteMessage('m1', 'u1');
  assert.deepEqual(deleted, []);
});

test('deleting a message removes its own unshared chat file', async () => {
  const { chat, deleted } = chatCtx({ storedAttachments: [{ url: chatUrl('1-a.png') }] });
  await chat.deleteMessage('m1', 'u1');
  assert.deepEqual(deleted, [chatUrl('1-a.png')]);
});
