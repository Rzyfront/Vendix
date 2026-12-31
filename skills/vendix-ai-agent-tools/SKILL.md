---
name: vendix-ai-agent-tools
description: >
  AI Agent: AIAgentService ReAct loop, AIToolRegistry, domain tool registration,
  propose→confirm→execute write circuit, tool permissions. Trigger: creating AI tools, modifying the
  Tool Registry or ReAct loop, adding a write tool with confirmation.
license: Apache-2.0
metadata:
  author: rzyfront
  version: "3.5"
  scope: [root]
  auto_invoke:
    - "Creating new AI tools"
    - "Adding tool-use to AI features"
    - "Working with AIAgentService"
    - "Working with AIToolRegistry"
    - "Debugging agent loop issues"
    - "Adding a write tool that needs user confirmation"
    - "Adding a clientSide tool the browser dispatches"
    - "Exposing a tool to the realtime voice surface (retired: historical)"
---

## Source of Truth

- Loop: `apps/backend/src/ai-engine/ai-agent.service.ts`
- Registry: `apps/backend/src/ai-engine/tools/ai-tool-registry.ts`
- Contract: `apps/backend/src/ai-engine/tools/interfaces/tool.interface.ts`
- Factories: `apps/backend/src/ai-engine/tools/domains/<domain>.tools.ts`, barrel `tools/index.ts`
- Apply endpoint: `POST /store/vexi/confirmations/apply` (`domains/store/vexi/vexi.controller.ts`)

## Tool contract and categories

`RegisteredTool`: `name`, `domain`, `description`, `parameters` (JSON Schema), `requiredPermissions?`, `requiresConfirmation?`, `readOnly?`, `clientSide?`, `irreversible?`, `compensate?`, `preview?`, `handler?` (returns a string; `JSON.stringify` structured data; absent for clientSide).

| Category | Declares | Executes | Voice (historical: realtime retired) |
|---|---|---|---|
| Read | `readOnly: true` | server `handler` | exposed |
| Write | `requiresConfirmation: true` + `preview` | `handler` only after a token | hidden |
| UI | `clientSide: true`, no handler, `ui_` prefix | browser | exposed |

- `readOnly` is opt-in and fail-closed: `getReadOnlyDefinitions()` filters `readOnly === true`; voice has no confirmation step to fall back on.
- A tool is never `clientSide` and data-mutating; writes go through confirmation.

## Registry

- Unique `name`; permissions filter with `requiredPermissions.every(...)`, runtime permissions from `requestContext.permissions || context.roles || []`.
- **The user's role is the only tool limit.** Every tool declares a non-empty `requiredPermissions` OR `access: 'public'` with a stated reason; a tool with neither is rejected at registration. The plan has no tool list (`tools_allowed` inert) and no action quota in the new model (the legacy `monthly_tool_calls_cap` is still metered by `consumeToolCallQuota` from `ai_feature_flags` until it is retired; add no new reader): never narrow tools by plan. Denied areas reach the prompt via `role-denied-areas.ts` so the agent answers "tu rol no permite <acción>; pídeselo al dueño" with no card.
- Narrowing (agent row, caller `tools`) uses `matchesScope` on canonical names/aliases or domains (normalize with `canonicalName` first). Permissions filter first, `denied_tools` subtracts last. Authority/working-set rules: `vendix-ai-tool-routing`.
- Area offered store by store (platform switch): its module calls `registerAvailability(domain, check)`. Call `loadHiddenDomains()` before listing tools; if the check fails or was not made, the domain stays hidden. The service must refuse on its own too.
- `executeTool()` rejects `clientSide` tools with `AI_AGENT_004` (guards voice/MCP); the loop short-circuits them before.

## Write circuit: propose → confirm → execute

- Invoking a `requiresConfirmation` tool without `confirmationToken` runs `preview()` and throws `AI_AGENT_005` with the diff and a single-use token bound to `(user, tool, args)`. **The rejection is the proposal**: callers turn it into a `tool_result` with `pending_confirmation`, never a failure.
- Token consumed by Lua compare-and-delete (double click applies once). It proves the user saw this diff; it authorizes nothing: `executeTool()` re-checks permissions and the `handler` must re-verify preconditions (`preview` is a projection, not a dry-run).
- `approvedState` is signed with the arguments and compared again on late (>30 min) and voice approvals. It must come out identical while the data does not change; a random value (idempotency key) is read back from `approvedState(args)` before creating one. Only re-checks pass `{ recheck: true }` to `previewForConsent`; in a new proposal the field is dropped.
- `ToolPreview` mirrors `BulkEditPreviewItemDto`; `domain` tells the browser which module to refresh. Name a human subject ("Coca Cola 1L", not "#4821").
- A write without `preview` makes the user approve blind.
- Result semantics (`ok`, `unknown_effect`, `applied`): `vendix-agent-execution-contract`.

## Compensation and write batches

- `compensate?: ToolCompensation` (`tool.interface.ts`) = `{ label, capture(args, ctx) → snapshot|null, undo({args, snapshot, handlerOutput, context}) → string }`. `capture` runs before the handler; `undo` is the inverse and is what Vex's batch «Deshacer» calls.
- Declare it only when the inverse is exact and safe: a field edit restorable from the snapshot, with an optimistic re-check that the current value still equals what the tool wrote (else refuse, never overwrite a later change). Never on `irreversible: true` tools or anything with external effects (DIAN, payments, messages, stock movements that cascade). A tool without `compensate` is still batchable but its step reads «No reversible desde Vex».
- Batch rules for tool authors: a tool needs a good `preview` (the batch card is built from it and `previewForConsent` gates it), honest `irreversible` (those never enter a batch), and a handler that re-verifies preconditions (steps run sequentially, first failure stops the rest). Batches are proposed only via `propose_write_batch`; do not build another multi-write path. Contract: `domains/store/vex/services/write-batch.types.ts`; behavior: `vendix-vex-agent`.

