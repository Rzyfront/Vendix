---
name: vendix-ai-tool-routing
description: >
  Govern authorized hybrid tool discovery, working sets, release-owned global knowledge,
  bootstrap indexing and progressive expansion without granting new authority.
  Trigger: Changing tool routing, search_tools or the global tool knowledge catalog.
license: MIT
metadata:
  author: rzyfront
  version: "2.4"
  scope: [root]
  auto_invoke:
    - "Changing tool routing, search_tools or the global tool knowledge catalog"
    - "Indexing platform tool knowledge or changing its global namespace"
    - "Changing the domain-scope rule shared by DomainScopeGuard and the agent API bridge"
---

# Tool Routing and Global Knowledge

Source: `ai-engine/tools/tool-working-set.ts`, `tool-router.service.ts`, `tool-catalog.ts`, `tool-catalog-indexer.service.ts`, `domains/discovery.tools.ts`, `tasks/agent-recovery-limits.ts`; `embeddings/knowledge-{search,embedding}.service.ts`.

## Authority

- Authority = permissions ∩ agent ∩ subscription ∩ caller, denies last. Revalidate per inference AND execution; subscription lookup errors fail closed. Relevance NEVER adds authority. Plan-hook exceptions stay planning-only; writes keep proposal + confirmation; `vex_*` block tools only for Vex (`isForeignSurfaceTool`).
- `AI_AGENT_TOOL_NOT_ALLOWED` = name outside the turn's authority: `recoverable_error`, trace note «Paso no disponible…», never `blocked`. Only real 401/403 and `SUBSCRIPTION_`/`PLAN_`/`TRIAL_` codes are `blocked`.

## Dynamic working set («el mecánico»)

- The model gets a small fixed core plus tools LOADED this turn, never the ~220-tool catalog. Byte-stable order for prompt caching: `[core sorted] + [plan] + [loaded in load order]`; loads only append; `canonicalAgentTools` dedups and never reorders; `toolCachePrefix = coreCount` puts `cache_control` on the last core tool.
- Core = `CORE_DISCOVERY` (search_tools, list_capabilities, call_endpoint, write_endpoint) ∪ `AGENT_TOOL_CORE[agent]`, ∩ authority. Vex's core is 11 tools: only table, chart and KPI blocks; the other six (`BLOCKS_ON_DEMAND`) get their own prefetch slot when the message asks for one (`blockEvidence`). A new always-on tool needs a reason: the core is paid on every turn. The system prompt carries a compact «índice del taller».
- Loading: D1 per-message prefetch top-8 (score ≥0.35 × best); D2 `search_tools` loads 5 (max 10); D3 hard rule; D4 alternatives + active plan step preload. Turn start rebuilds from history (tools used in the last 3 user turns), no DB state. Cap 30 loaded (hard rule ignores the cap).
- **Lean set (QUI-1474, `createSession({ lean: true })`, only the Vex chat; Vexi and live voice have no index and keep the full core):** `LEAN_OFF_CORE` (`list_capabilities`, `write_endpoint`, `read_attachment`) leaves the core but stays authorized, named in the index, searchable and callable by name. Preload caps in `VEX_PREFETCH`; a message that only asks (`onlyAsks`) preloads no write. Offered order is append-only within the message (`keepOfferedOrder`) and `markUsed` adds no dependencies mid-message: a reordered list makes the provider charge the whole prefix again. `onlyAsks` decides loading, never permission.
- Anything that changes per message (clock, attachments) goes in the late «Datos de este momento» slot (`context/turn-context-slot.ts`), never in the system prompt: it would break the cached prefix. Measure any change here with `evals/tool-tokens/measure-vex-turns.ts` before and after.
- **Hard rule (D3):** an authorized tool called while not loaded is loaded and run in the SAME round. Wrong args on a never-seen definition return its signature (`describeToolSignature`) as a recoverable error. Voice: `loadUnofferedTool` updates the session catalog (revision CAS) and returns `tools` for `session.update`.
- **Cascade** (`session.fullCatalog`): index coverage < 0.9, prefetch > 3 s or ranking error → `full_catalog_fallback` (whole authorized catalog). Never offer less than authority because retrieval failed.
- **No evidence** is not a failure. A match of a core tool IS evidence. With none, `widen()` goes by steps: same words by likeness (`widened_search`), then the closest business area (`widened_area`), then only the core (`no_evidence` in `degraded`). The full catalog stays only for an empty message or an agent without `search_tools`.

## Look-alike tools

