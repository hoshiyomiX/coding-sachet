'use strict';
// Synthetic provider decisions only. The real engine must execute delegation/tools.
const assert = require('node:assert/strict');
const PLAN = 'probe-plan';
const BUILD = 'probe-executor';
const RESULT = 'EXECUTOR_RESULT_OK';
const FINAL = 'ORCHESTRATOR_RECEIVED_RESULT';

function config(baseURL) {
  return {
    $schema: 'https://opencode.ai/config.json',
    providers: {
      probe: {
        package: '@ai-sdk/openai-compatible',
        settings: { baseURL, apiKey: 'synthetic-probe-key' },
        models: { [PLAN]: { name: PLAN }, [BUILD]: { name: BUILD } },
      },
    },
    // Preserve the built-in general prompt and permissions; set only its model.
    agents: { general: { model: `probe/${BUILD}` } },
  };
}

function toolReply(tool, args, id) {
  return { role: 'assistant', content: null, tool_calls: [
    { id, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } },
  ] };
}

function fixture() {
  const requests = [];
  let delegated = false;
  let executed = false;
  let returned = false;
  let delegationTool;
  return {
    requests,
    get returned() { return returned; },
    get delegationTool() { return delegationTool; },
    reply(body) {
      assert.ok(requests.length < 16, 'Synthetic request budget exceeded');
      requests.push(body);
      const tools = body.tools?.map((t) => t.function?.name) || [];
      if (body.model === PLAN) {
        if (!delegated) {
          delegationTool = tools.includes('subagent') ? 'subagent' : tools.includes('task') ? 'task' : null;
          assert.ok(delegationTool, 'Plan must advertise a native delegation tool');
          delegated = true;
          const prompt = 'Implement this isolated task in the current workspace: create delegate-result.txt containing NATIVE_DELEGATION_OK, read it back and report whether it matches. Do not modify other files.';
          const args = { description: 'Verify isolated executor work', prompt,
            ...(delegationTool === 'subagent' ? { agent: 'general' } : { subagent_type: 'general' }) };
          return toolReply(delegationTool, args, 'native-delegation');
        }
        // Inspect delivered results, not the plan/tool-call arguments.
        returned = body.messages.some((m) => ['tool', 'user'].includes(m.role) &&
          JSON.stringify(m.content).includes(RESULT));
        return { role: 'assistant', content: returned ? FINAL : 'Awaiting the native executor result.' };
      }
      assert.equal(body.model, BUILD, 'Unexpected model; executor must not inherit the expensive model');
      if (!executed) {
        assert.ok(tools.includes('bash'), 'Executor must advertise bash');
        executed = true;
        return toolReply('bash', {
          command: 'printf NATIVE_DELEGATION_OK > delegate-result.txt && cat delegate-result.txt',
          description: 'Write and verify isolated fixture',
        }, 'executor-verification');
      }
      assert.ok(body.messages.some((m) => m.role === 'tool' &&
        JSON.stringify(m.content).includes('NATIVE_DELEGATION_OK')), 'Executor must receive actual tool evidence');
      return { role: 'assistant', content: RESULT };
    },
  };
}

module.exports = { config, fixture, PLAN, BUILD, FINAL };
