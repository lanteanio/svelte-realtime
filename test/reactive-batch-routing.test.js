import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { setOperationalEventSink } from '../src/shared/diagnostic.js';
import { live, setBus, handleRpc, __register, __registerEffect, _activateDerived, _prepareHmr } from '../src/server.js';
import { _topicCoalesce, _declaredCoalesce } from '../src/server/state.js';

let server, socket;
afterEach(async () => {
  setBus(null);
  if (socket && socket.readyState !== WebSocket.CLOSED) socket.close();
  await server?.close();
  _prepareHmr();
});
/** What a bus can hand back that relays single events only. */
const publishOnly = {
  'an object with publish alone': (platform, publish) => ({ publish }),
  'a copy of the platform': (platform, publish) => ({ ...platform, publish }),
  'the platform it was given': (platform, publish) => Object.assign(platform, { publish })
};
const wait = async predicate => {
  const end = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error('Timed out waiting for batch delivery');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

it.each([false, true])('relays each real adapter batch item once and preserves watchers (batch capability: %s)', async capable => {
  server = await createTestServer({ handler: { message(ws, ctx) {
    if (!ctx.isBinary && ctx.msg === undefined) handleRpc(ws, ctx.data, server.platform);
  } } });
  const relays = [], effects = [], options = [];
  let failBatch = false;
  const localBatch = server.platform.publishBatched;
  server.platform.publishBatched = (batch, opts) => { if (failBatch) throw new Error('batch failure'); options.push(opts); return localBatch(batch, opts); };
  setBus({ wrap(platform) { return {
    publish(topic, event, data, opts) {
      const result = platform.publish(topic, event, data, opts);
      if (opts?.relay !== false) relays.push({ topic, data });
      return result;
    },
    publishBatched(batch, opts) {
      const result = platform.publishBatched(batch, opts);
      for (const item of batch) if (item.options?.relay !== false) relays.push({ topic: item.topic, data: item.data });
      return result;
    }
  }; } });
  __register('batch/feed', live.stream('batch:feed', () => []));
  __registerEffect('batch/effect', live.effect(['batch:feed'], (event, data, platform) => {
    effects.push(data);
    platform.publish('batch:derived', 'set', data);
  }));
  _activateDerived(server.platform);
  const frames = [];
  socket = new WebSocket(server.wsUrl);
  socket.addEventListener('message', ({ data }) => {
    const frame = JSON.parse(data);
    if (frame.type === 'batch' && Array.isArray(frame.events)) frames.push(...frame.events); else frames.push(frame);
  });
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  if (capable) socket.send(JSON.stringify({ type: 'hello', caps: ['batch'] }));
  socket.send(JSON.stringify({ rpc: 'batch/feed', id: 'subscribe', args: [], stream: true }));
  await wait(() => frames.some(frame => frame.event === 'subscribe'));
  server.platform.publishBatched([1, 2, 3].map(data => ({ topic: 'batch:feed', event: 'set', data })), { compress: true });
  await wait(() => frames.filter(frame => frame.topic === 'batch:feed').length === 3 && effects.length >= 3);
  expect(frames.filter(frame => frame.topic === 'batch:feed').map(frame => frame.data)).toEqual([1, 2, 3]);
  expect(relays.filter(item => item.topic === 'batch:feed').map(item => item.data)).toEqual([1, 2, 3]);
  expect(relays.filter(item => item.topic === 'batch:derived').map(item => item.data)).toEqual([1, 2, 3]);
  expect(options).toEqual([{ compress: true }]);
  expect(effects).toEqual([1, 2, 3]);
  failBatch = true;
  expect(() => server.platform.publishBatched([{ topic: 'batch:feed', event: 'set', data: 99 }])).toThrow('batch failure');
  server.platform.publish('batch:feed', 'set', 4);
  await wait(() => effects.length >= 4);
  expect(relays.filter(item => item.topic === 'batch:feed').map(item => item.data)).toEqual([1, 2, 3, 4]);
  expect(effects).toEqual([1, 2, 3, 4]);
});

it.each(Object.keys(publishOnly))('relays every event through a bus without a publishBatched of its own: %s', async kind => {
  server = await createTestServer({ handler: { message(ws, ctx) {
    if (!ctx.isBinary && ctx.msg === undefined) handleRpc(ws, ctx.data, server.platform);
  } } });
  const relays = [], effects = [], frames = [];
  let refused = null, offline = false;
  setBus({ wrap(platform) {
    const local = platform.publish;
    return publishOnly[kind](platform, (topic, event, data, opts) => {
      if (data === refused) throw new Error('relay offline');
      const result = local(topic, event, data, opts);
      if (offline) throw new Error('relay offline');
      relays.push(data);
      return result;
    });
  } });
  __register('batch/feed', live.public(live.stream('batch:feed', () => [])));
  __register('batch/send', live.public(live((ctx, values) => { for (const value of values) ctx.publish('batch:feed', 'set', value); return true; })));
  __registerEffect('batch/effect', live.effect(['batch:feed'], (event, data) => { effects.push(data); }));
  _activateDerived(server.platform);
  socket = new WebSocket(server.wsUrl);
  socket.addEventListener('message', ({ data }) => {
    const frame = JSON.parse(data);
    if (frame.type === 'batch' && Array.isArray(frame.events)) frames.push(...frame.events); else frames.push(frame);
  });
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  socket.send(JSON.stringify({ type: 'hello', caps: ['batch'] }));
  socket.send(JSON.stringify({ rpc: 'batch/feed', id: 'subscribe', args: [], stream: true }));
  await wait(() => frames.some(frame => frame.event === 'subscribe'));
  const received = () => frames.filter(frame => frame.topic === 'batch:feed').map(frame => frame.data);

  socket.send(JSON.stringify({ rpc: 'batch/send', id: 'first', args: [[1, 2, 3]] }));
  await wait(() => received().length === 3 && effects.length === 3);
  expect([received(), relays, effects]).toEqual([[1, 2, 3], [1, 2, 3], [1, 2, 3]]);

  // One event the bus refuses keeps neither the others nor sends them twice.
  refused = 5;
  socket.send(JSON.stringify({ rpc: 'batch/send', id: 'second', args: [[4, 5, 6]] }));
  await wait(() => received().length === 5 && effects.length === 5);
  expect([received(), relays, effects]).toEqual([[1, 2, 3, 4, 6], [1, 2, 3, 4, 6], [1, 2, 3, 4, 6]]);

  server.platform.publishBatched([
    { topic: 'batch:feed', event: 'set', data: 7, coalesceKey: 'a' },
    { topic: 'batch:feed', event: 'set', data: 8 },
    { topic: 'batch:feed', event: 'set', data: 9, coalesceKey: 'a' }
  ]);
  await wait(() => received().length === 7 && effects.length === 7);
  expect(relays.slice(5)).toEqual([8, 9]);
  expect(received().slice(5)).toEqual([8, 9]);

  // The events have reached this server's pages before each relay fails.
  offline = true;
  socket.send(JSON.stringify({ rpc: 'batch/send', id: 'third', args: [[10, 11]] }));
  await wait(() => received().length === 9 && effects.length === 9);
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(received().slice(7)).toEqual([10, 11]);
});

describe('a bus with publish alone that cannot relay', () => {
  let records, restoreSink, relay, relays, options, call, coalescedReceived;
  const lost = [], onLost = error => { lost.push(error); };
  beforeEach(async () => {
    records = []; relays = []; options = []; lost.length = 0;
    relay = () => {};
    process.on('unhandledRejection', onLost);
    restoreSink = setOperationalEventSink(record => { if (record.event === 'publish.deferred.failed') records.push(record); });
    server = await createTestServer({ handler: { message(ws, ctx) {
      if (!ctx.isBinary && ctx.msg === undefined) handleRpc(ws, ctx.data, server.platform);
    } } });
    setBus({ wrap: platform => ({ publish(topic, event, data, opts) {
      platform.publish(topic, event, data, opts);
      options.push(opts);
      const later = relay(data);
      if (later === undefined) relays.push(data);
      return later;
    } }) });
    const list = values => values.map(value => ({ topic: 'batch:feed', event: 'set', data: value === 'bigint' ? 1n : value }));
    __register('batch/feed', live.public(live.stream('batch:feed', () => [])));
    __register('batch/send', live.public(live((ctx, values) => { for (const { topic, event, data } of list(values)) ctx.publish(topic, event, data); return true; })));
    __register('batch/list', live.public(live((ctx, values, opts) => { ctx.publishBatched(list(values), opts); return true; })));
    __register('batch/ctx-list', live.public(live((ctx, values) => { ctx.batch(list(values)); return true; })));
    __register('batch/collect', live.public(live((ctx, values) => { ctx.batch(() => ctx.batch(list(values))); return true; })));
    __register('batch/coalesce-feed', live.public(live.stream('batch:coalesced', () => [], { merge: 'set', coalesceBy: data => data.id })));
    __register('batch/coalesce-list', live.public(live((ctx, values) => {
      ctx.batch(values.map(id => ({ topic: 'batch:coalesced', event: 'set', data: { id } })));
      return true;
    })));
    __register('batch/jitter-list', live.public(live((ctx, values) => {
      ctx.batch(list(values).map(item => ({ ...item, options: { jitterMs: 1 } })));
      return true;
    })));
    _activateDerived(server.platform);
    const frames = [];
    socket = new WebSocket(server.wsUrl);
    socket.addEventListener('message', ({ data }) => {
      const frame = JSON.parse(data);
      if (frame.type === 'batch' && Array.isArray(frame.events)) frames.push(...frame.events); else frames.push(frame);
    });
    coalescedReceived = () => frames.filter(frame => frame.topic === 'batch:coalesced').map(frame => frame.data.id);
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
    let id = 0;
    call = async (rpc, ...args) => {
      const event = 'call' + ++id;
      socket.send(JSON.stringify({ rpc, id: event, args, ...((rpc === 'batch/feed' || rpc === 'batch/coalesce-feed') && { stream: true }) }));
      await wait(() => frames.some(frame => frame.event === event));
      await new Promise(resolve => setTimeout(resolve, 30));
      const { ok, code } = frames.find(frame => frame.event === event).data;
      return { ok, code, received: frames.filter(frame => frame.topic === 'batch:feed').map(frame => frame.data) };
    };
    await call('batch/feed');
  });
  afterEach(() => { restoreSink(); process.off('unhandledRejection', onLost); });
  const failures = () => records.map(({ message, attributes }) => [attributes.failed, message.includes('The other events were still sent')]);

  it.each([[[1, 2, 3], [2], [[1, true]]], [[1, 2], [1, 2], [[2, false]]]])('reports a relay of %j that rejects later for %j', async (values, bad, reported) => {
    relay = data => bad.includes(data) ? Promise.reject(new Error('too large')) : undefined;
    expect(await call('batch/send', values)).toEqual({ ok: true, code: undefined, received: values });
    expect(await call('batch/list', values)).toEqual({ ok: true, code: undefined, received: [...values, ...values] });
    expect(failures()).toEqual([...reported, ...reported]);
    expect(lost).toEqual([]);
  });

  it('reports a single event whose relay rejects later', async () => {
    relay = () => Promise.reject(new Error('too large'));
    expect(await call('batch/send', [1])).toMatchObject({ ok: true, received: [1] });
    expect(failures()).toEqual([[1, false]]);
    expect(lost).toEqual([]);
  });

  it.each(['batch/ctx-list', 'batch/collect'])('reports a rejected publish from %s and keeps later calls working', async path => {
    relay = data => data === 2 ? Promise.reject(new Error('relay offline')) : undefined;
    expect(await call(path, [1, 2, 3])).toMatchObject({ ok: true, received: [1, 2, 3] });
    await wait(() => failures().length === 1);
    expect(failures()).toEqual([[1, true]]);
    expect(lost).toEqual([]);
    relay = () => undefined;
    expect(await call(path, [4])).toMatchObject({ ok: true, received: [1, 2, 3, 4] });
    expect(failures()).toEqual([[1, true]]);
  });

  it('handles an earlier rejection even when a later list entry throws synchronously', async () => {
    relay = data => {
      if (data === 1) return Promise.reject(new Error('late relay failure'));
      if (data === 2) throw new Error('immediate relay failure');
    };
    expect(await call('batch/ctx-list', [1, 2, 3])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
    await wait(() => failures().length === 1);
    expect(lost).toEqual([]);
    relay = () => undefined;
    expect(await call('batch/ctx-list', [4])).toMatchObject({ ok: true });
  });

  it.each([
    ['batch', 'batch/ctx-list'],
    ['publishBatched', 'batch/list']
  ])('reports a rejected custom bus %s result and keeps the local delivery', async (method, path) => {
    let reject = true;
    setBus({ wrap: platform => ({
      publish: (...args) => platform.publish(...args),
      [method](messages, opts) {
        const result = platform[method](messages, opts);
        return reject ? Promise.reject(new Error('bus relay offline')) : Promise.resolve(result);
      }
    }) });
    expect(await call(path, [1, 2])).toMatchObject({ ok: true, received: [1, 2] });
    await wait(() => failures().length === 1);
    expect(failures()).toEqual([[1, false]]);
    expect(lost).toEqual([]);
    reject = false;
    expect(await call(path, [3])).toMatchObject({ ok: true, received: [1, 2, 3] });
    expect(failures()).toEqual([[1, false]]);
  });

  it.each([
    ['batch', 'batch/ctx-list'],
    ['publishBatched', 'batch/list']
  ])('observes nested publish promises returned by an async bus %s', async (method, path) => {
    let reject = true;
    setBus({ wrap: platform => ({
      publish: (...args) => platform.publish(...args),
      async [method](messages, opts) {
        platform[method](messages, opts);
        return messages.map(({ data }) => reject && data === 2
          ? Promise.reject(new Error('nested relay offline')) : Promise.resolve(true));
      }
    }) });
    expect(await call(path, [1, 2, 3])).toMatchObject({ ok: true, received: [1, 2, 3] });
    await wait(() => failures().length === 1);
    expect(failures()).toEqual([[1, true]]);
    expect(lost).toEqual([]);
    reject = false;
    expect(await call(path, [4])).toMatchObject({ ok: true, received: [1, 2, 3, 4] });
    expect(failures()).toEqual([[1, true]]);
  });

  it('keeps one bus for a list when an onCommit callback changes the bus', async () => {
    const first = [], second = [];
    const bus = log => ({ wrap: platform => ({ publish(topic, event, data, opts) {
      const { onCommit, ...rest } = opts || {};
      const sent = platform.publish(topic, event, data, rest);
      log.push(data);
      onCommit?.({ topic, event });
      return sent;
    } }) });
    setBus(bus(first));
    __register('batch/switch', live.public(live(ctx => {
      ctx.batch([
        { topic: 'batch:feed', event: 'set', data: 1, options: { onCommit() {
          setBus(bus(second));
          server.platform.publish('batch:side', 'set', 0);
        } } },
        { topic: 'batch:feed', event: 'set', data: 2 }
      ]);
      return true;
    })));
    expect(await call('batch/switch')).toMatchObject({ ok: true, received: [1, 2] });
    expect(first).toEqual([1, 2]);
    expect(second).toEqual([0]);
  });

  it('reports a rejected coalesced list publish and keeps the next list working', async () => {
    expect(await call('batch/coalesce-feed')).toMatchObject({ ok: true });
    expect(_topicCoalesce.has('batch:coalesced') || _declaredCoalesce.has('batch:coalesced')).toBe(true);
    server.platform.relayCoalesced = undefined;
    relay = data => data?.id === 2 ? Promise.reject(new Error('coalesced relay offline')) : undefined;
    expect(await call('batch/coalesce-list', [1, 2, 3])).toMatchObject({ ok: true });
    expect({ failures: failures(), relays: relays.map(data => data.id), received: coalescedReceived() })
      .toEqual({ failures: [[1, false]], relays: [1, 3], received: [1, 2, 3] });
    expect(lost).toEqual([]);
    relay = () => undefined;
    expect(await call('batch/coalesce-list', [4])).toMatchObject({ ok: true });
    await wait(() => coalescedReceived().includes(4));
    expect(coalescedReceived()).toEqual([1, 2, 3, 4]);
    expect(failures()).toEqual([[1, false]]);
  });

  it('reports a rejected jittered list publish and keeps the next list working', async () => {
    relay = data => data === 2 ? Promise.reject(new Error('jittered relay offline')) : undefined;
    expect(await call('batch/jitter-list', [1, 2, 3])).toMatchObject({ ok: true });
    await wait(() => failures().length === 1);
    expect(failures()).toEqual([[1, false]]);
    expect(lost).toEqual([]);
    relay = () => undefined;
    expect(await call('batch/jitter-list', [4])).toMatchObject({ ok: true });
    await wait(() => relays.includes(4));
    expect(failures()).toEqual([[1, false]]);
  });

  it('refuses a list with an entry it cannot send before the first one leaves', async () => {
    expect(await call('batch/list', [1, 'bigint', 3])).toEqual({ ok: false, code: 'VALIDATION', received: [] });
    const feed = { topic: 'batch:feed', event: 'set', data: 1 };
    expect(() => server.platform.publishBatched([feed, { ...feed, event: 'a"b' }])).toThrow(expect.objectContaining({ code: 'INVALID_EVENT' }));
    expect(() => server.platform.publishBatched([feed, { ...feed, options: { seq: 1.5 } }])).toThrow(expect.objectContaining({ code: 'VALIDATION' }));
    expect([relays, records]).toEqual([[], []]);
    server.platform.publishBatched([feed, { ...feed, data: 2, options: { seq: 7n } }]);
    expect(relays.splice(0)).toEqual([1, 2]);
    // The queue behind ctx.publish sends the others, as with every platform.
    expect(await call('batch/send', [1, 'bigint', 3])).toEqual({ ok: true, code: undefined, received: [1, 2, 1, 3] });
    expect([relays, failures()]).toEqual([[1, 3], [[1, true]]]);
  });

  it('tells the caller of a list that the bus refused entries, after it tried every one', async () => {
    relay = data => { if (data === 2) throw new Error('relay offline'); };
    expect(await call('batch/list', [1, 2, 3])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR', received: [1, 2, 3] });
    expect([relays, records]).toEqual([[1, 3], []]);
  });

  it('does not say that other events were sent when none was', async () => {
    relay = () => { throw new Error('relay offline'); };
    expect(await call('batch/send', [1, 2])).toMatchObject({ ok: true, received: [1, 2] });
    expect(failures()).toEqual([[2, false]]);
  });

  it('keeps the compression of a list', async () => {
    await call('batch/list', [1, 2], { compress: true });
    expect(options.map(opts => opts?.compress)).toEqual([true, true]);
  });
});
