# Mind Runtime examples

These examples are pure-local composition checks. They use fake models,
fixture providers, and fixture execution ports. They do not measure
real-model autonomy, game capability, or provider cost.

The current run/configuration/extension contract is documented in
`docs/runtime/mind-runtime.md`. `cognition.ts` is the recommended reference
entry for the Final acceptance composition.

These example files import the package source by relative path because this
repository has no root workspace link. They are not the external-consumer
check; that is recorded separately in the Final task document using a temporary
`node_modules/@ludensagent/core` link and the documented public subpaths.

| Example | Shows |
|---|---|
| `run.ts` | Minimal adapter-backed loop with a resident tool. |
| `tool-disclosure.ts` | F4 progressive discovery, package load, and P7 read. |
| `cognition.ts` | F6 reference composition: explicit cognition, F5 evidence retention, capability catalog, and one bounded P6 call. |

Run with Node 24's type stripping:

```bash
node examples/mind-runtime/cognition.ts            # direct user trigger
node examples/mind-runtime/cognition.ts --event    # game_event trigger
node examples/mind-runtime/cognition.ts --deny-work # inject a permission denial
```

No network, Minecraft, real model, or paid service is required. The
`--deny-work` mode exercises the caller policy's denial path and must report
`permission_denied`, zero executions, and `needsHuman: true`.

## `cognition.ts` configuration

| Area | Reference value | Notes |
|---|---|---|
| Model / profiles | `fake/fast-model`; deterministic provider; fixed fast profile | `maxModelCalls` and `maxToolCalls` are explicit; a real model belongs in a separate evaluation. |
| Adapter / providers | `reference_adapter@1.0.0`; cognitive `reference.survey`; capability `reference.capabilities`; fixture behavior tool | Providers are registered through the adapter or `execution.tools`; no hidden provider. |
| `toolPackages` | `progressive`; `resource-access@1.1.0`, `capability-access@1.0.0`, `work-access@1.0.0`; preloaded `context-management`, `capability-access` | The Agent discovers `resource-access` and `work-access` from the management tools. |
| Schema guard | `maxSchemaTokens: 24_000` | F5 context tools plus P7 resource/capability tools exceed the default 8k guard; the example raises it explicitly. |
| `tools.accessPolicy` | Explicit allowlist of the documented tools | Unknown tools are denied with `permission_denied`; visibility or guide text never grants execution. |
| `contextState` | Enabled with an in-memory workspace and projection | A persistent store would be injected for restart; the example does not claim restart persistence. |
| `execution` | In-memory Journal and a fake port returning `completed` | The report prints each execution id, fixture status, and summary; a fixture completion is not a game outcome. |
| `subagents` | Absent | No hidden research task is created. |
| Failure injection | `--deny-work` | The call reaches the Dispatcher and is denied; no execution is started. |
| Observability | Metrics collector: context-build projection counts and `context_state` admission/read/commit/publication counts; returned model/tool counts; transcript tool names | Provider cost/usage is Not Measured; no cache or cost claim. |

## What the report means

The report shows mechanism facts: trigger, tool call order, permission
denials and errors, `needsHuman`, the final message, the retained workspace
finding and evidence range, workspace revision, execution id/status/summary,
projection counts and estimated savings, context-state counts, package/model/
adapter versions, and configuration. Projection savings are estimates from
the existing metrics, not provider-reported cost. It intentionally does not
contain hidden reasoning or a "PASS" verdict. `finalMessage` is the scripted
model's statement, not evidence: under `--deny-work` it states the denial,
while the execution fact remains the separate `executions` entry.

Status is separated:

```text
Mechanism integration: Passed (scripted local run)
Real-model usage behavior: Not Run
Real game integration: Not Run
Real cost / cache benefit: Not Measured
```

A scripted model following this sequence does not prove that a model will
choose cognition or behavior appropriately. That requires a recorded real-model
evaluation with non-scripted tool choices.

## Final acceptance check

From the repository root, with Node 24:

```bash
node examples/mind-runtime/run.ts
node examples/mind-runtime/tool-disclosure.ts
node examples/mind-runtime/cognition.ts
node examples/mind-runtime/cognition.ts --event
node examples/mind-runtime/cognition.ts --deny-work
```

The scripts exit non-zero on an unexpected exception. Their structured output
is the evidence: trigger, tool order, `endReason`/`runStatus`, permission
denials/errors, `needsHuman`, execution ids/status/summary, workspace revision,
projection/context-state counts, and configuration. `finalMessage` is the
scripted model's statement, not execution evidence.

`--deny-work` must report `permission_denied`, zero executions, and
`needsHuman: true`. `--event` must use a game-event trigger.

Final mechanism checks (2026-11-16, Node v24.14.1): Core typecheck exit 0;
Core suite 1702 pass; `cognition.ts` direct/event/deny-work exit 0; file-backed
sequential restart test 1 pass. Real model, real game, and cost remain Not Run /
Not Measured.
