'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMockGateway, getJson } = require('./mock-gateway');

process.env.SACHET_WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sachet-custom-'));
process.env.SACHET_PORT = '0';
process.env.SACHET_NO_WARMUP = '1';
const { providerById, normalizeBaseUrl, config } = require('../config');

test('custom endpoint validation preserves path and does not mutate built-in providers', () => {
  assert.equal(normalizeBaseUrl(' https://example.com/gateway/v1/// '), 'https://example.com/gateway/v1');
  for (const url of ['', 'ftp://example.com', 'example.com/v1', 'https://u:p@example.com', 'https://example.com/?key=x', 'https://example.com/#x']) {
    assert.equal(normalizeBaseUrl(url), null, url);
    assert.equal(providerById('custom', url), null);
  }
  assert.equal(providerById('xingchi').baseUrl, 'https://api.xingchiapi.com/v1');
  assert.equal(providerById('xingchi', 'https://other.example/v1').baseUrl, 'https://api.xingchiapi.com/v1');
  assert.equal(providerById('custom', 'http://127.0.0.1:1234/v1/').baseUrl, 'http://127.0.0.1:1234/v1');
  assert.equal(config.providers.custom.baseUrl, '');
});

test('custom model requests isolate endpoint caches and reject missing URL', async (t) => {
  const a = await startMockGateway([], { models: ['model-a'] });
  const b = await startMockGateway([], { models: ['model-b'] });
  t.after(() => a.close());
  t.after(() => b.close());
  const srv = require('../server').start();
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  await new Promise((resolve) => srv.on('listening', resolve));
  const port = srv.address().port;
  const headers = { 'x-sachet-provider': 'custom', 'x-sachet-key': 'sk-test-123' };
  const missing = await getJson(port, '/api/models', headers);
  assert.equal(missing.status, 400);
  const getModels = (gw) => getJson(port, '/api/models', {
    ...headers, 'x-sachet-base-url': `http://127.0.0.1:${gw.port}/v1/`,
  });
  assert.deepEqual((await getModels(a)).body.models, ['model-a']);
  assert.deepEqual((await getModels(b)).body.models, ['model-b']);
  assert.equal((await getModels(a)).body.cached, true);
  assert.equal(a.modelRequests.length, 1);
  assert.equal(b.modelRequests.length, 1);
  const badKey = await getJson(port, '/api/models', {
    ...headers, 'x-sachet-key': 'wrong', 'x-sachet-base-url': `http://127.0.0.1:${a.port}/v1`,
  });
  assert.equal(badKey.status, 502);
});

test('XingChi models and custom verification use the selected gateway', async (t) => {
  const gw = await startMockGateway([], { models: ['chat-test'], byModel: { 'chat-test': { kind: 'sse' } } });
  t.after(() => gw.close());
  config.providers.xingchi.baseUrl = `http://127.0.0.1:${gw.port}/v1`;
  const srv = require('../server').start();
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  await new Promise((resolve) => srv.on('listening', resolve));
  const r = await getJson(srv.address().port, '/api/models', {
    'x-sachet-provider': 'xingchi', 'x-sachet-key': 'sk-test-123',
  });
  assert.deepEqual(r.body.models, ['chat-test']);
  const { verifyModels } = require('../verify');
  const events = [];
  require('../ratelimit').reset();
  await verifyModels({
    apiKey: 'sk-test-123', providerId: 'custom', providerBaseUrl: `http://127.0.0.1:${gw.port}/v1`,
    models: ['chat-test'], emit: (ev) => events.push(ev),
  });
  assert.equal(events.find((e) => e.type === 'result').ok, true);
  assert.notEqual(events.find((e) => e.type === 'result').free, true);
});
