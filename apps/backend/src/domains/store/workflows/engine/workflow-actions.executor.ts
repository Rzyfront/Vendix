import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  WORKFLOW_ACTION_CATALOG,
  WORKFLOW_ADVERTISING_YES,
  WorkflowDefinitionV1,
  WorkflowVendixActionName,
  applyComputedFields,
} from '@common/workflows/contract';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { resolveUserStorePermissions } from '../../../../common/utils/user-store-permissions.util';
import {
  advertisingWaitsUntil,
  isAdvertisingTemplate,
} from '../../../../messaging/advertising-window';
import { optedOutWhileWaiting } from '../../customers/crm/contact-link/link-conversation';
import { normalizePhone } from '../connectors/connector-delivery';
import { WorkflowEventsService } from './workflow-events.service';
import { systemIdempotencyKey } from './workflow-idempotency';
import {
  WorkflowDeferredError,
  WorkflowIdempotencyConflict,
  WorkflowInstanceRow,
  WorkflowNonRetryableError,
  WorkflowTx,
  WorkflowUnconfirmedEffectError,
} from './workflow-engine.types';
import { storeAllowsFlows } from './workflow-industry';
import {
  WorkflowActionContext,
  WorkflowActionHandler,
  WorkflowActionHandlerMap,
  WorkflowActionInputError,
  WorkflowActionResult,
} from './actions/workflow-action.types';
import { WorkflowPeopleActions } from './actions/people.actions';
import { WorkflowOperationsActions } from './actions/operations.actions';
import { WorkflowPurchasingActions } from './actions/purchasing.actions';
import { WorkflowHttpActions } from './actions/http.actions';
import { coerceOutputFields } from './workflow-http-output';
import { DEFAULT_STORE_TIMEZONE } from './workflow-stage.service';
import { WorkflowConnectorsActions } from './actions/connectors.actions';
import { WorkflowDocumentSignActions } from './actions/documents-sign.actions';
import { WorkflowDocumentsActions } from './actions/documents-issue.actions';
import { WorkflowWhatsappAgentActions } from './actions/whatsapp-agent.actions';
import { WorkflowWhatsappAgentReadActions } from './actions/whatsapp-agent-read.actions';
import { WorkflowSalesActions } from './actions/sales.actions';
import { WorkflowRecordsActions } from './actions/records.actions';
import { WorkflowCrmActions } from './actions/crm.actions';
import { WorkflowWebhookSendActions } from './actions/webhook-send.actions';
import { WorkflowExternalConnectorActions } from './actions/external-connectors.actions';

export interface ActionOutboxRow {
  id: number;
  store_id: number;
  instance_id: number | null;
  payload: Record<string, any>;
}

/** Mark in the payload of an action that waits, or waited, for the legal hours of advertising. */
type AdvertisingWait = { since: string; until: string };

function waitMark(until: Date): AdvertisingWait {
  return { since: new Date(Date.now()).toISOString(), until: until.toISOString() };
}

/** Publisher of a flow version: the effects act as them. */
export interface WorkflowPublisher {
  actingUserId: number;
  permissions: string[];
}

/** The publisher must really hold what the route would ask of a person. */
export function requirePermission(held: string[], needed: string, what: string) {
  if (!held.includes(needed)) {
    throw new WorkflowNonRetryableError(
      `El publicador del flujo ya no tiene el permiso ${needed} necesario para ${what}.`,
    );
  }
}

/** 4xx from a domain service: the same input fails again, do not retry. */
function isPermanent(e: unknown): boolean {
  if (e instanceof WorkflowActionInputError) return true;
  if (e instanceof VendixHttpException) return e.getStatus() < 500;
  const status = (e as { getStatus?: () => number })?.getStatus?.();
  return typeof status === 'number' && status >= 400 && status < 500;
}

/**
 * Runs the `vendix.*` actions the engine wrote to the outbox (kind `action`).
 *
 * Registry (P1.2): every action of `WORKFLOW_ACTION_CATALOG` has a handler in
 * one of the action groups, which goes through the SAME domain service the UI
 * uses, so every business rule applies. The effect runs under the instance's
 * store, acting as the person who published the version (they authorized the
 * automation) with their REAL permissions, and only if they hold the
 * permission the registry names (the one of the UI route); the history
 * records actor `system`.
 *
 * Retries are safe: the touched record id is saved in the outbox payload right
 * after the effect, so a retry after a later failure never repeats it. Wrong
 * input or a business rejection (4xx) fails at once, without retries.
 */
