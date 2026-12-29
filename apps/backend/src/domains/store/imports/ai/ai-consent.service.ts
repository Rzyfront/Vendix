import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException, type VendixHttpExceptionDetails } from '@common/errors';
import { isOpenRouterProviderConfig } from '../../../../ai-engine/providers/openai-compatible.provider';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import { AiTopupService } from '../../subscriptions/services/ai-topup.service';
import { AiEstimatePort, type ImportAiWork } from '../analysis/ai-estimate.port';
import { hasRegisteredAiConsent } from '../analysis/ai-consent';
import { ImportAiLaneDispatcher } from '../analysis/import-ai-lane.dispatcher';
import { dropUnfinishedPages, withUnsolvedPages } from '../analysis/import-half-read';
import { importAiAcceptedMark } from '../analysis/import-analyze-ai.types';
import { AiPauseService, IMPORT_AI_RESET_AFTER_DRAFT_MESSAGE } from '../analysis/ai-pause.service';
import { importScopedTx } from '../common/import-tenant-sql';
import { IMPORT_LIMITS, importAiResetFitsDraft } from '../contracts/import-decisions';
import {
  IMPORT_DEFERRED_KINDS,
  type AiReadMode,
  type ImportAiAvailableState,
  type ImportAiBatch,
  type ImportAiBatchMode,
  type ImportAiConsent,
  type ImportAiConsentView,
  type ImportAiEstimate,
  type ImportAiRange,
  type ImportAiRangeInvalidReason,
  type ImportRunActionId,
} from '../contracts/imports-contract';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingWriterService } from '../staging/import-staging-writer.service';
import type { StagingRunRecord } from '../staging/staging.types';
import { closeSolvedNotice } from '../split/import-split-notice';
import { IMPORT_DOCUMENT_EXTRACT_APP_KEY } from './import-ai.constants';
import { estimateOfSelection, pageModesOf, pagesThatFit } from './import-ai-cost-estimator';

// ─── Texts (§3.4 rule 10, §14.9): composed ONLY here, painted as-is by the UI ─

/** §3.4 rule 10: something travels as an image (`image` page, photo, `text+image` in a reread). */
export const IMPORT_AI_PROVIDER_NOTE_IMAGES =
  'Las páginas e imágenes se envían completas al proveedor de IA para leerlas.';
/** §3.4 rule 10: `import_document_extract` points to OpenRouter (no retention asked). */
export const IMPORT_AI_PROVIDER_NOTE_RETENTION = 'Pedimos al proveedor no guardar tus datos.';
/**
 * Note of the deferred kinds (SP4, §7.2 E3 rule 1): a photo or a scan of a
 * kind of `IMPORT_DEFERRED_KINDS` is read at most in its first batch.
 */
export const IMPORT_AI_DEFERRED_NOTE = `Si el documento es de un tipo que aún no se importa aquí, leeremos como máximo el primer lote (${IMPORT_LIMITS.aiBatchPages} páginas) para reconocerlo y solo se usará el saldo de ese lote.`;

/** What the provider note needs of a source. */
export interface ProviderNoteSource {
  format_class: string | null;
  page_modes: unknown;
}

export interface ProviderNoteSelection {
  source: ProviderNoteSource;
  pages: readonly number[];
}

/** Does any of these pages travel to the provider as an image? */
function travelsAsImage(selection: readonly ProviderNoteSelection[]): boolean {
  return selection.some(({ source, pages }) => {
    if (pages.length === 0) return false;
    if (source.format_class === 'image') return true;
    if (source.format_class !== 'pdf') return false;
    const modes = pageModesOf(source.page_modes);
    return pages.some((n) => {
      const mode = modes.get(n);
      return mode === 'image' || mode === 'text+image';
    });
  });
}

/**
 * THE rule of §3.4 r10 over a set of pages (`ai_consent` here, the dry reread
 * of u4-06): the image sentence when something travels as an image (photo,
 * `image` page or, in a reread, `text+image` page) and the retention sentence
 * when `import_document_extract` points to OpenRouter; `null` with neither.
 */
export function composeProviderNote(
  selection: readonly ProviderNoteSelection[],
  opts: { openRouter: boolean },
): string | null {
  const parts: string[] = [];
  if (travelsAsImage(selection)) parts.push(IMPORT_AI_PROVIDER_NOTE_IMAGES);
  if (opts.openRouter && selection.some((s) => s.pages.length > 0)) parts.push(IMPORT_AI_PROVIDER_NOTE_RETENTION);
  return parts.length ? parts.join(' ') : null;
}

/**
 * The deferred-kinds note, while `IMPORT_DEFERRED_KINDS` has keys and the
 * pending work holds a photo or a scanned PDF page (the only documents whose
 * kind is recognized from their first batch); free text alone has no note.
 */
export function deferredKindsNote(selection: readonly ProviderNoteSelection[]): string | null {
  if (Object.keys(IMPORT_DEFERRED_KINDS).length === 0) return null;
  const scanned = selection.some(({ source, pages }) => {
    if (pages.length === 0) return false;
    if (source.format_class === 'image') return true;
    if (source.format_class !== 'pdf') return false;
    const modes = pageModesOf(source.page_modes);
    return pages.some((n) => modes.get(n) === 'image');
  });
  return scanned ? IMPORT_AI_DEFERRED_NOTE : null;
}