- Two reads that answer the same question are ONE tool. The old one keeps its handler and declares `mergedInto: { tool, preset?, when }`: the registry stops listing it, makes its name an alias and runs it when the call asks for it. Registration throws if the two do not open with the SAME permissions, or if it is a write. Args the canonical tool needs only on its own go in `requiredAlone`.
- Any new consumer of raw tool calls must go through `resolveCall` / `resolveProviderCall` (name + args); `canonicalName` alone loses the preset. Playbook contracts, parallel reads, script allowlist and verifiers use canonical names.
- `orgPanelOnly` hides a tool from stores: presentation, never permission. The 17 design tools (`vex_design_*`, `vex_flow_*`, `vex_email_*`, `vex_wa_*`, `vex_print_*`) exist only in their editor's turn (`resolveAgentLoopArgs`).
- Tools that must stay apart say so in their sheet («No la uses para …: usa X»).
- **Free discovery rounds:** rounds with only `search_tools`, an out-of-authority name or INVALID_ARGS on an unloaded tool give the round back, up to `FREE_DISCOVERY_ROUNDS_PER_TURN = 3`.
- **Session-backed discovery (hotfix #936):** `search_playbooks`/`load_playbook` and `search_recipes`/`load_recipe` join the core ONLY when the turn created the matching session (`playbookSession` / `recipeSession`), always ∩ authority (`SESSION_DISCOVERY`, `enableSessionDiscovery`). Without session they answer `*_SESSION_REQUIRED`. Never tell the model a tool «quedó cargada» unless `load()` returned its name.
- Exhausted rounds get ONE tool-free closing inference; the canned `exhausted` notice only if it fails, never after an `unknown_effect` write.

## Progressive discovery and measurement (F10)

- `AI_TOOL_DISCOVERY_STUBS` (off by default; a cost optimization, not a plan capability). Off: registry, core, `select` output, system text and trace attributes are byte-identical (golden hash in `ai-agent.discovery-stubs.spec.ts`). On: `select(..., { stubs: true })` sends preloaded tools as schema-less stubs (`name — line (lee|escribe)`, one system message per round) and `describe_tool` joins the core (`coreDiscovery()`).
- `describe_tool(name)` returns the TypeScript declaration (`tool-declaration.builder.ts`) and examples as a TOOL RESULT; it never changes the definitions list. It derives from the same authorized documents as search, stubs and index: an unauthorized name answers «Tu rol no permite…», an unknown one «No existe…», same shape, nothing else revealed.
- Every turn traces `definition_tokens`, `context_tokens`, `token_estimator: bytes_v1`, `offered_tool_count`, `authorized_tool_count`, `full_catalog_fallback`, `full_catalog_reason` (`index_coverage_below_90`, `no_evidence`, `router_timeout`, `router_error`). `FullCatalogRateMonitor` logs `TOOL_ROUTER_FULL_CATALOG_RATE` when more than 5 % of routed turns (window 200, minimum 20) fall back.
- Measurement kit: `ai-engine/evals/tool-tokens/` (30-task bank, configs 0/1/2, `REPORT.md`). `bytes_v1` is a pessimistic byte estimate, not provider tokens. N14 gate: discovery turns on only with ≥ 30 % fewer input tokens per turn; scripts only with ≥ 50 % fewer tokens and ≥ 40 % fewer rounds on multi-step tasks; never with a lower success rate. Uncommitted tools leak into the measured registry: measure on a clean tree.

## Global knowledge (summary)

- One canonical doc `tool:<name>:<version>`, global/tenant-null, hashed contract (no private prompts/customer examples). Indexed after decentralized `onModuleInit` (`onApplicationBootstrap` + worker barrier), job `index-knowledge`, logical retirement only.
- Embeddings: separate app `agent_knowledge_embeddings`, `ai_feature_category='rag_embeddings'`, 1536 dims, global scope only via internal `storeGlobalKnowledgeEmbedding`. Store params never accept sentinel 0; business `semantic_search` never unions global rows.
- Platform spend: `AI_KNOWLEDGE_DAILY_TOKEN_BUDGET` default 2,000,000 in code (no deploy variable); reservations not refunded; Redis unavailable fails closed; no merchant quota consumed. No live spend without owner approval.
- Store embeddings (`EmbeddingService` / indexers): no store quota and no billing since 2026-11-24 (owner decision). `rag_embeddings` has no cap in `FEATURE_QUOTA_CONFIG`, the backfill route has no `AiAccessGuard`, and `consumeSubscriptionQuota` ignores that category, so an exhausted store plan can never break indexing.
- Detail (indexing, retrieval/RRF, cache, discovery pagination contracts, verification limits): `references/knowledge-indexing.md` (leer bajo demanda).

## Domain scope and native tool search

- ONE pure rule `common/guards/domain-scope.rule.ts` (`domainScopeDecision`) feeds both `DomainScopeGuard` and the bridge (`callerDomainScope`); out-of-domain routes are not offered nor dispatched (`API_BRIDGE_DOMAIN_SCOPE`, recoverable). Carve-outs go in the rule + its spec, never copied.
- Anthropic native tool search (F7) only after a fail-closed probe; any 4xx disables native mode for that config fingerprint and retries once without deferred tools.
- Detail: `references/domain-scope-and-native-search.md`. Router span metrics, alerts and SQL: `references/metrics.md`.

## Verification

Live validation of any routing change: `vendix-agent-golden-conversations`. Specs: `test/agentic/jest.b.config.json` (transpile-only); the 50-case routing smoke is not live recall, completion or latency.

## Related skills

`vendix-ai-agent-tools`, `vendix-agent-execution-contract`, `vendix-ai-embeddings-rag`, `vendix-prisma-migrations`, `vendix-agent-evals-observability`.
