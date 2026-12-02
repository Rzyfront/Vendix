import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import type {
  WorkflowIssue,
  WorkflowValidationContext,
  WorkflowValidationResult,
} from '@common/workflows/contract';
import { WorkflowDefinitionsService } from '../definitions/workflow-definitions.service';
import {
  VEX_FLOW_DESIGN_MAX_HISTORY,
  VexFlowDesignIssue,
  VexFlowDesignResult,
  VexFlowDesignSession,
  VexFlowDesignState,
} from './workflow-vex-design.types';

/** TTL de la sesión de borrador en Redis (2 horas), igual que el editor de apps. */
const SESSION_TTL_SECONDS = 7200;
/** Tope del respaldo en memoria (solo se usa cuando Redis falla). */
const MAX_MEMORY_SESSIONS = 200;
/** TTL de la marca «turno ya contado» por `stream_id` (igual que la sesión). */
const TURN_USAGE_TTL_SECONDS = SESSION_TTL_SECONDS;
const MAX_ISSUES = 25;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function slim(issues: WorkflowIssue[]): VexFlowDesignIssue[] {
  return issues.slice(0, MAX_ISSUES).map((i) => ({
    code: i.code,
    message: i.message,
    ...(i.path ? { path: i.path } : {}),
    ...(i.stage_key ? { stage: i.stage_key } : {}),
  }));
}

/**
 * QUI-1094 — borrador efímero de «Diseñar con Vex» en el editor de flujos.
 *
 * Fuente de verdad del borrador mientras Vex trabaja: Redis (respaldo en
 * memoria si Redis falla), por tienda + conversación. Toda definición que Vex
 * aplica pasa por `WorkflowDefinitionsService.validateDefinition`, el mismo
 * validador (con el contexto real de la tienda) que usa el editor manual; si
 * tiene errores no se aplica. Este servicio nunca escribe `workflow_definitions`
 * ni publica: el editor recibe la definición y la guarda como borrador.
 */
@Injectable()
export class WorkflowVexDesignService {
  private readonly logger = new Logger(WorkflowVexDesignService.name);
  private readonly memorySessions = new Map<string, VexFlowDesignSession>();
  private readonly memoryCountedTurns = new Set<string>();

  constructor(
    private readonly definitions: WorkflowDefinitionsService,
    @Optional() @Inject(REDIS_CLIENT) private readonly redis?: Redis,
  ) {}

  /**
   * Crea o sincroniza la sesión con el borrador que el editor tiene en
   * pantalla (`draft`). Sin `draft` usa el borrador guardado del flujo. El
   * borrador del editor manda: si la persona editó a mano entre turnos, Vex
   * parte de lo que ella ve.
   */
  async initOrSyncSession(params: {
    storeId: number;
    userId: number;
    conversationId: number;
    definitionId: number;
    draft?: unknown;
  }): Promise<VexFlowDesignSession> {
    const incoming = isObj(params.draft)
      ? clone(params.draft)
      : await this.savedDraft(params.definitionId);

    const existing = await this.loadSession(params.storeId, params.conversationId);
    if (existing) {
      if (existing.definition_id !== params.definitionId) {
        throw new Error('Esta conversación pertenece a otro flujo.');
      }
      if (existing.user_id !== params.userId) {
        throw new Error('Esta conversación pertenece a otro usuario de la tienda.');
      }
      const unchanged =
        JSON.stringify(existing.current_definition) === JSON.stringify(incoming);
      const next: VexFlowDesignSession = {
        ...existing,
        current_definition: incoming,
        // Una edición manual entre turnos invalida la pila de deshacer de Vex.
        history: unchanged ? existing.history : [],
        updated_at: new Date().toISOString(),
      };
      await this.saveSession(next);
      return next;
    }

    const created: VexFlowDesignSession = {
      store_id: params.storeId,
      user_id: params.userId,
      conversation_id: params.conversationId,
      definition_id: params.definitionId,
      current_definition: incoming,
      history: [],
      last_summary: null,
      updated_at: new Date().toISOString(),
    };
    await this.saveSession(created);
    return created;
  }