// ─── Live balance (§8.3), never stored nor hashed ───────────────────────────

export interface ImportAiBalance {
  state: ImportAiAvailableState;
  /** `null` only with `unknown`. */
  available: number | null;
  /** Renewal of the window that limits, only with `exhausted`. */
  resets_at: string | null;
  /** Cap of the window that would block (`null` with `unknown`). */
  blocking_cap: number | null;
}

/** `ai_consent` as `GET store/imports/:public_id` serves it (u4-04). */
export type ImportAiConsentCardView = Omit<ImportAiConsentView, 'available'> & {
  /** `null` only with `available_state = 'unknown'` (pool unreadable). */
  available: number | null;
  /** Deferred-kinds note of the card (§7.2, SP4); `null` without deferred kinds. */
  deferred_note: string | null;
  /**
   * N of `read_range` (§8.4): the first pending pages that fit the balance
   * with the margin and the per-run limits (7.4); `null` when everything fits
   * within the limits.
   */
  read_range_pages: number | null;
};

/** `POST store/imports/:public_id/ai-read` (§7.2). */
export interface ImportAiReadRequest {
  mode: AiReadMode;
  ranges?: ImportAiRange[];
  revision: number;
  /**
   * `read_at_reset` («Leer cuando vuelva tu saldo», u4-05, §8.4 punto 2):
   * with the balance at 0 the acceptance is recorded and the run waits in
   * `needs_input/ai_quota` until the renewal, when one deferred job reads.
   * With balance available it reads now, as without the flag.
   */
  at_reset?: boolean;
}

export interface ImportAiReadResult {
  revision: number;
  status: 'analyzing' | 'ready' | 'needs_input';
  needs_input_reason: string | null;
}

/** Row of `import_sources` this service reads. */
interface ConsentSourceRow {
  id: number;
  format_class: string | null;
  page_modes: unknown;
  pages_total: number | null;
  pages_pending: number[];
  ai_batches: unknown;
}

/** A source as it was before the acceptance. */
interface SourceSnapshot {
  id: number;
  pages_pending: number[];
  ai_batches: unknown;
  /** Pages the acceptance left out half read: their rows are already out of the preview. */
  half_read?: number[];
}

const OPENROUTER_CACHE_MS = 60_000;

function invalidRanges(details: { source_id: number; reason: ImportAiRangeInvalidReason }[]): VendixHttpException {
  return new VendixHttpException(
    ErrorCodes.IMPORT_AI_RANGE_INVALID,
    undefined,
    details as unknown as VendixHttpExceptionDetails,
  );
}

function batchModeOf(source: Pick<ConsentSourceRow, 'format_class'>): ImportAiBatchMode {
  if (source.format_class === 'image') return 'strip';
  if (source.format_class === 'text') return 'free_text';
  return 'image';
}

/**
 * E2e of the generic reader (u4-04, §7.2, §8.3, §8.4): the acceptance of
 * `POST …/ai-read` and the live part of `ai_consent` in the run view.
 *
 * - `all` / `range`: only pages with mandatory L work (`pages_pending` of the
 *   fast lane: `image` pages, a photo, free text). Records `ai_consent`
 *   (`accepted_by`, `accepted_at`, `accepted_estimate` = estimate of what was
 *   accepted, from the stored breakdown), leaves the pages NOT accepted in
 *   `excluded` and hands the run to the AI lane through
 *   `ImportAiLaneDispatcher` (the only door; it re-checks the acceptance).
 * - `skip`: every pending AI page goes to `excluded`, nothing is read, the
 *   E2 tables stay untouched and the run goes to review (`ready` or
 *   `needs_input/decisions`), also from `ai_unavailable`.
 * - Author with `store:imports:use` only (§11.1), compare-and-set on
 *   `revision` and the edit lease of the staging.
 * - Never calls the AI nor charges the pool: the reading (u4-02) charges.
 */
