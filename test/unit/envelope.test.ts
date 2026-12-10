import assert from 'node:assert/strict';
import { test } from 'node:test';

import { recordOf, unwrapEnvelope } from '../../src/host/lark/envelope.ts';
import { LarkFailure } from '../../src/host/lark/errors.ts';

/** 真机形状：SDK 的 axios 拦截器已剥掉一层，只剩业务信封。 */
test('解包：真机剥壳形状与未剥的 axios 形状都能解出 data', () => {
  assert.deepEqual(unwrapEnvelope({ code: 0, msg: 'success', data: { items: [1] } }, '读取'), { items: [1] });
  assert.deepEqual(
    unwrapEnvelope({ data: { code: 0, msg: 'success', data: { items: [1] } } }, '读取'),
    { items: [1] },
  );
});

test('解包：业务体自带 data 字段时不会多剥一层', () => {
  assert.deepEqual(
    unwrapEnvelope({ code: 0, msg: 'success', data: { data: { nested: true } } }, '读取'),
    { data: { nested: true } },
  );
});

test('解包：业务错误码在两种形状下都抛 LarkFailure', () => {
  for (const raw of [
    { code: 232011, msg: 'Bot not in chat' },
    { data: { code: 232011, msg: 'Bot not in chat' } },
  ]) {
    assert.throws(
      () => unwrapEnvelope(raw, '读取'),
      (error: unknown) => error instanceof LarkFailure && error.code === 232011,
    );
  }
});

test('解包：字符串错误码归一后仍然按错误处理', () => {
  assert.throws(
    () => unwrapEnvelope({ code: '232011', msg: 'Bot not in chat' }, '读取'),
    (error: unknown) => error instanceof LarkFailure && error.code === 232011,
  );
  assert.deepEqual(unwrapEnvelope({ code: '0', msg: 'success', data: { ok: 1 } }, '读取'), { ok: 1 });
});

test('解包：垃圾错误码报「无法识别」，不静默当成功', () => {
  assert.throws(() => unwrapEnvelope({ code: 'oops', data: {} }, '读取'), /无法识别的错误码/);
});

test('解包：成功但缺 data / data 是数组都报错，不静默成空', () => {
  assert.throws(() => unwrapEnvelope({ code: 0, msg: 'success' }, '读取'), /响应缺少 data/);
  assert.throws(() => unwrapEnvelope({ code: 0, msg: 'success', data: [] }, '读取'), /响应缺少 data/);
  assert.throws(() => unwrapEnvelope({ code: 0, msg: 'success', data: null }, '读取'), /响应缺少 data/);
});

test('解包：信封套信封（层数不对）直接报错', () => {
  assert.throws(
    () => unwrapEnvelope({ code: 0, msg: 'success', data: { code: 0, msg: 'success', data: { x: 1 } } }, '读取'),
    /层数不对/,
  );
});

test('解包：空响应与 null 都明确失败', () => {
  for (const raw of [null, undefined, 42, 'text']) {
    assert.throws(() => unwrapEnvelope(raw, '读取'), /平台返回空响应/);
  }
});

test('解包：recordOf 不把数组与 null 当对象', () => {
  assert.equal(recordOf([1, 2]), null);
  assert.equal(recordOf(null), null);
  assert.deepEqual(recordOf({ a: 1 }), { a: 1 });
});
