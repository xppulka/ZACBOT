const test = require('node:test');
const assert = require('node:assert/strict');
const { parsePhone, phoneFromJid } = require('../src/utils/phone');

const variants = (n) => parsePhone(n)?.variants;

test('celular brasileiro com e sem 55, com e sem o 9º dígito', () => {
  const com9 = ['5511987654321', '551187654321'];
  for (const n of ['(11) 98765-4321', '11987654321', '011987654321', '+55 11 98765-4321', '5511987654321', '005511987654321', 11987654321]) {
    assert.deepEqual(variants(n), com9, String(n));
  }
  for (const n of ['11 8765-4321', '551187654321']) {
    assert.deepEqual(variants(n), ['551187654321', '5511987654321'], n);
  }
});

test('DDD 55 não é confundido com o código do país', () => {
  assert.equal(variants('55 98765-4321')[0], '5555987654321');
  assert.equal(variants('5532221111')[0], '555532221111');
});

test('fixo não ganha 9, e tirar o 9 nunca cai num fixo de outra pessoa', () => {
  assert.deepEqual(variants('1133334444'), ['551133334444']);
  assert.deepEqual(variants('11933334444'), ['5511933334444']);
});

test('número estrangeiro fica como veio', () => {
  assert.deepEqual(variants('+1 415 555 1234'), ['14155551234']);
  assert.deepEqual(variants('14155551234'), ['14155551234']);
  assert.deepEqual(variants('+351 912 345 678'), ['351912345678']);
});

test('inválidos', () => {
  for (const n of ['', '123', 'abc', null, undefined, '1234567890123456', '123@g.us', '123456789@lid']) {
    assert.equal(parsePhone(n), null, String(n));
  }
});

test('número a partir do JID', () => {
  assert.equal(phoneFromJid('5511987654321:12@s.whatsapp.net'), '5511987654321');
  assert.equal(phoneFromJid('99@lid'), null);
  assert.equal(phoneFromJid(undefined), null);
});