  /** Borrador actual + veredicto del validador + roles/grupos reales de la tienda. */
  async read(
    storeId: number,
    conversationId: number,
  ): Promise<
    | {
        ok: true;
        definition_id: number;
        definition: Record<string, unknown>;
        valid: boolean;
        errors: VexFlowDesignIssue[];
        warnings: VexFlowDesignIssue[];
        context: WorkflowValidationContext;
      }
    | { ok: false; error: string }
  > {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return { ok: false, error: 'No hay un borrador abierto para esta conversación.' };
    const [result, context] = await Promise.all([
      this.definitions.validateDefinition(session.current_definition),
      this.definitions.validationContext(),
    ]);
    return {
      ok: true,
      definition_id: session.definition_id,
      definition: session.current_definition,
      valid: result.valid,
      errors: slim(result.errors),
      warnings: slim(result.warnings),
      context,
    };
  }

  /**
   * Reemplaza el borrador por `definition` solo si el validador del editor la
   * acepta. Conserva `schema` y `key` del flujo abierto: Vex no puede convertir
   * el borrador en otro flujo.
   */
  async apply(
    storeId: number,
    conversationId: number,
    definition: unknown,
    summary: string,
  ): Promise<VexFlowDesignResult> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return { ok: false, error: 'No hay un borrador abierto para esta conversación.' };
    if (!isObj(definition)) {
      return { ok: false, error: 'La definición debe ser un objeto vendix.workflow/v1 completo.' };
    }
    const next = clone(definition);
    const current = session.current_definition;
    if (current.schema !== undefined) next.schema = current.schema;
    if (current.key !== undefined) next.key = current.key;

    const result: WorkflowValidationResult = await this.definitions.validateDefinition(next);
    if (!result.valid) {
      return {
        ok: false,
        error: 'El validador del editor rechazó la definición; no se aplicó ningún cambio.',
        issues: slim(result.errors),
      };
    }