## Registration is decentralized

`AIEngineModule` is `@Global()` and exports `AIToolRegistry`. Each domain module calls `toolRegistry.registerMany(createXTools(...))` in its own `onModuleInit()` (products, inventory, orders, customers, accounting, payments, expenses, menus, vex, vexi… ~39 modules). `AIEngineModule.onModuleInit()` keeps only ownerless families (discovery, UI, planning, playbooks, recipes, code execution, bridge). Never add domain tools there: it reintroduces the DI cycle.

## Agent loop

- `runAgentStream()` (AsyncGenerator yielding frames, returning the result) and `runAgent()` (drains it) share one implementation; keep it that way.
- Budgets live in `ai-agent.service.ts` and agent rows (Vexi default 10 iterations / 60 s, 25 / 180 s with a plan; Vex row 40). Iterations ≠ provider calls (empty-completion retries and closing inference add calls). Events: `ai.agent.iteration`, `ai.agent.tool_executed`, `ai.agent.completed`.
- Frames: `tool_call` before, `tool_result` after. Tool errors return to the model as results.
- UI tools never reach `executeTool()`; the loop awaits the browser result (closed loop: `vendix-vexi-agent`).

## Adding a tool

1. Factory in `tools/domains/<domain>.tools.ts`, snake_case unique name, clear JSON Schema, `requiredPermissions` for sensitive reads/writes.
2. Pick the category (above); return scoped, safe data only.
3. Export from `tools/index.ts`; register from the owning domain module's `onModuleInit()`.
4. Schema validation in the registry is partial (`type/enum/required/properties/items`, coerces numeric strings, ignores `minimum/maximum`): enforce bounds in the handler/service.

## Store lists (consult, create, edit)

- A short list of the store (expense categories, registers, rooms, seasons…) is a `StoreListSpec` for `buildStoreListTools` (`tools/domains/store-list.factory.ts`), not a hand-written tool: `read` gives `list_*`, `save` gives `save_*` with up to 100 entries per approval.
- The factory owns the card (every entry, names instead of ids), the entries set aside with their reason, the separate create/edit permission of each entry, the signature of what the card showed, the re-read and «Deshacer». The spec only says fields, DTOs, own rules (`check`) and the service calls of the screen.
- `gate` repeats the industry block of the screen with `StoreModuleGateService`: a tool calls the service directly and skips the HTTP guards.
- The approved batch comes back from a JSONB column with its keys reordered: anything signed or shown must follow the field order of the spec, never `Object.keys` of the request. Test it with `throughJsonb` (`src/testing/through-jsonb.ts`).
- `replaces: true` when saving rewrites the whole record: the factory reads it again right before. `warn` says what the card does not show (no tax, which default it replaces).
- `retire` when the screen deactivates through another route or permission than editing (kitchen screens, registers): the factory uses it for the change, for «Deshacer» and asks its permission. Never `update({ is_active: false })` there.
- The person and Vex only read `summary` (max 200 characters, longer is dropped for a bare «aplicado»): build it with `writeSummary` (`write-summary.ts`), which keeps every count and shortens the names. Test it through the batch executor.
- `undoCreated` only deactivates or archives. A list whose only way out is a permanent delete declares none.
- Out of this pattern: money already recorded, user permissions, e-invoicing and permanent deletes.

## Coverage specs for cross-cutting flags

A flag every dangerous tool must carry needs a registry-wide spec, not review. Exemplar `tools/irreversible-coverage.spec.ts` (`irreversible: true` for writes matching `send_.*dian|close_|void_|cancel_|refund|pay_|collect_|delete_|archive_`): walk real factories on a real registry; scope to `requiresConfirmation` writes (exclude `readOnly`/`clientSide` even if the name matches); pin exclusions with a test; each spec covers only its own factories.

## Gates and anti-patterns

- Adding or changing a read-only tool can change the Code Mode allowlist (`sandbox/codemode-allowlist.spec.ts` fails): run `scripts/generate-codemode-allowlist.ts`, review the diff, and add a third-party caller to the exclusion list in `codemode-allowlist.derive.ts` with its reason (`vendix-agent-sandbox-security`).
- `readOnly` is not `parallelSafe`; a new read must be classified in `tools/parallel-reads.ts` (audit handler → service → queries for writes on read, external calls and shared state; when in doubt, `SERIAL_READS` with its reason) or `parallel-reads.spec.ts` fails (`vendix-agent-durable-tasks`).
- Reading several records in one call: declare it in `tools/read-many.ts` (`READ_MANY`) instead of a new tool; it loops the same handler, so scope, permission and «no existe» stay per element. The answer holds only the elements that fit whole (`READ_MANY_ROOM_CHARS`) and names the rest in `pending_<list>`; never page a list.
- A resolved Promise containing `{error}` is not success; don't change quota/completion semantics without a discriminated contract.
- Prefer scoped discovery + existing domain seams over hundreds of wrappers; never infer a full dataset from a truncated page. Benchmarks: `docs/vex-agent-improvement-process.md`.
- Anti-patterns: limiting tools by plan; a tool without `requiredPermissions` or `access: 'public'`; central registration; write without `preview`; read tool without `readOnly`; `clientSide` with `handler`; treating `AI_AGENT_005` as an error; trusting the preview snapshot in `handler`; a cross-cutting flag without a coverage spec.

## Related Skills

`vendix-ai-tool-routing`, `vendix-agent-execution-contract`, `vendix-ai-chat`, `vendix-ai-streaming`, `vendix-mcp-server`, `vendix-inventory-stock`.
