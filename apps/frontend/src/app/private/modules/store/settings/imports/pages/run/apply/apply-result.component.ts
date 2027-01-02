import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import type { Observable } from 'rxjs';

import { StoreSettingsFacade } from '../../../../../../../../core/store/store-settings/store-settings.facade';
import { parseApiErrorAsync } from '../../../../../../../../core/utils/parse-api-error';
import { AlertBannerComponent } from '../../../../../../../../shared/components/alert-banner/alert-banner.component';
import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../../shared/components/icon/icon.component';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import {
  IMPORT_ROW_OUTCOMES,
  type ImportRowOutcome,
  type ImportRunStatus,
  type ImportTableTallyView,
  type ImportTargetKey,
} from '../../../../../../../../shared/constants/imports-contract';
import { IMPORT_ENABLED_SCOPE } from '../../../../../../../../shared/constants/import-decisions';
import { CurrencyFormatService } from '../../../../../../../../shared/pipes/currency';
import { formatStoreDate } from '../../../../../../../../shared/utils/date.util';
import { downloadBlob } from '../../../../../../../../shared/utils/download-blob.util';
import { ImportResultLinksComponent } from '../../../components/import-result-links/import-result-links.component';
import { ImportOriginalFileComponent } from '../../../components/import-original-file/import-original-file.component';
import { importOriginalNotices } from '../../../components/import-original-file/import-original-notices';
import { ImportVexComponent, type ImportVexPose } from '../../../components/import-vex/import-vex.component';
import { IMPORT_APPLY_COPY, IMPORT_ORIGINAL_COPY } from '../../../constants/copy/apply';
import { IMPORT_COMMON_COPY, IMPORT_TARGET_LABELS, importThousands } from '../../../constants/copy/common';
import { importShortDate } from '../../../constants/copy/history';
import { IMPORT_REVERT_COPY } from '../../../constants/copy/revert';
import { IMPORT_REVIEW_COPY } from '../../../constants/copy/review';
import { IMPORTS_BASE_ROUTE, IMPORTS_HISTORY_ROUTE, parseImportReturn } from '../../../constants/import-return';
import { ImportApplyApi } from '../../../services/apply.api';
import type { ImportReviewTable } from '../../../services/review.api';
import { isForeignImport } from '../../../state/import-run-screen';
import { ImportRunStore } from '../../../state/import-run.store';
import { IMPORT_RECONCILIATION_COPY } from '../reconciliation/reconciliation.copy';
import { importTableStaysOut } from '../review/review-model';
import { ApplyRevertComponent, type ImportRevertFigures } from './apply-revert.component';
import { ApplyOutcomeRowsComponent } from './apply-outcome-rows.component';
import { ApplyStockNoticesComponent } from './apply-stock-notices.component';
import { ApplyStockRowsComponent } from './apply-stock-rows.component';

type ResultKind = 'done' | 'saved' | 'partial' | 'closed' | 'reverted' | 'partially_reverted';

/** Vex and the tint behind, by how it ended. */
interface ResultMood {
  pose: ImportVexPose;
  background: string;
}

/** Lists the records went to: «Ver mis productos». */
const MODULE_ROUTES: Partial<Record<ImportTargetKey, { route: string; label: string }>> = {
  products: { route: '/admin/products', label: IMPORT_APPLY_COPY.seeModule.products },
  customers: { route: '/admin/customers/all', label: IMPORT_APPLY_COPY.seeModule.customers },
  suppliers: { route: '/admin/inventory/suppliers', label: IMPORT_APPLY_COPY.seeModule.suppliers },
};

/** Entries still being made: the accounting engine answers after the load ends. */
export const IMPORT_ENTRIES_RECHECK_MS = 5_000;
/** Five minutes; later the count is the one of the next visit. */
const ENTRIES_RECHECKS = 60;

/** A part that did not start to load. */
const NOT_LOADED_STATUSES: readonly ImportRunStatus[] = ['uploaded', 'analyzing', 'needs_input', 'ready'];

const outcomeSum = (outcomes: Readonly<Record<ImportRowOutcome, number>>): number =>
  IMPORT_ROW_OUTCOMES.reduce((sum, outcome) => sum + (outcomes[outcome] ?? 0), 0);

/**
 * «Listo» (ODD §14.4, §14.9 «Entrega básica», §18.1): what happened to every
 * row of the file, as the server counted it. The figures are never fixed up
 * here: when they do not add up, the screen says so.
 */
