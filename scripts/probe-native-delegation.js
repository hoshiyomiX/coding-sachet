'use strict';
// CI/manual experiment only. Never imported by the app or release workflow.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { config, fixture, PLAN, BUILD } = require('./native-delegation-fixture');

async function main() {
  assert.equal(process.env.CI, 'true', 'Real-engine probe is CI-only; use fixture tests locally');
  const bin = process.env.SACHET_OC_BIN;
  assert.ok(bin && path.isAbsolute(bin), 'SACHET_OC_BIN must be an absolute path');
  const expected = process.env.OC_VERSION;
  assert.ok(['2.4.2', '1.19.6'].includes(expected), 'Choose a pinned engine');
  const version = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 15000 }).trim();
  assert.equal(version, expected, 'Unexpected executable version');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-delegation-'));
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  const mock = fixture();
  const password = crypto.randomBytes(24).toString('hex');
  let proc;
  let providerError;
  const report = { version, status: 'failed', checks: { delegation: false, executorTool: false, resultReturned: false },
    limitations: ['Synthetic model decisions; no plan-quality or cost benchmark', 'Stop/restart recovery not exercised'] };
  const gateway = http.createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, 'Bearer synthetic-probe-key');
      if (req.url === '/v1/models') {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({ data: [PLAN, BUILD].map((id) => ({ id })) }));
      }
      assert.equal(req.url, '/v1/chat/completions');
      let raw = '';
      for await (const chunk of req) { raw += chunk; assert.ok(raw.length < 2e6, 'Request too large'); }
      const body = JSON.parse(raw);
      const message = mock.reply(body);
      const response = { id: 'synthetic', object: 'chat.completion', created: 1, model: body.model,
        choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };
      if (!body.stream) {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify(response));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = { ...message };
      if (delta.tool_calls) delta.tool_calls = delta.tool_calls.map((t, index) => ({ index, ...t }));
      res.write(`data: ${JSON.stringify({ ...response, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ ...response, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: response.choices[0].finish_reason }] })}\n\ndata: [DONE]\n\n`);
    } catch (error) {
      providerError = error;
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Synthetic delegation assertion failed' } }));
    }
  });
  try {
    await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    const configDir = path.join(root, 'config');
    fs.mkdirSync(path.join(configDir, 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(configDir, 'opencode', 'opencode.json'),
      JSON.stringify(config(`http://127.0.0.1:${gateway.address().port}/v1`)));
    const socket = http.createServer();
    await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
    const port = socket.address().port;
    await new Promise((resolve) => socket.close(resolve));
    const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: configDir, XDG_DATA_HOME: path.join(root, 'data'),
      XDG_STATE_HOME: path.join(root, 'state'), XDG_CACHE_HOME: path.join(root, 'cache'),
      OPENCODE_SERVER_PASSWORD: password, OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1' };
    // Do not inherit inline configuration from the caller.
    delete env.OPENCODE_CONFIG; delete env.OPENCODE_CONFIG_CONTENT; delete env.OPENCODE_CONFIG_DIR;
    proc = spawn(bin, ['serve', '--hostname', '127.0.0.1', '--port', String(port)],
      { cwd: work, env, stdio: 'ignore' });
    let spawnError;
    proc.on('error', (e) => { spawnError = e; });
    const request = async (route, body) => {
      const res = await fetch(`http://127.0.0.1:${port}${route}`, {
        method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(3000),
        headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      assert.ok(res.ok, `Engine API ${route}: HTTP ${res.status}`);
      return res.json();
    };
    let spec;
    const bootDeadline = Date.now() + 30000;
    while (Date.now() < bootDeadline) {
      if (spawnError) throw spawnError;
      assert.equal(proc.exitCode, null, 'Engine rejected configuration or exited during boot');
      try { spec = await request('/openapi.json'); break; } catch { await new Promise((r) => setTimeout(r, 250)); }
    }
    assert.ok(spec, 'Engine API unavailable with native V2 configuration');
    assert.ok(spec.paths?.['/api/session']?.post && spec.paths?.['/api/session/{sessionID}/prompt']?.post,
      'Pinned engine does not advertise the required session API');
    const created = await request('/api/session', { title: 'native delegation probe', agent: 'plan',
      model: { providerID: 'probe', id: PLAN } });
    const sid = created.data?.id;
    assert.ok(sid, 'Session ID missing');
    // Explicit selection: never assume session creation honored an optional agent.
    await request(`/api/session/${sid}/agent`, { agent: 'plan' });
    const prompt = { text: 'Use the general subagent configured with the executor model to implement and verify the isolated file task. Delegate using the native tool and report its result.' };
    // Only send resume when advertised, using the production schema resolver.
    const { resolve } = require('./probe-schema');
    const shape = resolve(spec.paths['/api/session/{sessionID}/prompt'].post.requestBody?.content?.['application/json']?.schema, spec);
    assert.ok(shape.properties?.text, 'Unsupported prompt shape; no legacy shape guessed');
    if (resolve(shape.properties.resume, spec).type === 'boolean') prompt.resume = true;
    if (shape.required?.some((key) => !Object.hasOwn(prompt, key)))
      assert.fail('Prompt has unsupported required fields; no legacy shape guessed');
    await request(`/api/session/${sid}/prompt`, prompt);
    const deadline = Date.now() + 60000;
    while (!mock.returned && Date.now() < deadline) {
      if (providerError) throw providerError;
      assert.equal(proc.exitCode, null, 'Engine exited during delegation');
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(mock.returned, true, 'Executor result did not return to orchestrator before deadline');
    assert.equal(fs.readFileSync(path.join(work, 'delegate-result.txt'), 'utf8'), 'NATIVE_DELEGATION_OK');
    report.status = 'passed';
    report.checks = { delegation: true, executorTool: true, resultReturned: true };
  } catch (error) {
    // Only our assertion labels, never engine bodies or request content.
    report.failure = error instanceof assert.AssertionError ? error.message.split('\n')[0] : 'Probe infrastructure failure';
    process.exitCode = 1;
  } finally {
    if (proc && proc.exitCode === null) {
      const exited = new Promise((r) => proc.once('close', r));
      proc.kill('SIGKILL');
      await exited;
    }
    gateway.closeAllConnections();
    await new Promise((r) => gateway.close(r));
    report.delegationTool = mock.delegationTool;
    report.providerRequests = mock.requests.map((r) => ({ model: r.model }));
    if (process.env.PROBE_REPORT) fs.writeFileSync(process.env.PROBE_REPORT, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report));
    fs.rmSync(root, { recursive: true, force: true });
  }
}
if (require.main === module) main().catch(() => {
  // Keep startup failures observable without exposing executable output.
  const report = { status: 'failed', failure: 'Probe startup failed before engine API readiness' };
  if (process.env.PROBE_REPORT) fs.writeFileSync(process.env.PROBE_REPORT, JSON.stringify(report, null, 2) + '\n');
  console.error('Probe startup failed');
  process.exitCode = 1;
});
