// A suggested reply never asks the customer for a password, PIN or OTP, whatever the model wrote.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardReplySecrets, SAFE_LOGIN_REPLY, guardReplyClaims, SAFE_CHECK_REPLY } from '../src/ollama.js';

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

test('a reply that claims work was done, allows an amount, promises a time or recommends games is replaced', () => {
  for (const reply of [
    'ขออภัยในความไม่สะดวกค่ะ ทางเราได้ตรวจสอบปัญหาเรื่องเกมค้างแล้วนะคะ',
    'ขออภัยในความไม่สะดวกค่ะ ทางเราได้ตรวจสอบปัญหาการโหลดหน้าเว็บแล้วนะคะ',
    'ขออภัยในความไม่สะดวกครับ สามารถฝากเพิ่มอีก 0.92 บาทได้ โปรดแจ้งยอดฝากและส่งสลิปการโอนมาให้เจ้าหน้าที่ตรวจสอบด้วยครับ',
    'เติมเครดิตให้เรียบร้อยแล้วค่ะ',
    'เจ้าหน้าที่จะดำเนินการให้ทันทีค่ะ',
    'ขออภัยค่ะ ทางเราขอตรวจสอบและแนะนำเกมที่แตกง่ายให้กับท่านนะคะ',
  ]) {
    assert.equal(guardReplyClaims(reply), SAFE_CHECK_REPLY, reply);
  }
});

test('a reply that acknowledges and asks for what is missing is kept', () => {
  for (const reply of [
    'ขออภัยในความไม่สะดวกค่ะ รบกวนแจ้งยูสเซอร์และส่งสลิปการโอนมา เจ้าหน้าที่จะตรวจสอบให้ค่ะ',
    'ขออภัยในความไม่สะดวกค่ะ รบกวนแจ้งยอดที่โอนฝากและส่งสลิปการโอนมา เจ้าหน้าที่จะตรวจสอบให้ค่ะ',
    'ขออภัยในความไม่สะดวกค่ะ รบกวนแจ้งยูสเซอร์เนมและจำนวนเงินที่ฝากมา เจ้าหน้าที่จะดำเนินการตรวจสอบและรีเซ็ตรหัสผ่านให้ค่ะ',
    'ขออภัยในความไม่สะดวกค่ะ รบกวนแจ้งเบอร์โทรศัพท์ใหม่และเอกสารยืนยันการเปลี่ยนเบอร์มา เจ้าหน้าที่จะดำเนินการให้ค่ะ',
    'ขออภัยในความไม่สะดวกค่ะ เมื่อตรวจสอบแล้วเจ้าหน้าที่จะแจ้งกลับค่ะ',
  ]) {
    assert.equal(guardReplyClaims(reply), reply, reply);
  }
});
