import { publicSandboxArgs } from '../sandbox/sandbox-invocation.context';
import { agentDeadlineContext } from '../tasks/agent-deadline';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AIToolDefinition } from '../interfaces/ai-provider.interface';
import { toolNextStep, withToolNextStep } from './tool-error-guide';
import {
  APPROVED_STATE_ARG,
  DEFAULT_TOOL_VERSION,
  FISCAL_RESPONSIBILITY_VALUES,
  RegisteredTool,
  ToolPreview,
  ToolDeprecation,
  ToolExecutionContext,
  ToolExecutionResult,
} from './interfaces/tool.interface';
import {
  normalizeToolException,
  markInProcessWriteApplied,
  normalizeToolResult,
} from './tool-result.normalizer';
import { VendixHttpException, ErrorCodes } from '../../common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { runAsAgentTool } from './bridge/internal-http';
import { VexiConfirmationService } from '../../domains/store/vexi/vexi-confirmation.service';
import { validateToolArgs } from './tool-args.validator';
import { auditedScheduling } from './parallel-reads';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../domains/store/vexi/vexi-confirmation.service';
import {
  FISCAL_WRITE_APPLIED_EVENT,
  FiscalWriteAppliedEvent,
  isAppliedOutput,
} from './fiscal-write-applied.event';
import {
  AGENT_TOOL_DENIED_EVENT,
  AgentToolDeniedEvent,
  closedToolCatalog,
  isStorefrontTool,
  hasClosedToolCatalog,
} from './agent-tool-catalog';

/**
 * Whether `held` opens a non-public tool: its own `permissionCheck` when it
 * declares one, otherwise every listed permission (the default rule).
 */
export function holdsToolPermissions(tool: RegisteredTool, held: readonly string[]): boolean {
  if (tool.permissionCheck) return tool.permissionCheck(held);
  return (tool.requiredPermissions ?? []).every((p) => held.includes(p));
}

/** What a call must bring when `tool` itself is the one that runs it. */
export function ownParameters(tool: RegisteredTool): RegisteredTool['parameters'] {
  return tool.requiredAlone
    ? { ...tool.parameters, required: tool.requiredAlone }
    : tool.parameters;
}

/** Why a tool cannot join another one on its own, or `null` when it can. */
export function toolMergeProblem(tool: RegisteredTool): string | null {
  if (!tool.mergedInto) return null;
  if (tool.mergedInto.tool === tool.name) return 'it is merged into itself';
  // A write is approved, signed and undone by its own name: never merge one.
  if (
    tool.readOnly !== true ||
    tool.requiresConfirmation ||
    tool.clientSide ||
    !tool.handler
  )
    return 'only a server read can be merged into another tool';
  return null;
}

/** Same door: identical access rule, compared without order. */
function sameAccess(a: RegisteredTool, b: RegisteredTool): boolean {
  const rule = (t: RegisteredTool) =>
    JSON.stringify([t.access ?? null, [...(t.requiredPermissions ?? [])].sort()]);
  return rule(a) === rule(b) && a.permissionCheck === b.permissionCheck;
}

/**
 * T13 (N4): why a tool's access rule is invalid, or `null` when it is valid.
 * Exactly one of a non-empty `requiredPermissions` or `access: 'public'` with
 * a written `accessReason`.
 */
export function toolAccessProblem(tool: RegisteredTool): string | null {
  const hasPermissions = (tool.requiredPermissions?.length ?? 0) > 0;
  if (tool.access === 'public') {
    if (hasPermissions) return 'it is public and also requires permissions';
    if (!tool.accessReason?.trim()) return 'a public tool needs an accessReason';
    return null;
  }
  if (tool.access !== undefined) return `unknown access "${String(tool.access)}"`;
  if (!hasPermissions) {
    return "it declares neither requiredPermissions nor access: 'public'";
  }
  if (tool.requiredPermissions!.some((p) => typeof p !== 'string' || !p.trim())) {
    return 'requiredPermissions has an empty entry';
  }
  return null;
}

/**
 * FV0 (RV0.1): `fiscalResponsibility` only on writes — a read or an export
 * never shows the responsibility notice (R8). `null` when valid.
 */
export function fiscalResponsibilityProblem(
  tool: RegisteredTool,
): string | null {
  if (tool.fiscalResponsibility === undefined) return null;
  if (!FISCAL_RESPONSIBILITY_VALUES.includes(tool.fiscalResponsibility))
    return `unknown fiscalResponsibility "${String(tool.fiscalResponsibility)}"`;
  if (
    tool.requiresConfirmation !== true ||
    tool.readOnly === true ||
    tool.clientSide === true
  )
    return 'fiscalResponsibility is only valid on a confirmed write';
  return null;
}

/**
 * FV0 (RV0.2): copies the tool's declared responsibility onto its preview, so
 * the confirmation and batch cards render the notice from the registry, never
 * from what the tool's own preview (or the model) says. A preview without a
 * declaration loses any `fiscalResponsibility` it tried to set itself.
 */
export function stampFiscalResponsibility(
  tool: RegisteredTool,
  preview: ToolPreview,
): ToolPreview {
  const { fiscalResponsibility: _ignored, ...rest } = preview;
  return tool.fiscalResponsibility
    ? { ...rest, fiscalResponsibility: tool.fiscalResponsibility }
    : rest;
}

/** What stands in the log for an argument that is not written there. */
const hiddenArg = (value: unknown): string => `[${String(value).length} caracteres]`;

/**
 * Signs the state the person is about to approve with the arguments of the
 * proposal, in place: every surface stores and sends back that same object.
 */
function bindApprovedState<T extends ToolPreview | undefined>(
  args: Record<string, any>,
  preview: T,
): T {
  delete args?.[APPROVED_STATE_ARG];
  if (!preview?.approvedState) return preview;
  const { approvedState, ...shown } = preview;
  args[APPROVED_STATE_ARG] = approvedState;
  return shown as T;
}

