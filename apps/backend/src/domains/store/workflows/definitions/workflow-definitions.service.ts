import { createHash } from 'crypto';
import { Injectable, Optional } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  WORKFLOW_DEFAULT_NO_REPEAT_HOURS,
  WORKFLOW_KEY_PATTERN,
  WORKFLOW_SCHEMA_V1,
  WorkflowDefinitionV1,
  WorkflowValidationContext,
  WorkflowValidationResult,
  allowsManualStart,
  canonicalJson,
  normalizeDefinition,
  validateWorkflowDefinition,
  withEntryRules,
} from '@common/workflows/contract';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { WorkflowAccessPolicy } from '../access/workflow-access.policy';
import { WorkflowAuditService } from '../audit/workflow-audit.service';
import { WorkflowTx } from '../engine/workflow-engine.types';
import {
  PlanFeatureGateService,
  warnIfPlanFeatureGateMissing,
} from '../../subscriptions/services/plan-feature-gate.service';

export const MAX_DRAFT_BYTES = 256 * 1024;
/**
 * The editor autosaves, so `definition.draft_saved` is recorded at most once
 * per person and flow in this window; publishing and every other change is
 * always recorded.
 */
export const DRAFT_AUDIT_WINDOW_MS = 10 * 60 * 1000;

type Json = Record<string, unknown>;

export interface CreateDefinitionInput {
  name: string;
  key?: string;
  description?: string | null;
  category?: string | null;
  definition?: Json;
  /** P5.4: gallery template the flow was activated from. */
  source_template_key?: string | null;
}

export interface ListDefinitionsInput {
  page?: number;
  limit?: number;
  search?: string;
  status?: 'draft' | 'active' | 'archived';
  /** QUI-1215 (P4 A): `priority` = owner's order. */
  sort?: 'priority';
}

const LIST_SELECT = {
  id: true,
  key: true,
  name: true,
  description: true,
  category: true,
  status: true,
  draft_updated_at: true,
  published_version_id: true,
  source_template_key: true,
  is_enabled: true,
  // QUI-1215 (P4 A): owner's order for the WhatsApp trigger.
  trigger_priority: true,
  created_by_user_id: true,
  updated_by_user_id: true,
  created_at: true,
  updated_at: true,
};

const VERSION_SUMMARY = {
  id: true,
  version: true,
  schema_version: true,
  definition_hash: true,
  published_by_user_id: true,
  published_at: true,
  changelog: true,
};

/** Lowercase slug that satisfies WORKFLOW_KEY_PATTERN, or '' when impossible. */
export function slugifyKey(text: string): string {
  let s = (text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!s) return '';
  if (!/^[a-z]/.test(s)) s = `f_${s}`;
  s = s.slice(0, 80).replace(/_+$/g, '');
  return WORKFLOW_KEY_PATTERN.test(s) ? s : '';
}

const isObj = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * QUI-1092: true when the definition has an AI node (`ai` stage: LLM, audio
 * transcription, voice, decision/classification). Accepts raw drafts.
 */
/** QUI-1215 (P4 A): the definition starts on a WhatsApp message. */
export function listensWhatsapp(definition: WorkflowDefinitionV1 | null | undefined): boolean {
  const triggers = (definition as { triggers?: unknown } | null | undefined)?.triggers;
  return (
    Array.isArray(triggers) &&
    triggers.some(
      (t) =>
        !!t &&
        typeof t === 'object' &&
        (t as { kind?: unknown }).kind === 'event' &&
        (t as { event?: unknown }).event === 'whatsapp.message_received',
    )
  );
}

/**
 * Whether the flow uses the plan's AI nodes (`ai_workflow_nodes`): the AI
 * step and «Responder con IA» (`ai_agent`). Same rule as the editor's lock,
 * so publishing, enabling and the list's `ai_plan_locked` agree with it
 * (review r2 H2).
 */
export function definitionHasAiNodes(definition: unknown): boolean {
  const stages = isObj(definition) ? definition.stages : null;
  return (
    Array.isArray(stages) &&
    stages.some((stage) => isObj(stage) && (stage.type === 'ai' || stage.type === 'ai_agent'))
  );
}

/** Draft CRUD, validation, publishing and versioning of workflow definitions. */
@Injectable()
export class WorkflowDefinitionsService {
  private readonly access: WorkflowAccessPolicy;
  private readonly audit: WorkflowAuditService;

