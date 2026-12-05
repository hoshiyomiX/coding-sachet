'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const reasoning = require('../reasoning');
const { _internals } = require('../oc-bridge');

test('reasoning controls require explicit gateway metadata, not a model-name guess', () => {
  assert.deepEqual(reasoning.capabilities({ id: 'gpt-high-thinking', reasoning: true }),
    { effort: [], effortKnown: false, thinkingLevel: [], thinking: false });
  const caps = reasoning.capabilities({ capabilities: { reasoning: { effort: ['default', 'low', 'high', 'high'] } },
    parameters: { thinking_level: { enum: ['minimal', 'deep'] }, enable_thinking: { type: 'boolean' },
      thinking_budget: { minimum: 1024, maximum: 8192 } } });
  assert.deepEqual(caps.effort, ['low', 'high']);
  const options = { m: { effort: 'high', thinking: true, thinkingBudget: 4096 } };
  assert.deepEqual({ ...reasoning.validate(options, { m: caps }, ['m']) }, options);
  for (const invalid of [{ m: { effort: 'max' } }, { m: { thinkingBudget: 10000 } },
    { m: { thinking: false, thinkingLevel: 'deep' } }, { other: { effort: 'high' } }]) {
    assert.throws(() => reasoning.validate(invalid, { m: caps }, ['m']));
  }
  assert.throws(() => reasoning.validate(options, {}, ['m']));
});

test('effort catalog contract matches the Android direct fallback fixtures', async (t) => {
  const fixtures = require('../../../../test/resources/effort-capabilities.json');
  for (const fixture of fixtures) await t.test(fixture.name, () => {
    const caps = reasoning.capabilities(fixture.model);
    assert.deepEqual(caps.effort, fixture.effort);
    assert.equal(caps.effortKnown, fixture.known);
    for (const effort of caps.effort) {
      const selected = { m: { effort } };
      assert.deepEqual({ ...reasoning.validate(selected, { m: caps }, ['m']) }, selected);
      assert.deepEqual(reasoning.settings(selected.m), { reasoningEffort: effort });
    }
    assert.throws(() => reasoning.validate({ m: { effort: 'undeclared' } }, { m: caps }, ['m']));
  });
  assert.deepEqual(reasoning.settings({}), {}, 'provider default must omit the effort override');
});

test('model reasoning is isolated between Plan and Build and legacy rejects overrides', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reasoning-config-'));
  try {
    const options = { temperature: 0.5, modelReasoning: {
      plan: { effort: 'high' }, build: { thinking: true, thinkingLevel: 'deep', thinkingBudget: 2048 },
    } };
    _internals.writeOpencodeConfig(dir, { provider: { id: 'custom', baseUrl: 'http://localhost/v1' },
      model: 'plan', executor: 'build', apiKey: 'test', options });
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'opencode', 'opencode.json')));
    const models = Object.values(config.provider)[0].models;
    assert.deepEqual(models.plan.options, { temperature: 0.5, reasoningEffort: 'high' });
    assert.deepEqual(models.build.options, { temperature: 0.5,
      enable_thinking: true, thinking_level: 'deep', thinking_budget: 2048,
    });
    assert.equal(Object.hasOwn(models.build.options, 'body'), false,
      'compatible model body fields must be flat so OpenCode migrates them into a body overlay');
    assert.throws(() => _internals.writeOpencodeConfig(dir, {
      provider: { id: 'custom', baseUrl: 'http://localhost/v1' }, model: 'plan', apiKey: 'test',
      options: { modelReasoning: { other: { effort: 'high' } } },
    }), /bukan untuk model aktif/);
    assert.throws(() => _internals.validateEngineModelSettings('1.19.6', options), /reasoning overrides/);
    assert.deepEqual(_internals.validateEngineModelSettings('1.19.6', { modelReasoning: {} }), {});
    for (const bad of [{ m: { effort: 5 } }, { m: { thinking: 'true' } }, { m: { thinkingBudget: -1 } },
      { m: { arbitrary: 'x' } }, []]) assert.throws(() => reasoning.sanitize(bad));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