export interface ToolExecutionOptions {
  confirmationToken?: string;
  /** Server turn binding for newly issued G proposals, never from tool args. */
  conversationId?: number;
  /** G preview transport: a token supplied here can NEVER invoke a handler. */
  proposalOnly?: boolean;
  /** Checked against a fresh preview immediately before redeeming the token. */
  expectedPreviewHash?: string;
  /**
   * Agent running the turn. For a closed-catalog agent (`agent-tool-catalog.ts`)
   * any tool outside its catalog is refused before lookup or execution.
   * Absent or an open agent: unchanged behavior.
   */
  agentKey?: string;
  /**
   * Agent that invokes the tool, for the tool itself and for the calls it
   * makes to the API (u5-12a). It changes no catalog: that is `agentKey`.
   */
  invokingAgentKey?: string;
}

/** FV0 · TV0.9 (DT-58): fiscal tools of Vex run only inside a store. */
export const FISCAL_TOOLS_STORE_ONLY_MESSAGE =
  'Vex hace cambios fiscales y contables solo dentro de una tienda; en el panel de la organización se hacen a mano.';

export const toolPreviewHash = (preview: unknown): string =>
  createHash('sha256').update(canonicalJson(preview)).digest('hex');

/**
 * Política de remoción de tools (T5).
 *
 * Un tool NO se borra: se depreca. El ciclo es:
 *
 *  1. Marcar `deprecated: {since, sunset, replacedBy}` en la factory. Desde
 *     ese momento cada invocación emite `logger.warn` en el servidor y el
 *     agent loop porta `deprecated_warning` en el frame `tool_call`, para que
 *     la traza visible lo muestre antes de que el nombre desaparezca.
 *  2. El catálogo MCP publica el marcador (`deprecated` + línea de sunset en
 *     la descripción), para que los clientes externos migren a `replacedBy`.
 *  3. Registrar `registerAlias(oldName, newName)`: durante el sunset el nombre
 *     viejo resuelve al nuevo y ningún turno en curso se rompe.
 *  4. Solo cuando el sunset VENCIÓ y `grep` del nombre viejo da CERO usos en
 *     código, specs y docs, se retira el handler con `removeTool()`.
 *  5. El alias SOBREVIVE a la remoción: turnos persistidos en
 *     `ai_messages.tool_calls` referencian nombres viejos, y el alias es lo
 *     que les permite re-resolver (o fallar con `AI_AGENT_003` + sugerencias
 *     en vez de con un nombre fantasma). `removeTool()` nunca toca `aliases`.
 */
@Injectable()
export class AIToolRegistry {
  private readonly logger = new Logger(AIToolRegistry.name);
  private tools = new Map<string, RegisteredTool>();
  /**
   * T2: `oldName → newName`. Todo breaking crea una versión nueva del tool y
   * registra aquí el nombre viejo durante el sunset, para que los turnos
   * persistidos en `ai_messages.tool_calls` sigan resolviendo. El alias
   * sobrevive a la remoción del handler (T5).
   */
  private aliases = new Map<string, string>();
  /** Reads that joined another one, by the name of the tool they joined. */
  private merged = new Map<string, Map<string, RegisteredTool>>();
  /** Domains the platform offers store by store, with how to ask. */
  private availability = new Map<
    string,
    (store_id: number) => Promise<boolean>
  >();

  constructor(
    private readonly confirmations: VexiConfirmationService,
    @Optional() private readonly events?: EventEmitter2,
  ) {}

  register(tool: RegisteredTool): void {
    const accessProblem = toolAccessProblem(tool);
    if (accessProblem) {
      throw new Error(`Tool "${tool.name}" cannot be registered: ${accessProblem}`);
    }
    const fiscalProblem = fiscalResponsibilityProblem(tool);
    if (fiscalProblem) {
      throw new Error(`Tool "${tool.name}" cannot be registered: ${fiscalProblem}`);
    }
    const mergeProblem = toolMergeProblem(tool);
    if (mergeProblem) {
      throw new Error(`Tool "${tool.name}" cannot be registered: ${mergeProblem}`);
    }
    this.assertSameAccess(tool);
    if (tool.mergedInto) {
      const into = tool.mergedInto.tool;
      if (!this.merged.has(into)) this.merged.set(into, new Map());
      this.merged.get(into)!.set(tool.name, tool);
      this.registerAlias(tool.name, into);
      return;
    }
    if (this.tools.has(tool.name)) {
      this.logger.warn(`Tool "${tool.name}" is being overwritten`);
    }
    tool.version ??= DEFAULT_TOOL_VERSION;
    tool.scheduling ??= auditedScheduling(tool);
    this.tools.set(tool.name, tool);
    this.logger.log(
      `Registered tool: ${tool.name} (${tool.domain}) v${tool.version}`,
    );
  }

  /** Joining two tools can never open one with the permissions of the other. */
  private assertSameAccess(tool: RegisteredTool): void {
    const pairs: Array<[RegisteredTool, RegisteredTool | undefined]> =
      tool.mergedInto
        ? [[tool, this.tools.get(tool.mergedInto.tool)]]
        : this.getMerged(tool.name).map((joined) => [joined, tool]);
    for (const [joined, into] of pairs)
      if (into && !sameAccess(joined, into))
        throw new Error(
          `Tool "${joined.name}" cannot be merged into "${into.name}": they do not ask for the same permissions`,
        );
  }

  /** Reads that joined `name`. */
  getMerged(name: string): RegisteredTool[] {
    return [...(this.merged.get(name)?.values() ?? [])];
  }

  /**
   * The joined read a call is really for, or `undefined` when it is for the
   * tool itself.
   */
  mergedFor(
    name: string,
    args: Record<string, any> | null | undefined,
  ): RegisteredTool | undefined {
    return this.getMerged(this.canonicalName(name)).find((tool) =>
      tool.mergedInto!.when(args ?? {}),
    );
  }

  /**
   * A call exactly as it must travel from here on: today's name, plus the
   * arguments that keep an old name doing what it did. Same call in, same call
   * out when the name is already today's one.
   */
  resolveCall<T extends Record<string, any>>(
    name: string,
    args: T,
  ): { name: string; args: T } {
    const canonical = this.canonicalName(name);
    const called = name.slice(name.lastIndexOf('.') + 1);
    const preset = this.merged.get(canonical)?.get(called)?.mergedInto?.preset;
    return {
      name: canonical,
      args: preset ? { ...args, ...preset } : args,
    };
  }

