import { randomUUID } from 'crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  RequestContextService,
  type RequestContext,
} from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { importDraftExpiresAfterEdit } from '../contracts/import-decisions';
import { IMPORT_PERMISSIONS } from '../contracts/imports-contract';
import { IMPORT_PERIODS_KEY, importPeriodsOf } from '../extract/tabular/tabular-limits';
import {
  STAGING_EDITABLE_REASONS,
  type StagingRunRecord,
} from './staging.types';
import type { StagingTenant } from './import-staging.repository';

/**
 * `import_runs.context` key of the edit in flight (§7.6): the revision moves
 * first and the edit writes its staging afterwards, so while the lease lives
 * no other edit, no «Analizar» and no «Importar» may start — the frozen
 * revision never sees a half-revalidated staging. A crashed request leaves
 * it behind; it expires after `STAGING_EDIT_LEASE_MS`.
 */
export const STAGING_EDIT_LEASE_KEY = 'edit_lease';
export const STAGING_EDIT_LEASE_MS = 5 * 60_000;

interface StagingEditLease {
  token: string;
  revision: number;
  until: string;
}

function contextOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
}

/** The live lease of a run (`null` when none or expired). */
export function stagingEditLease(run: Pick<StagingRunRecord, 'context'>, now = Date.now()): StagingEditLease | null {
  const lease = contextOf(run.context)[STAGING_EDIT_LEASE_KEY] as Partial<StagingEditLease> | undefined;
  if (!lease || typeof lease.token !== 'string' || typeof lease.until !== 'string') return null;
  const until = Date.parse(lease.until);
  return Number.isFinite(until) && until > now ? (lease as StagingEditLease) : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type StagingRequestContext = RequestContext & {
  store_id: number;
  organization_id: number;
  user_id: number;
  /** A step the parts of a file by periods take by themselves (u6-12), never something the person does. */
  periods_step?: true;
};

/**
 * Who may see and who may act on a run (§4.5, §11.1 «Acciones sobre un run
 * según quién lo inició»):
 *
 * - Seeing: the author with `store:imports:use`, anyone else of the store
 *   with `store:imports:read`. Any other case — another store, another
 *   organization, missing run — answers the same 404, so nothing confirms
 *   that a run of someone else exists.
 * - Acting (edit the staging, resolve decisions, confirm, discard, extend,
 *   continue, add files): ONLY the author; anyone else gets 403
 *   `IMPORT_RUN_AUTHOR_ONLY`, even with `:read`.
 *
 * Every accepted change bumps `revision` with a compare-and-set on the
 * revision the client sent (409 `IMPORT_RUN_REVISION_CONFLICT`, §7.6).
 */
@Injectable()
export class ImportRunAccessService {
  constructor(private readonly prisma: StorePrismaService) {}

  context(): StagingRequestContext {
    const ctx = RequestContextService.getContext();
    if (ctx?.store_id == null || ctx.organization_id == null) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    if (ctx.user_id == null) {
      throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    }
    return ctx as StagingRequestContext;
  }

  tenantOf(run: Pick<StagingRunRecord, 'store_id' | 'organization_id'>): StagingTenant {
    return { store_id: run.store_id, organization_id: run.organization_id };
  }

  /** The run as its viewer sees it (author or `store:imports:read`); 404 otherwise. */
  async visible(publicId: string): Promise<StagingRunRecord> {
    const ctx = this.context();
    const notFound = () => new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    if (typeof publicId !== 'string' || !UUID_RE.test(publicId)) throw notFound();
    const run = (await this.prisma.import_runs.findFirst({
      where: { public_id: publicId.toLowerCase(), organization_id: ctx.organization_id },
    })) as StagingRunRecord | null;
    if (!run || run.store_id !== ctx.store_id || run.organization_id !== ctx.organization_id) {
      throw notFound();
    }
    if (!this.canOpen(run)) throw notFound();
    return run;
  }

  /** The run for an author-only action: 404 like `visible`, then 403 for others. */
  async authored(publicId: string): Promise<StagingRunRecord> {
    const run = await this.visible(publicId);
    if (run.user_id !== this.context().user_id) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_AUTHOR_ONLY);
    }
    return run;
  }

  isAuthor(run: Pick<StagingRunRecord, 'user_id'>): boolean {
    return run.user_id === this.context().user_id;
  }

  /** Author or `store:imports:read`: the rule of `visible`, for a run of this store. */
  canOpen(run: Pick<StagingRunRecord, 'user_id'>): boolean {
    return this.isAuthor(run) || this.readsOthers(this.context());
  }

  /** `ready` or `needs_input(decisions | ai_consent | ai_quota | ai_unavailable)` (§7.6). */
  isEditable(run: Pick<StagingRunRecord, 'status' | 'needs_input_reason'>): boolean {
    if (run.status === 'ready') return true;
    return (
      run.status === 'needs_input' &&
      (STAGING_EDITABLE_REASONS as readonly string[]).includes(run.needs_input_reason ?? '')
    );
  }

  /** 409 while another change of the run is still being written (§7.6). */
  assertNoEditInFlight(run: Pick<StagingRunRecord, 'context'>): void {
    if (stagingEditLease(run)) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'Se está guardando otro cambio de esta importación; intenta de nuevo en un momento.',
      );
    }
  }

  /**
   * One edit of the staging: compare-and-set of the revision that also takes
   * the edit lease, the change, and the lease released even when the change
   * fails. Edits of a run run one at a time and «Importar» waits for them.
   */
  async edit<T>(run: StagingRunRecord, revision: unknown, change: (bumped: StagingRunRecord) => Promise<T>): Promise<T> {
    const bumped = await this.bump(run, revision);
    try {
      return await change(bumped);
    } finally {
      await this.release(bumped);
    }
  }

  /** Compare-and-set of `revision` on an already loaded run; takes the edit lease. */
  async bump(run: StagingRunRecord, revision: unknown): Promise<StagingRunRecord> {
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision !== run.revision) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT, undefined, {
        revision: run.revision,
      });
    }
    this.assertNoEditInFlight(run);
    const now = new Date();
    const afterEdit = importDraftExpiresAfterEdit(now, run.created_at);
    // An edit never shortens a draft that was extended by hand (§4.4).
    const expires_at =
      run.expires_at && run.expires_at.getTime() > afterEdit.getTime() ? run.expires_at : afterEdit;
    const lease: StagingEditLease = {
      token: randomUUID(),
      revision: run.revision + 1,
      until: new Date(now.getTime() + STAGING_EDIT_LEASE_MS).toISOString(),
    };
    const context: Record<string, unknown> = { ...contextOf(run.context), [STAGING_EDIT_LEASE_KEY]: lease };
    const periods = importPeriodsOf(context);
    if (periods && (RequestContextService.getContext() as StagingRequestContext | undefined)?.periods_step) {
      // In the same write as the revision: apart, a failure or a deploy between
      // both would leave the part as if the person had touched it (u6-12).
      context[IMPORT_PERIODS_KEY] = { ...periods, auto_revision: lease.revision };
    }
    const moved = await this.prisma.import_runs.updateMany({
      where: { id: run.id, revision: run.revision, status: run.status },
      data: { revision: run.revision + 1, expires_at, context: context as unknown as Prisma.InputJsonValue },
    });
    if ((moved?.count ?? 0) === 0) {
      const current = (await this.prisma.import_runs.findFirst({
        where: { id: run.id },
      })) as StagingRunRecord | null;
      if (current && current.status !== run.status) {
        throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
      }
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT, undefined, {
        revision: current?.revision ?? run.revision,
      });
    }
    return { ...run, revision: run.revision + 1, expires_at, context };
  }

  /**
   * Drops the lease this edit took (compare-and-set on the run as read, a
   * few attempts): a lease of another edit, or none, is left alone.
   */
  async release(bumped: Pick<StagingRunRecord, 'id' | 'context'>): Promise<void> {
    const mine = contextOf(bumped.context)[STAGING_EDIT_LEASE_KEY] as Partial<StagingEditLease> | undefined;
    if (!mine?.token) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = (await this.prisma.import_runs.findFirst({ where: { id: bumped.id } })) as StagingRunRecord | null;
      if (!current) return;
      const context = contextOf(current.context);
      const lease = context[STAGING_EDIT_LEASE_KEY] as Partial<StagingEditLease> | undefined;
      if (lease?.token !== mine.token) return;
      delete context[STAGING_EDIT_LEASE_KEY];
      const moved = await this.prisma.import_runs.updateMany({
        where: { id: current.id, revision: current.revision, status: current.status, expires_at: current.expires_at },
        data: { context: context as Prisma.InputJsonValue },
      });
      if ((moved?.count ?? 0) > 0) return;
    }
  }

  /** Reloads a run after a change (same visibility rule, no author check). */
  async reload(run: Pick<StagingRunRecord, 'id'>): Promise<StagingRunRecord> {
    const fresh = (await this.prisma.import_runs.findFirst({
      where: { id: run.id },
    })) as StagingRunRecord | null;
    if (!fresh) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    return fresh;
  }

  private readsOthers(ctx: StagingRequestContext): boolean {
    return !!ctx.is_super_admin || (ctx.permissions ?? []).includes(IMPORT_PERMISSIONS.read);
  }
}
