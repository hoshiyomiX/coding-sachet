'use strict';
// A scripted mock gateway (OpenAI-compatible SSE), used by the test
// suite to impersonate any provider (APInex or NVIDIA NIM). No network.

const http = require('http');

/**
 * Start a mock gateway.
 *
 * script: list of replies, one per received completion request:
 *   { kind: 'text', text }                → plain assistant text
 *   { kind: 'tools', text, calls: [{id, name, args}] } → tool_calls round
 *   { kind: 'error', status, message }    → non-200 reply (e.g. 429 rate limit)
 *   { kind: 'reject_stream_options', text?, calls? }
 *                                          → HTTP 400 "stream_options not
 *   supported" WHEN the request carries stream_options, else a normal
 *   reply (exercises the agent's adaptive drop of the field, T-ML29)
 * reply.usage / opts.usage: an OpenAI usage object appended as the final
 *   SSE chunk before [DONE] (stream_options.include_usage, T-ML29):
 *   { prompt_tokens, completion_tokens, total_tokens,
 *     prompt_tokens_details: { cached_tokens },
 *     completion_tokens_details: { reasoning_tokens } }
 *
 * opts.key:    the bearer token the mock accepts (default 'sk-test-123')
 * opts.models: model ids served by /v1/models
 * opts.flakyChat:  destroy the socket of the first N chat requests before
 *                  replying (simulates a VPN bring-up connect failure)
 * opts.cutStream:   destroy the socket of the first N chat requests
 *                  MID-STREAM — SSE headers first, then (cutStreamText ?
 *                  one text delta : nothing), then the socket dies after
 *                  cutStreamDelayMs (default 60). The 2026-11-11 field
 *                  failure shape: undici "terminated" on the client side
 *                  (exercises the T-ML33 stream retry / partial path).
 * opts.hangChat:   never answer the first N chat requests — not even
 *                  headers (simulates a black-holed connect under VPN;
 *                  exercises the client's header-phase timeout + retry)
 * opts.flakyModels: same for /v1/models
 * opts.slowModels:  delay the first N /v1/models replies by slowModelsMs
 *                  (default 1200) — simulates a cold VPN path whose first
 *                  TLS/DNS roundtrip outruns a short client timeout
 * opts.slowModelsMs: the delay above, in milliseconds
 * opts.failChatWhile: (chatAttemptIndex) => boolean — while true, EVERY
 *                  chat request is answered 503 upstream-busy WITHOUT
 *                  consuming the scripted replies (gateway-level fault
 *                  injection, T-ML57 auto-retry tests); flip the closure's
 *                  latch to restore the script mid-test
 * opts.quota:  serve the APInex-native quota endpoint
 *              GET /v1/subscription (the ONE documented quota API):
 *              { mode, unlimited, tokenLimit, tokensUsed, tokensRemaining }
 *              Without it the endpoint answers 404 (quota unsupported).
 * opts.balance: serve the NgodeAI wallet endpoint GET /v1/balance
 *              (T-ML64): { currency:'IDR', balance_idr: <number> }.
 *              Without it the endpoint answers 404.
 * opts.catalogue: serve the APInex PUBLIC catalogue (site-style path
 *              GET /api/public/models — NOT under /v1) as
 *              [{id, health, allowFree}, …] for the live-verification
 *              fast path (T-ML26). Without it the path answers 404.
 * opts.byModel: per-model scripted chat behavior, keyed by the request's
 *              model id — used by the live-verification tests (T-ML26):
 *              { kind: 'sse' }        → one SSE data chunk, stream left open
 *              { kind: 'json' }       → 200 JSON (gateway ignored stream:true)
 *              { kind: 'error', status, message } → non-200
 *              { kind: 'hang' }       → swallowed: never even headers
 *              { kind: 'hangStream' } → 200 + event-stream headers, then
 *                                       silence (no data chunk ever)
 *
 * Returns { server, port, requests, chatAuths, modelRequests, chatAttempts,
 *           modelAttempts, quotaRequests, catalogueRequests, close() };
 * `requests` collects parsed chat bodies, `chatAuths` their Authorization
 * headers, `modelRequests` the /v1/models hits, `chatAttempts`/`modelAttempts`
 * count every connection (including flaky-destroyed ones).
 */