  /** {@link resolveCall} for a provider call, whose arguments travel as text. */
  resolveProviderCall<
    T extends { function: { name: string; arguments: string } },
  >(call: T): T {
    const name = this.canonicalName(call.function.name);
    if (name === call.function.name) return call;
    let args = call.function.arguments;
    try {
      const parsed = JSON.parse(args || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const resolved = this.resolveCall(call.function.name, parsed);
        if (resolved.args !== parsed) args = JSON.stringify(resolved.args);
      }
    } catch {
      // Broken JSON is reported where the call runs, as always.
    }
    return { ...call, function: { ...call.function, name, arguments: args } };
  }

  /**
   * Registra `oldName` como alias de `newName` durante una ventana de sunset.
   * No valida que el destino exista todavía: el alias puede registrarse antes
   * que la versión nueva, y un destino ausente cae al camino de nombre
   * desconocido con sugerencias (`suggestToolNames`) en vez de resolver mal.
   */
  registerAlias(oldName: string, newName: string): void {
    if (oldName === newName) {
      this.logger.warn(`Alias "${oldName}" points to itself; ignored`);
      return;
    }
    this.aliases.set(oldName, newName);
    this.logger.log(`Registered tool alias: ${oldName} → ${newName}`);
  }

  /**
   * Entry point for decentralized registration: a domain module calls this
   * from its own `onModuleInit` with its own services already injected.
   *
   * The inverse — `AIEngineModule` importing one module per tool-owning
   * domain — cannot scale: that module is `@Global()`, so every such import
   * is a candidate dependency cycle, and there are ~60 domains still to wire.
   * Inverting the direction means a new family costs one `onModuleInit` in
   * the domain that owns the data and zero edits here.
   */
  registerMany(tools: RegisteredTool[]): void {
    for (const tool of tools) {
      this.register(tool);
    }
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  /**
   * Retira el handler de un tool SIN borrar sus alias (T5, paso 4-5 de la
   * política de remoción). Solo se llama con el sunset vencido y `grep` de
   * uso en cero; el alias sobrevive para que los turnos persistidos en
   * `ai_messages.tool_calls` sigan resolviendo o fallen con gracia.
   *
   * @returns `true` si existía y se retiró, `false` si no estaba registrado.
   */
  removeTool(name: string): boolean {
    if (!this.tools.has(name)) return false;
    this.tools.delete(name);
    this.logger.warn(
      `Tool "${name}" removed; its aliases survive for persisted turns`,
    );
    return true;
  }

  /**
   * Marcador de deprecación del tool ya resuelto (acepta alias y nombres con
   * namespace de proveedor), o `undefined` si está vigente. Lo consumen el
   * agent loop (frame `tool_call`) y el catálogo MCP.
   */
  getDeprecation(name: string): ToolDeprecation | undefined {
    const resolved = this.resolveToolName(name);
    return resolved ? this.tools.get(resolved)?.deprecated : undefined;
  }

  getAll(): RegisteredTool[] {
    return Array.from(this.tools.values());
  }

  /** Aliases resolve to canonical definitions; they never create extra documents. */
  getAliases(): Record<string, string> {
    return Object.fromEntries(
      [...this.aliases.keys()].sort().flatMap((alias) => {
        const canonical = this.resolveToolName(alias);
        return canonical ? [[alias, canonical]] : [];
      }),
    );
  }

  getToolsForDomain(domain: string): AIToolDefinition[] {
    return Array.from(this.tools.values())
      .filter((t) => t.domain === domain)
      .map((t) => this.toDefinition(t));
  }

  getAllDefinitions(): AIToolDefinition[] {
    return Array.from(this.tools.values()).map((t) => this.toDefinition(t));
  }

  getAvailableDefinitions(userPermissions?: string[]): AIToolDefinition[] {
    return Array.from(this.tools.values())
      .filter(
        (t) =>
          !isStorefrontTool(t) &&
          this.isOfferedHere(t) &&
          this.isPermitted(t, userPermissions),
      )
      .map((t) => this.toDefinition(t));
  }

  /**
   * Scope entries are canonical names/aliases or domains, never permissions. A
   * tool also answers to the domains of the reads that joined it.
   */
  matchesScope(toolName: string, scope: ReadonlySet<string>): boolean {
    const name = this.canonicalName(toolName);
    const tool = this.get(name);
    return (
      !!tool &&
      (scope.has(name) ||
        scope.has(tool.domain) ||
        this.getMerged(name).some((joined) => scope.has(joined.domain)))
    );
  }

  /**
   * A domain the platform offers store by store: its tools stay out of every
   * list until `check` says yes for the store of the turn.
   */
  registerAvailability(
    domain: string,
    check: (store_id: number) => Promise<boolean>,
  ): void {
    this.availability.set(domain, check);
  }

  /**
   * Leaves in `context` the domains its store does not have. Call it before
   * asking for a list: those are synchronous, and without this answer (or if
   * the check fails) the domain stays hidden.
   */
  async loadHiddenDomains(
    context = RequestContextService.getContext(),
  ): Promise<void> {
    if (!context || !this.availability.size) return;
    const { store_id } = context;
    const hidden = await Promise.all(
      [...this.availability].map(async ([domain, check]) => {
        try {
          return store_id && (await check(store_id)) ? [] : [domain];
        } catch (error) {
          this.logger.warn(
            `Domain "${domain}" stays hidden: ${(error as Error)?.message}`,
          );
          return [domain];
        }
      }),
    );
    context.hidden_tool_domains = hidden.flat();
  }

  isDomainHidden(
    domain: string,
    context = RequestContextService.getContext(),
  ): boolean {
    return (
      this.availability.has(domain) &&
      (context?.hidden_tool_domains?.includes(domain) ?? true)
    );
  }

  /**
   * What only makes sense in the organization panel is not shown in a store,
   * nor what the platform does not offer to this one.
   */
  private isOfferedHere(tool: RegisteredTool): boolean {
    return (
      !this.isDomainHidden(tool.domain) &&
      (!tool.orgPanelOnly ||
        RequestContextService.getContext()?.app_type === 'ORG_ADMIN')
    );
  }

  /**
   * Agent-scoped catalog: permission-filtered tools further narrowed by the
   * agent row (`ai_agents.allowed_tools` / `ai_agents.denied_tools`).
   *
   * Order is load-bearing and never inverted: `allowed_tools` (when non-empty)
   * intersects first, `denied_tools` subtracts LAST, so a deny always wins
   * over an allow. Both lists accept bare tool names and domain names; names
   * resolve through aliases so a renamed tool keeps its agent scope.
   *
   * A closed-catalog agent (`agent_key` in `agent-tool-catalog.ts`) inverts
   * the empty-allowlist default: only its code-owned catalog can appear, by
   * exact name, intersected with `allowed_tools`; empty `allowed_tools` → no
   * tools at all.
   */
  getAgentDefinitions(
    userPermissions?: string[],
    agentScope?: {
      allowed_tools?: string[];
      denied_tools?: string[];
      agent_key?: string | null;
    },
  ): AIToolDefinition[] {
    const closed = closedToolCatalog(agentScope?.agent_key);
    if (closed && !agentScope?.allowed_tools?.length) return [];
    const allowed = agentScope?.allowed_tools?.length
      ? new Set(agentScope.allowed_tools.map((n) => this.canonicalName(n)))
      : null;
    const denied = new Set(
      (agentScope?.denied_tools ?? []).map((n) => this.canonicalName(n)),
    );
    return Array.from(this.tools.values())
      .filter((t) => {
        if (closed && !closed.has(t.name)) return false;
        // Vexi público F2: storefront tools exist only for a closed-catalog
        // agent; a staff turn (Vex, no agent) never sees them.
        if (!closed && isStorefrontTool(t)) return false;
        if (!this.isOfferedHere(t)) return false;
        if (!this.isPermitted(t, userPermissions)) return false;
        if (allowed && !this.matchesScope(t.name, allowed)) {
          return false;
        }
        if (this.matchesScope(t.name, denied)) return false;
        return true;
      })
      .map((t) => this.toDefinition(t));
  }

  /**
   * Permission-filtered catalog restricted to side-effect-free tools.
   * Used by surfaces that execute without a confirmation step (realtime
   * voice). Fail-closed: a tool that does not declare `readOnly: true` is
   * excluded even if the user holds every permission it requires.
   */
  getReadOnlyDefinitions(userPermissions?: string[]): AIToolDefinition[] {
    return Array.from(this.tools.values())
      .filter(
        (t) =>
          t.readOnly === true &&
          !isStorefrontTool(t) &&
          this.isOfferedHere(t) &&
          this.isPermitted(t, userPermissions),
      )
      .map((t) => this.toDefinition(t));
  }

  /**
   * Tools the browser executes. Published to every surface — including voice,
   * where navigating by speech is the whole point — but never executed here.
   */
  getClientSideDefinitions(userPermissions?: string[]): AIToolDefinition[] {
    return Array.from(this.tools.values())
      .filter(
        (t) => t.clientSide === true && this.isPermitted(t, userPermissions),
      )
      .map((t) => this.toDefinition(t));
  }

  // Both resolve through `resolveToolName` for the same reason `executeTool`
  // does: a provider-namespaced name must reach the same flags as the bare one.
  // Without it, `isClientSide('default_api.ui_navigate')` is false and the
  // agent tries to run a browser command on the server. Still fail-closed — the
  // answer comes from the resolved tool's own flag, never from a default.
  isReadOnly(name: string): boolean {
    const resolved = this.resolveToolName(name);
    return resolved ? this.tools.get(resolved)?.readOnly === true : false;
  }

  isClientSide(name: string): boolean {
    const resolved = this.resolveToolName(name);
    return resolved ? this.tools.get(resolved)?.clientSide === true : false;
  }

  /**
   * Explicit `irreversible` mark on the resolved tool. Unknown names answer
   * false here — the plan service fails those closed on its own layer, where
   * it can route them to a per-step card instead of smuggling them through.
   */
  isIrreversible(name: string): boolean {
    const resolved = this.resolveToolName(name);
    return resolved ? this.tools.get(resolved)?.irreversible === true : false;
  }

  /**
   * T36: the SAME T13 gate the tool itself applies (`isPermitted` over the
   * request's permissions, falling back to roles when the list resolved
   * empty), exposed so the undo of a batch step goes through the tool's own
   * permission check. Throws `AI_AGENT_003` for an unknown tool and
   * `AI_AGENT_004` when the caller no longer holds the permissions. Pure: it
   * runs nothing and changes no registry state.
   */
  assertPermitted(name: string): void {
    const resolved = this.resolveToolName(name);
    const tool = resolved ? this.tools.get(resolved) : undefined;
    if (!tool) {
      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_003,
        `La herramienta "${name}" no existe.`,
      );
    }
    const requestContext = RequestContextService.getContext();
    const granted = requestContext?.permissions?.length
      ? requestContext.permissions
      : (requestContext?.roles ?? []);
    if (!this.isPermitted(tool, granted)) {
      throw new VendixHttpException(ErrorCodes.AI_AGENT_004);
    }
  }

