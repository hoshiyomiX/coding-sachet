'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { _internals: { openEventStream, translate } } = require('../oc-bridge');

test('SSE decodes split CRLF, multiline JSON and LF; malformed frames do not hide later events', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': ping\r\n\r\ndata: broken\r\n\r\ndata: {"type":"session.next.text.delta",\r');
    setImmediate(() => res.end('\ndata: "data":{"sessionID":"s","delta":"hello"}}\r\n\r\ndata: {"type":"session.execution.succeeded","data":{"sessionID":"s"}}\n\n'));
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const stream = openEventStream(srv.address().port, 'test', () => true);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SSE events missing')), 2000);
      const check = () => {
        if (stream.events.length === 2) { clearTimeout(timer); resolve(); }
        else stream.waiters.push(check);
      };
      check();
    });
    assert.deepEqual(stream.events.map((e) => e.type), ['session.text.delta', 'session.execution.succeeded']);
    assert.equal(stream.events[0].data.delta, 'hello');
  } finally { stream.close(); await new Promise((resolve) => srv.close(resolve)); }
});

test('fallback snapshots persist text, reasoning and tool evidence without replay duplicates', () => {
  const events = [];
  const st = { msgs: new Map(), added: [], emit: (e) => events.push(e) };
  const part = (value) => translate({ type: 'message.part.updated', data: { messageID: 'a', part: value } }, st);
  part({ id: 'text', type: 'text', content: 'hel' });
  part({ id: 'text', type: 'text', content: 'hello' });
  part({ id: 'text', type: 'text', content: 'hello' });
  part({ id: 'reason', type: 'reasoning', content: 'think' });
  part({ id: 't', type: 'tool', name: 'bash', state: 'pending' });
  part({ id: 't', type: 'tool', name: 'bash', state: 'running' });
  part({ id: 't', type: 'tool', name: 'bash', state: 'completed', output: 'ok' });
  const done = { type: 'message.updated', data: { message: { id: 'a', role: 'assistant' } } };
  translate(done, st); translate(done, st);
  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.delta).join(''), 'hello');
  assert.equal(events.filter((e) => e.type === 'tool').length, 1);
  assert.equal(st.added.length, 2);
  assert.equal(st.added[0].content, 'hello');
  assert.equal(st.added[0].thinking, 'think');
  assert.equal(st.added[1].content, 'ok');
});