function startMockGateway(script, opts = {}) {
  const key = opts.key || 'sk-test-123';
  const models = opts.models || ['test-mini', 'test-pro'];
  const requests = [];
  const chatAuths = [];
  const modelRequests = [];
  let chatAttempts = 0;
  let responsesAttempts = 0;
  const responsePaths = [];
  let modelAttempts = 0;
  let quotaRequests = 0;
  let catalogueRequests = 0;
  let balanceRequests = 0;
  let n = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const unauthorized = () => {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid token' } }));
      };

      // APInex public catalogue (site-style path, not under /v1) — the
      // live-verification fast path (T-ML26).
      if (req.method === 'GET' && req.url === '/api/public/models') {
        catalogueRequests++;
        if (!opts.catalogue) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end('{}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: opts.catalogue, healthCheckedAt: 'test' }));
        return;
      }

      if (req.url === '/v1/models' && req.method === 'GET') {
        modelAttempts++;
        const replyModels = () => {
          // A client that timed out (slowModels) has destroyed its socket —
          // writing the late reply would only noise up the test process.
          if (res.socket && res.socket.destroyed) return;
          modelRequests.push({ auth: req.headers.authorization });
          if (req.headers.authorization !== `Bearer ${key}`) return unauthorized();
          // T-ML52: model entries may be objects ({ id, endpoint?, … }) —
          // 100milionseek declares non-chat models (JEV on /v1/systemone)
          // with an `endpoint` field; plain ids stay the common case.
          const payload = models.map((m) => (typeof m === 'string' ? { id: m } : m));
          // T-ML52: quota-header providers (100milionseek) ride their
          // counters on any authenticated response — mock them on /v1/models.
          const extraHeaders = opts.quotaHeaders || {};
          res.writeHead(200, { 'Content-Type': 'application/json', ...extraHeaders });
          res.end(JSON.stringify({ data: payload }));
        };
        if (opts.slowModels && modelAttempts <= opts.slowModels) {
          setTimeout(replyModels, opts.slowModelsMs ?? 1200);
          return;
        }
        if (opts.flakyModels && modelAttempts <= opts.flakyModels) {
          res.socket.destroy();
          return;
        }
        replyModels();
        return;
      }

      // APInex-native quota endpoint (apinex.bond/developers) — the single
      // documented quota API the server is allowed to call.
      if (req.method === 'GET' && req.url === '/v1/subscription') {
        quotaRequests++;
        if (!opts.quota) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'not found' } }));
          return;
        }
        if (req.headers.authorization !== `Bearer ${key}`) return unauthorized();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          object: 'subscription',
          mode: opts.quota.mode || 'free',
          plan: null,
          plan_label: 'Free',
          unlimited: opts.quota.unlimited === true,
          token_limit: opts.quota.tokenLimit ?? null,
          tokens_used: opts.quota.tokensUsed ?? 0,
          tokens_remaining: opts.quota.unlimited === true ? null : opts.quota.tokensRemaining,
          expires_at_utc: null,
          resets_at_utc: null,
          allowed: true,
        }));
        return;
      }

      // NgodeAI wallet endpoint (T-ML64) — the prepaid IDR balance the
      // /api/quota 'balance' shape reads.
      if (req.method === 'GET' && req.url === '/v1/balance') {
        balanceRequests++;
        if (opts.balance === undefined || opts.balance === null) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'not found' } }));
          return;
        }
        if (req.headers.authorization !== `Bearer ${key}`) return unauthorized();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(typeof opts.balance === 'object'
          ? opts.balance
          : { currency: 'IDR', balance_idr: opts.balance }));
        return;
      }

      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        chatAttempts++;
        if (opts.hangChat && chatAttempts <= opts.hangChat) {
          // Swallow the request silently: no response, connection kept open.
          return;
        }
        if (opts.flakyChat && chatAttempts <= opts.flakyChat) {
          res.socket.destroy();
          return;
        }
        // Mid-stream socket cut (T-ML33): headers out, maybe one text
        // delta, then the socket dies — an ESTABLISHED stream breaking,
        // not a connect failure.
        if (opts.cutStream && chatAttempts <= opts.cutStream) {
          requests.push(JSON.parse(body));
          chatAuths.push(req.headers.authorization);
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.flushHeaders();
          if (opts.cutStreamText) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: opts.cutStreamText }, finish_reason: null }] })}\n\n`);
          }
          setTimeout(() => {
            try { res.socket.destroy(); } catch { /* already gone */ }
          }, opts.cutStreamDelayMs ?? 60);
          return;
        }
        // Gateway-level fault injection (T-ML57): reply 503 upstream-busy
        // while the callback says so — the scripted replies stay untouched,
        // so flipping the latch restores the script exactly where it was.
        if (opts.failChatWhile && opts.failChatWhile(chatAttempts)) {
          res.writeHead(503, { 'Content-Type': 'application/json', 'retry-after': '1' });
          res.end(JSON.stringify({ error: { message: 'upstream busy (failChatWhile injection)' } }));
          return;
        }
        const parsed = JSON.parse(body);
        requests.push(parsed);
        chatAuths.push(req.headers.authorization);

        // Per-model scripted behavior for the verification tests (T-ML26).
        const scripted = opts.byModel && opts.byModel[parsed.model];
        if (scripted) {
          if (scripted.kind === 'hang') return; // swallowed: no headers ever
          if (scripted.kind === 'hangStream') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.flushHeaders(); // headers only — no data chunk ever
            return;
          }
          if (scripted.kind === 'error') {
            res.writeHead(scripted.status || 404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: scripted.message || 'not found' } }));
            return;
          }
          if (scripted.kind === 'json') {
            // Gateway ignored stream:true — a plain JSON 200 still proves
            // the model is serving.
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }] }));
            return;
          }
          // 'sse': one data chunk, then leave the stream open — the sweep
          // cancels the body right after the first chunk arrives.
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: 'p' }, finish_reason: null }] })}\n\n`);
          return;
        }

        const reply = script[Math.min(n, script.length - 1)];
        n++;
        if (!reply) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'script exhausted' } }));
          return;
        }
        if (reply.kind === 'error') {
          res.writeHead(reply.status, {
            'Content-Type': 'application/json',
            ...(reply.headers || {}), // e.g. { 'retry-after': '1' } on 429s
          });
          res.end(JSON.stringify({ error: { message: reply.message } }));
          return;
        }
        if (reply.kind === 'reject_stream_options' && parsed.stream_options) {
          // A strict relay that rejects unknown body fields (T-ML29).
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Unrecognized request argument supplied: stream_options' } }));
          return;
        }
        if (reply.kind === 'rawsse') {
          // T-ML64: raw SSE chunks exactly as given (e.g. NgodeAI's
          // keepalive {id:'chatcmpl-keepalive', choices:[]} + reasoning
          // deltas) — exercises the parser's tolerance verbatim.
          res.writeHead(reply.status || 200, { 'Content-Type': 'text/event-stream' });
          reply.chunks.forEach((obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`));
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        // SSE reply
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
        if (reply.kind === 'tools') {
          if (reply.text) {
            send({ choices: [{ delta: { role: 'assistant', content: reply.text }, finish_reason: null }] });
          }
          reply.calls.forEach((c, i) => {
            // Gateways that omit the tool_call id (some models do) send
            // only index + function — mirror that when c.id is falsy.
            const head = { index: i };
            if (c.id) head.id = c.id;
            send({ choices: [{ delta: { tool_calls: [{ ...head, function: { name: c.name, arguments: '' } }] }, finish_reason: null }] });
            // arguments arrive in two chunks, like real gateways do
            const s = JSON.stringify(c.args);
            const mid = Math.ceil(s.length / 2);
            send({ choices: [{ delta: { tool_calls: [{ index: i, function: { arguments: s.slice(0, mid) } }] }, finish_reason: null }] });
            send({ choices: [{ delta: { tool_calls: [{ index: i, function: { arguments: s.slice(mid) } }] }, finish_reason: null }] });
          });
          send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
        } else {
          const t = reply.text || '';
          send({ choices: [{ delta: { role: 'assistant', reasoning_content: 'berpikir sejenak…' }, finish_reason: null }] });
          send({ choices: [{ delta: { content: t.slice(0, Math.ceil(t.length / 2)) }, finish_reason: null }] });
          send({ choices: [{ delta: { content: t.slice(Math.ceil(t.length / 2)) }, finish_reason: null }] });
          // T-ML41: a scripted reply may end 'length' (output-token cut)
          // instead of 'stop' — exercises the agent's truncation continue.
          send({ choices: [{ delta: {}, finish_reason: reply.finish || 'stop' }] });
        }
        // The usage chunk a stream_options.include_usage gateway sends
        // as the LAST data event (empty choices, T-ML29).
        const usage = reply.usage || opts.usage;
        if (usage) send({ choices: [], usage });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (req.url === '/v1/responses' && req.method === 'POST') {
        responsesAttempts++;
        const parsed = JSON.parse(body);
        requests.push(parsed);
        chatAuths.push(req.headers.authorization);
        responsePaths.push(req.url);
        if (req.headers.authorization !== `Bearer ${key}`) return unauthorized();
        const reply = script[Math.min(n, script.length - 1)];
        n++;
        if (!reply) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'script exhausted' } }));
          return;
        }
        if (reply.kind === 'error') {
          res.writeHead(reply.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: reply.message } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const send = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
        if (reply.kind === 'tools') {
          const call = reply.calls[0];
          const itemId = `fc_${call.id}`;
          const args = JSON.stringify(call.args);
          const item = { type: 'function_call', id: itemId, call_id: call.id, name: call.name, arguments: args };
          send({ type: 'response.output_item.added', output_index: 0,
            item: { ...item, status: 'in_progress', arguments: '' } });
          send({ type: 'response.function_call_arguments.delta', item_id: itemId, output_index: 0, delta: args });
          send({ type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed' } });
          send({ type: 'response.completed', response: { id: `resp_${n}`, output: [item] } });
        } else {
          const text = reply.text || '';
          const item = { type: 'message', id: `msg_${n}`, role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', text }] };
          send({ type: 'response.output_item.added', output_index: 0,
            item: { type: 'message', id: item.id, role: 'assistant', status: 'in_progress', content: [] } });
          send({ type: 'response.output_text.delta', output_index: 0, item_id: item.id, delta: text });
          send({ type: 'response.output_item.done', output_index: 0, item });
          send({ type: 'response.completed', response: { id: `resp_${n}`, output: [item] } });
        }
        res.end();
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        requests,
        responsePaths,
        chatAuths,
        modelRequests,
        // counters must be read live (a plain property would snapshot 0)
        get chatAttempts() { return chatAttempts; },
        get responsesAttempts() { return responsesAttempts; },
        get modelAttempts() { return modelAttempts; },
        get quotaRequests() { return quotaRequests; },
        get catalogueRequests() { return catalogueRequests; },
        get balanceRequests() { return balanceRequests; },
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

/** Collect the SSE `data:` events of a POST into an array, resolving on done/error. */
function collectSse(port, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'POST', headers },
      (res) => {
        if (res.statusCode !== 200) {
          let b = '';
          res.on('data', (c) => { b += c; });
          res.on('end', () => reject(new Error(`HTTP ${res.statusCode}: ${b}`)));
          return;
        }
        const events = [];
        let buf = '';
        res.on('data', (c) => {
          buf += c.toString('utf8');
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).replace(/\r$/, '');
            buf = buf.slice(nl + 1);
            if (line.startsWith('data:')) {
              const p = line.slice(5).trim();
              if (!p) continue;
              try { events.push(JSON.parse(p)); } catch { /* comment line */ }
            }
          }
        });
        res.on('end', () => resolve(events));
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

/** Simple JSON GET. */
function getJson(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(b) }); }
        catch { resolve({ status: res.statusCode, body: b }); }
      });
    }).on('error', reject);
  });
}

/** JSON POST; resolves with { status, body }. */
function postJson(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1', port, path, method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
      },
      (res) => {
        let b = '';
        res.on('data', (c) => { b += c; });
        res.on('end', () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(b) }); }
          catch { resolve({ status: res.statusCode, body: b }); }
        });
      }
    );
    req.on('error', reject);
    req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

module.exports = { startMockGateway, collectSse, getJson, postJson };