  /**
   * Permissions the caller lacks among the tools hidden from them, sorted and
   * deduplicated. Lets the turn tell the model which areas the role cannot use
   * (T13) without listing the hidden tools themselves. A domain this store does
   * not have is never named: no role would give it.
   */
  getDeniedPermissions(userPermissions?: string[]): string[] {
    const held = new Set(userPermissions ?? []);
    const denied = new Set<string>();
    for (const tool of this.tools.values()) {
      if (this.isDomainHidden(tool.domain)) continue;
      if (this.isPermitted(tool, userPermissions)) continue;
      for (const p of tool.requiredPermissions ?? []) {
        if (!held.has(p)) denied.add(p);
      }
    }
    return [...denied].sort();
  }

  /**
   * Server gate of a closed-catalog agent: whatever the model asks for, only
   * an exact (or provider-namespaced) catalog name passes. Aliases do not
   * widen it — a catalog lists canonical names. Every refusal leaves a trace:
   * a warn log line and an {@link AGENT_TOOL_DENIED_EVENT} event.
   */
  private assertInAgentCatalog(name: string, agentKey?: string): void {
    const closed = closedToolCatalog(agentKey);
    if (!closed) {
      // Vexi público F2, inverse fence: a storefront tool never runs outside
      // a closed-catalog (public) turn.
      const resolved = this.resolveToolName(name);
      const tool = resolved ? this.tools.get(resolved) : undefined;
      if (tool && isStorefrontTool(tool))
        throw new VendixHttpException(
          ErrorCodes.AI_AGENT_004,
          `La herramienta "${name}" no está disponible para este asistente.`,
        );
      return;
    }
    const resolved = this.resolveToolName(name);
    if (resolved && closed.has(resolved)) return;
    this.recordAgentToolDenial(name, agentKey!, 'execute');
    throw new VendixHttpException(
      ErrorCodes.AI_AGENT_004,
      `La herramienta "${name}" no está disponible para este asistente.`,
    );
  }