@Component({
  selector: 'app-import-apply-result',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ApplyOutcomeRowsComponent,
    ApplyRevertComponent,
    ApplyStockNoticesComponent,
    ApplyStockRowsComponent,
    ButtonComponent,
    IconComponent,
    ImportOriginalFileComponent,
    ImportResultLinksComponent,
    ImportVexComponent,
    RouterLink,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (view(); as run) {
      <div class="flex flex-col gap-3 md:gap-4">
        <!-- How it ended, in figures, and what comes next -->
        <section class="overflow-hidden rounded-2xl border border-border bg-surface md:flex">
          <div
            class="flex shrink-0 items-center justify-center px-6 pt-6 md:w-1/3 md:py-8"
            [class]="mood().background"
            data-testid="mood"
          >
            <app-import-vex [pose]="mood().pose" class="h-36 md:h-56" />
          </div>
          <div class="flex min-w-0 flex-1 flex-col gap-4 p-4 md:justify-center md:p-8">
            <div class="flex min-w-0 flex-col gap-1">
              <h1 tabindex="-1" class="text-xl font-bold tracking-tight text-text-primary focus:outline-none md:text-2xl">
                {{ title() }}
                @if (part(); as split) {
                  <span class="text-sm font-normal text-text-secondary" data-testid="part"> · {{ split.label }}</span>
                }
              </h1>
              @for (line of subtitles(); track line) {
                <p class="text-sm text-text-secondary" data-testid="subtitle">{{ line }}</p>
              }
              @if (part()?.sibling; as sibling) {
                <a
                  class="text-sm font-medium text-text-primary underline"
                  [routerLink]="[baseRoute, sibling.public_id]"
                  [queryParams]="returnParams()"
                  data-testid="sibling"
                  >{{ reviewCopy.siblingPart(sibling.part, sibling.number) }}</a
                >
              }
              @if (run.retry_of; as parent) {
                <a
                  class="text-sm font-medium text-text-primary underline"
                  [routerLink]="[baseRoute, parent.public_id]"
                  data-testid="retry-of"
                  >{{ copy.retryOf(parent.number) }}</a
                >
              }
              @for (child of run.retries ?? []; track child.public_id) {
                <a
                  class="text-sm font-medium text-text-primary underline"
                  [routerLink]="[baseRoute, child.public_id]"
                  data-testid="retry"
                  >{{ child.text }}</a
                >
              }
            </div>

            @if (stats().length > 0) {
              <ul class="flex flex-wrap gap-2 md:gap-3" [attr.aria-label]="copy.countTitle">
                @for (stat of stats(); track stat.title) {
                  <li class="min-w-24 flex-1 rounded-2xl p-3 md:p-4" [class]="stat.background" data-testid="stat">
                    <span class="flex items-center gap-1.5 text-xs font-semibold text-text-primary">
                      <app-icon [name]="stat.icon" [size]="14" [class]="stat.color" aria-hidden="true" />
                      {{ stat.title }}
                    </span>
                    <span class="block text-2xl font-bold tabular-nums text-text-primary md:text-3xl">{{
                      stat.value
                    }}</span>
                    <span class="block text-xs text-text-secondary">{{ stat.hint }}</span>
                  </li>
                }
              </ul>
            }

            @if (toFix(); as fix) {
              <div
                class="flex flex-col gap-3 rounded-2xl border border-error/25 bg-error/5 p-3 sm:flex-row sm:items-center md:p-4"
                data-testid="to-fix"
              >
                <div class="flex min-w-0 flex-1 items-start gap-2 text-sm">
                  <app-icon name="alert-circle" [size]="16" class="mt-0.5 shrink-0 text-error" aria-hidden="true" />
                  <div class="flex min-w-0 flex-col gap-0.5">
                    <p class="break-words font-semibold text-text-primary">{{ fix.title }}</p>
                    @if (fix.reason) {
                      <p class="break-words text-text-primary">{{ fix.reason }}</p>
                    }
                    @if (fix.more) {
                      <p class="text-xs text-text-secondary">{{ fix.more }}</p>
                    }
                    @if (canRetry()) {
                      <p class="text-xs text-text-secondary">{{ copy.toFixHint }}</p>
                    }
                  </div>
                </div>
                @if (canRetry()) {
                  <app-button
                    variant="outline"
                    size="sm"
                    [fullWidth]="true"
                    class="shrink-0 sm:w-auto"
                    [loading]="busy() === 'retry'"
                    (clicked)="retryErrors()"
                  >
                    <app-icon slot="icon" name="pencil" [size]="14" />
                    {{ copy.retryErrors }}
                  </app-button>
                }
              </div>
            }

            <div class="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
              @if (canContinue()) {
                <app-button
                  variant="primary"
                  data-testid="continue"
                  [fullWidth]="true"
                  class="sm:w-auto"
                  [loading]="busy() === 'continue'"
                  (clicked)="continue()"
                  >{{ copy.continue }}</app-button
                >
              } @else if (nextPart(); as next) {
                <app-button
                  variant="primary"
                  data-testid="next-part"
                  [fullWidth]="true"
                  class="sm:w-auto"
                  (clicked)="openPart(next.public_id)"
                  >{{ copy.nextPart(next.part) }}</app-button
                >
              } @else if (moduleLink(); as link) {
                <app-button
                  variant="primary"
                  data-testid="see-module"
                  [fullWidth]="true"
                  class="sm:w-auto"
                  (clicked)="open(link.route)"
                  >{{ link.label }}</app-button
                >
              }
              @if (canContinue() || nextPart() || moduleLink()) {
                <app-button variant="outline" data-testid="leave" [fullWidth]="true" class="sm:w-auto" (clicked)="leave()">{{
                  backLabel()
                }}</app-button>
              } @else {
                <app-button variant="primary" data-testid="leave" [fullWidth]="true" class="sm:w-auto" (clicked)="leave()">{{
                  backLabel()
                }}</app-button>
              }
              @if (!foreign()) {
                <app-button variant="outline" [fullWidth]="true" class="sm:w-auto" (clicked)="newImport()">{{
                  copy.newImport
                }}</app-button>
              }
            </div>

            <app-import-result-links [run]="run" />

            @if (canCompare()) {
              <a
                class="inline-flex min-h-11 w-fit items-center gap-1.5 text-sm font-medium text-text-primary underline md:min-h-8"
                [routerLink]="[baseRoute, run.public_id, 'reconciliation']"
                data-testid="compare"
              >
                <app-icon name="layers" [size]="14" aria-hidden="true" />
                {{ compareText }}
              </a>
            }

            @if (canDownloadErrors() || canDownloadImported()) {
              <div class="flex flex-wrap gap-x-2 gap-y-1">
                @if (canDownloadErrors()) {
                  <app-button variant="ghost" size="sm" [loading]="busy() === 'errors'" (clicked)="downloadErrors()">
                    <app-icon slot="icon" name="download" [size]="14" />
                    {{ copy.downloadErrors }}
                  </app-button>
                }
                @if (canDownloadImported()) {
                  <app-button
                    variant="ghost"
                    size="sm"
                    [loading]="busy() === 'imported'"
                    (clicked)="downloadImported()"
                  >
                    <app-icon slot="icon" name="download" [size]="14" />
                    {{ copy.downloadImported }}
                  </app-button>
                }
              </div>
            }
          </div>
        </section>

        @if (mismatch(); as text) {
          <div role="alert" data-testid="mismatch">
            <app-alert-banner tone="token" variant="danger" icon="alert-circle">{{ text }}</app-alert-banner>
          </div>
        }
        @for (notice of notices(); track notice.code) {
          <app-alert-banner tone="token" variant="warning" icon="alert-triangle" data-testid="notice">{{
            notice.message
          }}</app-alert-banner>
        }

        <app-import-stock-notices />

        @if (undone()) {
          <app-import-apply-revert />
        }

        <!-- What needs attention first; the detail of the count and the file, after it -->
        @if (run.tally; as tally) {
          <app-import-outcome-rows [publicId]="run.public_id" [outcomes]="tally.total.outcomes" />
        }

        @if (withoutStock(); as stock) {
          <section
            class="flex items-start gap-2 rounded-2xl border border-border bg-surface p-4 text-sm"
            data-testid="without-stock"
          >
            <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
            <div class="flex min-w-0 flex-col gap-1">
              <p class="font-medium text-text-primary">{{ stock.title }}</p>
              <p class="text-text-primary">{{ stock.text }}</p>
              @if (stock.reasons.length > 0) {
                <ul class="text-text-secondary">
                  @for (reason of stock.reasons; track reason) {
                    <li>{{ reason }}</li>
                  }
                </ul>
              }
              <app-import-stock-rows [publicId]="run.public_id" />
            </div>
          </section>
        }
        @if (updatedWithoutStock(); as stock) {
          <section
            class="flex items-start gap-2 rounded-2xl border border-border bg-surface p-4 text-sm"
            data-testid="updated-without-stock"
          >
            <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
            <div class="flex min-w-0 flex-col gap-1">
              <p class="font-medium text-text-primary">{{ stock.title }}</p>
              <p class="text-text-primary">{{ stock.text }}</p>
              @if (stock.reasons.length > 0) {
                <ul class="text-text-secondary">
                  @for (reason of stock.reasons; track reason) {
                    <li>{{ reason }}</li>
                  }
                </ul>
              }
            </div>
          </section>
        }
        @if (loadedWithNotice(); as count) {
          <section
            class="flex items-start gap-2 rounded-2xl border border-border bg-surface p-4 text-sm"
            data-testid="loaded-with-notice"
          >
            <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
            <div class="flex min-w-0 flex-col gap-1">
              <p class="font-medium text-text-primary">{{ copy.loadedWithNotice(count) }}</p>
              <p class="text-text-primary">{{ copy.loadedWithNoticeText }}</p>
              @if (canDownloadErrors()) {
                <p class="text-text-secondary">{{ copy.loadedWithNoticeFile }}</p>
              }
            </div>
          </section>
        }
        @if (stockOfExisting() > 0) {
          <p class="flex items-start gap-2 text-sm text-text-primary" data-testid="stock-of-existing">
            <app-icon name="info" [size]="16" class="mt-0.5 shrink-0 text-text-secondary" aria-hidden="true" />
            <span class="min-w-0">{{ copy.stockOfExisting(stockOfExisting()) }}</span>
          </p>
        }

        @if (entries(); as entry) {
          <section class="flex flex-col gap-2 rounded-2xl border border-border bg-surface p-4 text-sm" data-testid="entries">
            @for (line of entry.lines; track line.text) {
              <p class="flex items-start gap-2 text-text-primary">
                <app-icon [name]="line.icon" [size]="16" [class]="'mt-0.5 shrink-0 ' + line.css" aria-hidden="true" />
                <span class="min-w-0">{{ line.text }}</span>
              </p>
            }
            @if (entry.products.length > 0) {
              <ul class="flex flex-col gap-1 pl-6 text-text-secondary">
                @for (product of entry.products; track $index) {
                  <li class="break-words">{{ product }}</li>
                }
                @if (entry.more > 0) {
                  <li>{{ copy.entriesMissingMore(entry.more) }}</li>
                }
              </ul>
            }
          </section>
        }

        @if (reconciliation(); as line) {
          <p
            class="flex items-start gap-2 rounded-2xl border border-border bg-surface p-4 text-sm text-text-primary"
            data-testid="inventory-reconciliation"
          >
            <app-icon [name]="line.icon" [size]="16" [class]="'mt-0.5 shrink-0 ' + line.css" aria-hidden="true" />
            <span class="min-w-0">
              {{ line.text }}
              @if (line.hint) {
                <span class="mt-1 block text-text-secondary">{{ line.hint }}</span>
              }
            </span>
          </p>
        }

        <section class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-4" data-testid="count">
          <h2 class="text-sm font-bold text-text-primary">{{ copy.countTitle }}</h2>
          @if (run.tally; as tally) {
            <ul class="flex flex-col gap-2 text-sm">
              @for (table of tables(); track table.id) {
                <li class="flex flex-col gap-0.5" [attr.data-table]="table.id">
                  <span class="font-medium text-text-primary">{{ table.name }}</span>
                  <span class="text-text-secondary">{{ table.text }}</span>
                </li>
              }
              @if (tables().length > 1) {
                <li class="flex flex-col gap-0.5 border-t border-border pt-2" data-table="total">
                  <span class="font-medium text-text-primary">{{ copy.countTotal }}</span>
                  <span class="text-text-secondary">{{ countText(tally.total.received, tally.total.outcomes) }}</span>
                </li>
              }
            </ul>
            @if (tally.uncounted_tables > 0) {
              <p class="text-xs text-text-secondary">{{ copy.uncounted(tally.uncounted_tables) }}</p>
            }
          } @else {
            <p class="text-sm text-text-secondary">{{ copy.noCount }}</p>
          }
        </section>

        @if (references(); as text) {
          <p class="flex items-start gap-2 text-sm text-text-primary" data-testid="references">
            <app-icon name="layers" [size]="16" class="mt-0.5 shrink-0 text-text-secondary" aria-hidden="true" />
            <span class="min-w-0">{{ text }}</span>
          </p>
        }

        @if (showOriginal()) {
          <section class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-4">
            <h2 class="text-sm font-bold text-text-primary">{{ originalTitle }}</h2>
            <app-import-original-file [publicId]="run.public_id" [sources]="run.sources" />
          </section>
        }

        @if (summaryOnly()) {
          <p class="flex items-start gap-1.5 text-xs text-text-secondary" data-testid="summary-only">
            <app-icon name="lock" [size]="14" class="mt-px shrink-0" aria-hidden="true" />
            <span class="min-w-0">{{ copy.summaryOnly }}</span>
          </p>
        }

        @if (!undone()) {
          <app-import-apply-revert />
        }

        @if (continueUndoText(); as text) {
          <p class="flex items-start gap-1.5 text-xs text-text-secondary" data-testid="continue-undo">
            <app-icon name="rotate-ccw" [size]="14" class="mt-px shrink-0" aria-hidden="true" />
            <span class="min-w-0">{{ text }}</span>
          </p>
        }
      </div>
    }
  `,
})
export class ApplyResultComponent {
  private readonly store = inject(ImportRunStore);
  private readonly api = inject(ImportApplyApi);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly currency = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);

  readonly copy = IMPORT_APPLY_COPY;
  readonly reviewCopy = IMPORT_REVIEW_COPY;
  readonly originalTitle = IMPORT_ORIGINAL_COPY.title;
  readonly baseRoute = IMPORTS_BASE_ROUTE;
  readonly compareText = IMPORT_RECONCILIATION_COPY.open;
  readonly view = this.store.view;
  readonly busy = signal<'errors' | 'imported' | 'retry' | 'continue' | null>(null);

  private readonly revert = viewChild(ApplyRevertComponent);

  readonly foreign = computed(() => {
    const view = this.view();
    return !!view && isForeignImport(view);
  });
  readonly notices = computed(() => importOriginalNotices(this.view()));

  /** The report against the previous system (u6-13): undone whole, or counted before there was one, it has nothing to say. */
  readonly canCompare = computed(() => {
    const view = this.view();
    return IMPORT_ENABLED_SCOPE.reconciliation && !!view?.tally && view.status !== 'reverted';
  });

  // ─── Parts of «Dividir en 2» ──────────────────────────────────────────────

  readonly part = computed(() => {
    const split = this.view()?.split;
    if (!split) return null;
    return {
      label: this.reviewCopy.part(split.part, split.total),
      // With several, the progress of all of them takes to each one.
      sibling: split.periods ? null : (split.siblings.find((sibling) => sibling.part !== split.part) ?? null),
    };
  });
  /** Part 1 ended and part 2 still has everything to load: it is what comes next (§14.3). */
  readonly nextPart = computed(() => {
    const view = this.view();
    const sibling = this.part()?.sibling;
    if (view?.status !== 'completed' || view.split?.part !== 1 || !sibling || this.foreign()) return null;
    return NOT_LOADED_STATUSES.includes(sibling.status) && !sibling.waits_approval ? sibling : null;
  });
  readonly returnParams = computed(() => ({ return: this.store.returnTo() ?? undefined }));

  // ─── Heading ──────────────────────────────────────────────────────────────

  readonly kind = computed<ResultKind>(() => {
    const view = this.view();
    switch (view?.status) {
      case 'partial':
        return 'partial';
      case 'reverted':
      case 'partially_reverted':
        return view.status;
      default:
        if (view?.confirm_mode === 'save_only') return 'saved';
        return view?.close_reason === 'auto_closed' ? 'closed' : 'done';
    }
  });
  readonly undone = computed(() => this.kind() === 'reverted' || this.kind() === 'partially_reverted');
  /** Vex only celebrates when something was loaded, or the file was kept as asked. */
  readonly mood = computed<ResultMood>(() => {
    const kind = this.kind();
    if (kind === 'saved') return { pose: 'done', background: 'bg-primary/10' };
    if (kind === 'partial' || kind === 'closed') return { pose: 'checklist', background: 'bg-warning/10' };
    if (this.undone()) return { pose: 'hello', background: 'bg-text-secondary/5' };
    const { written, errors } = this.figures();
    if (written > 0) return { pose: 'done', background: 'bg-primary/10' };
    return errors > 0 ? { pose: 'sorry', background: 'bg-error/5' } : { pose: 'hello', background: 'bg-primary/10' };
  });

  readonly title = computed(() => {
    const titles: Record<ResultKind, string> = {
      done: this.copy.done,
      saved: this.copy.saved,
      partial: this.copy.partial,
      closed: this.copy.partial,
      reverted: this.copy.reverted,
      partially_reverted: this.copy.partiallyReverted,
    };
    // Nobody undid it by hand: «Reemplazar» of another import did.
    const replacedBy = this.view()?.replaced_by;
    if (this.undone() && replacedBy) return this.copy.replacedBy(replacedBy.number);
    // The date goes in the title of a partial load: it is what the person has to know first.
    const until = this.continueUntil();
    // Something did reach the store, also with rows left to correct; a count that does not add up celebrates nothing.
    if (this.kind() === 'done' && this.figures().written > 0 && !this.mismatch()) return this.copy.doneWritten(this.figures().written);
    if (this.kind() !== 'partial' || !until) return titles[this.kind()];
    return this.foreign() ? this.copy.partialForeignUntil(until) : this.copy.partialUntil(until);
  });

  readonly subtitles = computed<string[]>(() => {
    if (this.kind() === 'partial') {
      if (!this.continueUntil()) return [this.copy.partialClosed];
      return [this.foreign() ? this.copy.partialForeign : this.copy.partialPending];
    }
    if (this.kind() === 'closed') return [this.copy.partialClosed];
    return this.kind() === 'done' && this.nothingNew() ? [this.copy.nothingNew] : [];
  });

  /**
   * Every row was already in this store: nothing was left out, failed, is of
   * another store or is only a possible repeat, and no tax waits for its approver.
   */
  private readonly nothingNew = computed(() => {
    const outcomes = this.view()?.tally?.total.outcomes;
    if (!outcomes || this.loadedWithNotice() > 0) return false;
    // Purged after 7 days: the count stays, but not what each repeated row was.
    if (this.summaryOnly()) return false;
    const tables = (this.view()?.tables ?? []) as ImportReviewTable[];
    if (tables.some(({ existing }) => !!existing && existing.possible + existing.other_store > 0)) return false;
    const known = outcomes.existing + outcomes.unchanged;
    return known > 0 && known + outcomes.discarded === outcomeSum(outcomes);
  });

  /** «15 dic.»; `null` when it cannot go on anymore. */
  private readonly continueUntil = computed(() => {
    const view = this.view();
    const until = view?.can_continue_until;
    if (view?.status !== 'partial' || !until || new Date(until).getTime() <= Date.now()) return null;
    const tz = this.settings.timezone();
    return importShortDate(formatStoreDate(until, tz), formatStoreDate(new Date(), tz));
  });
  readonly canContinue = computed(() => this.continueUntil() !== null && !this.foreign());
  /** The 7 days are the ones of the first load: going on does not start them again (D2). */
  private readonly revertSection = viewChild(ApplyRevertComponent);
  readonly continueUndoText = computed(() => {
    const until = this.view()?.undo_until;
    if (!IMPORT_ENABLED_SCOPE.undo || !this.canContinue() || !until) return '';
    // The section of the undo already says it.
    if (this.revertSection()?.showUntil()) return '';
    const tz = this.settings.timezone();
    return this.copy.continueUndo(importShortDate(formatStoreDate(until, tz), formatStoreDate(new Date(), tz)));
  });

  readonly figures = computed(() => {
    const view = this.view();
    const outcomes = view?.tally?.total.outcomes;
    return {
      written: (outcomes?.created ?? view?.counters.created ?? 0) + (outcomes?.updated ?? view?.counters.updated ?? 0),
      errors: outcomes?.error ?? view?.counters.errors ?? 0,
    };
  });

  private readonly outcomeRows = viewChild(ApplyOutcomeRowsComponent);
  /** The first row that did not load, why, and how many more there are. */
  readonly toFix = computed(() => {
    const { errors } = this.figures();
    if (errors === 0 || this.undone()) return null;
    const row = this.outcomeRows()?.firstError() ?? null;
    if (!row) return { title: this.copy.toFix(errors), reason: '', more: '' };
    return {
      title: this.copy.row(row.locator || row.file_name, row.row_number),
      reason: row.reason ?? '',
      more: errors > 1 ? this.copy.toFixMore(errors - 1) : '',
    };
  });

  // ─── Count ────────────────────────────────────────────────────────────────

  readonly stats = computed(() => {
    const view = this.view();
    if (!view || this.kind() === 'saved') return [];
    if (this.undone()) return this.undoneStats(this.revert()?.figures() ?? null);
    const outcomes = view.tally?.total.outcomes;
    const created = outcomes?.created ?? view.counters.created;
    const updated = outcomes?.updated ?? view.counters.updated;
    const errors = outcomes?.error ?? view.counters.errors;
    const texts = this.copy.stats;
    return [
      {
        title: texts.created,
        count: created,
        hint: texts.createdHint,
        icon: 'check-circle',
        background: 'bg-success/10',
        color: 'text-success',
        always: true,
      },
      {
        title: texts.existing,
        count: outcomes?.existing ?? 0,
        hint: texts.existingHint,
        icon: 'copy',
        background: 'bg-text-secondary/10',
        color: 'text-text-secondary',
        always: !!outcomes,
      },
      {
        title: texts.updated,
        count: updated,
        hint: texts.updatedHint,
        icon: 'refresh-cw',
        background: 'bg-primary/10',
        color: 'text-primary',
        always: false,
      },
      {
        title: texts.error,
        count: errors,
        hint: texts.errorHint,
        icon: 'x-circle',
        background: 'bg-error/10',
        color: 'text-error',
        always: true,
      },
    ]
      .filter((stat) => stat.always || stat.count > 0)
      .map((stat) => ({ ...stat, value: importThousands(stat.count) }));
  });

  /** The same figures «Deshacer» says in words; without them, no card. */
  private undoneStats(figures: ImportRevertFigures | null) {
    if (!figures) return [];
    const texts = IMPORT_REVERT_COPY.stats;
    return [
      {
        title: texts.reverted,
        hint: texts.revertedHint,
        icon: 'rotate-ccw',
        background: 'bg-primary/10',
        color: 'text-primary',
        value: importThousands(figures.reverted),
      },
      {
        title: texts.blocked,
        hint: texts.blockedHint,
        icon: 'lock',
        background: 'bg-text-secondary/10',
        color: 'text-text-secondary',
        value: importThousands(figures.stays),
      },
      ...(figures.waiting > 0
        ? [
            {
              title: texts.waiting,
              hint: texts.waitingHint,
              icon: 'clock',
              background: 'bg-warning/10',
              color: 'text-warning',
              value: importThousands(figures.waiting),
            },
          ]
        : []),
      ...(figures.settled > 0
        ? [
            {
              title: texts.settled,
              hint: texts.waitingHint,
              icon: 'clock',
              background: 'bg-text-secondary/10',
              color: 'text-text-secondary',
              value: importThousands(figures.settled),
            },
          ]
        : []),
    ];
  }

  readonly tables = computed(() =>
    (this.view()?.tally?.tables ?? []).map((table) => ({
      id: table.table_id,
      name: this.tableName(table),
      text:
        table.received === null || !table.outcomes
          ? (table.notice ?? this.copy.noCount)
          : this.countText(table.received, table.outcomes),
    })),
  );

  /** The one check of the screen: the rows of the file are the sum of their results, by table and in total. */
  readonly mismatch = computed(() => {
    const tally = this.view()?.tally;
    if (!tally) return null;
    const counted = tally.tables.filter((table) => table.received !== null && !!table.outcomes);
    const wrong = counted.find((table) => table.received !== outcomeSum(table.outcomes!));
    if (wrong) return this.copy.mismatch(wrong.received!, outcomeSum(wrong.outcomes!));
    const { received, outcomes } = tally.total;
    if (received !== outcomeSum(outcomes)) return this.copy.mismatch(received, outcomeSum(outcomes));
    const byTable = counted.reduce((sum, table) => sum + table.received!, 0);
    return byTable === received ? null : this.copy.mismatch(received, byTable);
  });

  /** «También se crearon 18 categorías»: apart from the count, which is of rows. Once undone, «Deshacer» says what is left. */
  readonly references = computed(() => {
    const found = this.view()?.new_references;
    return found && !this.undone() && this.kind() !== 'saved' ? this.copy.references(found.categories, found.brands) : '';
  });

  readonly withoutStock = computed(() => {
    const tally = this.view()?.tally;
    const count = tally?.total.created_without_stock ?? 0;
    if (!tally || count === 0) return null;
    return {
      title: this.copy.withoutStock(tally.total.outcomes.created, count),
      text: this.copy.withoutStockText(count),
      reasons: this.reasonLines(tally.tables.flatMap((table) => table.stock_reasons)),
    };
  });

  /** Products the store already had whose quantity did not go in: another case, never mixed with the created ones. */
  readonly updatedWithoutStock = computed(() => {
    const tally = this.view()?.tally;
    // Also the rows that only brought a count: what did not go in is the same for the person.
    const count = (tally?.total.updated_without_stock ?? 0) + (tally?.total.unchanged_without_stock ?? 0);
    if (!tally || count === 0) return null;
    return {
      title: this.copy.updatedWithoutStock(count),
      text: this.copy.updatedWithoutStockText(count),
      reasons: this.reasonLines(tally.tables.flatMap((table) => [...(table.updated_stock_reasons ?? []), ...(table.unchanged_stock_reasons ?? [])])),
    };
  });

  /** Rows that did load and left something to check: neither an error nor stock that did not go in. */
  readonly loadedWithNotice = computed(() => this.view()?.tally?.total.loaded_with_notice ?? 0);

  private reasonLines(list: readonly { text: string; count: number }[]): string[] {
    const reasons = new Map<string, number>();
    for (const { text, count } of list) reasons.set(text, (reasons.get(text) ?? 0) + count);
    return [...reasons].map(([text, n]) => this.copy.withoutStockReason(n, text));
  }

  /** Quantities of a stock sheet whose product was already there (also the ones the original import of a retry created). */
  readonly stockOfExisting = computed(() => {
    const view = this.view();
    const stockTables = new Set(
      (view?.tables ?? []).filter((table) => table.target === 'inventory_adjustments' || table.target === 'inventory_batches').map((table) => table.table_id),
    );
    return (view?.tally?.tables ?? [])
      .filter((table) => stockTables.has(table.table_id))
      .reduce((sum, table) => sum + (table.outcomes?.existing ?? 0), 0);
  });

  // ─── Entries of the initial stock ─────────────────────────────────────────

  readonly entries = computed(() => {
    const entry = this.view()?.stock_entry;
    if (!entry?.applies || this.kind() === 'saved') return null;
    const created = entry.created ?? 0;
    const inProcess = entry.in_process ?? 0;
    const missing = entry.missing ?? 0;
    const ofStores = (text: string, key: 'missing' | 'unclassified'): string => {
      const stores = (entry.by_store ?? []).flatMap((store) => (store[key] ? [this.copy.entriesOfStore(store.store_name, store[key])] : []));
      return stores.length > 0 ? `${text}. ${stores.join(' · ')}` : text;
    };
    const lines: { icon: string; css: string; text: string }[] = [];
    if (inProcess > 0) {
      lines.push({
        icon: 'clock',
        css: 'text-info',
        text: this.copy.entriesInProcess(created, created + inProcess + missing),
      });
    } else if (created > 0) {
      lines.push({ icon: 'check-circle', css: 'text-success', text: this.copy.entries(created) });
    }
    if (missing > 0) lines.push({ icon: 'alert-triangle', css: 'text-warning', text: ofStores(this.copy.entriesMissing(missing), 'missing') });
    if ((entry.unclassified ?? 0) > 0) {
      lines.push({
        icon: 'alert-triangle',
        css: 'text-warning',
        text: ofStores(this.copy.entriesUnclassified(entry.unclassified!), 'unclassified'),
      });
    }
    // One whose entries could not be read says nothing of the others (u5-51).
    const unread = (entry.by_store ?? []).filter((store) => (store.created ?? 0) > 0 && store.unclassified === undefined);
    const only = !entry.by_store && created > 0 && entry.unclassified === undefined;
    if (only || unread.length > 0) {
      lines.push({ icon: 'info', css: 'text-text-secondary', text: this.copy.entriesUnread(unread.map((store) => store.store_name).join(', ')) });
    }
    if (entry.without_cost > 0) {
      lines.push({
        icon: 'info',
        css: 'text-text-secondary',
        text: IMPORT_REVIEW_COPY.stockWithoutCost(entry.without_cost),
      });
    }
    if (lines.length === 0) return null;
    const products = entry.missing_products ?? [];
    return {
      lines,
      products: products.map(({ sku, name, amount }) =>
        [name, sku, amount ? this.currency.format(amount) : null].filter(Boolean).join(' · '),
      ),
      more: products.length > 0 ? Math.max(0, missing - products.length) : 0,
    };
  });
  /** Inventory against its account after loading the opening balances (§6.4). */
  readonly reconciliation = computed(() => {
    const found = this.view()?.inventory_reconciliation;
    if (!found || this.kind() === 'saved') return null;
    return {
      icon: found.matches ? 'check-circle' : 'alert-triangle',
      css: found.matches ? 'text-success' : 'text-warning',
      text: this.copy.inventoryReconciliation(
        this.currency.format(found.inventory),
        found.account_code,
        this.currency.format(found.balance),
      ),
      hint: found.matches ? null : found.opening_missing ? this.copy.inventoryOpeningMissing : this.copy.inventoryUnreconciled,
    };
  });

  private readonly entriesPending = computed(() => (this.view()?.stock_entry?.in_process ?? 0) > 0);

  // ─── Actions ──────────────────────────────────────────────────────────────

  readonly summaryOnly = computed(() => this.view()?.detail_level === 'summary');

  readonly canDownloadErrors = computed(() => {
    const view = this.view();
    const total = view?.tally?.total;
    const failed =
      (total?.outcomes.error ?? view?.counters.errors ?? 0) +
      (total?.created_without_stock ?? 0) +
      (total?.updated_without_stock ?? 0) +
      (total?.unchanged_without_stock ?? 0) +
      this.loadedWithNotice();
    return failed > 0 && !this.summaryOnly();
  });
  readonly canDownloadImported = computed(() => {
    return this.figures().written > 0 && !this.summaryOnly();
  });
  /** One retry at a time: with one alive or loaded, its link is already above. */
  readonly canRetry = computed(() => {
    const view = this.view();
    if (!view || this.foreign() || this.summaryOnly()) return false;
    if (view.status !== 'completed' && view.status !== 'partial') return false;
    return (view.tally?.total.outcomes.error ?? view.counters.errors) > 0 && (view.retries ?? []).length === 0;
  });

  /** With no copy left and the notice that says it, there is nothing to download. */
  readonly showOriginal = computed(() => {
    const sources = this.view()?.sources ?? [];
    return sources.some(({ original }) => original !== 'deleted' && original !== 'none');
  });

  private readonly returnTarget = computed(() =>
    parseImportReturn(this.store.returnTo(), (url) => this.router.parseUrl(url)),
  );
  readonly backLabel = computed(() => {
    if (!this.returnTarget()) return IMPORT_COMMON_COPY.seeHistory;
    const module = this.store.contextHint();
    return module ? IMPORT_COMMON_COPY.backTo(IMPORT_TARGET_LABELS[module]) : this.copy.back;
  });

  /** Where the records are, when they are all of one list and the person did not come from it. */
  readonly moduleLink = computed(() => {
    if (this.kind() !== 'done' || this.returnTarget() || this.figures().written === 0) return null;
    const targets = new Set((this.view()?.tables ?? []).filter((table) => !importTableStaysOut(table)).map((table) => table.target));
    const [target] = targets;
    return targets.size === 1 && target ? (MODULE_ROUTES[target] ?? null) : null;
  });

  constructor() {
    effect((onCleanup) => {
      if (!this.entriesPending()) return;
      let left = ENTRIES_RECHECKS;
      const timer = setInterval(() => {
        if (left-- <= 0) clearInterval(timer);
        else void this.store.refresh();
      }, IMPORT_ENTRIES_RECHECK_MS);
      onCleanup(() => clearInterval(timer));
    });
  }

  countText(received: number, outcomes: Readonly<Record<ImportRowOutcome, number>>): string {
    const parts = IMPORT_ROW_OUTCOMES.filter((outcome) => outcomes[outcome] > 0).map((outcome) =>
      this.copy.outcomes[outcome](outcomes[outcome]),
    );
    return [this.copy.countRows(received), parts.join(' · ')].filter(Boolean).join(': ');
  }

  leave(): void {
    const target = this.returnTarget();
    void this.router.navigate(
      [target?.route ?? IMPORTS_HISTORY_ROUTE],
      target ? { queryParams: target.queryParams } : undefined,
    );
  }

  openPart(publicId: string): void {
    void this.router.navigate([IMPORTS_BASE_ROUTE, publicId], { queryParams: this.returnParams() });
  }

  open(route: string): void {
    void this.router.navigate([route]);
  }

  newImport(): void {
    void this.store.goToNew();
  }

  downloadErrors(): void {
    this.download('errors', (id) => this.api.errorsFile(id), this.copy.errorsFile, this.copy.downloadErrorsError);
  }

  downloadImported(): void {
    this.download('imported', (id) => this.api.importedFile(id), this.copy.importedFile, this.copy.downloadImportedError);
  }

  retryErrors(): void {
    this.send('retry', (id) => this.api.retryErrors(id), this.copy.retryErrorsError, ({ public_id }) =>
      void this.router.navigate([IMPORTS_BASE_ROUTE, public_id]),
    );
  }

  continue(): void {
    this.send('continue', (id) => this.api.continue(id), this.copy.continueError, () => void this.store.refresh());
  }

  private download(
    busy: 'errors' | 'imported',
    call: (publicId: string) => Observable<Blob>,
    fileName: (number: number) => string,
    fallback: string,
  ): void {
    const number = this.view()?.number ?? 0;
    this.send(busy, call, fallback, (file) => downloadBlob(file, fileName(number)));
  }

  /** One action at a time. A refusal comes with its reason; a failure of ours, with the text of the action. */
  private send<T>(
    busy: 'errors' | 'imported' | 'retry' | 'continue',
    call: (publicId: string) => Observable<T>,
    fallback: string,
    done: (answer: T) => void,
  ): void {
    const id = this.view()?.public_id;
    if (!id || this.busy()) return;
    this.busy.set(busy);
    call(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (answer) => {
          this.busy.set(null);
          done(answer);
        },
        error: (error: unknown) => {
          this.busy.set(null);
          void this.onError(error, fallback);
        },
      });
  }

  private async onError(error: unknown, fallback: string): Promise<void> {
    const status = (error as { status?: number })?.status;
    const { devMessage } = await parseApiErrorAsync(error);
    this.toast.error((status === 409 || status === 403) && devMessage ? devMessage : fallback);
    // It moved on in another tab: show how it really is.
    if (status === 409) void this.store.refresh();
  }

  private tableName(table: ImportTableTallyView): string {
    const place = table.locator || table.file_name;
    return [place, table.label].filter((text, index, all) => !!text && all.indexOf(text) === index).join(' · ');
  }
}
