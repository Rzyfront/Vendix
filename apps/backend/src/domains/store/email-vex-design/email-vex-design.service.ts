import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { buildEmailVariableCatalog } from '../templates/variables/message-variables.catalog';
import { validateEmailMjml } from './email-mjml-validator';
import {
  EmailDraft,
  VEX_EMAIL_DESIGN_MAX_HISTORY,
  VexEmailDesignResult,
  VexEmailDesignSession,
  VexEmailDesignState,
  VexVariableIssueRef,
} from './email-vex-design.types';

/** TTL de la sesión de borrador en Redis (2 horas), igual que los demás editores. */
const SESSION_TTL_SECONDS = 7200;
/** Tope del respaldo en memoria (solo se usa cuando Redis falla). */
const MAX_MEMORY_SESSIONS = 200;

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const sameDraft = (a: EmailDraft, b: EmailDraft): boolean =>
  a.subject === b.subject && a.mjml === b.mjml;

/**
 * QUI-1131 — borrador efímero de «Diseñar con Vex» en el diseñador de correos.
 *
 * Fuente de verdad del borrador mientras Vex trabaja: Redis (respaldo en
 * memoria si Redis falla), por tienda + conversación. Cada documento que Vex
 * aplica pasa por `validateEmailMjml`; si tiene errores no se aplica. Este
 * servicio nunca escribe `email_templates`: el diseñador carga el borrador solo
 * cuando la persona aprueba la propuesta.
 */
@Injectable()
export class EmailVexDesignService {
  private readonly logger = new Logger(EmailVexDesignService.name);
  private readonly memorySessions = new Map<string, VexEmailDesignSession>();

  constructor(@Optional() @Inject(REDIS_CLIENT) private readonly redis?: Redis) {}

  /**
   * Crea o sincroniza la sesión con el borrador que el diseñador tiene en
   * pantalla. El borrador del diseñador manda: si la persona editó a mano entre
   * turnos, Vex parte de lo que ella ve y la pila de deshacer se vacía.
   */
  async initOrSyncSession(params: {
    storeId: number;
    userId: number;
    conversationId: number;
    templateKey: string;
    draft: EmailDraft;
    /**
     * Variable problems of the stored template this session is for, resolved
     * server-side (never from the draft). `undefined` = a new template.
     */
    baselineVariableIssues?: VexVariableIssueRef[];
  }): Promise<VexEmailDesignSession> {
    const incoming = clone({ subject: params.draft.subject, mjml: params.draft.mjml });
    const existing = await this.loadSession(params.storeId, params.conversationId);
    if (existing) {
      if (existing.template_key !== params.templateKey) {
        throw new Error('Esta conversación pertenece a otra plantilla.');
      }
      if (existing.user_id !== params.userId) {
        throw new Error('Esta conversación pertenece a otro usuario de la tienda.');
      }
      const next: VexEmailDesignSession = {
        ...existing,
        ...(existing.baseline_variable_issues === undefined && params.baselineVariableIssues
          ? { baseline_variable_issues: params.baselineVariableIssues }
          : {}),
        current: incoming,
        history: sameDraft(existing.current, incoming) ? existing.history : [],
        updated_at: new Date().toISOString(),
      };
      await this.saveSession(next);
      return next;
    }
    const created: VexEmailDesignSession = {
      store_id: params.storeId,
      user_id: params.userId,
      conversation_id: params.conversationId,
      template_key: params.templateKey,
      ...(params.baselineVariableIssues
        ? { baseline_variable_issues: params.baselineVariableIssues }
        : {}),
      current: incoming,
      history: [],
      last_summary: null,
      updated_at: new Date().toISOString(),
    };
    await this.saveSession(created);
    return created;
  }