  /**
   * Trace of a closed-catalog agent asking for a tool outside its catalog:
   * one warn log line plus an {@link AGENT_TOOL_DENIED_EVENT} event. Used by
   * the registry gate and by the agent loop, which refuses unoffered names
   * before they ever reach `executeTool`. Open agents are never traced here.
   */
  recordAgentToolDenial(
    name: string,
    agentKey: string,
    stage: AgentToolDeniedEvent['stage'],
  ): void {
    if (!closedToolCatalog(agentKey)) return;
    const context = RequestContextService.asyncLocalStorage.getStore();
    const event: AgentToolDeniedEvent = {
      agent_key: agentKey,
      tool: name,
      stage,
      store_id: context?.store_id,
      organization_id: context?.organization_id,
      user_id: context?.user_id,
      occurred_at: new Date().toISOString(),
    };
    this.logger.warn(
      `Closed-catalog agent "${agentKey}" denied tool "${name}" ${JSON.stringify(event)}`,
    );
    try {
      this.events?.emit(AGENT_TOOL_DENIED_EVENT, event);
    } catch (error) {
      this.logger.warn(
        `Could not emit ${AGENT_TOOL_DENIED_EVENT}: ${(error as Error).message}`,
      );
    }
  }

  /**
   * T13: fail-closed. A public tool needs no permission; any other tool needs
   * a non-empty `requiredPermissions` fully held. A tool that declares neither
   * (only reachable if someone bypasses `register`) is denied to everyone.
   */
  private isPermitted(
    tool: RegisteredTool,
    userPermissions?: string[],
  ): boolean {
    if (toolAccessProblem(tool)) return false;
    if (tool.access === 'public') return true;
    if (!userPermissions) return false;
    return holdsToolPermissions(tool, userPermissions);
  }

  /**
   * The registered name behind what the provider actually sent.
   *
   * Gemini namespaces function calls (`default_api.update_product_price`), so
   * an exact-match lookup rejects a call that named the right tool. The suffix
   * after the last dot is tried before giving up, which recovers those without
   * loosening the match for anything else: dots are not legal in tool names.
   */
  /**
   * The name to use everywhere downstream: the registered one when it resolves,
   * and otherwise whatever the provider sent, so an unknown tool still reports
   * the name the model actually used.
   */
  canonicalName(name: string): string {
    return this.resolveToolName(name) ?? name;
  }

  /**
   * Versión del contrato del tool ya resuelto, para el catálogo MCP y el
   * envelope de salida. Fuera del registry para no contaminar el schema
   * `AIToolDefinition` que viaja a los proveedores con una clave extra que
   * sus APIs estrictas rechazarían.
   */
  getToolVersion(name: string): string {
    const resolved = this.resolveToolName(name);
    const tool = resolved ? this.tools.get(resolved) : undefined;
    return tool?.version ?? DEFAULT_TOOL_VERSION;
  }

  private resolveToolName(name: string): string | null {
    if (this.tools.has(name)) return name;

    const withoutNamespace = name.includes('.')
      ? name.slice(name.lastIndexOf('.') + 1)
      : null;

    if (withoutNamespace && this.tools.has(withoutNamespace)) {
      return withoutNamespace;
    }

    // T2: alias explícitos `oldName → newName`, con guarda anti-ciclos. Solo
    // los alias registrados redirigen: una resolución difusa aquí (reusar
    // `suggestToolNames` para adivinar) ejecutaría un tool que el modelo no
    // nombró, así que lo desconocido sigue lanzando AI_AGENT_003 con
    // sugerencias para que el loop se corrija en el turno siguiente.
    const seen = new Set<string>([name]);
    let candidate: string | undefined = this.aliases.get(
      withoutNamespace ?? name,
    );
    while (candidate) {
      if (this.tools.has(candidate)) return candidate;
      if (seen.has(candidate)) return null;
      seen.add(candidate);
      candidate = this.aliases.get(candidate);
    }

    return null;
  }

  /**
   * Real tool names closest to one the model made up.
   *
   * Scored by shared `snake_case` segments rather than edit distance: the
   * hallucinations seen in practice are prefix/suffix inventions over real
   * vocabulary (`ui_find_product` for `find_product`, `get_orders_list` for
   * `list_orders`), which segment overlap catches and character distance
   * mostly does not.
   */
  private suggestToolNames(name: string, limit = 4): string[] {
    const wanted = new Set(name.split('_').filter(Boolean));
    if (!wanted.size) return [];

    return [...this.tools.values()]
      // A name the store does not have would tell it that the feature exists.
      .filter((tool) => !this.isDomainHidden(tool.domain))
      .map(({ name: candidate }) => {
        const parts = candidate.split('_').filter(Boolean);
        const shared = parts.filter((part) => wanted.has(part)).length;
        return { candidate, shared };
      })
      .filter((entry) => entry.shared > 0)
      .sort(
        (a, b) =>
          b.shared - a.shared || a.candidate.length - b.candidate.length,
      )
      .slice(0, limit)
      .map((entry) => entry.candidate);
  }

