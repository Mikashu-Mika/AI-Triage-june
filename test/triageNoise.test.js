import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isNoiseClause,
  isPlatformEvent,
  stripPlatformEvents,
  maskLongNumbers,
  segmentConversationIntoClauses
} from '../src/triageService.js';

test('polite particles, amounts, usernames, menu taps and emoticons are not issues by themselves', () => {
  for (const t of ['ครับ', 'คับ', '700 ครับ', '1000', 'USERNAME', 'NO', 'abcd1234', '(hopeless)(hopeless)', 'ติดต่อสอบถาม', 'พี่', '0812345678']) {
    assert.equal(isNoiseClause(t), true, t);
  }
});

test('short real customer statements are kept', () => {
  for (const t of ['ถอนไม่ได้', 'ฝาก100', 'ยังไม่เข้า', 'deposit not received', 'ต้องทำยังไงครับ', 'ไม่ได้ใส่ .42', 'เงินเข้า3500 ถอน4000']) {
    assert.equal(isNoiseClause(t), false, t);
  }
});

test('LINE friend/block events are removed from the conversation', () => {
  assert.equal(isPlatformEvent('ผู้ใช้นี้บล็อคคุณแล้ว'), true);
  assert.equal(isPlatformEvent('ผู้ใช้นี้เพิ่มคุณเป็นเพื่อนแล้ว'), true);
  assert.equal(isPlatformEvent('บล็อคไม่ได้'), false);
  assert.equal(stripPlatformEvents('ลูกค้า: ผู้ใช้นี้เพิ่มคุณเป็นเพื่อนแล้ว\nลูกค้า: ฝากไม่ได้'), 'ลูกค้า: ฝากไม่ได้');
});

test('a chat with only pictures has no customer turns; noise lines count as turns but give no clauses', () => {
  assert.equal(segmentConversationIntoClauses('ลูกค้า: [รูปภาพ]\nลูกค้า: [รูปภาพ]').customerTurnCount, 0);
  const r = segmentConversationIntoClauses('ลูกค้า: 1000\nลูกค้า: คับ\nลูกค้า: [รูปภาพ]');
  assert.equal(r.customerTurnCount, 2);
  assert.deepEqual(r.clauses, []);
});

test('phone and bank account numbers are masked, amounts are not', () => {
  assert.equal(maskLongNumbers('โทร 0812345678 บัญชี 678-1-23456-7'), 'โทร xxx5678 บัญชี xxx4567');
  assert.equal(maskLongNumbers('เงินเข้า3500 ถอน4000'), 'เงินเข้า3500 ถอน4000');
});

test('a chat with only LINE events is empty after stripping and has no customer turns', () => {
  const stripped = stripPlatformEvents('ลูกค้า: ผู้ใช้นี้เพิ่มคุณเป็นเพื่อนแล้ว\nลูกค้า: ผู้ใช้นี้บล็อคคุณแล้ว');
  assert.equal(segmentConversationIntoClauses(stripped).customerTurnCount, 0);
});
