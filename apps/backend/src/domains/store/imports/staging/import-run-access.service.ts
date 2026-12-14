import { Injectable } from '@nestjs/common';
import {
  RequestContextService,
  type RequestContext,
} from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { importDraftExpiresAfterEdit } from '../contracts/import-decisions';
import { IMPORT_PERMISSIONS } from '../contracts/imports-contract';
import {
  STAGING_EDITABLE_REASONS,
  type StagingRunRecord,
} from './staging.types';
import type { StagingTenant } from './import-staging.repository';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type StagingRequestContext = RequestContext & {
  store_id: number;
  organization_id: number;
  user_id: number;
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
    if (run.user_id !== ctx.user_id && !this.readsOthers(ctx)) throw notFound();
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

  /** `ready` or `needs_input(decisions | ai_consent | ai_quota | ai_unavailable)` (§7.6). */
  isEditable(run: Pick<StagingRunRecord, 'status' | 'needs_input_reason'>): boolean {
    if (run.status === 'ready') return true;
    return (
      run.status === 'needs_input' &&
      (STAGING_EDITABLE_REASONS as readonly string[]).includes(run.needs_input_reason ?? '')
    );
  }

  /**
   * Author + editable + current revision, then bumps the revision (and the
   * draft life, §4.4) with a compare-and-set. Returns the run with the new
   * revision; the caller writes its change afterwards.
   */
  async beginEdit(publicId: string, revision: unknown): Promise<StagingRunRecord> {
    const run = await this.authored(publicId);
    if (!this.isEditable(run)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    }
    return this.bump(run, revision);
  }

  /** Compare-and-set of `revision` on an already loaded run. */
  async bump(run: StagingRunRecord, revision: unknown): Promise<StagingRunRecord> {
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision !== run.revision) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT, undefined, {
        revision: run.revision,
      });
    }
    const now = new Date();
    const afterEdit = importDraftExpiresAfterEdit(now, run.created_at);
    // An edit never shortens a draft that was extended by hand (§4.4).
    const expires_at =
      run.expires_at && run.expires_at.getTime() > afterEdit.getTime() ? run.expires_at : afterEdit;
    const moved = await this.prisma.import_runs.updateMany({
      where: { id: run.id, revision: run.revision, status: run.status },
      data: { revision: run.revision + 1, expires_at },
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
    return { ...run, revision: run.revision + 1, expires_at };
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