  async read(
    storeId: number,
    conversationId: number,
  ): Promise<({ ok: true } & VexEmailDesignState) | { ok: false; error: string }> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return { ok: false, error: 'No hay un borrador abierto para esta conversación.' };
    return { ok: true, ...this.state(session) };
  }

  /** Reemplaza el borrador solo si el validador acepta el documento. */
  async apply(
    storeId: number,
    conversationId: number,
    mjml: unknown,
    subject: unknown,
    summary: string,
  ): Promise<VexEmailDesignResult> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return { ok: false, error: 'No hay un borrador abierto para esta conversación.' };

    const nextSubject = typeof subject === 'string' && subject.trim() ? subject.trim() : undefined;
    const issues = validateEmailMjml(
      mjml,
      nextSubject ?? session.current.subject,
      session.baseline_variable_issues,
    );
    if (issues.length) {
      return {
        ok: false,
        error: 'El validador rechazó el documento; no se aplicó ningún cambio.',
        issues,
      };
    }

    const text = summary.trim().slice(0, 200) || 'Plantilla actualizada';
    const next: EmailDraft = {
      subject: nextSubject ?? session.current.subject,
      mjml: (mjml as string).trim(),
    };
    const history = [
      ...session.history,
      { summary: text, previous: session.current, at: new Date().toISOString() },
    ].slice(-VEX_EMAIL_DESIGN_MAX_HISTORY);
    const saved: VexEmailDesignSession = {
      ...session,
      current: next,
      history,
      last_summary: text,
      updated_at: new Date().toISOString(),
    };
    await this.saveSession(saved);
    return { ok: true, ...this.state(saved) };
  }

  /**
   * Deshace el último cambio de Vex. `draft` es lo que el diseñador muestra:
   * si difiere del último estado de Vex, la persona editó a mano después, así
   * que se conserva su versión y se vacía la pila.
   */
  async discardLast(
    storeId: number,
    conversationId: number,
    draft?: EmailDraft,
  ): Promise<VexEmailDesignResult> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return { ok: false, error: 'No hay un borrador abierto para esta conversación.' };
    if (draft && !sameDraft(draft, session.current)) {
      const kept: VexEmailDesignSession = {
        ...session,
        current: { subject: draft.subject, mjml: draft.mjml },
        history: [],
        last_summary:
          'Editaste la plantilla después del último cambio de Vex: se conservó tu versión.',
        updated_at: new Date().toISOString(),
      };
      await this.saveSession(kept);
      return { ok: true, kept_editor_draft: true, ...this.state(kept) };
    }
    const last = session.history[session.history.length - 1];
    if (!last) return { ok: false, error: 'No hay cambios de Vex para deshacer.' };
    const saved: VexEmailDesignSession = {
      ...session,
      current: last.previous,
      history: session.history.slice(0, -1),
      last_summary: `Deshecho: ${last.summary}`,
      updated_at: new Date().toISOString(),
    };
    await this.saveSession(saved);
    return { ok: true, ...this.state(saved) };
  }

  /** Cierra la sesión del hilo («Nueva conversación»). */
  async reset(storeId: number, conversationId: number): Promise<void> {
    const key = this.sessionKey(storeId, conversationId);
    this.memorySessions.delete(key);
    if (this.redis) {
      try {
        await this.redis.del(key);
      } catch (err) {
        this.logger.warn(`Redis delete fallback for ${key}: ${(err as Error).message}`);
      }
    }
  }

  async getState(storeId: number, conversationId: number): Promise<VexEmailDesignState | null> {
    const session = await this.loadSession(storeId, conversationId);
    return session ? this.state(session) : null;
  }

  /** Contexto del turno: lo que Vex debe saber antes de tocar la plantilla. */
  async buildPromptContext(storeId: number, conversationId: number): Promise<string | null> {
    const session = await this.loadSession(storeId, conversationId);
    if (!session) return null;
    // QUI-1199 (S7): the single email catalog, the same one the editor's
    // Variables panel shows and the save validates.
    const tokens = buildEmailVariableCatalog().groups.map(
      (group) =>
        `- ${group.label}: ${group.variables.map((v) => `{{${v.key}}} (${v.label})`).join(', ')}`,
    );
    return [
      'Estás en el chat «Diseñar con Vex» del diseñador de plantillas de correo de la tienda.',
      `Plantilla abierta (${session.template_key === 'new' ? 'nueva, sin guardar' : `id ${session.template_key}`}). Asunto actual: «${session.current.subject || 'sin asunto'}». Documento actual: ${session.current.mjml.length} caracteres de MJML.`,
      'La plantilla se escribe en MJML. Solo puedes leer y cambiar ESTE borrador con vex_email_read, vex_email_apply y vex_email_discard. Lee siempre con vex_email_read antes de cambiar.',
      'Si la persona pide usar los colores, el branding o los datos configurados de su tienda, consulta primero get_store_settings (sección `branding` y/o `general`) antes de decir que no los conoces; nunca inventes colores como si fueran los de la tienda.',
      'vex_email_apply recibe el documento MJML COMPLETO (desde <mjml> hasta </mjml>) y, si hace falta, el asunto: modifica el que leíste y envíalo entero.',
      'Componentes permitidos: mjml, mj-head, mj-attributes, mj-style (sin @import ni url(javascript:)), mj-preview, mj-body, mj-section, mj-column, mj-group, mj-text, mj-image, mj-button, mj-divider, mj-spacer, mj-social, mj-social-element, mj-hero, mj-wrapper, mj-table, mj-navbar.',
      'NUNCA uses mj-raw, script, iframe, atributos on* ni URL javascript:. El validador rechaza esos documentos.',
      'Usa SOLO estas variables (el validador rechaza cualquier otra):',
      ...tokens,
      'Ejemplos: «mi logo» es <mj-image src="{{store.logo_url}}" alt="{{store.name}}">; «un botón a la tienda» es <mj-button href="{{store.url}}">; el saludo con el nombre es «Hola {{customer.first_name}}».',
      'Ancho del correo: 600 px. Textos en español con tildes correctas, sin emojis. Incluye siempre un pie con los datos del negocio ({{store.name}}, {{store.address}}, {{store.phone}}, {{store.email}}).',
      'Nada se guarda ni se envía: la persona ve tu propuesta y decide si la aplica. Responde en español, breve, y cuenta qué cambiaste.',
    ].join('\n');
  }

  private state(session: VexEmailDesignSession): VexEmailDesignState {
    return {
      subject: session.current.subject,
      mjml: session.current.mjml,
      summary: session.last_summary,
      history_depth: session.history.length,
      can_discard: session.history.length > 0,
    };
  }

  private sessionKey(storeId: number, conversationId: number): string {
    return `vex:email-design-session:${storeId}:${conversationId}`;
  }

  private async loadSession(
    storeId: number,
    conversationId: number,
  ): Promise<VexEmailDesignSession | null> {
    const key = this.sessionKey(storeId, conversationId);
    if (this.redis) {
      try {
        const raw = await this.redis.get(key);
        if (!raw) {
          this.memorySessions.delete(key);
          return null;
        }
        const parsed = JSON.parse(raw) as VexEmailDesignSession;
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

  private async saveSession(session: VexEmailDesignSession): Promise<void> {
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