  // Both helpers only need the store-scoped Prisma client, so they are built
  // here instead of widening the constructor every spec and the kit call.
  constructor(
    private readonly prisma: StorePrismaService,
    // QUI-1092: plan switch `ai_workflow_nodes_enabled`. Optional so specs and
    // contexts without SubscriptionsModule keep working (fail-open).
    @Optional() private readonly planFeatures?: PlanFeatureGateService,
  ) {
    this.access = new WorkflowAccessPolicy(prisma);
    this.audit = new WorkflowAuditService(prisma);
    warnIfPlanFeatureGateMissing(planFeatures, WorkflowDefinitionsService.name);
  }

  private ctx() {
    const c = RequestContextService.getContext();
    if (!c?.store_id || !c.organization_id || !c.user_id) {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_DEFINITION_NOT_FOUND);
    }
    return {
      store_id: c.store_id,
      organization_id: c.organization_id,
      user_id: c.user_id,
    };
  }

  // ---- reads -------------------------------------------------------------

  async list(input: ListDefinitionsInput = {}) {
    const { store_id } = this.ctx();
    const page = Math.max(1, input.page ?? 1);
    const limit = Math.min(100, Math.max(1, input.limit ?? 10));
    const where: Json = { store_id };
    // P7.3: flows the caller may not see are absent (also from the start catalog).
    const visible = await this.access.visibleDefinitionsWhere();
    if (visible) where.id = visible.id;
    if (input.status) where.status = input.status;
    if (input.search?.trim()) {
      const q = input.search.trim();
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { key: { contains: q, mode: 'insensitive' } },
      ];
    }
    const [rows, total] = await Promise.all([
      this.prisma.workflow_definitions.findMany({
        where,
        select: LIST_SELECT,
        orderBy:
          input.sort === 'priority'
            ? [{ trigger_priority: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }]
            : { updated_at: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.workflow_definitions.count({ where }),
    ]);
    const versions = await this.versionSummaries(
      this.prisma,
      store_id,
      rows.map((r: any) => r.published_version_id),
    );
    const published = await this.loadVersionDefinitions(
      store_id,
      rows.map((r: any) => r.published_version_id),
    );
    const locked = await this.aiLockedIds(store_id, rows, published);
    // QUI-1215 r1 H14: the WhatsApp priority modal lists only the flows whose
    // published version listens to WhatsApp and that the caller may design.
    const designable = await this.access.designableIds(rows.map((r: any) => r.id));
    return {
      data: rows.map((r: any) => ({
        ...this.present(r, versions.get(r.published_version_id) ?? null),
        ai_plan_locked: locked.has(r.id),
        listens_whatsapp: listensWhatsapp(
          r.published_version_id ? published.get(r.published_version_id) : null,
        ),
        can_design: designable.has(r.id),
        // QUI-1258: without the «Inicio manual» trigger nobody starts it by hand.
        manual_start: this.startsByHand(published.get(r.published_version_id)),
      })),
      total,
      page,
      limit,
    };
  }

  private startsByHand(published: WorkflowDefinitionV1 | undefined): boolean {
    return !published || allowsManualStart(published);
  }

  async get(id: number) {
    const { store_id } = this.ctx();
    await this.access.assertCanView(id);
    const row = await this.load(this.prisma, store_id, id);
    const version = row.published_version_id
      ? ((await this.versionSummaries(this.prisma, store_id, [row.published_version_id])).get(
          row.published_version_id,
        ) ?? null)
      : null;
    const locked = await this.aiLockedIds(store_id, [row]);
    return {
      ...this.present(row, version),
      has_unpublished_changes: this.hasUnpublishedChanges(row, version),
      ai_plan_locked: locked.has(row.id),
    };
  }

  async getDraft(id: number) {
    const { store_id } = this.ctx();
    await this.access.assertCanView(id);
    const row = await this.load(this.prisma, store_id, id);
    return {
      id: row.id,
      key: row.key,
      definition: row.draft_definition ?? null,
      draft_updated_at: row.draft_updated_at,
    };
  }

  async versions(id: number) {
    const { store_id } = this.ctx();
    await this.access.assertCanView(id);
    await this.load(this.prisma, store_id, id);
    return this.prisma.workflow_versions.findMany({
      where: { definition_id: id, store_id },
      select: VERSION_SUMMARY,
      orderBy: { version: 'desc' },
    });
  }

  async version(id: number, versionNumber: number) {
    const { store_id } = this.ctx();
    await this.access.assertCanView(id);
    await this.load(this.prisma, store_id, id);
    const v = await this.prisma.workflow_versions.findFirst({
      where: { definition_id: id, store_id, version: versionNumber },
    });
    if (!v) throw new VendixHttpException(ErrorCodes.WORKFLOW_VERSION_NOT_FOUND);
    return v;
  }

  /** The published JSON (or a given version); the draft when nothing is published. */
  async export(id: number, opts: { version?: number } = {}) {
    const { store_id } = this.ctx();
    await this.access.assertCanView(id);
    const row = await this.load(this.prisma, store_id, id);
    const out = await this.exportBody(store_id, row, opts);
    // The JSON leaves the store: it is audited and, like any export, fail-closed.
    await this.audit.recordNow({
      action: 'definition.exported',
      target_type: 'definition',
      target_id: id,
      definition_id: id,
      summary: `Exportó «${row.name}» (${out.version ? `v${out.version}` : 'borrador'})`,
      details: { source: out.source, version: out.version },
    });
    return out;
  }

  private async exportBody(
    storeId: number,
    row: { id: number; published_version_id: number | null; draft_definition?: unknown },
    opts: { version?: number },
  ) {
    if (opts.version !== undefined) {
      const v = await this.version(row.id, opts.version);
      return { source: 'version', version: v.version, definition: v.definition };
    }
    if (row.published_version_id) {
      const v = await this.prisma.workflow_versions.findFirst({
        where: { id: row.published_version_id, store_id: storeId },
      });
      if (v) return { source: 'published', version: v.version, definition: v.definition };
    }
    return { source: 'draft', version: null, definition: row.draft_definition ?? null };
  }

  // ---- writes ------------------------------------------------------------

  async create(input: CreateDefinitionInput) {
    const { store_id, organization_id, user_id } = this.ctx();
    const name = input.name.trim();
    let key = input.key?.trim() ?? '';
    const explicit = key.length > 0;
    if (explicit) {
      if (!WORKFLOW_KEY_PATTERN.test(key)) {
        throw new VendixHttpException(
          ErrorCodes.SYS_VALIDATION_001,
          'La clave solo admite minúsculas, números, guion y guion bajo, y debe empezar con una letra.',
        );
      }
    } else {
      key = slugifyKey(name) || 'flujo';
    }
    if (input.definition !== undefined) this.assertDraftShape(input.definition);
    key = explicit ? key : await this.freeKey(store_id, key);
    // QUI-1258: new flows are born with the «no repetir» window on.
    const draft = withEntryRules(
      this.forceKey(input.definition ?? this.skeleton(key, name), key) as unknown as WorkflowDefinitionV1,
      WORKFLOW_DEFAULT_NO_REPEAT_HOURS,
    ) as unknown as Json;
    this.assertDraftShape(draft);
    const row = await this.prisma.$transaction(async (tx: WorkflowTx) => {
      const created = await this.insertDraft(tx, {
        store_id,
        organization_id,
        user_id,
        key,
        name,
        description: input.description ?? null,
        category: input.category ?? null,
        source_template_key: input.source_template_key ?? null,
        draft,
      });
      await this.audit.append(tx, {
        action: 'definition.created',
        target_type: 'definition',
        target_id: created.id,
        definition_id: created.id,
        summary: `Creó el flujo «${created.name}»`,
        details: { key, source_template_key: input.source_template_key ?? null },
      });
      return created;
    });
    return this.present(row, null);
  }

  async saveDraft(
    id: number,
    input: { definition: Json; expected_draft_updated_at?: string | Date | null },
  ) {
    const { store_id, user_id } = this.ctx();
    this.assertDraftShape(input.definition);
    await this.access.assertCanDesign(id);
    const row = await this.load(this.prisma, store_id, id);
    if (input.expected_draft_updated_at) {
      const expected = new Date(input.expected_draft_updated_at).getTime();
      const actual = row.draft_updated_at
        ? new Date(row.draft_updated_at).getTime()
        : null;
      if (Number.isNaN(expected) || actual !== expected) {
        throw new VendixHttpException(ErrorCodes.WORKFLOW_DRAFT_CONFLICT);
      }
    }
    const now = new Date();
    await this.prisma.$transaction(async (tx: WorkflowTx) => {
      const res = await tx.workflow_definitions.updateMany({
        where: { id, store_id, draft_updated_at: row.draft_updated_at ?? null },
        data: {
          draft_definition: this.forceKey(input.definition, row.key),
          draft_updated_at: now,
          updated_by_user_id: user_id,
        },
      });
      if (res.count === 0) {
        throw new VendixHttpException(ErrorCodes.WORKFLOW_DRAFT_CONFLICT);
      }
      const recent = await tx.workflow_audit_log.findFirst({
        where: {
          store_id,
          action: 'definition.draft_saved',
          definition_id: id,
          actor_id: user_id,
          created_at: { gte: new Date(now.getTime() - DRAFT_AUDIT_WINDOW_MS) },
        },
        select: { seq: true },
      });
      if (!recent) {
        await this.audit.append(tx, {
          action: 'definition.draft_saved',
          target_type: 'definition',
          target_id: id,
          definition_id: id,
          summary: `Guardó el borrador de «${row.name}»`,
        });
      }
    });
    return { id, draft_updated_at: now };
  }

  async validate(id: number): Promise<WorkflowValidationResult> {
    const { store_id, organization_id } = this.ctx();
    await this.access.assertCanView(id);
    const row = await this.load(this.prisma, store_id, id);
    return this.validateAgainstStore(
      this.prisma,
      store_id,
      organization_id,
      this.forceKey(row.draft_definition ?? null, row.key),
    );
  }

  async validateDefinition(definition: unknown): Promise<WorkflowValidationResult> {
    const { store_id, organization_id } = this.ctx();
    return this.validateAgainstStore(this.prisma, store_id, organization_id, definition);
  }

  async publish(id: number, input: { changelog?: string | null } = {}) {
    const { store_id, organization_id, user_id } = this.ctx();
    await this.access.assertCanDesign(id);
    try {
      return await this.prisma.$transaction(async (tx: WorkflowTx) => {
        const row = await this.load(tx, store_id, id);
        if (row.status === 'archived') {
          throw new VendixHttpException(
            ErrorCodes.WORKFLOW_NOT_ACTIVE,
            'El flujo está archivado; desarchívalo antes de publicar.',
          );
        }
        const draft = this.forceKey(row.draft_definition ?? null, row.key);
        const result = await this.validateAgainstStore(tx, store_id, organization_id, draft);
        if (!result.valid) {
          throw new VendixHttpException(
            ErrorCodes.WORKFLOW_INVALID,
            undefined,
            { errors: result.errors, warnings: result.warnings },
          );
        }
        const definition = normalizeDefinition(draft as unknown as WorkflowDefinitionV1);
        // QUI-1092: a flow with AI nodes publishes only on a plan that has
        // them (403 PLAN_MODULE_NOT_INCLUDED, reason 'ai_workflow_nodes').
        await this.assertAiNodesAllowed(store_id, definition);
        const hash = createHash('sha256').update(canonicalJson(definition)).digest('hex');

        const current = row.published_version_id
          ? await tx.workflow_versions.findFirst({
              where: { id: row.published_version_id, store_id },
              select: VERSION_SUMMARY,
            })
          : null;
        if (current && current.definition_hash === hash) {
          return { unchanged: true, version: current, warnings: result.warnings };
        }
        const last = await tx.workflow_versions.findFirst({
          where: { definition_id: id, store_id },
          orderBy: { version: 'desc' },
          select: { version: true },
        });
        const created = await tx.workflow_versions.create({
          data: {
            store_id,
            definition_id: id,
            version: (last?.version ?? 0) + 1,
            schema_version: WORKFLOW_SCHEMA_V1,
            definition,
            definition_hash: hash,
            published_by_user_id: user_id,
            changelog: input.changelog?.trim() || null,
          },
        });
        const upd = await tx.workflow_definitions.updateMany({
          where: { id, store_id },
          data: {
            published_version_id: created.id,
            status: 'active',
            name: definition.name,
            updated_by_user_id: user_id,
          },
        });
        if (upd.count === 0) {
          throw new VendixHttpException(ErrorCodes.WORKFLOW_DEFINITION_NOT_FOUND);
        }
        await this.audit.append(tx, {
          action: 'definition.published',
          target_type: 'definition',
          target_id: id,
          definition_id: id,
          summary: `Publicó «${definition.name}» v${created.version}`,
          details: {
            version: created.version,
            version_id: created.id,
            definition_hash: hash,
            changelog: created.changelog,
          },
        });
        const { definition: _body, ...summary } = created;
        return { unchanged: false, version: summary, warnings: result.warnings };
      });
    } catch (e: any) {
      if (e?.code === 'P2002') throw new VendixHttpException(ErrorCodes.WORKFLOW_STALE);
      throw e;
    }
  }

  /**
   * Imports a definition JSON as a new draft. Only the SHAPE is validated here
   * (no store context), the result is returned so the UI can show which roles,
   * groups or users still need remapping.
   */
  async import(input: { definition: Json; name?: string }) {
    const { store_id, organization_id, user_id } = this.ctx();
    this.assertDraftShape(input.definition);
    const structural = validateWorkflowDefinition(input.definition);
    const contextual = await this.validateAgainstStore(
      this.prisma,
      store_id,
      organization_id,
      input.definition,
    );
    const name =
      input.name?.trim() ||
      (typeof input.definition.name === 'string' && input.definition.name.trim()) ||
      'Flujo importado';
    const wanted =
      typeof input.definition.key === 'string' &&
      WORKFLOW_KEY_PATTERN.test(input.definition.key)
        ? input.definition.key
        : slugifyKey(name) || 'flujo';
    const key = await this.freeKey(store_id, wanted);
    const draft = this.forceKey({ ...input.definition, name }, key);
    this.assertDraftShape(draft);
    const row = await this.prisma.$transaction(async (tx: WorkflowTx) => {
      const created = await this.insertDraft(tx, {
        store_id,
        organization_id,
        user_id,
        key,
        name: name.slice(0, 160),
        description: null,
        category: null,
        draft,
      });
      await this.audit.append(tx, {
        action: 'definition.imported',
        target_type: 'definition',
        target_id: created.id,
        definition_id: created.id,
        summary: `Importó «${created.name}» como borrador`,
        details: { key },
      });
      return created;
    });
    return {
      definition: this.present(row, null),
      validation: { structural, store: contextual },
    };
  }

  async archive(id: number) {
    return this.setStatus(id, 'archived');
  }

  /**
   * P2.11: the switch. Off = no new requests from any trigger (manual, public
   * form, events, schedule, subflows) and the flow governs no operation; live
   * requests keep going.
   */
  async setEnabled(id: number, enabled: boolean) {
    const { store_id, user_id } = this.ctx();
    await this.access.assertCanDesign(id);
    const row = await this.load(this.prisma, store_id, id);
    // QUI-1092: turning on a published flow with AI nodes needs the switch.
    if (enabled) await this.assertPublishedAiNodesAllowed(store_id, row.published_version_id);
    await this.prisma.$transaction(async (tx: WorkflowTx) => {
      await tx.workflow_definitions.updateMany({
        where: { id, store_id },
        data: { is_enabled: enabled, updated_by_user_id: user_id },
      });
      await this.audit.append(tx, {
        action: enabled ? 'definition.enabled' : 'definition.disabled',
        target_type: 'definition',
        target_id: id,
        definition_id: id,
        summary: `${enabled ? 'Encendió' : 'Apagó'} «${row.name}»`,
      });
    });
    return this.get(id);
  }

  /**
   * QUI-1215 (P4 A): the owner orders the flows; when two match the same
   * WhatsApp message only the first acts. `ids` in the new order. Review r4
   * H3: a flow that is not listed (the caller may not design it, or it does
   * not listen to WhatsApp) keeps its place; the listed flows are reordered
   * only among the places they already held, and the ones that never had a
   * place take new ones after them. The whole order is renumbered 1..n so no
   * two flows share a place (review r1 H5); flows never ranked nor listed
   * stay unset (last). Every listed id must be a flow of the store the
   * caller can design.
   */
  async setTriggerPriority(ids: number[]) {
    const { store_id, user_id } = this.ctx();
    const unique = [...new Set(ids)];
    const rows = await this.prisma.workflow_definitions.findMany({
      where: { store_id, id: { in: unique } },
      select: { id: true },
    });
    if (rows.length !== unique.length) {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_DEFINITION_NOT_FOUND);
    }
    for (const id of unique) await this.access.assertCanDesign(id);
    const ranked: Array<{ id: number; trigger_priority: number | null }> =
      await this.prisma.workflow_definitions.findMany({
        where: { store_id, trigger_priority: { not: null } },
        select: { id: true, trigger_priority: true },
      });
    const listedSet = new Set(unique);
    const current = ranked
      .sort((a, b) => (a.trigger_priority ?? 0) - (b.trigger_priority ?? 0) || a.id - b.id)
      .map((r) => r.id);
    const rankedSet = new Set(current);
    // Current order with the never-ranked listed flows appended; then the
    // listed places are refilled in the caller's order.
    const slots = [...current, ...unique.filter((id) => !rankedSet.has(id))];
    const queue = [...unique];
    const order = slots.map((id) => (listedSet.has(id) ? queue.shift()! : id));
    const rest = order.filter((id) => !listedSet.has(id));
    await this.prisma.$transaction(async (tx: WorkflowTx) => {
      for (const [index, id] of order.entries()) {
        const listed = listedSet.has(id);
        await tx.workflow_definitions.updateMany({
          where: { id, store_id },
          data: listed
            ? { trigger_priority: index + 1, updated_by_user_id: user_id }
            : { trigger_priority: index + 1 },
        });
      }
      await this.audit.append(tx, {
        action: 'definition.priority_changed',
        target_type: 'definition',
        target_id: unique[0],
        definition_id: null,
        summary: `Ordenó la prioridad de ${unique.length} flujo(s)`,
        details: { ids: unique, ...(rest.length ? { kept: rest } : {}) },
      });
    });
    return order.map((id, index) => ({ id, trigger_priority: index + 1 }));
  }

  /** Back to `active` when it has a published version, else `draft`. */
  async unarchive(id: number) {
    const { store_id } = this.ctx();
    const row = await this.load(this.prisma, store_id, id);
    // QUI-1092: back to `active` runs its AI nodes again: needs the switch.
    await this.assertPublishedAiNodesAllowed(store_id, row.published_version_id);
    return this.setStatus(id, row.published_version_id ? 'active' : 'draft');
  }

  // ---- internals ---------------------------------------------------------

  /** QUI-1092: 403 when the definition has AI nodes and the plan lacks them. */
  private async assertAiNodesAllowed(storeId: number, definition: unknown): Promise<void> {
    if (!this.planFeatures || !definitionHasAiNodes(definition)) return;
    await this.planFeatures.assertIncludes('ai_workflow_nodes', storeId);
  }

  private async assertPublishedAiNodesAllowed(
    storeId: number,
    versionId: number | null,
  ): Promise<void> {
    if (!this.planFeatures || !versionId) return;
    const version = await this.prisma.workflow_versions.findFirst({
      where: { id: versionId, store_id: storeId },
      select: { definition: true },
    });
    await this.assertAiNodesAllowed(storeId, version?.definition ?? null);
  }

  private async setStatus(id: number, status: 'draft' | 'active' | 'archived') {
    const { store_id, user_id } = this.ctx();
    await this.access.assertCanDesign(id);
    const row = await this.load(this.prisma, store_id, id);
    await this.prisma.$transaction(async (tx: WorkflowTx) => {
      await tx.workflow_definitions.updateMany({
        where: { id, store_id },
        data: { status, updated_by_user_id: user_id },
      });
      const archived = status === 'archived';
      await this.audit.append(tx, {
        action: archived ? 'definition.archived' : 'definition.unarchived',
        target_type: 'definition',
        target_id: id,
        definition_id: id,
        summary: `${archived ? 'Archivó' : 'Desarchivó'} «${row.name}»`,
        details: { from: row.status, to: status },
      });
    });
    return this.get(id);
  }

  private async load(db: WorkflowTx, storeId: number, id: number) {
    const row = await db.workflow_definitions.findFirst({
      where: { id, store_id: storeId },
    });
    if (!row) {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_DEFINITION_NOT_FOUND);
    }
    return row;
  }

  /**
   * QUI-1094: flows whose PUBLISHED version has AI nodes while the plan lacks
   * «Nodos de IA en flujos». They read as inactive with the upgrade notice.
   */
  private async aiLockedIds(
    storeId: number,
    rows: Array<{ id: number; published_version_id?: number | null }>,
    loaded?: Map<number, WorkflowDefinitionV1>,
  ): Promise<Set<number>> {
    const out = new Set<number>();
    if (!this.planFeatures) return out;
    const published =
      loaded ?? (await this.loadVersionDefinitions(storeId, rows.map((r) => r.published_version_id)));
    const withAi = rows.filter((r) =>
      definitionHasAiNodes(r.published_version_id ? published.get(r.published_version_id) : null),
    );
    if (withAi.length === 0) return out;
    if (await this.planFeatures.isEnabled('ai_workflow_nodes', storeId)) return out;
    for (const r of withAi) out.add(r.id);
    return out;
  }

  private async loadVersionDefinitions(
    storeId: number,
    ids: Array<number | null | undefined>,
  ): Promise<Map<number, WorkflowDefinitionV1>> {
    const wanted = ids.filter((i): i is number => !!i);
    const out = new Map<number, WorkflowDefinitionV1>();
    if (wanted.length === 0) return out;
    const rows = await this.prisma.workflow_versions.findMany({
      where: { id: { in: wanted }, store_id: storeId },
      select: { id: true, definition: true },
    });
    for (const r of rows as Array<{ id: number; definition: unknown }>) {
      out.set(r.id, r.definition as WorkflowDefinitionV1);
    }
    return out;
  }

  private async versionSummaries(
    db: WorkflowTx,
    storeId: number,
    ids: Array<number | null | undefined>,
  ) {
    const wanted = ids.filter((i): i is number => !!i);
    const out = new Map<number, any>();
    if (wanted.length === 0) return out;
    const rows = await db.workflow_versions.findMany({
      where: { id: { in: wanted }, store_id: storeId },
      select: VERSION_SUMMARY,
    });
    for (const r of rows) out.set(r.id, r);
    return out;
  }

  /** Row without the (large) draft body. */
  private present(row: any, publishedVersion: any) {
    const { draft_definition, published_version_id, ...rest } = row;
    return {
      ...rest,
      has_draft: draft_definition !== undefined ? draft_definition !== null : !!rest.draft_updated_at,
      published_version: publishedVersion,
    };
  }

  private hasUnpublishedChanges(row: any, version: any): boolean {
    if (!row.draft_definition) return false;
    if (!version) return true;
    try {
      const norm = normalizeDefinition(row.draft_definition as WorkflowDefinitionV1);
      const hash = createHash('sha256').update(canonicalJson(norm)).digest('hex');
      return hash !== version.definition_hash;
    } catch {
      return true;
    }
  }

  private assertDraftShape(def: unknown): asserts def is Json {
    let bytes = 0;
    try {
      bytes = Buffer.byteLength(JSON.stringify(def) ?? '', 'utf8');
    } catch {
      bytes = Infinity;
    }
    if (!isObj(def) || bytes > MAX_DRAFT_BYTES) {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_DRAFT_INVALID);
    }
  }

  /** The stored definition key always equals the row key. */
  private forceKey<T>(def: T, key: string): T {
    return isObj(def) ? ({ ...def, key } as T) : def;
  }

  private skeleton(key: string, name: string): Json {
    return {
      schema: WORKFLOW_SCHEMA_V1,
      key,
      name,
      fields: [],
      stages: [
        {
          key: 'request',
          name: 'Solicitud',
          type: 'form',
          start: true,
          assignee: { kind: 'initiator' },
          form: { fields: [] },
          transitions: [{ on: 'submit', to: 'done' }],
        },
        { key: 'done', name: 'Completada', type: 'end', outcome: 'completed' },
      ],
    };
  }

  private async freeKey(storeId: number, wanted: string): Promise<string> {
    const taken = new Set<string>(
      (
        await this.prisma.workflow_definitions.findMany({
          where: { store_id: storeId, key: { contains: wanted } },
          select: { key: true },
        })
      ).map((r: { key: string }) => r.key),
    );
    if (!taken.has(wanted)) return wanted;
    for (let n = 2; n < 1000; n++) {
      const suffix = `_${n}`;
      const candidate = `${wanted.slice(0, 80 - suffix.length)}${suffix}`;
      if (!taken.has(candidate)) return candidate;
    }
    throw new VendixHttpException(ErrorCodes.WORKFLOW_KEY_TAKEN);
  }

  private async insertDraft(db: WorkflowTx, p: {
    store_id: number;
    organization_id: number;
    user_id: number;
    key: string;
    name: string;
    description: string | null;
    category: string | null;
    source_template_key?: string | null;
    draft: Json;
  }) {
    try {
      return await db.workflow_definitions.create({
        data: {
          store_id: p.store_id,
          organization_id: p.organization_id,
          key: p.key,
          name: p.name.slice(0, 160),
          description: p.description,
          category: p.category,
          source_template_key: p.source_template_key ?? null,
          status: 'draft',
          draft_definition: p.draft,
          draft_updated_at: new Date(),
          created_by_user_id: p.user_id,
        },
      });
    } catch (e: any) {
      if (e?.code === 'P2002') {
        throw new VendixHttpException(ErrorCodes.WORKFLOW_KEY_TAKEN);
      }
      throw e;
    }
  }

  /**
   * Context built from the DB. `publishedTemplateKeys` are the keys of the
   * store's templates with a published version (P4.1): a requirement that
   * references any other template fails closed.
   */
  private async validateAgainstStore(
    db: WorkflowTx,
    storeId: number,
    organizationId: number,
    definition: unknown,
  ): Promise<WorkflowValidationResult> {
    return validateWorkflowDefinition(
      definition,
      await this.buildValidationContext(db, storeId, organizationId),
    );
  }

  /** Role and group keys the validator accepts for this store (also read by the AI tools). */
  async validationContext(): Promise<WorkflowValidationContext> {
    const { store_id, organization_id } = this.ctx();
    return this.buildValidationContext(this.prisma, store_id, organization_id);
  }

  private async buildValidationContext(
    db: WorkflowTx,
    storeId: number,
    organizationId: number,
  ): Promise<WorkflowValidationContext> {
    const [roles, groups, members, storeUsers, flows] = await Promise.all([
      db.roles.findMany({
        where: {
          OR: [
            { organization_id: null },
            {
              organization_id: organizationId,
              OR: [{ store_id: null }, { store_id: storeId }],
            },
          ],
        },
        select: { name: true },
      }),
      db.work_groups.findMany({
        where: { store_id: storeId, is_active: true },
        select: { id: true, key: true },
      }),
      db.work_group_members.findMany({
        where: { store_id: storeId, is_available: true },
        select: { work_group_id: true },
      }),
      db.store_users.findMany({
        where: { store_id: storeId },
        select: { user_id: true },
      }),
      // P2.2: only a published, active flow can start as a child.
      db.workflow_definitions.findMany({
        where: { store_id: storeId, status: 'active', published_version_id: { not: null } },
        select: { key: true },
      }),
    ]);
    const templates = await db.document_templates.findMany({
      where: { store_id: storeId, status: 'published', published_version_id: { not: null } },
      select: { key: true },
    });
    const withMembers = new Set<number>(members.map((m: any) => m.work_group_id));
    // P3.2: `{{secrets.NAME}}` must name a secret of this store (names only).
    // QUI-1225 (F4): API keys go only through the `credential` input, which
    // the validator checks against `apiKeyNames` (review r1 H6).
    const credentials = (await db.workflow_secrets.findMany({
      where: { store_id: storeId },
      select: { name: true, kind: true },
    })) as Array<{ name: string; kind: string | null }>;
    const secrets = credentials.filter((s) => s.kind !== 'api_key');
    const apiKeys = credentials.filter((s) => s.kind === 'api_key');
    // P3.6: custom collections of the store (archived ones no longer validate).
    const collections = await db.workflow_collections.findMany({
      where: { store_id: storeId, is_archived: false },
      select: { key: true, fields: true },
    });
    return {
      secretNames: secrets.map((s) => s.name),
      apiKeyNames: apiKeys.map((s) => s.name),
      collections: Object.fromEntries(
        collections.map((c: { key: string; fields: unknown }) => [
          c.key,
          ((c.fields ?? []) as Array<{ key: string; type: string }>).map((f) => ({
            key: f.key,
            type: f.type,
          })),
        ]),
      ),
      roleKeys: [...new Set<string>(roles.map((r: any) => r.name))],
      groupKeys: groups.filter((g: any) => withMembers.has(g.id)).map((g: any) => g.key),
      userIds: storeUsers.map((u: any) => u.user_id),
      publishedTemplateKeys: templates.map((t: { key: string }) => t.key),
      // P2.2: subflows may only launch published flows of this store.
      flowKeys: flows.map((f: any) => f.key),
    };
  }
}
