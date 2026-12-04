'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { _internals: { translate } } = require('../oc-bridge');

function run() {
  const events = [];
  const state = { sid: 'session', msgs: new Map(), added: [], emit: (event) => events.push(event) };
  return { state, events, send: (type, data) => translate({ type, data: { assistantMessageID: 'm', ...data } }, state) };
}

test('tool names, updated arguments and replayed completion retain one call and result', () => {
  const { state, events, send } = run();
  send('session.tool.called', { id: 't', name: 'read', input: { filePath: 'a.kt' } });
  send('session.tool.called', { id: 't', name: 'read', input: { filePath: 'a.kt' } });
  send('session.tool.called', { id: 't', input: { filePath: 'a.kt', offset: 3 } });
  const result = { id: 't', output: [{ type: 'text', text: 'file contents' }, { type: 'image', url: 'asset://image' }], meta: { truncated: false } };
  send('session.tool.success', result);
  send('session.tool.success', result);
  send('session.step.ended', { text: 'finished' });
  send('session.step.ended', { text: 'finished' });
  assert.equal(state.added.length, 2);
  assert.equal(state.added[0].toolCalls.length, 1);
  assert.equal(state.added[0].toolCalls[0].name, 'read');
  assert.equal(state.added[0].toolCalls[0].args.offset, 3);
  const saved = state.added[1];
  assert.equal(saved.toolOk, true);
  assert.deepEqual(saved.toolData, result.output);
  assert.match(saved.content, /file contents/);
  assert.match(saved.content, /asset:\/\/image/);
  assert.doesNotMatch(saved.content, /\[object Object\]/);
  assert.equal(events.filter((e) => e.type === 'toolend').length, 1);
  assert.equal(events.filter((e) => e.type === 'toolend')[0].output, saved.content);
});

test('completed-only fallback snapshots and late results survive message ordering', () => {
  const { state, send } = run();
  send('message.part.updated', { messageID: 'm', part: { id: 'part', callID: 'call', type: 'tool', tool: 'bash',
    state: { status: 'completed', input: { command: 'pwd' }, output: '/work', metadata: { exitCode: 0, cwd: '/work' } } } });
  send('message.updated', { message: { id: 'm', role: 'assistant' } });
  assert.equal(state.added[0].toolCalls[0].id, 'call');
  assert.equal(state.added[1].toolMetadata.exitCode, 0);
  send('session.tool.called', { assistantMessageID: 'other', id: 'call', name: 'read', input: {} });
  send('session.step.ended', { assistantMessageID: 'other', text: 'waiting' });
  assert.equal(state.added.filter((m) => m.role === 'tool').length, 1, 'no fabricated success for missing results');
  send('session.tool.failed', { assistantMessageID: 'other', id: 'call', error: { message: 'missing file', code: 'ENOENT' } });
  assert.equal(state.added.filter((m) => m.role === 'tool').length, 2);
  const late = state.added.at(-1);
  assert.equal(late.toolOk, false);
  assert.match(late.content, /ENOENT/);
  assert.notEqual(late.engineMessageId, state.added[1].engineMessageId);
});

test('empty and bounded results have identical streaming and history representations', () => {
  for (const output of ['', { stdout: 'x'.repeat(140000) }, 'x'.repeat(5000)]) {
    const { state, events, send } = run();
    send('session.tool.success', { id: 't', name: 'bash', output });
    send('session.step.ended', {});
    const saved = state.added.find((m) => m.role === 'tool');
    assert.equal(events.find((e) => e.type === 'toolend').output, saved.content);
    if (typeof output === 'object') {
      assert.equal(saved.toolMetadata.truncated, true);
      assert.ok(saved.toolMetadata.originalCharacters > saved.content.length);
      assert.match(saved.content, /output truncated/);
      assert.equal(saved.toolData, undefined);
    } else assert.equal(saved.content, output);
  }
});

test('explicit native call IDs preserve replay, arguments and failed completion', () => {
  for (const key of ['callID', 'callId', 'toolCallID', 'toolCallId']) {
    const { state, events, send } = run();
    const identity = { [key]: 'native', assistantMessageID: undefined, messageID: 'm' };
    send('session.tool.input.started', { ...identity, toolName: 'bash' });
    send('session.tool.called', { ...identity, args: { command: 'false' } });
    send('session.step.ended', { messageID: 'm', assistantMessageID: undefined });
    const failure = { ...identity, error: { message: 'exit 1' }, metadata: { exitCode: 1 } };
    send('session.tool.failed', failure);
    send('session.tool.failed', failure);
    const calls = state.added.flatMap((message) => message.toolCalls || []);
    assert.deepEqual(calls, [{ id: 'native', name: 'bash', args: { command: 'false' } }]);
    const results = state.added.filter((message) => message.role === 'tool');
    assert.equal(results.length, 1);
    assert.equal(results[0].toolCallId, 'native');
    assert.equal(results[0].toolOk, false);
    assert.equal(results[0].toolMetadata.exitCode, 1);
    assert.equal(results[0].engineMessageId, state.added[0].engineMessageId);
    assert.equal(events.filter((event) => event.type === 'toolend').length, 1);
  }
});

test('native completion without call identity never creates an orphan result', () => {
  const { state, events, send } = run();
  send('session.tool.success', { name: 'bash', output: 'orphan' });
  send('session.step.ended', {});
  assert.equal(events.some((event) => event.type === 'toolend'), false);
  assert.equal(state.added.some((message) => message.role === 'tool'), false);
});