    const text = summary.trim().slice(0, 200) || 'Flujo actualizado';
    const history = [
      ...session.history,
      { summary: text, previous: current, at: new Date().toISOString() },
    ].slice(-VEX_FLOW_DESIGN_MAX_HISTORY);
    const saved: VexFlowDesignSession = {
      ...session,
      current_definition: next,
      history,
      last_summary: text,
      updated_at: new Date().toISOString(),
    };
    await this.saveSession(saved);
    return { ok: true, warnings: slim(result.warnings), ...this.state(saved) };
  }

  /**
   * Deshace el último cambio que aplicó Vex en esta conversación. `draft` es
   * el borrador que el editor tiene en pantalla: si difiere del último estado
   * de Vex, la persona editó a mano después, así que no se pisa su trabajo:
   * se conserva su borrador y se vacía la pila (igual que `initOrSyncSession`).
   */
  async discardLast(
    storeId: number,
    conversationId: number,
    draft?: unknown,
  ): Promise<VexFlowDesignResult> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return { ok: false, error: 'No hay un borrador abierto para esta conversación.' };
    if (
      isObj(draft) &&
      JSON.stringify(draft) !== JSON.stringify(session.current_definition)
    ) {
      const kept: VexFlowDesignSession = {
        ...session,
        current_definition: clone(draft),
        history: [],
        last_summary:
          'Editaste el flujo después del último cambio de Vex: se conservó tu versión y no hay cambios de Vex por deshacer.',
        updated_at: new Date().toISOString(),
      };
      await this.saveSession(kept);
      return { ok: true, warnings: [], kept_editor_draft: true, ...this.state(kept) };
    }
    const last = session.history[session.history.length - 1];
    if (!last) return { ok: false, error: 'No hay cambios de Vex para deshacer.' };
    const saved: VexFlowDesignSession = {
      ...session,
      current_definition: last.previous,
      history: session.history.slice(0, -1),
      last_summary: `Deshecho: ${last.summary}`,
      updated_at: new Date().toISOString(),
    };
    await this.saveSession(saved);
    return { ok: true, warnings: [], ...this.state(saved) };
  }

  async getState(storeId: number, conversationId: number): Promise<VexFlowDesignState | null> {
    const session = await this.loadSession(storeId, conversationId);
    return session ? this.state(session) : null;
  }

  /** Contexto del turno: el borrador que Vex debe leer antes de cambiarlo. */
  async buildPromptContext(storeId: number, conversationId: number): Promise<string | null> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return null;
    const def = session.current_definition;
    const stages = Array.isArray(def.stages) ? def.stages.length : 0;
    const fields = Array.isArray(def.fields) ? def.fields.length : 0;
    return [
      'Estás en el chat «Diseñar con Vex» del editor de flujos de la tienda.',
      `Flujo abierto: «${String(def.name ?? 'sin nombre')}» (id ${session.definition_id}, ${stages} etapas, ${fields} campos).`,
      'Solo puedes leer y cambiar ESTE borrador con vex_flow_read, vex_flow_apply y vex_flow_discard. Lee siempre con vex_flow_read antes de cambiar.',
      'vex_flow_apply recibe la definición vendix.workflow/v1 COMPLETA: modifica la que leíste y envíala entera. Puedes crear, conectar y configurar etapas de cualquier tipo, incluidos los pasos de IA (type "ai": classify, extract, summarize, draft, decide, transcribe, speak), campos, responsables, condiciones, requisitos, vencimientos y disparadores.',
      'El validador del editor decide si el cambio es válido; si lo rechaza, corrige y reintenta. Usa solo los role_keys y group_keys reales que devuelve vex_flow_read.',
      'Los cambios se ven al instante en el lienzo y quedan como borrador: nunca publicas. Publicar es un clic de la persona en el editor.',
      'Responde en español, breve, y cuenta qué cambiaste.',
    ].join('\n');
  }

  private state(session: VexFlowDesignSession): VexFlowDesignState {
    return {
      definition_id: session.definition_id,
      definition: session.current_definition,
      summary: session.last_summary,
      history_depth: session.history.length,
      can_discard: session.history.length > 0,
    };
  }

  private async savedDraft(definitionId: number): Promise<Record<string, unknown>> {
    const draft = await this.definitions.getDraft(definitionId);
    if (!isObj(draft.definition)) {
      throw new Error('El flujo no tiene un borrador para editar.');
    }
    return clone(draft.definition);
  }

  /**
   * Marca el turno (`stream_id`) como contado en el uso de IA. Devuelve `true`
   * solo la primera vez: el SSE original y sus reconexiones lo registran una
   * única vez, en el primer frame terminal que vea cualquiera de ellos.
   */
  async claimTurnUsage(storeId: number, streamId: string): Promise<boolean> {
    const key = `vex:flow-design-usage:${storeId}:${streamId}`;
    if (this.redis) {
      try {
        const ok = await this.redis.set(key, '1', 'EX', TURN_USAGE_TTL_SECONDS, 'NX');
        return ok === 'OK';
      } catch (err) {
        this.logger.warn(`Redis usage-claim fallback for ${key}: ${(err as Error).message}`);
      }
    }
    if (this.memoryCountedTurns.has(key)) return false;
    this.memoryCountedTurns.add(key);
    if (this.memoryCountedTurns.size > MAX_MEMORY_SESSIONS) {
      const oldest = this.memoryCountedTurns.values().next().value;
      if (oldest !== undefined) this.memoryCountedTurns.delete(oldest);
    }
    return true;
  }

  private sessionKey(storeId: number, conversationId: number): string {
    return `vex:flow-design-session:${storeId}:${conversationId}`;
  }

  private async loadSession(
    storeId: number,
    conversationId: number,
  ): Promise<VexFlowDesignSession | null> {
    const key = this.sessionKey(storeId, conversationId);
    if (this.redis) {
      try {
        const raw = await this.redis.get(key);
        if (!raw) {
          this.memorySessions.delete(key);
          return null;
        }
        const parsed = JSON.parse(raw) as VexFlowDesignSession;
        if (parsed.store_id !== storeId) return null;
        this.memorySessions.set(key, parsed);
        return parsed;
      } catch (err) {
        this.logger.warn(`Redis read fallback for ${key}: ${(err as Error).message}`);
      }
    }
    const cached = this.memorySessions.get(key) ?? null;
    return cached && cached.store_id === storeId ? cached : null;
  }

  private async saveSession(session: VexFlowDesignSession): Promise<void> {
    const key = this.sessionKey(session.store_id, session.conversation_id);
    this.memorySessions.set(key, session);
    if (this.memorySessions.size > MAX_MEMORY_SESSIONS) {
      const oldest = this.memorySessions.keys().next().value;
      if (oldest !== undefined) this.memorySessions.delete(oldest);
    }
    if (this.redis) {
      try {
        await this.redis.set(key, JSON.stringify(session), 'EX', SESSION_TTL_SECONDS);
      } catch (err) {
        this.logger.warn(`Redis write fallback for ${key}: ${(err as Error).message}`);
      }
    }
  }
}
