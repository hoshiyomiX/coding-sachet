# Native dual-model delegation: isolated experiment

Status: source audit and synthetic probe implemented; real-engine capability is
**unverified** until the manual CI experiment runs. Production stays on the
existing explicit stock Plan/Build flow. No commit/push or CI dispatch is implied.

## Evidence and unresolved differences

The V2 [agent documentation](https://opencode.ai/docs/agents) supports model
configuration for a subagent without replacing its system prompt. A primary
agent selection alone does not change the session model.

Pinned upstream [v2.4.2 subagent source](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/core/src/tool/plugin/subagent.ts)
implements `subagent` with `agent`, `description`, `prompt`, optional `model` and
`sessionID`. New children use explicit model > agent model > parent model.
Children run asynchronously; launch success is not execution completion.
The [job source](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/core/src/session/subagent-job.ts)
distinguishes explicit child cancellation from server interruption. This does
not establish that stopping a parent cancels every child.

The fork tag resolves to commit `542503bd15173ffbfad965fb0a59d34c6f918488`.
Its [task source](https://github.com/winmin/evil-opencode/blob/542503bd15173ffbfad965fb0a59d34c6f918488/packages/opencode/src/tool/task.ts)
uses `task` with `subagent_type`, `description`, `prompt`, optional `session_id`.
It awaits child execution, chooses agent model before parent model, and installs
a parent abort listener. These are source observations, **not proof that release
assets match that source or expose the same API**. Do not infer compatibility
from either version string or current documentation.

The app bridge currently filters events by primary session ID and persists only
primary messages. Native child progress, permissions, accounting and cancellation
need separate verification before enabling delegation in production.

## Proof of concept

Run `node --test scripts/test-native-delegation.js` locally. It uses synthetic
provider messages only; it never downloads, inspects or executes engine binaries.
Local validation: 7/7 fixture/guard/schema tests passed, the probe passed Node
syntax checking, and diff whitespace checks passed. Real-engine CI has not run.

The manual `Native delegation experiment` workflow runs each pinned executable
in CI against a loopback provider. It is separate from release gates and cannot
publish an APK. No external provider credential or billable model is used.
Each engine receives isolated storage/workspace and the same native V2 config:
only the built-in `general` agent's model is configured; prompts, Plan permissions,
and tool access are not overridden. Unsupported config/API/tool behavior fails
the experiment instead of silently trying deprecated config or allowing tools.

The provider scripts Plan to delegate an isolated write/read task to `general`;
the harness must route it to a distinct executor model, execute bash, and deliver
the result back to the parent. `subagent` or `task` is selected only when advertised
in the actual provider request. The report records model routing and structural
outcomes, never raw prompts, credentials, tool bodies or engine logs.

A pass proves basic native routing, tool execution and return delivery under
synthetic decisions. It does not prove LLM planning quality, cost savings, Stop
propagation, child permission UX, or restart recovery. A failure identifies a
blocked path under the tested stock configuration, not absence of all possible
delegation support. No native workflow should be promoted based on fixture tests.

## Next gates

1. Run CI for both pins and inspect the structural reports; retain per-version results.
2. Extend the isolated experiment to child cancellation, permission waiting,
   repeated reports, and restart/recovery without duplicate file mutations.
3. Verify app child-session event display and per-model usage attribution.
4. Benchmark realistic tasks for success, expensive-model usage, total tokens,
   elapsed time and rework. Synthetic token counts are not cost measurements.
5. Only then decide whether native delegation can be enabled, per engine, using
   official configuration. Keep existing Custom Base URL/XingChi support and the
   stock manual workflow. No custom memory/checklist protocol or engine patch.