@Injectable()
export class AiConsentService {
  private readonly logger = new Logger(AiConsentService.name);
  private openRouterCache: { value: boolean; until: number } | null = null;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly globalPrisma: GlobalPrismaService,
    private readonly access: ImportRunAccessService,
    private readonly decisions: ImportStagingDecisionsService,
    private readonly dispatcher: ImportAiLaneDispatcher,
    private readonly estimator: AiEstimatePort,
    private readonly pool: AiPoolService,
    @Optional() private readonly topups?: AiTopupService,
    /** u4-05: `read_at_reset` waits in `ai_quota` with a deferred resume. */
    @Optional() private readonly pauses?: AiPauseService,
    /** u5-43: what stays after `skip` is checked and asks for its module before the run settles. */
    @Optional() private readonly staging?: ImportStagingWriterService,
  ) {}

  // ─── Live balance ─────────────────────────────────────────────────────────

  /**
   * `available = min(cap − used)` of the three windows of `getStatus` plus
   * the live top-up balance when the window that would block has a cap > 0
   * (`check` is not used: it only reports `topupTokens` once a window is
   * already blocked). Unreadable pool (`null` or an error) → `unknown`.
   */
  async balance(storeId: number): Promise<ImportAiBalance> {
    const unknown: ImportAiBalance = { state: 'unknown', available: null, resets_at: null, blocking_cap: null };
    let status: Awaited<ReturnType<AiPoolService['getStatus']>>;
    try {
      status = await this.pool.getStatus(storeId);
    } catch (error) {
      this.logger.warn(`IMPORT_AI_BALANCE_POOL_UNREADABLE store=${storeId}: ${(error as Error)?.message ?? error}`);
      return unknown;
    }
    const windows = status?.windows ?? [];
    if (windows.length === 0) return unknown;
    let tightest = windows[0];
    let remaining = Number.POSITIVE_INFINITY;
    for (const w of windows) {
      const left = Math.max(0, w.tokens_cap - w.tokens_used);
      if (left < remaining) {
        remaining = left;
        tightest = w;
      }
    }
    let topup = 0;
    // A plan without AI (cap 0) never spends a top-up (ai-pool.service.ts).
    if (tightest.tokens_cap > 0 && this.topups) {
      try {
        topup = (await this.topups.getActiveBalance(storeId)).tokens;
      } catch (error) {
        this.logger.warn(`IMPORT_AI_BALANCE_TOPUP_UNREADABLE store=${storeId}: ${(error as Error)?.message ?? error}`);
      }
    }
    const available = remaining + Math.max(0, topup);
    if (available > 0) return { state: 'ok', available, resets_at: null, blocking_cap: tightest.tokens_cap };
    // Exhausted: the balance comes back when the LAST empty window renews
    // (e.g. the 5 h and the monthly windows at 0 → the monthly renewal).
    const empty = windows.filter((w) => w.tokens_cap - w.tokens_used <= 0);
    const blocking = empty.reduce(
      (last, w) => (w.resets_at && (!last.resets_at || w.resets_at > last.resets_at) ? w : last),
      empty[0] ?? tightest,
    );
    // A plan without AI (cap 0) never «comes back»: no renewal to wait for
    // (§8.3: `exhausted` with a date is only for a cap > 0; the view tells a
    // plan without AI by `ai_plan_enabled = false`).
    if (!(blocking.tokens_cap > 0)) return { state: 'exhausted', available: 0, resets_at: null, blocking_cap: 0 };
    return { state: 'exhausted', available: 0, resets_at: blocking.resets_at, blocking_cap: blocking.tokens_cap };
  }

  /** `⌈tokens_with_margin / available × 100⌉`; `null` unless the state is `ok`. */
  static percentOfAvailable(tokensWithMargin: number, balance: ImportAiBalance): number | null {
    if (balance.state !== 'ok' || !balance.available) return null;
    return Math.ceil((tokensWithMargin / balance.available) * 100);
  }

  /**
   * `classifier_estimate.percent_of_available` (§8.3, K only): share of the
   * live balance rounded UP to one decimal, so Analizando can still say
   * «menos del 1 %» (§14) for a small K; `null` unless the state is `ok`.
   */
  static classifierPercentOfAvailable(tokens: number, balance: ImportAiBalance): number | null {
    if (balance.state !== 'ok' || !balance.available) return null;
    return Math.ceil((tokens / balance.available) * 1000) / 10;
  }

  // ─── Run view ─────────────────────────────────────────────────────────────

  /**
   * `ai_consent` of the run view and, while the run waits in
   * `needs_input/ai_consent`, the actions of §8.4. A pending estimate (not an
   * acceptance) is shown only while the run waits for the acceptance.
   */
  async forView(
    run: Pick<StagingRunRecord, 'store_id' | 'status' | 'needs_input_reason' | 'ai_consent' | 'created_at'> & {
      /** `ai_quota`: the renewal the pause waits for (u4-05). */
      ai_resets_at?: Date | null;
    },
    sources: readonly (ProviderNoteSource & { id: number; pages_pending: number[] })[],
  ): Promise<{
    ai_consent: ImportAiConsentCardView | null;
    actions: ImportRunActionId[] | null;
    /** Live balance read for this view (reused for `classifier_estimate`); `null` when not read. */
    balance: ImportAiBalance | null;
  }> {
    const waiting = run.status === 'needs_input' && run.needs_input_reason === 'ai_consent';
    const registered = hasRegisteredAiConsent(run.ai_consent);
    const stored = run.ai_consent && typeof run.ai_consent === 'object' ? (run.ai_consent as Partial<ImportAiConsent>) : null;
    const estimate = stored?.estimate && Array.isArray(stored.estimate.by_source) ? stored.estimate : null;
    if (!waiting && !registered) return { ai_consent: null, actions: null, balance: null };

    const balance = await this.balance(run.store_id);
    // A paused reading shows the date it waits for (the one its scheduled
    // resume uses); once past, the live one.
    const pausedUntil =
      run.needs_input_reason === 'ai_quota' &&
      balance.blocking_cap !== 0 &&
      run.ai_resets_at &&
      run.ai_resets_at.getTime() > Date.now()
        ? run.ai_resets_at.toISOString()
        : null;
    const resetsAt = balance.state === 'ok' ? null : (pausedUntil ?? (balance.state === 'exhausted' ? balance.resets_at : null));
    let card: ImportAiConsentCardView | null = null;
    let fitsPages: number | null = null;
    if (stored && estimate) {
      const fits = balance.state === 'unknown' || (balance.available ?? 0) >= estimate.tokens_with_margin;
      // Over the per-run limits (7.4) «read all» is not possible: N is
      // suggested even when the balance covers everything.
      const overLimits = this.overLimits(sources);
      fitsPages =
        fits && !overLimits
          ? null
          : pagesThatFit(estimate, fits || balance.available === null ? Number.POSITIVE_INFINITY : balance.available);
      const pending = sources.filter((s) => s.pages_pending.length > 0);
      const note =
        registered && 'provider_note' in stored
          ? (stored.provider_note ?? null)
          : composeProviderNote(
              pending.map((s) => ({ source: s, pages: s.pages_pending })),
              { openRouter: await this.extractUsesOpenRouter() },
            );
      card = {
        ...(stored as ImportAiConsent),
        estimate,
        provider_note: note,
        deferred_note: waiting ? deferredKindsNote(pending.map((s) => ({ source: s, pages: s.pages_pending }))) : null,
        available_state: balance.state,
        available: balance.available,
        // Once accepted, the share is the one of what was accepted (§8.3).
        percent_of_available: AiConsentService.percentOfAvailable(
          registered && !waiting && typeof stored.accepted_estimate?.tokens_with_margin === 'number'
            ? stored.accepted_estimate.tokens_with_margin
            : estimate.tokens_with_margin,
          balance,
        ),
        ...(resetsAt ? { resets_at: resetsAt } : {}),
        read_range_pages: fitsPages,
      };
    }
    // Without a stored estimate (the estimator failed or timed out while
    // entering the card) there is no `ai_consent` to serve: `ImportAiConsent`
    // requires `estimate` (contract owned by the parent). The §8.4 actions
    // still go out and `ai-read` estimates what is accepted.
    return {
      ai_consent: card,
      actions: waiting ? this.consentActions(estimate, balance, fitsPages, sources, run.created_at) : null,
      balance,
    };
  }

  /** §8.4 «Reserva blanda»: what the card of `needs_input/ai_consent` offers. */
  private consentActions(
    estimate: ImportAiEstimate | null,
    balance: ImportAiBalance,
    fitsPages: number | null,
    sources: readonly (ProviderNoteSource & { pages_pending: number[] })[],
    createdAt: Date,
  ): ImportRunActionId[] {
    const fits = !estimate || balance.state === 'unknown' || (balance.available ?? 0) >= estimate.tokens_with_margin;
    const out: ImportRunActionId[] = [];
    if (fits) {
      // Over the per-run limits (7.4) `ai-read all` answers 422 `over_limit`:
      // the card only offers choosing pages.
      if (this.overLimits(sources)) out.push('read_range');
      else out.push('read_all');
    } else {
      if ((fitsPages ?? 0) >= 1) out.push('read_range');
      // u4-05: with the balance at 0, «Leer cuando vuelva tu saldo» only
      // while that renewal fits the draft's life (§8.4 punto 2).
      // It accepts everything pending, so over the per-run limits (7.4)
      // `ai-read` would answer 422 `over_limit`: a range must be chosen.
      if (!this.overLimits(sources) && AiConsentService.canReadAtReset(balance, createdAt)) out.push('read_at_reset');
      if ((balance.blocking_cap ?? 0) > 0) out.push('buy_topup');
    }
    out.push('skip_ai', 'manual_entry');
    return out;
  }

  /** Balance at 0 of a plan with AI whose renewal fits the draft (`read_at_reset`). */
  private static canReadAtReset(balance: ImportAiBalance, createdAt: Date): boolean {
    return (
      balance.state === 'exhausted' &&
      (balance.blocking_cap ?? 0) > 0 &&
      !!balance.resets_at &&
      importAiResetFitsDraft(createdAt, balance.resets_at)
    );
  }

  private overLimits(sources: readonly (ProviderNoteSource & { pages_pending: number[] })[]): boolean {
    let pdfPages = 0;
    let images = 0;
    for (const s of sources) {
      if (s.format_class === 'pdf') pdfPages += s.pages_pending.length;
      else if (s.format_class === 'image' && s.pages_pending.length) images += 1;
    }
    return pdfPages > IMPORT_LIMITS.maxAiPagesPerRun || images > IMPORT_LIMITS.maxAiImagesPerRun;
  }

  // ─── POST …/ai-read ───────────────────────────────────────────────────────

  async read(publicId: string, body: ImportAiReadRequest): Promise<ImportAiReadResult> {
    const run = await this.access.authored(publicId);
    const waitingConsent = run.status === 'needs_input' && run.needs_input_reason === 'ai_consent';
    const unavailable = run.status === 'needs_input' && run.needs_input_reason === 'ai_unavailable';
    // u4-05: «Continuar con lo leído» (`ai_quota`) and «Seguir sin IA»
    // (`subscription_state`) are this same `skip` (§14.9).
    const paused =
      run.status === 'needs_input' &&
      (run.needs_input_reason === 'ai_quota' || run.needs_input_reason === 'subscription_state');
    if (body.mode === 'skip' ? !(waitingConsent || unavailable || paused) : !waitingConsent) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        unavailable ? 'Tu plan no incluye saldo de IA: sigue sin IA o escríbelo a mano.' : undefined,
      );
    }
    if (body.revision !== run.revision) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT, undefined, { revision: run.revision });
    }
    const sources = (await this.prisma.import_sources.findMany({
      where: { run_id: run.id },
      orderBy: { id: 'asc' },
      select: { id: true, format_class: true, page_modes: true, pages_total: true, pages_pending: true, ai_batches: true },
    })) as ConsentSourceRow[];
    const pendingOf = new Map(
      sources.filter((s) => (s.pages_pending ?? []).length > 0).map((s) => [s.id, [...new Set(s.pages_pending)].sort((a, b) => a - b)]),
    );

    if (body.mode === 'skip') return this.skip(run, sources, pendingOf, body.revision);

    const selection = body.mode === 'all' ? new Map(pendingOf) : this.rangeSelection(body.ranges, sources, pendingOf);
    if (selection.size === 0) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, 'No hay páginas por leer con IA.');
    }
    this.assertLimits(selection, sources);

    const balance = await this.balance(run.store_id);
    if (balance.state === 'exhausted' && balance.blocking_cap === 0) {
      // The plan lost its AI while the card waited: same answer as `ai_unavailable`.
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'Tu plan no incluye saldo de IA: sigue sin IA o escríbelo a mano.',
      );
    }
    const atReset = body.at_reset === true && balance.state === 'exhausted';
    if (atReset && !AiConsentService.canReadAtReset(balance, run.created_at)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, IMPORT_AI_RESET_AFTER_DRAFT_MESSAGE);
    }
    if (balance.state === 'exhausted' && !atReset) {
      throw new VendixHttpException(ErrorCodes.IMPORT_AI_QUOTA_STILL_PAUSED, undefined, {
        resets_at: balance.resets_at,
      });
    }

    // §8.4 «reserva blanda»: with `ok` the acceptance goes through even when
    // the balance does not cover the whole selection (the card simply did not
    // offer it). Nothing is reserved here: the spend cap per batch and the
    // pause when the pool runs out are u4-02/u4-05's (`check` before each
    // batch), so an API client accepting more than fits only reads until the
    // pool pauses the run.
    const estimate = await this.estimateOf(run, sources, pendingOf);
    const accepted = estimateOfSelection(estimate, new Map([...selection].map(([id, pages]) => [id, new Set(pages)])));
    const byId = new Map(sources.map((s) => [s.id, s]));
    const providerNote = composeProviderNote(
      [...selection].map(([id, pages]) => ({ source: byId.get(id) as ConsentSourceRow, pages })),
      { openRouter: await this.extractUsesOpenRouter() },
    );
    const ctx = this.access.context();
    const consent: ImportAiConsent = {
      mode: body.mode,
      ...(body.mode === 'range'
        ? { ranges: [...selection].flatMap(([source_id, pages]) => toRanges(source_id, pages)) }
        : {}),
      accepted_by: ctx.user_id,
      accepted_at: new Date().toISOString(),
      estimate,
      accepted_estimate: { tokens_with_margin: accepted.tokens_with_margin },
      provider_note: providerNote,
    };

    const snapshot: SourceSnapshot[] = sources.map((s) => ({ id: s.id, pages_pending: s.pages_pending, ai_batches: s.ai_batches }));
    if (atReset) {
      return this.readAtReset(run, body.revision, consent, new Date(balance.resets_at as string), {
        sources,
        pendingOf,
        selection,
        snapshot,
      });
    }
    const pauseSeq = (run as StagingRunRecord & { ai_pause_seq?: number | null }).ai_pause_seq ?? 0;
    const bumped = await this.access.edit(run, body.revision, async (next) => {
      // The run moves FIRST: if the process dies before the sources are
      // written, the acceptance (with its ranges) is already the only thing
      // the AI lane reads (it filters `pages_pending` by `ai_consent.ranges`),
      // so no page outside it is read; a run left `analyzing` without a job
      // goes back to the card (`AiPauseService.sweepOrphans`, by the mark
      // written here). The opposite order could leave
      // the card waiting with pages already moved to `excluded`.
      const moved = await this.prisma.import_runs.updateMany({
        where: { id: run.id, revision: next.revision, status: 'needs_input', needs_input_reason: 'ai_consent' },
        data: {
          status: 'analyzing',
          needs_input_reason: null,
          ai_consent: consent as unknown as Prisma.InputJsonValue,
          // Replaces a resume scheduled in an earlier pause, which belongs
          // to no one now.
          ai_resume_job_id: importAiAcceptedMark(next.revision, pauseSeq, consent.accepted_at),
        },
      });
      if ((moved?.count ?? 0) === 0) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
      try {
        await this.excludeNotAccepted(run, sources, pendingOf, selection, next.revision, consent, snapshot);
      } catch (error) {
        // Back to the card as it was (run and sources).
        await this.rollback(run, next.revision, run.ai_consent ?? null, snapshot);
        throw error;
      }
      return next;
    });

    try {
      const queued = await this.dispatcher.enqueue(run.id);
      if (!queued.enqueued && queued.reason !== 'not_analyzing') {
        throw new Error(`IMPORT_AI_LANE_NOT_ENQUEUED:${queued.reason}`);
      }
      if (!queued.enqueued) {
        // Another actor already moved the run out of `analyzing` (race): the
        // acceptance stands, nothing was queued here.
        this.logger.warn(`[AiConsent] run=${run.public_id} accepted but not queued: ${queued.reason}`);
      }
    } catch (error) {
      this.logger.error(
        `[AiConsent] run=${run.public_id} AI lane not enqueued: ${(error as Error)?.message ?? error}`,
      );
      await this.rollback(run, bumped.revision, run.ai_consent ?? null, snapshot);
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ENQUEUE_FAILED);
    }
    // «Reanudar a las <hora>» of an earlier pause, left behind by a new
    // analysis: this acceptance replaces it (its barrier stops it anyway).
    if (pauseSeq > 0) await this.dispatcher.removeResume(run.public_id, pauseSeq).catch(() => false);
    return { revision: bumped.revision, status: 'analyzing', needs_input_reason: null };
  }

  /**
   * `read_at_reset` (u4-05, §8.4 punto 2): the acceptance is recorded and the
   * run waits in `needs_input/ai_quota` (new `ai_pause_seq`, `ai_resets_at`,
   * automatic extension) with ONE deferred job at the renewal. Nothing is
   * read nor charged now; a job that cannot be queued puts the card back.
   */
  private async readAtReset(
    run: StagingRunRecord,
    revision: number,
    consent: ImportAiConsent,
    resetsAt: Date,
    work: {
      sources: ConsentSourceRow[];
      pendingOf: Map<number, number[]>;
      selection: Map<number, number[]>;
      snapshot: SourceSnapshot[];
    },
  ): Promise<ImportAiReadResult> {
    const pauses = this.pauses;
    if (!pauses) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    const paused = run as StagingRunRecord & { ai_pause_seq?: number | null };
    const entered = await this.access.edit(run, revision, async (next) => {
      const seq = await pauses.enterFromConsent(
        {
          id: run.id,
          public_id: run.public_id,
          store_id: run.store_id,
          created_at: run.created_at,
          // The life the edit just set: the extension never shortens it.
          expires_at: next.expires_at,
          ai_pause_seq: paused.ai_pause_seq ?? 0,
        },
        next.revision,
        consent,
        resetsAt,
      );
      if (seq === null) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
      try {
        await this.excludeNotAccepted(run, work.sources, work.pendingOf, work.selection, next.revision, consent, work.snapshot);
      } catch (error) {
        await this.rollbackAtReset(run, next.revision, seq, work.snapshot);
        throw error;
      }
      return { revision: next.revision, seq };
    });
    try {
      await pauses.scheduleAfterConsent(run, entered.seq, resetsAt);
    } catch (error) {
      this.logger.error(
        `[AiConsent] run=${run.public_id} read_at_reset not scheduled: ${(error as Error)?.message ?? error}`,
      );
      await this.rollbackAtReset(run, entered.revision, entered.seq, work.snapshot);
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ENQUEUE_FAILED);
    }
    return { revision: entered.revision, status: 'needs_input', needs_input_reason: 'ai_quota' };
  }

  /** `read_at_reset` that could not be scheduled: back to the card as it was. */
  private async rollbackAtReset(
    run: StagingRunRecord,
    revision: number,
    pauseSeq: number,
    snapshot: SourceSnapshot[],
  ): Promise<void> {
    try {
      const previous = run.ai_consent;
      const moved = await this.prisma.import_runs.updateMany({
        where: {
          id: run.id,
          revision,
          status: 'needs_input',
          needs_input_reason: 'ai_quota',
          ai_pause_seq: pauseSeq,
        },
        data: {
          needs_input_reason: 'ai_consent',
          ai_resets_at: null,
          ai_resume_job_id: null,
          ai_consent: previous == null ? Prisma.DbNull : (previous as Prisma.InputJsonValue),
        },
      });
      if ((moved?.count ?? 0) === 0) return;
      await this.restoreSources(run, snapshot);
    } catch (error) {
      this.logger.error(`[AiConsent] run=${run.public_id} read_at_reset rollback failed: ${(error as Error)?.message ?? error}`);
    }
  }

  /**
   * `skip`: pending AI pages → `excluded`; the E2 tables are not touched. From
   * `ai_quota` («Continuar con lo leído») the pages already read stay and the
   * deferred resume of that pause is removed (its barrier would stop it anyway).
   */
  private async skip(
    run: StagingRunRecord,
    sources: ConsentSourceRow[],
    pendingOf: Map<number, number[]>,
    revision: number,
  ): Promise<ImportAiReadResult> {
    const ctx = this.access.context();
    const settled = await this.access.edit(run, revision, async (bumped) => {
      await this.excludeNotAccepted(run, sources, pendingOf, new Map(), bumped.revision, {
        accepted_by: ctx.user_id,
        accepted_at: new Date().toISOString(),
      });
      // Also the check a dead process did not get to (`AiPauseService`): the
      // totals are of the rows that stay, or the run does not settle.
      await this.staging?.recheckRead(bumped);
      // The page that went may be the one that asked for the module of the others.
      await this.staging?.askUndecided(bumped);
      await closeSolvedNotice(this.prisma, this.decisions, bumped);
      return this.decisions.settle(bumped, { leaveAiWait: true });
    });
    const pauseSeq = (run as StagingRunRecord & { ai_pause_seq?: number | null }).ai_pause_seq;
    if (run.needs_input_reason === 'ai_quota' && typeof pauseSeq === 'number') {
      await this.dispatcher.removeResume(run.public_id, pauseSeq).catch(() => false);
    }
    return {
      revision: settled.revision,
      status: settled.status as ImportAiReadResult['status'],
      needs_input_reason: settled.needs_input_reason,
    };
  }

  /**
   * Pages pending AI that were not accepted become an `excluded` batch
   * (`skipped`). A photo or a text read only in part loads nothing: the rows
   * of its saved parts leave the preview in the same transaction. `snapshot`
   * learns it, so putting the card back never offers to read only the rest.
   */
  private async excludeNotAccepted(
    run: Pick<StagingRunRecord, 'id' | 'public_id' | 'store_id'>,
    sources: ConsentSourceRow[],
    pendingOf: Map<number, number[]>,
    selection: Map<number, number[]>,
    revision: number,
    who: { accepted_by: number; accepted_at: string },
    snapshot: SourceSnapshot[] = [],
  ): Promise<void> {
    for (const source of sources) {
      const pending = pendingOf.get(source.id);
      if (!pending) continue;
      const kept = new Set(selection.get(source.id) ?? []);
      const dropped = pending.filter((n) => !kept.has(n));
      if (dropped.length === 0) continue;
      const excluded: ImportAiBatch = {
        pages: dropped,
        mode: batchModeOf(source),
        estimate: 0,
        tokens_in: 0,
        tokens_out: 0,
        calls: 0,
        dedup_id: `import:${run.public_id}:${source.id}:skip:r${revision}`,
        status: 'excluded',
        reason: 'skipped',
        accepted_by: who.accepted_by,
        accepted_at: who.accepted_at,
      };
      const mine = { run_id: run.id, store_id: run.store_id };
      const half = await importScopedTx(this.prisma, { store_id: run.store_id }, async (tx) => {
        const read = await dropUnfinishedPages(tx, mine, source, dropped);
        const left = Array.isArray(source.ai_batches) ? (source.ai_batches as ImportAiBatch[]) : [];
        await tx.import_sources.updateMany({
          where: { ...mine, id: source.id },
          data: {
            pages_pending: pending.filter((n) => kept.has(n)),
            ai_batches: [...left, excluded] as unknown as Prisma.InputJsonValue,
          },
        });
        return read;
      });
      const before = snapshot.find((s) => s.id === source.id);
      if (before && half.length) before.half_read = half;
    }
  }

  /**
   * The lane could not be queued: the run goes back to the card as it was.
   * The `revision` keeps the bump of the failed acceptance (the CAS already
   * spent it), so after `IMPORT_RUN_ENQUEUE_FAILED` the client reloads the
   * run and retries with the new `revision`.
   */
  private async rollback(
    run: StagingRunRecord,
    revision: number,
    previousConsent: unknown,
    snapshot: SourceSnapshot[],
  ): Promise<void> {
    try {
      const moved = await this.prisma.import_runs.updateMany({
        where: { id: run.id, revision, status: 'analyzing' },
        data: {
          status: 'needs_input',
          needs_input_reason: 'ai_consent',
          ai_resume_job_id: null,
          ai_consent:
            previousConsent == null ? Prisma.DbNull : (previousConsent as Prisma.InputJsonValue),
        },
      });
      if ((moved?.count ?? 0) === 0) return;
      await this.restoreSources(run, snapshot);
    } catch (error) {
      // The run stays `analyzing` without a job: the sweep finds its mark.
      this.logger.error(`[AiConsent] run=${run.public_id} rollback failed: ${(error as Error)?.message ?? error}`);
    }
  }

  /**
   * `pages_pending` and `ai_batches` of the sources as they were before the
   * acceptance. A page left out half read comes back as one to solve, not to
   * go on reading: what was read of it is kept, but not in the preview.
   */
  private async restoreSources(
    run: Pick<StagingRunRecord, 'id' | 'public_id'>,
    snapshot: SourceSnapshot[],
  ): Promise<void> {
    try {
      for (const s of snapshot) {
        const half = s.half_read ?? [];
        const now = half.length
          ? await this.prisma.import_sources.findFirst({ where: { id: s.id, run_id: run.id }, select: { pages_failed_ai: true } })
          : null;
        await this.prisma.import_sources.updateMany({
          where: { id: s.id, run_id: run.id },
          data: {
            pages_pending: s.pages_pending.filter((page) => !half.includes(page)),
            ...(half.length ? { pages_failed_ai: withUnsolvedPages(now?.pages_failed_ai, half) as unknown as Prisma.InputJsonValue } : {}),
            ai_batches: s.ai_batches == null ? Prisma.DbNull : (s.ai_batches as Prisma.InputJsonValue),
          },
        });
      }
    } catch (error) {
      this.logger.error(`[AiConsent] run=${run.public_id} sources not restored: ${(error as Error)?.message ?? error}`);
    }
  }

  /**
   * `ranges` → pages per source, with the closed reasons of
   * `IMPORT_AI_RANGE_INVALID` (§7.2): another run's or a missing source →
   * `unknown_source`; outside `1..pages_total` → `out_of_bounds`; a page with
   * native text (or without pending AI work) → `not_ai_page`.
   */
  private rangeSelection(
    ranges: ImportAiRange[] | undefined,
    sources: ConsentSourceRow[],
    pendingOf: Map<number, number[]>,
  ): Map<number, number[]> {
    if (!Array.isArray(ranges) || ranges.length === 0) {
      throw invalidRanges([]);
    }
    const byId = new Map(sources.map((s) => [s.id, s]));
    const errors: { source_id: number; reason: ImportAiRangeInvalidReason }[] = [];
    const out = new Map<number, Set<number>>();
    for (const range of ranges) {
      const source = byId.get(range.source_id);
      if (!source) {
        errors.push({ source_id: range.source_id, reason: 'unknown_source' });
        continue;
      }
      const total = source.pages_total ?? (source.format_class === 'image' || source.format_class === 'text' ? 1 : 0);
      if (!Number.isInteger(range.from) || !Number.isInteger(range.to) || range.from < 1 || range.to < range.from || range.to > total) {
        errors.push({ source_id: range.source_id, reason: 'out_of_bounds' });
        continue;
      }
      const pending = new Set(pendingOf.get(source.id) ?? []);
      const pages: number[] = [];
      for (let n = range.from; n <= range.to; n += 1) pages.push(n);
      if (pages.some((n) => !pending.has(n))) {
        errors.push({ source_id: range.source_id, reason: 'not_ai_page' });
        continue;
      }
      const set = out.get(source.id) ?? new Set<number>();
      pages.forEach((n) => set.add(n));
      out.set(source.id, set);
    }
    if (errors.length) throw invalidRanges(errors);
    return new Map([...out].map(([id, set]) => [id, [...set].sort((a, b) => a - b)]));
  }

  /** `maxAiPagesPerRun` (PDF) and `maxAiImagesPerRun` (photos), 7.4. */
  private assertLimits(selection: Map<number, number[]>, sources: ConsentSourceRow[]): void {
    const byId = new Map(sources.map((s) => [s.id, s]));
    const errors: { source_id: number; reason: ImportAiRangeInvalidReason }[] = [];
    let pdfPages = 0;
    let images = 0;
    for (const [id, pages] of selection) {
      const source = byId.get(id);
      if (source?.format_class === 'image') {
        images += 1;
        if (images > IMPORT_LIMITS.maxAiImagesPerRun) errors.push({ source_id: id, reason: 'over_limit' });
      } else if (source?.format_class === 'pdf') {
        pdfPages += pages.length;
        if (pdfPages > IMPORT_LIMITS.maxAiPagesPerRun) errors.push({ source_id: id, reason: 'over_limit' });
      }
    }
    if (errors.length) throw invalidRanges(errors);
  }

  /**
   * The stored estimate (§8.3, computed once on entering `ai_consent`). If the
   * fast lane had none («sin estimado»), it is computed now, once, so the
   * acceptance always carries the base of its spend cap. If it still cannot
   * be computed the acceptance is refused (409): accepting with a cap of 0
   * would cut the reading at its first batch; «Seguir sin IA» stays open.
   */
  private async estimateOf(
    run: StagingRunRecord,
    sources: ConsentSourceRow[],
    pendingOf: Map<number, number[]>,
  ): Promise<ImportAiEstimate> {
    const stored = run.ai_consent && typeof run.ai_consent === 'object' ? (run.ai_consent as Partial<ImportAiConsent>) : null;
    if (stored?.estimate && Array.isArray(stored.estimate.by_source)) return stored.estimate;
    const work: ImportAiWork[] = sources
      .filter((s) => pendingOf.has(s.id))
      .map((s) => ({
        source_id: s.id,
        kind: s.format_class === 'image' ? 'photo' : s.format_class === 'text' ? 'free_text' : 'pdf_image_pages',
        pages: pendingOf.get(s.id) as number[],
      }));
    const fresh = await this.estimator
      .estimate({ run_id: run.id, public_id: run.public_id, store_id: run.store_id, work })
      .catch((error: unknown) => {
        this.logger.warn(`[AiConsent] run=${run.public_id} estimate failed: ${(error as Error)?.message ?? error}`);
        return null;
      });
    if (!fresh) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'No pudimos calcular cuánto saldo de IA usaría esta lectura; intenta de nuevo en un momento.',
      );
    }
    return fresh;
  }

  /** `import_document_extract` points to OpenRouter (primary config). Cached 60 s. */
  async extractUsesOpenRouter(): Promise<boolean> {
    const now = Date.now();
    if (this.openRouterCache && this.openRouterCache.until > now) return this.openRouterCache.value;
    let value = false;
    try {
      const app = (await this.globalPrisma.ai_engine_applications.findFirst({
        where: { key: IMPORT_DOCUMENT_EXTRACT_APP_KEY },
        select: { config: { select: { provider: true, base_url: true } } },
      })) as { config: { provider: string; base_url: string | null } | null } | null;
      value = !!app?.config && isOpenRouterProviderConfig(app.config);
    } catch (error) {
      this.logger.warn(`[AiConsent] AI app config unreadable: ${(error as Error)?.message ?? error}`);
    }
    this.openRouterCache = { value, until: now + OPENROUTER_CACHE_MS };
    return value;
  }
}

/** Contiguous runs of sorted pages as `{ source_id, from, to }`. */
function toRanges(sourceId: number, pages: number[]): ImportAiRange[] {
  const out: ImportAiRange[] = [];
  for (const n of pages) {
    const last = out[out.length - 1];
    if (last && n === last.to + 1) last.to = n;
    else out.push({ source_id: sourceId, from: n, to: n });
  }
  return out;
}