@Injectable()
export class WorkflowActionsExecutor {
  private readonly logger = new Logger(WorkflowActionsExecutor.name);
  private readonly handlers: WorkflowActionHandlerMap;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly events: WorkflowEventsService,
    people: WorkflowPeopleActions,
    purchasing: WorkflowPurchasingActions,
    operations: WorkflowOperationsActions,
    http: WorkflowHttpActions,
    connectors: WorkflowConnectorsActions,
    documentSign: WorkflowDocumentSignActions,
    documents: WorkflowDocumentsActions,
    sales: WorkflowSalesActions,
    records: WorkflowRecordsActions,
    crm: WorkflowCrmActions,
    webhookSend: WorkflowWebhookSendActions,
    // QUI-1215: optional so the specs that wire the executor by hand keep working.
    @Optional() whatsappAgent?: WorkflowWhatsappAgentActions,
    @Optional() whatsappAgentRead?: WorkflowWhatsappAgentReadActions,
    // QUI-1225 (F6): external connectors; optional for the same reason.
    @Optional() external?: WorkflowExternalConnectorActions,
  ) {
    this.handlers = {
      ...people.handlers,
      ...purchasing.handlers,
      ...operations.handlers,
      ...http.handlers,
      ...connectors.handlers,
      ...documentSign.handlers,
      ...documents.handlers,
      ...sales.handlers,
      ...records.handlers,
      ...crm.handlers,
      ...webhookSend.handlers,
      ...(whatsappAgent?.handlers ?? {}),
      ...(whatsappAgentRead?.handlers ?? {}),
      ...(external?.handlers ?? {}),
    };
  }

  /** Actions of the registry with a handler (the registry spec checks all). */
  registered(): WorkflowVendixActionName[] {
    return Object.keys(this.handlers) as WorkflowVendixActionName[];
  }

  /** Throws on failure (the dispatcher retries by backoff). */
  async execute(row: ActionOutboxRow): Promise<void> {
    if (!row.instance_id) return;
    const action = row.payload.action as WorkflowVendixActionName;
    const map = (row.payload.map_resolved ?? {}) as Record<string, unknown>;
    const instance = (await this.prisma.workflow_instances.findFirst({
      where: { id: row.instance_id, store_id: row.store_id },
    })) as WorkflowInstanceRow | null;
    if (!instance) return;
    if (!(await storeAllowsFlows(this.prisma.withoutScope() as never, row.store_id))) {
      this.logger.warn(
        `Action ${row.id} skipped: store ${row.store_id} no longer has the administration industry`,
      );
      return;
    }

    let createdId: number | null | undefined = row.payload.created_id;
    let outputValues: Record<string, unknown> | undefined;
    let warnings: string[] | undefined;
    const output = row.payload.output as Record<string, string> | undefined;
    if (createdId === undefined) {
      const spec = WORKFLOW_ACTION_CATALOG[action];
      const handler = this.handlers[action];
      if (!spec || !handler) {
        throw new WorkflowNonRetryableError(`Unsupported action: ${String(action)}`);
      }
      const stopped = await this.stoppedWhileWaiting(row, instance, action, map);
      if (stopped) {
        await this.record(row, instance, 'action_skipped', {
          action,
          stage_key: row.payload.stage_key ?? null,
          reason: stopped,
        });
        return;
      }
      const publisher = await this.resolvePublisher(instance);
      requirePermission(publisher.permissions, spec.permission, spec.label.toLowerCase());
      // Before the claim: nothing was tried yet.
      const waitsUntil = await this.advertisingWait(action, row.store_id, map);
      if (waitsUntil) {
        row.payload = {
          ...row.payload,
          advertising_wait: row.payload.advertising_wait ?? waitMark(waitsUntil),
        };
        await this.prisma.withoutScope().workflow_outbox.updateMany({
          where: { id: row.id },
          data: { payload: row.payload },
        });
        await this.recordWait(row, instance, action, waitsUntil);
        throw new WorkflowDeferredError(waitsUntil);
      }
      const claimed = spec.idempotency === 'at_most_once';
      if (claimed) await this.claimEffect(row);
      try {
        const result = await this.invoke(action, instance, publisher, {
          map,
          outboxId: row.id,
          ...(output ? { output } : {}),
        });
        createdId = result.record_id;
        outputValues = result.fields;
        warnings = result.warnings;
      } catch (e) {
        // The domain transaction rolled back: the effect did not happen, so a
        // retry may run it. Not so when an external service may have done it:
        // the mark stays until a person asks to retry (`retryFailedAction`).
        if (claimed && !(e instanceof WorkflowUnconfirmedEffectError)) await this.releaseEffect(row);
        if (isPermanent(e)) {
          throw new WorkflowNonRetryableError(
            (e as Error)?.message ?? String(e),
          );
        }
        throw e;
      }
      // P3.2: the produced values are saved with the result, so a retry never
      // repeats the call and still writes them to the instance.
      row.payload = {
        ...row.payload,
        created_id: createdId,
        ...(warnings?.length ? { warnings } : {}),
        ...(outputValues && Object.keys(outputValues).length > 0
          ? { output_values: outputValues }
          : {}),
      };
      await this.prisma.withoutScope().workflow_outbox.updateMany({
        where: { id: row.id },
        data: { payload: row.payload },
      });
    }

    const pending = row.payload.output_values as Record<string, unknown> | undefined;
    if (pending) {
      const done = await this.applyOutputFields(row, instance, pending);
      const { output_values: _applied, ...rest } = row.payload;
      row.payload = {
        ...rest,
        output_applied: done.applied,
        output_dropped: done.dropped,
      };
      await this.prisma.withoutScope().workflow_outbox.updateMany({
        where: { id: row.id },
        data: { payload: row.payload },
      });
    }

    await this.record(row, instance, 'action_executed', {
      action,
      created_id: createdId,
      stage_key: row.payload.stage_key ?? null,
      ...(row.payload.warnings ? { warnings: row.payload.warnings } : {}),
      // Field keys only: the values (a response) never go to the timeline.
      ...(Array.isArray(row.payload.output_applied)
        ? {
            fields: row.payload.output_applied,
            fields_dropped: row.payload.output_dropped ?? [],
          }
        : {}),
    });
  }

  /**
   * Person who published the instance's version and their REAL store
   * permissions (never widened by the flow): every effect acts as them.
   */
  async resolvePublisher(
    instance: Pick<WorkflowInstanceRow, 'version_id' | 'store_id'>,
  ): Promise<WorkflowPublisher> {
    const version = await this.prisma.workflow_versions.findFirst({
      where: { id: instance.version_id, store_id: instance.store_id },
      select: { published_by_user_id: true },
    });
    if (!version) throw new Error('Workflow version not found');
    const actingUserId = version.published_by_user_id;
    const permissions = await resolveUserStorePermissions(
      this.prisma.withoutScope() as never,
      actingUserId,
      instance.store_id,
    );
    return { actingUserId, permissions };
  }

  /**
   * QUI-1225: runs one capability of the catalog outside the outbox (a tool
   * call of the AI step), through the SAME handler and domain service as the
   * node, as the publisher, checking their permission again right now. The
   * caller owns the effect ledger (`at_most_once`). Wrong input or a
   * business rejection throws `WorkflowNonRetryableError` like a node.
   */
  async runCapability(
    action: WorkflowVendixActionName,
    instance: WorkflowInstanceRow,
    map: Record<string, unknown>,
  ): Promise<WorkflowActionResult> {
    const spec = WORKFLOW_ACTION_CATALOG[action];
    const handler = this.handlers[action];
    if (!spec || !handler) {
      throw new WorkflowNonRetryableError(`Unsupported action: ${String(action)}`);
    }
    if (!(await storeAllowsFlows(this.prisma.withoutScope() as never, instance.store_id))) {
      throw new WorkflowNonRetryableError('La tienda ya no tiene habilitados los flujos.');
    }
    const publisher = await this.resolvePublisher(instance);
    requirePermission(publisher.permissions, spec.permission, spec.label.toLowerCase());
    const waitsUntil = await this.advertisingWait(action, instance.store_id, map);
    if (waitsUntil) {
      // The AI does not wait: the same action is left in the outbox for then.
      const payload = {
        action,
        map_resolved: map,
        stage_key: instance.current_stage_key,
        advertising_wait: waitMark(waitsUntil),
      };
      const { id } = await this.prisma.withoutScope().workflow_outbox.create({
        data: {
          store_id: instance.store_id,
          instance_id: instance.id,
          kind: 'action',
          payload: payload as Prisma.InputJsonValue,
          available_at: waitsUntil,
        },
        select: { id: true },
      });
      await this.recordWait(
        { id: Number(id), store_id: instance.store_id, instance_id: instance.id, payload },
        instance,
        action,
        waitsUntil,
      );
      return {
        record_id: null,
        data: { sent: false, waits_until: waitsUntil.toISOString(), reason: 'Horario legal de publicidad' },
      };
    }
    try {
      return await this.invoke(action, instance, publisher, { map });
    } catch (e) {
      if (isPermanent(e)) {
        throw new WorkflowNonRetryableError((e as Error)?.message ?? String(e), e);
      }
      throw e;
    }
  }

  /**
   * QUI-1495: until when this action waits because it sends advertising
   * outside the legal hours. Advertising is an email the flow marks as such,
   * or a WhatsApp whose template Meta approved as MARKETING («Enviar WhatsApp
   * con plantilla» goes through the outbound queue, which checks it itself).
   */
  private async advertisingWait(
    action: WorkflowVendixActionName,
    storeId: number,
    map: Record<string, unknown>,
  ): Promise<Date | null> {
    const waitsUntil = advertisingWaitsUntil();
    if (!waitsUntil) return null;
    if (action === 'vendix.whatsapp.send') {
      const name = String(map.template ?? '').trim();
      const language = String(map.language ?? '').trim();
      const advertising = await isAdvertisingTemplate(this.prisma.withoutScope(), {
        store_id: storeId,
        name,
        language,
      });
      return advertising ? waitsUntil : null;
    }
    return map.advertising === WORKFLOW_ADVERTISING_YES ? waitsUntil : null;
  }

  /** The history says why the message did not go out yet, and when it does. */
  private recordWait(
    row: ActionOutboxRow,
    instance: WorkflowInstanceRow,
    action: WorkflowVendixActionName,
    waitsUntil: Date,
  ): Promise<void> {
    return this.record(row, instance, 'action_deferred', {
      action,
      stage_key: row.payload.stage_key ?? null,
      waits_until: waitsUntil.toISOString(),
    });
  }

  /**
   * Why an action that waited for the legal hours no longer goes out: hours
   * or days went by, and meanwhile the request was cancelled or the customer
   * asked for no more WhatsApp marketing. `null` = it goes out.
   */
  private async stoppedWhileWaiting(
    row: ActionOutboxRow,
    instance: WorkflowInstanceRow,
    action: WorkflowVendixActionName,
    map: Record<string, unknown>,
  ): Promise<'cancelled' | 'opted_out' | null> {
    const wait = row.payload.advertising_wait as AdvertisingWait | undefined;
    if (!wait) return null;
    if (instance.status === 'cancelled') return 'cancelled';
    if (action !== 'vendix.whatsapp.send') return null;
    let address: string;
    try {
      address = normalizePhone(String(map.to ?? ''));
    } catch {
      return null; // The action itself reports the wrong number.
    }
    const db = this.prisma.withoutScope();
    const chat = await db.crm_conversations.findFirst({
      where: { store_id: row.store_id, channel: 'whatsapp', contact_address: address },
      select: { id: true, customer_id: true },
    });
    if (!chat) return null;
    const optedOut = await optedOutWhileWaiting(db, {
      store_id: row.store_id,
      conversation_id: chat.id,
      address,
      customer_ids: [chat.customer_id],
      since: new Date(wait.since),
    });
    return optedOut ? 'opted_out' : null;
  }

  /** Calls the handler in the instance's store as the publisher. */
  private invoke(
    action: WorkflowVendixActionName,
    instance: WorkflowInstanceRow,
    publisher: WorkflowPublisher,
    input: Pick<WorkflowActionContext, 'map' | 'outboxId' | 'output'>,
  ): Promise<WorkflowActionResult> {
    const handler = this.handlers[action] as WorkflowActionHandler;
    const { actingUserId, permissions } = publisher;
    return handler({
      instance,
      ...input,
      actingUserId,
      permissions,
      asPublisher: (fn) =>
        RequestContextService.runIsolated(
          {
            store_id: instance.store_id,
            organization_id: instance.organization_id,
            user_id: actingUserId,
            is_super_admin: false,
            is_owner: false,
            permissions,
          },
          fn,
        ),
    });
  }

  /**
   * P3.2: writes the values an action produced into the instance `data`:
   * coerced to each declared field type (invalid ones dropped), under the
   * instance lock with a CAS on `row_version`, computed fields recomputed.
   */
  private async applyOutputFields(
    row: ActionOutboxRow,
    instance: WorkflowInstanceRow,
    values: Record<string, unknown>,
  ): Promise<{ applied: string[]; dropped: string[] }> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await this.prisma.$transaction(async (tx: WorkflowTx) => {
        await this.events.lockInstance(tx, row.store_id, instance.id);
        const fresh = (await tx.workflow_instances.findFirst({
          where: { id: instance.id, store_id: row.store_id },
        })) as WorkflowInstanceRow | null;
        if (!fresh || fresh.status !== 'active') {
          return { applied: [] as string[], dropped: Object.keys(values) };
        }
        const version = await tx.workflow_versions.findFirst({
          where: { id: fresh.version_id, store_id: row.store_id },
          select: { definition: true },
        });
        if (!version) throw new Error('Workflow version not found');
        const definition = version.definition as WorkflowDefinitionV1;
        const { coerced, dropped } = coerceOutputFields(definition, values);
        const applied = Object.keys(coerced);
        if (applied.length === 0) return { applied, dropped };
        const merged = { ...(fresh.data ?? {}), ...coerced };
        const data = (definition.fields ?? []).some((f) => f.compute)
          ? applyComputedFields(definition, merged, {
              timeZone: await this.storeTimezone(row.store_id),
            })
          : merged;
        const saved = await tx.workflow_instances.updateMany({
          where: { id: fresh.id, store_id: row.store_id, row_version: fresh.row_version },
          data: { data, row_version: { increment: 1 } },
        });
        return saved.count === 0 ? null : { applied, dropped };
      });
      if (result) return result;
    }
    throw new Error('La solicitud cambió mientras se guardaba la respuesta; se reintentará.');
  }

  private async storeTimezone(storeId: number): Promise<string> {
    const store = await this.prisma
      .withoutScope()
      .stores.findFirst({ where: { id: storeId }, select: { timezone: true } });
    return store?.timezone || DEFAULT_STORE_TIMEZONE;
  }

  /**
   * `at_most_once` actions: marks the row as started BEFORE the effect. A row
   * that already carries the mark and no result was interrupted between the
   * effect and saving its result (worker crash, outbox write failure): the
   * effect may have happened, so it is not repeated and the timeline says
   * why.
   */
  private async claimEffect(row: ActionOutboxRow): Promise<void> {
    if (row.payload.effect_started_at) {
      throw new WorkflowNonRetryableError(
        'La acción se interrumpió después de empezar y no se pudo confirmar si se ejecutó; revisa el registro antes de repetirla.',
      );
    }
    row.payload = { ...row.payload, effect_started_at: new Date().toISOString() };
    await this.prisma.withoutScope().workflow_outbox.updateMany({
      where: { id: row.id },
      data: { payload: row.payload },
    });
  }

  private async releaseEffect(row: ActionOutboxRow): Promise<void> {
    const payload = { ...row.payload };
    delete payload.effect_started_at;
    row.payload = payload;
    await this.prisma.withoutScope().workflow_outbox.updateMany({
      where: { id: row.id },
      data: { payload },
    });
  }

  /** Called by the dispatcher when the row is dead (retries exhausted). */
  async recordFailure(row: ActionOutboxRow, message: string): Promise<void> {
    if (!row.instance_id) return;
    const instance = (await this.prisma.workflow_instances.findFirst({
      where: { id: row.instance_id, store_id: row.store_id },
    })) as WorkflowInstanceRow | null;
    if (!instance) return;
    await this.record(row, instance, 'action_failed', {
      action: row.payload.action,
      stage_key: row.payload.stage_key ?? null,
      error: message.slice(0, 500),
    });
  }

  private async record(
    row: ActionOutboxRow,
    instance: WorkflowInstanceRow,
    type: 'action_executed' | 'action_failed' | 'action_deferred' | 'action_skipped',
    payload: Record<string, unknown>,
  ) {
    try {
      await this.prisma.$transaction(async (tx: WorkflowTx) => {
        await this.events.lockInstance(tx, row.store_id, instance.id);
        await this.events.append(tx, {
          store_id: row.store_id,
          instance_id: instance.id,
          type,
          from_stage_key: instance.current_stage_key,
          to_stage_key: instance.current_stage_key,
          actor: { type: 'system', id: null },
          payload,
          idempotencyKey: systemIdempotencyKey(`${type}:${row.id}`),
        });
      });
    } catch (e) {
      if (e instanceof WorkflowIdempotencyConflict) return; // already recorded
      throw e;
    }
  }
}
