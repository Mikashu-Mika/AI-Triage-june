// A suggested reply never asks the customer for a password, PIN or OTP, whatever the model wrote.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardReplySecrets, SAFE_LOGIN_REPLY } from '../src/ollama.js';

test('a reply that asks for a password or OTP is replaced by a safe one', () => {
  assert.equal(guardReplySecrets('ขออภัยค่ะ รบกวนแจ้งยูสเซอร์และรหัสผ่านที่คุณใช้มา'), SAFE_LOGIN_REPLY);
  assert.equal(guardReplySecrets('ขอ OTP ที่ได้รับด้วยค่ะ'), SAFE_LOGIN_REPLY);
  assert.equal(guardReplySecrets('Please send your password'), SAFE_LOGIN_REPLY);
});

test('a reply that only mentions the password, or asks for something else, is kept', () => {
  for (const reply of ['กรุณาตรวจสอบชื่อผู้ใช้และรหัสผ่านของคุณ', 'รบกวนส่งสลิปการโอนมาค่ะ', 'กดลืมรหัสผ่านที่หน้าเข้าสู่ระบบได้เลยค่ะ']) {
    assert.equal(guardReplySecrets(reply), reply);
  }
});
