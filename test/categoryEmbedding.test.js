// A category added or edited in the Back Office has no embedding: the bot computes it once, saves it,
// and uses it in the same run. Supabase and the embedding model are fakes.
import { test, mock, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeSupabase } from './helpers/fakeSupabase.js';

process.env.SUPABASE_URL = 'http://fake-supabase.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-role-key';
process.env.SUPABASE_ANON_KEY = 'fake-anon-key';
const fake = createFakeSupabase();
mock.module('@supabase/supabase-js', { exports: { createClient: () => fake } });

let embedCalls = [];
let nextVector = [0.1, 0.2, 0.3];
mock.module(new URL('../src/ollama.js', import.meta.url).href, {
  namedExports: {
    getEmbedding: async text => { embedCalls.push(text); return nextVector; },
    generateTriage: async () => { throw new Error('not used'); },
  },
});

let fillMissingCategoryEmbeddings;
before(async () => { ({ fillMissingCategoryEmbeddings } = await import('../src/triageService.js')); });
beforeEach(() => { embedCalls = []; nextVector = [0.1, 0.2, 0.3]; });

test('a category without an embedding gets one from its description, saved and used at once', async () => {
  const rows = [
    { id: 'co:new_topic', name: 'หมวดใหม่', description: 'ลูกค้าถามเรื่องใหม่', embedding: null, company_id: 'co' },
    { id: 'co:old_topic', name: 'หมวดเดิม', description: 'มีแล้ว', embedding: [1, 0, 0], company_id: 'co' },
  ];
  fake.reset({ categories: rows.map(r => ({ ...r })) });
  const cats = rows.map(r => ({ ...r }));

  await fillMissingCategoryEmbeddings(cats);

  assert.deepEqual(embedCalls, ['ลูกค้าถามเรื่องใหม่'], 'only the category without an embedding is embedded');
  assert.deepEqual(cats[0].embedding, [0.1, 0.2, 0.3]);
  assert.deepEqual(fake.db.tables.categories.find(c => c.id === 'co:new_topic').embedding, [0.1, 0.2, 0.3]);
  assert.deepEqual(fake.db.tables.categories.find(c => c.id === 'co:old_topic').embedding, [1, 0, 0]);
});

test('a failed embedding is not saved and not retried for 10 minutes', async () => {
  fake.reset({ categories: [{ id: 'co:later', name: 'ภายหลัง', description: 'ลองใหม่ทีหลัง', embedding: null, company_id: 'co' }] });
  const cats = () => [{ id: 'co:later', name: 'ภายหลัง', description: 'ลองใหม่ทีหลัง', embedding: null }];
  const t0 = Date.parse('2026-12-03T05:00:00Z');

  nextVector = null;
  await fillMissingCategoryEmbeddings(cats(), t0);
  assert.equal(fake.db.tables.categories[0].embedding, null);

  nextVector = [0.5, 0.5, 0];
  await fillMissingCategoryEmbeddings(cats(), t0 + 5 * 60 * 1000);
  assert.equal(embedCalls.length, 1, 'no retry within 10 minutes');

  await fillMissingCategoryEmbeddings(cats(), t0 + 11 * 60 * 1000);
  assert.deepEqual(fake.db.tables.categories[0].embedding, [0.5, 0.5, 0]);
});
