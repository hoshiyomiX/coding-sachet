'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { config, fixture, PLAN, BUILD, FINAL } = require('./native-delegation-fixture');
const { resolve } = require('./probe-schema');
const body = (model, tools = [], messages = []) => ({ model, tools: tools.map((name) => ({ function: { name } })), messages });

test('fixture demands advertised delegation and distinct executor routing', () => {
  assert.throws(() => fixture().reply(body(PLAN)), /native delegation tool/);
  assert.throws(() => fixture().reply(body('unknown')), /Unexpected model/);
  assert.throws(() => fixture().reply(body(BUILD)), /advertise bash/);
});

test('both native protocols deliver the plan without model or permission overrides', () => {
  for (const tool of ['subagent', 'task']) {
    const mock = fixture();
    const reply = mock.reply(body(PLAN, [tool]));
    assert.equal(reply.tool_calls[0].function.name, tool);
    const args = JSON.parse(reply.tool_calls[0].function.arguments);
    assert.equal(args.agent || args.subagent_type, 'general');
    assert.ok(args.prompt.includes('delegate-result.txt'));
    assert.equal(args.model, undefined);
  }
  const spec = config('http://127.0.0.1:123/v1');
  assert.deepEqual(spec.agents, { general: { model: `probe/${BUILD}` } });
  assert.equal(spec.permissions, undefined);
  assert.equal(spec.agents.plan, undefined);
});

test('executor completion requires actual tool evidence', () => {
  const mock = fixture();
  mock.reply(body(BUILD, ['bash']));
  assert.throws(() => mock.reply(body(BUILD, [], [{ role: 'user', content: 'NATIVE_DELEGATION_OK' }])), /actual tool evidence/);
  assert.equal(mock.reply(body(BUILD, [], [{ role: 'tool', content: 'NATIVE_DELEGATION_OK' }])).content, 'EXECUTOR_RESULT_OK');
});

test('parent cannot pass on its own output or just the asynchronous launch response', () => {
  const mock = fixture();
  mock.reply(body(PLAN, ['subagent']));
  mock.reply(body(PLAN, [], [{ role: 'assistant', content: 'EXECUTOR_RESULT_OK' },
    { role: 'tool', content: '{"status":"running"}' }]));
  assert.equal(mock.returned, false);
  assert.equal(mock.reply(body(PLAN, [], [{ role: 'user', content: 'Background result: EXECUTOR_RESULT_OK' }])).content, FINAL);
  assert.equal(mock.returned, true);
});

test('fixture bounds repeated orchestrator requests', () => {
  const mock = fixture();
  mock.reply(body(PLAN, ['subagent']));
  for (let i = 1; i < 16; i++) mock.reply(body(PLAN));
  assert.throws(() => mock.reply(body(PLAN)), /request budget exceeded/);
});

test('schema references, composition, nullable resume and cycles are handled', () => {
  const spec = { components: { schemas: { Prompt: { allOf: [{ type: 'object', properties: { text: { type: 'string' } } },
    { properties: { resume: { anyOf: [{ type: 'boolean' }, { type: 'null' }] } } }] } } } };
  const prompt = resolve({ $ref: '#/components/schemas/Prompt' }, spec);
  assert.equal(prompt.properties.text.type, 'string');
  assert.equal(resolve(prompt.properties.resume, spec).type, 'boolean');
  spec.components.schemas.Cycle = { $ref: '#/components/schemas/Cycle' };
  assert.deepEqual(resolve(spec.components.schemas.Cycle, spec), {});
  assert.deepEqual(resolve({ $ref: 'https://example.invalid/schema' }, spec), {});
});

test('local invocation is rejected before any executable can start', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, 'probe-native-delegation.js')], {
    encoding: 'utf8', env: { ...process.env, CI: 'false', SACHET_OC_BIN: '/must-not-run' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Probe startup failed/);
});
