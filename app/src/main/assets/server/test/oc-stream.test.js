'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
process.env.SACHET_OC_BIN = '/nonexistent/opencode';
const { openEventStream } = require('../oc-bridge')._internals;

test('SSE readiness waits for valid headers, independent of the first token', async (t) => {
  let headers;
  let arrived;
  const arrival = new Promise((resolve) => { arrived = resolve; });
  const server = http.createServer((req, res) => {
    headers = () => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders(); };
    arrived();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const stream = openEventStream(server.address().port, 'test');
  t.after(() => stream.close());
  let ready = false;
  stream.ready.then(() => { ready = true; });
  await arrival;
  assert.equal(ready, false);
  headers();
  await stream.ready;
  assert.equal(stream.events.length, 0);
});

for (const [status, contentType] of [[401, 'text/event-stream'], [200, 'application/json']]) {
  test(`SSE readiness rejects HTTP ${status} ${contentType}`, async (t) => {
    const server = http.createServer((req, res) => { res.writeHead(status, { 'content-type': contentType }); res.end('{}'); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const stream = openEventStream(server.address().port, 'test');
    t.after(() => stream.close());
    await assert.rejects(stream.ready, /SSE/);
    assert.equal(stream.isClosed(), true);
  });
}

test('Stop aborts an unfinished SSE subscription and settles readiness', async (t) => {
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const controller = new AbortController();
  const stream = openEventStream(server.address().port, 'test', null, null, controller.signal);
  controller.abort();
  await assert.rejects(stream.ready, /dibatalkan/);
});