  /**
   * The single choke point for every tool execution in the product: the agent
   * loop, the realtime voice bridge and the MCP provider all land here. The
   * confirmation gate lives at this level for exactly that reason — putting it
   * in the agent loop would leave the other two unprotected and would have to
   * be re-implemented for every surface added later.
   */
  async executeTool(
    name: string,
    args: Record<string, any>,
    options?: ToolExecutionOptions,
  ): Promise<string> {
    return this.executeToolRaw(name, args, options);
  }

  /**
   * G re-reads the SAME domain preview; it cannot execute or mint approval.
   * `recheck`: `args` are the signed ones of a proposal already shown, so the
   * preview may read the state it approved. Never set it for a new proposal:
   * there that field comes from the model and is dropped.
   */
  async previewForConsent(
    name: string,
    args: Record<string, unknown>,
    options: { recheck?: boolean } & Pick<
      ToolExecutionOptions,
      'conversationId' | 'invokingAgentKey'
    > = {},
  ) {
    const canonicalName = this.canonicalName(name);
    const tool = this.get(canonicalName);
    const context = RequestContextService.asyncLocalStorage.getStore();
    if (
      !context?.user_id ||
      !context.store_id ||
      !context.organization_id ||
      !tool?.requiresConfirmation ||
      tool.clientSide ||
      !tool.preview
    )
      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_004,
        'Esta acción requiere revisión con clic.',
      );
    const granted = context.permissions?.length
      ? context.permissions
      : (context.roles ?? []);
    if (
      toolAccessProblem(tool) ||
      (tool.access !== 'public' && !holdsToolPermissions(tool, granted))
    )
      throw new VendixHttpException(ErrorCodes.AI_AGENT_004);
    const validation = validateToolArgs(canonicalName, tool.parameters, args);
    if (!validation.ok)
      throw new VendixHttpException(ErrorCodes.AI_AGENT_004, validation.error);
    if (!options.recheck) delete args[APPROVED_STATE_ARG];
    const caller = {
      ...context,
      ...(options.conversationId != null ? { conversation_id: options.conversationId } : {}),
      ...(options.invokingAgentKey ? { agent_key: options.invokingAgentKey } : {}),
    };
    // Like when it is proposed: what the preview asks the API says who asks.
    const raw = await runAsAgentTool(caller, () => tool.preview!(args, caller));
    const preview = bindApprovedState(
      args,
      raw ? stampFiscalResponsibility(tool, raw) : raw,
    );
    if (!preview || preview.status === 'error')
      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_005,
        preview?.message ?? 'No hay una propuesta válida para consentir.',
      );
    return {
      arguments: args,
      preview,
      toolVersion: tool.version ?? DEFAULT_TOOL_VERSION,
    };
  }

  /**
   * What the person pasted never reaches the log, only its length; neither
   * inside the steps of a batch or a plan, at any depth or sent as JSON text.
   */
  private loggedArgs(
    tool: Pick<RegisteredTool, 'unloggedArgs'> | undefined,
    args: Record<string, any>,
  ): Record<string, any> {
    const step = typeof args.tool === 'string' ? this.stepArguments(args.arguments) : null;
    return Object.fromEntries(
      Object.entries(args).map(([key, value]) => [
        key,
        tool?.unloggedArgs?.includes(key)
          ? hiddenArg(value)
          : step && key === 'arguments'
            ? this.loggedArgs(this.get(this.canonicalName(args.tool)), step)
            : key === 'arguments' && typeof args.tool === 'string' && typeof value === 'string'
              ? hiddenArg(value)
              : this.loggedValue(value),
      ]),
    );
  }

  private loggedValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item) => this.loggedValue(item));
    if (value && typeof value === 'object') return this.loggedArgs(undefined, value);
    if (typeof value !== 'string' || !/^\s*[[{]/.test(value)) return value;
    try {
      return this.loggedValue(JSON.parse(value));
    } catch {
      // Steps cut or badly written: what they carry cannot be told apart.
      return /"(tool|arguments)"/.test(value) ? hiddenArg(value) : value;
    }
  }

  /** Arguments of a step, also when they came as JSON text. */
  private stepArguments(given: unknown): Record<string, any> | null {
    let value = given;
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        return null;
      }
    }
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, any>)
      : null;
  }

  /** Opt-in consumer API. Legacy handlers, aliases and MCP strings stay intact. */
  async executeToolResult(
    name: string,
    args: Record<string, unknown>,
    options?: ToolExecutionOptions & { evidenceRef?: string },
  ): Promise<ToolExecutionResult> {
    const tool = this.mergedFor(name, this.resolveCall(name, args).args) ??
      this.get(this.canonicalName(name));
    let handlerStarted = false;
    const context = {
      write: tool?.requiresConfirmation === true,
      evidenceRef: options?.evidenceRef,
      domain: tool?.domain,
      closedCatalog: hasClosedToolCatalog(options?.agentKey),
    };
    try {
      const raw = await this.executeToolRaw(name, args, options, () => {
        handlerStarted = true;
      });
      return normalizeToolResult(raw, context);
    } catch (error) {
      const payload =
        error instanceof VendixHttpException
          ? (error.getResponse() as Record<string, unknown>)
          : null;
      // Keep the existing proposal/token circuit, including preview refusals.
      if (payload?.error_code === 'AI_AGENT_005') throw error;
      return normalizeToolException(error, { ...context, handlerStarted });
    }
  }

  private async executeToolRaw(
    name: string,
    args: Record<string, any>,
    options?: ToolExecutionOptions,
    onHandlerStart?: () => void,
  ): Promise<string> {
    // Closed-catalog gate (Vexi público F1): runs before name resolution so an
    // internal tool is never looked up, previewed or executed, and an unknown
    // name never earns suggestions that would reveal the internal catalog.
    this.assertInAgentCatalog(name, options?.agentKey);
    const resolvedName = this.resolveToolName(name);
    const listed = resolvedName ? this.tools.get(resolvedName) : undefined;
    // Read by its old name or by its new one, a joined read runs as itself.
    if (listed) args = this.resolveCall(name, args).args;
    const joined = listed ? this.mergedFor(listed.name, args) : undefined;
    const tool = joined ?? listed;
    if (!tool || !listed) {
      // A bare "not found" ends the turn: the model has no way to recover and
      // tells the user the record does not exist, when what happened is that
      // it invented a tool name. Handing back the closest real names lets the
      // loop correct itself on the next iteration instead of giving up.
      const suggestions = this.suggestToolNames(name);
      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_003,
        suggestions.length
          ? `La herramienta "${name}" no existe. Las que más se le parecen: ${suggestions.join(', ')}. Vuelve a intentarlo con una de esas.`
          : `La herramienta "${name}" no existe. Revisa el catálogo antes de volver a llamarla.`,
      );
    }

    // T5: el deprecado resuelve igual pero avisa en el servidor; el aviso al
    // modelo viaja en el frame `tool_call` (agent loop), no aquí, para no
    // contaminar la respuesta del handler que el turno persiste.
    if (tool.deprecated) {
      const sunset = tool.deprecated.sunset
        ? `, se retira en ${tool.deprecated.sunset}`
        : '';
      const replacement = tool.deprecated.replacedBy
        ? `; usa "${tool.deprecated.replacedBy}" en su lugar`
        : '';
      this.logger.warn(
        `Tool "${resolvedName}" está deprecado desde v${tool.deprecated.since}${sunset}${replacement}`,
      );
    }

    // Loud failure on purpose. A client that does not know how to dispatch a
    // UI command must find out here, not receive an empty `200` that the
    // model then narrates as a completed action the user never saw happen.
    if (tool.clientSide) {
      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_003,
        `"${name}" es una acción de la pantalla: solo funciona con Vendix abierto en el navegador.`,
      );
    }

    const requestContext = RequestContextService.getContext();
    const context: ToolExecutionContext = {
      organization_id: requestContext?.organization_id,
      store_id: requestContext?.store_id,
      user_id: requestContext?.user_id,
      roles: requestContext?.roles,
      ...(options?.conversationId != null
        ? { conversation_id: options.conversationId }
        : {}),
      ...((options?.invokingAgentKey ?? options?.agentKey)
        ? { agent_key: options?.invokingAgentKey ?? options?.agentKey }
        : {}),
      ...(agentDeadlineContext.getStore()
        ? {
            signal: agentDeadlineContext.getStore()!.signal,
            deadlineMs: agentDeadlineContext.getStore()!.deadlineMs,
          }
        : {}),
    };

    // T13: fail-closed. Only a public tool skips the check; a tool with no
    // access rule at all is denied (register() already refuses it).
    if (toolAccessProblem(tool)) {
      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_004,
        `La herramienta "${name}" no tiene regla de acceso y no se puede usar.`,
      );
    }
    // Check permissions — use granular permissions if available, fall back to roles
    if (tool.access !== 'public' && tool.requiredPermissions?.length) {
      // `[]` is truthy, so `permissions || roles` never reaches the fallback
      // for a user whose permission list resolved empty. Check length.
      const granted = requestContext?.permissions;
      const userPermissions = granted?.length ? granted : (context.roles ?? []);
      const hasPermission = holdsToolPermissions(tool, userPermissions);
      if (!hasPermission) {
        throw new VendixHttpException(
          ErrorCodes.AI_AGENT_004,
          `Tu usuario no tiene permiso para usar "${name}".`,
        );
      }
    }

    // FV0 · TV0.9 (R7 · RV0.9, DT-58): fiscal and accounting changes through
    // Vex happen only inside a store. From the organization panel (or without
    // a store in context) they are not offered and nothing runs.
    if (
      tool.fiscalResponsibility &&
      (!requestContext?.store_id || requestContext?.app_type === 'ORG_ADMIN')
    ) {
      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_004,
        FISCAL_TOOLS_STORE_ONLY_MESSAGE,
      );
    }

    // Validación en el borde (T3): ningún `preview` ni `handler` ejecuta con
    // args inválidos. Va DESPUÉS del permiso para no filtrar el schema a quien
    // no puede usar el tool, y ANTES de la confirmación para no acuñar un
    // token sobre basura. El fallo NO lanza: devuelve `{error, next_step}` en
    // español, la misma doctrina de los handlers — un `AI_AGENT_003` opaco no
    // le dice al modelo qué corregir.
    const edgeValidation = validateToolArgs(
      listed.name,
      ownParameters(tool),
      args,
    );
    if (!edgeValidation.ok) {
      this.logger.warn(
        `Tool "${name}" rejected at the edge: ${edgeValidation.error}`,
      );
      return JSON.stringify({
        error: edgeValidation.error,
        next_step: edgeValidation.next_step,
        ...(onHandlerStart ? { error_code: 'INVALID_ARGS' } : {}),
      });
    }

    if (tool.requiresConfirmation) {
      await this.enforceConfirmation(
        tool,
        name,
        args,
        context,
        options?.proposalOnly ? undefined : options?.confirmationToken,
        options?.expectedPreviewHash,
        options?.conversationId,
      );
    }

    if (options?.proposalOnly) {
      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_004,
        'Esta superficie sólo prepara propuestas de escritura.',
      );
    }

    // `handler` is optional only so `clientSide` tools can omit it. Reaching
    // here without one means a server-side tool was registered incomplete —
    // a wiring bug, surfaced rather than swallowed as an empty result.
    if (!tool.handler) {
      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_003,
        `La herramienta "${name}" no está disponible en este momento.`,
      );
    }

    try {
      this.logger.log(
        `Executing tool: ${name} with args: ${JSON.stringify(this.loggedArgs(tool, publicSandboxArgs(tool.name, args))).substring(0, 200)}`,
      );
      agentDeadlineContext.getStore()?.assertCanStart();
      // FV0 · TV0.3: the "before" of a fiscal write is its preview, taken
      // right before the handler runs (never trusted for the write itself).
      const fiscalBefore = tool.fiscalResponsibility
        ? await this.safeFiscalPreview(tool, args, context)
        : null;
      onHandlerStart?.();
      const { handler } = tool;
      const result = await runAsAgentTool(context, () => handler(args, context));
      if (tool.fiscalResponsibility && isAppliedOutput(result)) {
        await this.emitFiscalWriteApplied(tool, args, context, {
          preview: fiscalBefore,
          output: result,
          agentKey: options?.agentKey,
        });
      }
      // Only reached after the confirmation token was redeemed: a confirmed
      // in-process write that returned without failure IS applied.
      if (tool.requiresConfirmation && tool.effectTransport !== 'http')
        return withToolNextStep(
          markInProcessWriteApplied(result) as string,
          tool,
        );
      return hasClosedToolCatalog(options?.agentKey)
        ? result
        : withToolNextStep(result, tool);
    } catch (error: any) {
      if (onHandlerStart) throw error;
      if (error instanceof VendixHttpException) throw error;
      const message =
        resolvedName === 'run_readonly_script' || resolvedName === 'run_analysis'
          ? 'SANDBOX_EXECUTION_FAILED'
          : error.message;
      this.logger.error(`Tool "${name}" execution failed: ${message}`);
      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_003,
        `No se pudo completar "${name}": ${message}`,
      );
    }
  }

  /**
   * Turns the rejection into the proposal.
   *
   * Called without a token, this computes the diff, mints a token bound to
   * (user, tool, arguments) and throws `AI_AGENT_005` carrying both. The agent
   * loop hands that error back to the model as a tool result, so the model
   * narrates the pending change and asks — no propose/confirm plumbing is
   * needed in any individual surface.
   *
   * Called with a token, it redeems it. Single use: a second attempt with the
   * same token fails, so a double-clicked "Aprobar" cannot apply twice.
   */
  private async enforceConfirmation(
    tool: RegisteredTool,
    name: string,
    args: Record<string, any>,
    context: ToolExecutionContext,
    confirmationToken?: string,
    expectedPreviewHash?: string,
    conversationId?: number,
  ): Promise<void> {
    if (!confirmationToken) {
      delete args?.[APPROVED_STATE_ARG];
      const preview = bindApprovedState(
        args,
        tool.preview
          ? await this.stampedPreview(tool, args, context)
          : undefined,
      );

      // A preview that already knows the change is impossible must not hand
      // out a token — approving it would only surface the same failure later.
      if (preview?.status === 'error') {
        throw new VendixHttpException(
          ErrorCodes.AI_AGENT_005,
          preview.message ?? 'Este cambio no se puede aplicar.',
          {
            tool: name,
            preview,
            // Which tool or screen resolves it, for the refusal the model reads.
            next_step: toolNextStep(preview.errorCode, tool.domain),
          } as any,
        );
      }

      const strictContext = RequestContextService.asyncLocalStorage.getStore();
      const token =
        preview && strictContext?.store_id && strictContext.organization_id
          ? await this.confirmations.issue(name, args, context.user_id, {
              previewHash: toolPreviewHash(preview),
              organizationId: strictContext.organization_id,
              storeId: strictContext.store_id,
              toolVersion: tool.version ?? DEFAULT_TOOL_VERSION,
              ...(conversationId && { conversationId }),
            })
          : await this.confirmations.issue(name, args, context.user_id);

      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_005,
        `La herramienta "${name}" requiere confirmación del usuario antes de ejecutarse.`,
        {
          tool: name,
          arguments: args,
          preview,
          confirmation_token: token,
        } as any,
      );
    }

    if (expectedPreviewHash !== undefined) {
      // Bound to a copy: the arguments keep the state that was approved.
      const preview = bindApprovedState(
        { ...args },
        tool.preview
          ? await this.stampedPreview(tool, args, context)
          : undefined,
      );
      if (
        !preview ||
        preview.status === 'error' ||
        toolPreviewHash(preview) !== expectedPreviewHash
      )
        throw new VendixHttpException(
          ErrorCodes.AI_AGENT_005,
          'Los valores cambiaron. Revisa y aprueba una propuesta nueva.',
        );
    }

    const outcome = await this.confirmations.redeem(
      confirmationToken,
      name,
      args,
      context.user_id,
    );

    if (outcome === 'ok') return;

    throw new VendixHttpException(
      ErrorCodes.AI_AGENT_005,
      outcome === 'mismatch'
        ? `La confirmación no corresponde a estos cambios. Vuelve a proponer "${name}" y pide aprobación de nuevo.`
        : `La confirmación de "${name}" expiró o ya se usó. Vuelve a proponer el cambio.`,
      { tool: name, reason: outcome } as any,
    );
  }

  /** Preview for the audit row only; a failing preview never blocks the write. */
  private async safeFiscalPreview(
    tool: RegisteredTool,
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<ToolPreview | null> {
    if (!tool.preview) return null;
    try {
      return (await this.stampedPreview(tool, args, context)) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * FV0 · TV0.3: one event per applied fiscal write. Awaited so the audit row
   * lands before the response; a listener failure never undoes the write.
   */
  private async emitFiscalWriteApplied(
    tool: RegisteredTool,
    args: Record<string, any>,
    context: ToolExecutionContext,
    input: { preview: ToolPreview | null; output: string; agentKey?: string },
  ): Promise<void> {
    if (!this.events) return;
    const event: FiscalWriteAppliedEvent = {
      tool: tool.name,
      domain: tool.domain,
      fiscalResponsibility: tool.fiscalResponsibility!,
      irreversible: tool.irreversible === true,
      args,
      preview: input.preview,
      output: input.output,
      user_id: context.user_id,
      store_id: context.store_id,
      organization_id: context.organization_id,
      conversation_id: context.conversation_id,
      ...(input.agentKey ? { agent_key: input.agentKey } : {}),
    };
    try {
      await this.events.emitAsync(FISCAL_WRITE_APPLIED_EVENT, event);
    } catch (error) {
      this.logger.warn(
        `Fiscal audit event failed for "${tool.name}": ${(error as Error)?.message}`,
      );
    }
  }

  private async stampedPreview(
    tool: RegisteredTool,
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<ToolPreview | undefined> {
    const preview = await runAsAgentTool(context, () => tool.preview!(args, context));
    return preview ? stampFiscalResponsibility(tool, preview) : preview;
  }

  private toDefinition(tool: RegisteredTool): AIToolDefinition {
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    };
  }
}
