import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';

import { StoreSettingsFacade } from '../../../../../../../../core/store/store-settings/store-settings.facade';
import { AlertBannerComponent } from '../../../../../../../../shared/components/alert-banner/alert-banner.component';
import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { ConfirmationModalComponent } from '../../../../../../../../shared/components/confirmation-modal/confirmation-modal.component';
import { EmptyStateComponent } from '../../../../../../../../shared/components/empty-state/empty-state.component';
import { IconComponent } from '../../../../../../../../shared/components/icon/icon.component';
import {
  type ScrollableTab,
  ScrollableTabsComponent,
} from '../../../../../../../../shared/components/scrollable-tabs/scrollable-tabs.component';
import {
  SelectorComponent,
  type SelectorOption,
} from '../../../../../../../../shared/components/selector/selector.component';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import { importMovementEnabled } from '../../../../../../../../shared/constants/import-decisions';
import {
  IMPORT_TARGET_KEYS,
  IMPORT_TARGET_MOVEMENTS,
  type ImportAiBatchReason,
  type ImportDecisionView,
  type ImportRowChoice,
  type ImportLargeMode,
  type ImportRunActionId,
  type ImportSourceView,
  type ImportTargetKey,
  importTargetEnabled,
  isImportMovementKind,
  isImportTargetKey,
} from '../../../../../../../../shared/constants/imports-contract';
import { CurrencyFormatService } from '../../../../../../../../shared/pipes/currency';
import { formatStoreDate, formatStoreDateTime } from '../../../../../../../../shared/utils/date.util';
import { ImportActionBarComponent } from '../../../components/import-action-bar/import-action-bar.component';
import { ImportAiUsageChipComponent } from '../../../components/import-ai-usage-chip/import-ai-usage-chip.component';
import { ImportColumnMapperComponent, type ImportColumnChoice } from '../../../components/import-column-mapper/import-column-mapper.component';
import {
  ImportDecisionCardComponent,
  type ImportDecisionAnswer,
} from '../../../components/import-decision-card/import-decision-card.component';
import {
  ImportDocumentHeaderComponent,
  importMissingHeader,
} from '../../../components/import-document-header/import-document-header.component';
import { importChoosable } from '../../../components/import-existing-match/existing-choice';
import {
  ImportChoiceForAllComponent,
  type ImportChoiceForAll,
} from '../../../components/import-existing-match/import-choice-for-all.component';
import { importChoiceLabel } from '../../../components/import-existing-match/import-choice-pills.component';
import { ImportRowChoiceComponent } from '../../../components/import-existing-match/import-row-choice.component';
import { ImportFilesPanelComponent } from '../../../components/import-files-panel/import-files-panel.component';
import { ImportFilterPillsComponent } from '../../../components/import-filter-pills/import-filter-pills.component';
import {
  ImportManualEntryComponent,
  type ImportManualPage,
  type ImportManualStart,
  importUnreadPages,
} from '../../../components/import-manual-entry/import-manual-entry.component';
import { ImportPagePhotoComponent } from '../../../components/import-manual-entry/import-page-photo.component';
import {
  type ImportPageReader,
  ImportPageViewerComponent,
} from '../../../components/import-page-viewer/import-page-viewer.component';
import { ImportPanoramaComponent } from '../../../components/import-panorama/import-panorama.component';
import {
  ImportRelationModalComponent,
  type ImportRelationChange,
  type ImportRelationCounter,
} from '../../../components/import-relations-map/import-relation-modal.component';
import { ImportRelationsMapComponent } from '../../../components/import-relations-map/import-relations-map.component';
import {
  ImportRereadConfirmComponent,
  type ImportRereadKind,
} from '../../../components/import-reread-confirm/import-reread-confirm.component';
import {
  type ImportEditsLostBy,
  ImportEditsLostConfirmComponent,
} from '../../../components/import-reread-confirm/import-edits-lost-confirm.component';
import { ImportTableEditorComponent } from '../../../components/import-table-editor/import-table-editor.component';
import {
  IMPORT_PANEL_SCREEN,
  IMPORT_WIDE_SCREEN,
  type ImportAddedLine,
  type ImportCellsEdit,
  importCreatedReference,
} from '../../../components/import-table-editor/table-editor-model';
import { ImportVexComponent } from '../../../components/import-vex/import-vex.component';
import { IMPORT_ACTION_LABELS, IMPORT_COMMON_COPY, IMPORT_TARGET_LABELS, IMPORT_UPLOAD_COPY, importThousands } from '../../../constants/copy/common';
import { importShortDate } from '../../../constants/copy/history';
import {
  IMPORT_AI_PAGE_REASONS,
  IMPORT_CREATES_SHOWN,
  IMPORT_MOVEMENT_LABELS,
  IMPORT_REVIEW_COPY,
  importChoicesOn,
  importGroupError,
  importOptionLabel,
  importPageList,
  importPicksLoads,
} from '../../../constants/copy/review';
import { IMPORTS_BASE_ROUTE } from '../../../constants/import-return';
import { IMPORT_TARGET_ICONS } from '../../../constants/import-target-icons';
import type {
  ImportHeaderChange,
  ImportLayoutOp,
  ImportMissingPermission,
  ImportRereadPreview,
  ImportRereadScope,
  ImportReviewField,
  ImportReviewRow,
  ImportReviewTable,
} from '../../../services/review.api';
import type { ImportPagesOfSource } from '../../../services/import-run.api';
import { canDiscardImport, importInLoadOrder } from '../../../state/import-run-screen';
import { ImportRunStore, importRowLimited } from '../../../state/import-run.store';
import { ImportLargeFileOptionsComponent } from '../../new-import/large-file-options.component';
import { importAiOn } from '../analyze/analyze-ai-model';
import { ImportBulkValueModalComponent } from './bulk-value-modal.component';
import {
  importColumnHeader,
  importDecisionTextOf,
  importDetectedText,
  importEmptyManual,
  importHasPages,
  importIsActionDecision,
  importIsColumnDecision,
  importModulesAcrossFiles,
  importOnlyTarget,
  importOffersLoads,
  importPendingAnalysis,
  importReplacedRows,
  importReviewSummary,
  importRowPage,
  importTableHasPage,
  importTableLoads,
  importTableName,
  importTablePage,
  importTableStaysOut,
  importTruncatedText,
  isAccountingDeferredTable,
} from './review-model';
import { ACCOUNT_MISSING, type ImportErrorGroup, ReviewStore } from './review.store';

/** Value of «No importar esta hoja» in «Módulo». */
const NO_TARGET = 'none';
/** Answer of the `supplier` card that creates it. */
const CREATE_SUPPLIER = 'create';
/** The row wanted is the first of the table, whatever its ref. */
const FIRST_ROW = '*';
const TWO_HOURS_MS = 2 * 3_600_000;

/** Something to solve before loading; with `table_id`, in that table. */
interface Pending {
  key: string;
  /** Module it is about, for its card in the panorama. */
  module?: string;
  /** Table to open before going to it. */
  table_id?: string;
}

interface SummaryItem {
  key: string;
  label: string;
  count: number;
  hint: string;
}

/** Columns of one table waiting for an answer in «Columnas». */
interface PendingColumns {
  table_id: string;
  text: string;
  first: string;
  /** What «No importar estas columnas» leaves out; empty when the question is how to read them. */
  ignorable: string[];
}

interface ActionCard {
  id: string;
  title: string;
  kind: ImportDecisionView['kind'];
  /** File that is corrected or reduced. */
  source_id: number | null;
  /** What can be done with a file over the reading cap (u6-12). */
  large: readonly ImportLargeMode[];
  runs: { public_id: string; number: number; rows: number }[];
}

/** Something to answer; the screen shows one at a time. */
interface Question {
  key: string;
  /** Module it is about, when the file brings several. */
  module: string;
  action?: ActionCard;
  card?: { decision: ImportDecisionView; text: { title: string; name: string } };
  columns?: PendingColumns;
}

/** Answers in sight before «Ver las N». */
const DECIDED_SHOWN = 5;

/** One group of pages of a file with the same problem. */
interface PageProblem {
  key: string;
  text: string;
  source_id: number;
  pages: number[];
}

/** Leaving pages out takes corrections with it: how many, and what goes on if the person accepts. */
interface EditsLostAsk {
  by: ImportEditsLostBy;
  edits: number;
  go: () => void;
}

/** Reading again with AI, waiting for the person to accept it. */
interface RereadAsk {
  kind: ImportRereadKind;
  scope: ImportRereadScope;
  preview: ImportRereadPreview;
}

/**
 * Screen «Revisar» (ODD §14.4, §14.5, §18.4): what each file brings, how it is
 * related, what is pending, and the rows with their original document beside.
 * With several modules it starts by the panorama and each one opens its rows;
 * with one, it goes straight to them. Beside, one question at a time and what
 * is already answered. A zone with nothing to say is not painted.
 *
 * The choices for the repeated rows, one by one and for all, are projected
 * into `app-import-table-editor` (§18.4.3); the shell listens to
 * `confirmRequested`, emitted once nothing blocks the primary.
 */
@Component({
  selector: 'app-import-review-step',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    ConfirmationModalComponent,
    EmptyStateComponent,
    IconComponent,
    ImportActionBarComponent,
    ImportAiUsageChipComponent,
    ImportBulkValueModalComponent,
    ImportChoiceForAllComponent,
    ImportColumnMapperComponent,
    ImportDecisionCardComponent,
    ImportDocumentHeaderComponent,
    ImportFilesPanelComponent,
    ImportLargeFileOptionsComponent,
    ImportFilterPillsComponent,
    ImportManualEntryComponent,
    ImportPagePhotoComponent,
    ImportPageViewerComponent,
    ImportPanoramaComponent,
    ImportRelationModalComponent,
    ImportRelationsMapComponent,
    ImportEditsLostConfirmComponent,
    ImportRereadConfirmComponent,
    ImportRowChoiceComponent,
    ImportTableEditorComponent,
    ImportVexComponent,
    RouterLink,
    ScrollableTabsComponent,
    SelectorComponent,
  ],
  providers: [ReviewStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block', '(document:visibilitychange)': 'onVisible()' },
  template: `
    <div class="flex flex-col gap-3 md:gap-4">
      <!-- What it is and how far the draft lives -->
      <header class="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div class="flex min-w-0 flex-col gap-1">
          @if (many() && !panorama()) {
            <button
              type="button"
              class="inline-flex min-h-8 w-fit items-center gap-1 rounded-md text-xs font-semibold text-primary-on-tint hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
              data-testid="to-panorama"
              (click)="toPanorama()"
            >
              <app-icon name="chevron-left" [size]="14" aria-hidden="true" />
              {{ copy.panorama.back }}
            </button>
          }
          <h1 tabindex="-1" class="text-xl font-bold tracking-tight text-text-primary focus:outline-none md:text-2xl">
            {{ title() }}
            @if (part(); as split) {
              <span class="text-sm font-normal text-text-secondary" data-testid="part"> · {{ split.label }}</span>
            }
          </h1>
          @if (panorama()) {
            <p class="text-sm text-text-secondary" data-testid="panorama-hint">{{ panoramaHint() }}</p>
          }
        </div>
        <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
          @if (part()?.sibling; as sibling) {
            <a
              class="text-xs font-semibold text-primary-on-tint underline underline-offset-2"
              data-testid="sibling"
              [routerLink]="[importsRoute, sibling.public_id]"
              [queryParams]="returnParams()"
              >{{ copy.siblingPart(sibling.part, sibling.number) }}</a
            >
          }
          @if (!expiresSoon()) {
            <p class="text-xs text-text-secondary" data-testid="expires">{{ copy.savedUntil(expiresText()) }}</p>
          }
          @if (!review.readOnly() && review.view()?.can_extend) {
            <app-button variant="outline" size="sm" (clicked)="review.extend()">
              <app-icon slot="icon" name="clock" [size]="14" />
              {{ copy.extend }}
            </app-button>
          }
        </div>
      </header>
      @if (expiresSoon()) {
        <app-alert-banner tone="token" variant="warning" icon="clock">
          {{ copy.expiresSoon(expiresText()) }}
        </app-alert-banner>
      }

      <!-- 2 · One strip per reason -->
      @if (accountingDeferredNotice(); as accountingNotice) {
        <div role="status" data-testid="accounting-deferred-notice">
          <app-alert-banner tone="token" variant="info" icon="info" [heading]="copy.accountingScopeHeading">
            {{ accountingNotice }}
          </app-alert-banner>
        </div>
      }
      @if (review.view()?.load_interrupted) {
        <div role="status" data-testid="load-interrupted">
          <app-alert-banner tone="token" variant="warning" icon="alert-triangle">{{ copy.loadInterrupted }}</app-alert-banner>
        </div>
      }
      @if (review.conflict()) {
        <div tabindex="-1" class="focus:outline-none" data-pending="conflict">
          <app-alert-banner tone="token" variant="warning" icon="alert-triangle">
            {{ copy.conflict }}
            <div bannerActions class="mt-2">
              <app-button variant="outline" size="sm" (clicked)="review.seeChanges()">{{ copy.seeChanges }}</app-button>
            </div>
          </app-alert-banner>
        </div>
      }
      @if (subscriptionOff()) {
        <div tabindex="-1" class="focus:outline-none" data-pending="subscription">
          <app-alert-banner tone="token" variant="danger" icon="lock">
            {{ copy.subscriptionState }}
            <div bannerActions class="mt-2 flex flex-wrap items-center gap-3">
              <a class="text-xs font-semibold underline underline-offset-2" routerLink="/admin/subscription">{{
                copy.goToSubscription
              }}</a>
              @if (offers('skip_ai')) {
                <app-button variant="outline" size="sm" [loading]="run.busy() === 'ai'" (clicked)="skipAi()">{{
                  actionLabels.skip_ai
                }}</app-button>
              }
            </div>
          </app-alert-banner>
        </div>
      }
      @if (blockedByPart(); as before) {
        <div tabindex="-1" class="focus:outline-none" data-pending="split">
          <app-alert-banner tone="token" variant="info" icon="layers">
            {{ copy.partOrder(before) }}
            @if (part()?.sibling; as sibling) {
              <div bannerActions class="mt-2">
                <a
                  class="text-xs font-semibold underline underline-offset-2"
                  [routerLink]="[importsRoute, sibling.public_id]"
                  [queryParams]="returnParams()"
                  >{{ copy.goToPart(before) }}</a
                >
              </div>
            }
          </app-alert-banner>
        </div>
      }
      @if (aiUnavailable()) {
        <div tabindex="-1" class="focus:outline-none" data-pending="ai_unavailable">
          <app-alert-banner tone="token" variant="info" icon="sparkles" [heading]="copy.aiUnavailable">
            {{ copy.aiUnavailableHelp }}
            @if (!review.readOnly()) {
              <div bannerActions class="mt-2 flex flex-wrap gap-2">
                @if (offers('manual_entry')) {
                  <app-button variant="outline" size="sm" (clicked)="writeByHand(unread())">
                    <app-icon slot="icon" name="pencil" [size]="14" />
                    {{ copy.writeByHand }}
                  </app-button>
                }
                @if (offers('skip_ai')) {
                  <app-button variant="outline" size="sm" [loading]="run.busy() === 'ai'" (clicked)="skipAi()">{{
                    actionLabels.skip_ai
                  }}</app-button>
                }
              </div>
            }
          </app-alert-banner>
        </div>
      } @else if (withoutAi().length > 0) {
        <div class="flex flex-wrap items-center gap-2 text-sm text-text-primary" data-testid="without-ai">
          <app-icon name="info" [size]="14" aria-hidden="true" />
          <span class="min-w-0">{{ copy.withoutAi }}</span>
          @if (!review.readOnly()) {
            <app-button variant="outline" size="sm" (clicked)="writeByHand(withoutAi())">
              <app-icon slot="icon" name="pencil" [size]="14" />
              {{ copy.writeByHand }}
            </app-button>
          }
        </div>
      }
      @if (failedPages().length > 0) {
        <div tabindex="-1" class="focus:outline-none" data-pending="failed_ai">
          <app-alert-banner tone="token" variant="warning" icon="alert-triangle">
            <ul class="flex flex-col gap-1">
              @for (problem of failedPages(); track problem.key) {
                <li>{{ problem.text }}</li>
              }
            </ul>
            @if (!review.readOnly()) {
              <div bannerActions class="mt-2 flex flex-wrap gap-2">
                @if (offers('retry_pages')) {
                  <app-button
                    variant="outline"
                    size="sm"
                    [loading]="asking() === 'retry'"
                    (clicked)="askReread('retry', { selector: 'failed_ai' })"
                  >
                    <app-icon slot="icon" name="sparkles" [size]="14" />
                    {{ actionLabels.retry_pages }}
                  </app-button>
                }
                @if (offers('exclude_pages')) {
                  <app-button variant="outline" size="sm" [loading]="review.saving()" (clicked)="excludeFailed()">
                    <app-icon slot="icon" name="eye-off" [size]="14" />
                    {{ actionLabels.exclude_pages }}
                  </app-button>
                }
                @if (offers('manual_entry')) {
                  <app-button variant="outline" size="sm" (clicked)="writeByHand(failedManual())">
                    <app-icon slot="icon" name="pencil" [size]="14" />
                    {{ actionLabels.manual_entry }}
                  </app-button>
                }
              </div>
            }
          </app-alert-banner>
        </div>
      }
      @for (problem of rereadFailed(); track problem.key) {
        <p class="flex items-start gap-1.5 text-sm text-text-primary" data-testid="reread-failed">
          <app-icon name="info" [size]="14" class="mt-0.5 shrink-0" aria-hidden="true" />
          {{ problem.text }}
        </p>
      }
      @for (empty of emptyManual(); track empty.table_id) {
        <div tabindex="-1" class="focus:outline-none" [attr.data-pending]="'manual:' + empty.table_id">
          <app-alert-banner tone="token" variant="warning" icon="alert-triangle">
            {{ empty.text }}
            @if (!review.readOnly()) {
              <div bannerActions class="mt-2 flex flex-wrap gap-2">
                <app-button variant="outline" size="sm" [loading]="review.saving()" (clicked)="writeEmpty(empty.table_id, empty.blank)">
                  <app-icon slot="icon" name="pencil" [size]="14" />
                  {{ copy.writeIt }}
                </app-button>
                <app-button
                  variant="outline"
                  size="sm"
                  [loading]="review.saving()"
                  (clicked)="excludePage(empty.source_id, empty.page)"
                >
                  <app-icon slot="icon" name="eye-off" [size]="14" />
                  {{ copy.excludeOnePage }}
                </app-button>
              </div>
            }
          </app-alert-banner>
        </div>
      }
      @for (entry of permissions(); track entry.key) {
        <div tabindex="-1" class="focus:outline-none" [attr.data-pending]="entry.key">
          <app-alert-banner tone="token" variant="info" icon="lock">
            {{ entry.text }}
            @if (!review.readOnly()) {
              <div bannerActions class="mt-2">
                <app-button variant="outline" size="sm" [loading]="review.saving()" (clicked)="leaveOut(entry.missing)">
                  {{ entry.missing.column ? copy.ignoreColumn : copy.leaveOut }}
                </app-button>
              </div>
            }
          </app-alert-banner>
        </div>
      }
      @if (stockBlock(); as block) {
        <div tabindex="-1" class="focus:outline-none" data-pending="stock">
          <app-alert-banner tone="token" variant="danger" icon="alert-circle" [heading]="copy.stockBlocked">
            {{ block.message }}
            @if (block.path) {
              <div bannerActions class="mt-2">
                <a
                  class="text-xs font-semibold underline underline-offset-2"
                  target="_blank"
                  rel="noopener"
                  [routerLink]="block.path"
                  >{{ copy.goToMapping }}<span class="sr-only">, {{ copy.match.openHint }}</span></a
                >
              </div>
            }
          </app-alert-banner>
        </div>
      }

      @if (nothingToLoad() && !allOut()) {
        <p class="flex items-start gap-1.5 text-sm text-text-primary" role="status" data-testid="nothing-to-load">
          <app-icon name="info" [size]="16" class="mt-0.5 shrink-0" aria-hidden="true" />
          {{ nothingText() }}
        </p>
      }
      @for (module of sameNameModules(); track module) {
        <p class="text-xs text-text-secondary" data-testid="same-name">
          {{ copy.sameNameAcrossFiles(targetLabels[module]) }}
        </p>
      }

      @if (allOut()) {
        <app-import-vex pose="hello" class="mx-auto flex h-40 justify-center" />
        <app-empty-state
          class="with-vex"
          icon="archive"
          [title]="copy.allOutTitle"
          [description]="nothingText()"
          [actionButtonText]="copy.saveFile"
          actionButtonIcon="save"
          [showActionButton]="!review.readOnly()"
          [secondaryActionText]="review.readOnly() ? '' : copy.otherFile"
          (actionClick)="onPrimary()"
          (secondaryActionClick)="run.goToNew()"
        />
      }

      <div class="layout" [class.layout--rows]="!!review.table()">
        <!-- One question at a time -->
        <div class="ask flex min-w-0 flex-col gap-3">
          @if (question() || (!review.readOnly() && !allOut() && review.table())) {
            <div class="flex items-center gap-3 rounded-2xl border border-primary/25 bg-primary/10 p-3" data-testid="mood">
              <app-import-vex pose="checklist" class="h-16" />
              <div class="flex min-w-0 flex-col gap-0.5">
                @if (question()) {
                  <h2 id="import-decisions-title" class="text-base font-bold text-text-primary">
                    {{ copy.decisionsTitle(decisionCount()) }}
                  </h2>
                } @else {
                  <h2 class="text-base font-bold text-text-primary">{{ mood().title }}</h2>
                }
                <p class="text-xs text-text-secondary">{{ mood().hint }}</p>
              </div>
            </div>
          }
          @if (question(); as asked) {
            <section class="flex flex-col gap-2" aria-labelledby="import-decisions-title">
              @if (questions().length > 1) {
                <div class="flex items-center justify-between gap-2">
                  <p class="min-w-0 truncate text-xs font-semibold text-text-secondary" data-testid="question-of">
                    {{ copy.questionOf(questionIndex() + 1, questions().length, asked.module) }}
                  </p>
                  <div class="flex shrink-0 gap-1">
                    <app-button variant="ghost" size="sm" customClasses="!px-2" [ariaLabel]="copy.questionPrevious" (clicked)="ask(-1)">
                      <app-icon slot="icon" name="chevron-left" [size]="16" />
                    </app-button>
                    <app-button variant="ghost" size="sm" customClasses="!px-2" [ariaLabel]="copy.questionNext" (clicked)="ask(1)">
                      <app-icon slot="icon" name="chevron-right" [size]="16" />
                    </app-button>
                  </div>
                </div>
              } @else if (asked.module) {
                <p class="min-w-0 truncate text-xs font-semibold text-text-secondary" data-testid="question-of">{{ asked.module }}</p>
              }
              @for (item of [asked]; track item.key) {
                @if (item.action; as card) {
                  <div
                    tabindex="-1"
                    class="flex flex-col gap-2 rounded-2xl border border-warning/25 bg-surface p-4 focus:outline-none"
                    [attr.data-pending]="'decision:' + card.id"
                  >
                    <h3 class="flex items-start gap-2 text-sm font-semibold text-text-primary">
                      <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
                      <span>{{ card.title }}</span>
                    </h3>
                    @for (other of card.runs; track other.public_id) {
                      <div class="flex flex-wrap items-center gap-2">
                        <a
                          class="w-fit text-xs font-semibold text-primary-on-tint underline underline-offset-2"
                          [routerLink]="[importsRoute, other.public_id]"
                          [queryParams]="returnParams()"
                          >{{ copy.openImport(other.number) }} · {{ copy.rowsRead(other.rows) }}</a
                        >
                        @if (!review.readOnly()) {
                          <app-button
                            variant="outline-danger"
                            size="sm"
                            [ariaLabel]="copy.discardOtherOf(other.number)"
                            (clicked)="discarding.set(other)"
                            >{{ copy.discardOther }}</app-button
                          >
                        }
                      </div>
                    }
                    @if (card.kind === 'fiscal_not_ready') {
                      <a
                        class="inline-flex w-fit items-center gap-1 rounded-md text-xs font-semibold text-primary-on-tint underline underline-offset-2"
                        target="_blank"
                        rel="noopener"
                        routerLink="/admin/accounting"
                        (click)="leaveForAccounting()"
                      >
                        {{ copy.goToAccounting }}
                        <span class="sr-only">, {{ copy.match.openHint }}</span>
                        <app-icon name="external-link" [size]="12" aria-hidden="true" />
                      </a>
                    }
                    @if (card.kind === 'row_limit' && !review.readOnly()) {
                      @if (card.large.length > 0) {
                        <app-import-large-file-options [options]="card.large" />
                      }
                      <div class="flex flex-wrap gap-2">
                        @if (card.source_id !== null) {
                          <app-button variant="outline" size="sm" (clicked)="files()?.pickCorrected(card.source_id)">
                            <app-icon slot="icon" name="refresh-cw" [size]="14" />
                            {{ copy.uploadReduced }}
                          </app-button>
                        }
                        <app-button variant="ghost" size="sm" (clicked)="run.discardOpen.set(true)">
                          <app-icon slot="icon" name="trash-2" [size]="14" />
                          {{ discardLabel }}
                        </app-button>
                      </div>
                    }
                    @if (card.kind === 'fiscal_not_ready' && review.waitingAccounting().length > 0 && !review.readOnly()) {
                      <div>
                        <app-button variant="outline" size="sm" [loading]="review.saving()" (clicked)="checkAccounting()">{{
                          copy.checkAgain
                        }}</app-button>
                      </div>
                    }
                    @if (card.kind === 'staging_capacity' && !review.readOnly()) {
                      <div>
                        <app-button
                          variant="outline"
                          size="sm"
                          [loading]="run.busy() === 'analyze'"
                          (clicked)="run.analyze()"
                          >{{ copy.retryAnalysis }}</app-button
                        >
                      </div>
                    }
                  </div>
                }
                @if (item.card; as card) {
                  <app-import-decision-card
                    [attr.data-pending]="'decision:' + card.decision.id"
                    [decision]="card.decision"
                    [title]="card.text.title"
                    [busy]="review.saving()"
                    [readOnly]="review.readOnly()"
                    (answer)="onDecide(card.decision, $event)"
                    (correctFile)="correctFileOf(card.decision)"
                  />
                }
                @if (item.columns; as group) {
                  <div
                    tabindex="-1"
                    class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-4 focus:outline-none"
                    [attr.data-pending]="'columns:' + group.table_id"
                  >
                    <h3 class="flex min-w-0 items-start gap-2 text-sm font-semibold text-text-primary">
                      <app-icon name="help-circle" [size]="16" class="mt-0.5 shrink-0" aria-hidden="true" />
                      <span>{{ group.text }}</span>
                    </h3>
                    @if (!review.readOnly()) {
                      <div class="flex flex-wrap gap-2">
                        @if (group.ignorable.length > 0) {
                          <app-button
                            variant="ghost"
                            size="sm"
                            [loading]="review.saving()"
                            (clicked)="review.ignoreColumns(group.table_id, group.ignorable)"
                            >{{ group.ignorable.length === 1 ? copy.ignoreColumn : copy.ignoreColumns }}</app-button
                          >
                        }
                        <app-button variant="outline" size="sm" (clicked)="openColumns(group.table_id, group.first)">{{
                          copy.chooseColumns
                        }}</app-button>
                      </div>
                    }
                  </div>
                }
              }
            </section>
          }
        </div>

        <!-- The modules of the file, or the rows of one -->
        @if (panorama()) {
          <app-import-panorama
            class="rows-area"
            [tables]="modulesInOrder()"
            [left]="leftTables()"
            [sources]="review.view()?.sources ?? []"
            [waiting]="waitingTables()"
            (openTable)="showTable($event)"
          />
        } @else if (review.table(); as table) {
          <div class="rows-area flex min-w-0 flex-col gap-3">
            @if (tabs().length > 1) {
              <app-scrollable-tabs
                size="sm"
                [tabs]="tabs()"
                [activeTab]="review.table()?.table_id ?? ''"
                [ariaLabel]="copy.tablesLabel"
                [panelId]="panelId"
                (tabChange)="onTab($event)"
              />
            }
            <section
              class="flex min-w-0 flex-col gap-3 overflow-hidden rounded-2xl border border-border bg-surface pt-3"
              [id]="panelId"
              [attr.role]="tabs().length > 1 ? 'tabpanel' : null"
              [attr.aria-label]="tableName()"
            >
              <div class="flex flex-col gap-3 px-3 md:px-4">
                <app-import-filter-pills
                  [pills]="review.filters()"
                  [active]="review.filter()"
                  (activeChange)="review.setFilter($event)"
                />
                <div class="flex flex-wrap items-center gap-2" data-testid="table-bar">
                  @for (key of [table.table_id + ':' + review.refused()]; track key) {
                    <div class="flex w-full flex-col gap-1 sm:w-44">
                      <span class="text-xs font-semibold text-text-secondary sm:hidden" aria-hidden="true" data-testid="bar-label">{{
                        copy.module
                      }}</span>
                      <app-selector
                        size="sm"
                        [ariaLabel]="copy.module"
                        [placeholder]="copy.modulePlaceholder"
                        [options]="moduleChoices"
                        [value]="table.target"
                        [disabled]="review.readOnly() || review.saving()"
                        (valueChange)="onModule($event)"
                      />
                    </div>
                    @if (movements().length > 1) {
                      <div class="flex w-full flex-col gap-1 sm:w-52">
                        <span class="text-xs font-semibold text-text-secondary sm:hidden" aria-hidden="true" data-testid="bar-label">{{
                          copy.movement
                        }}</span>
                        <app-selector
                          size="sm"
                          [ariaLabel]="copy.movement"
                          [placeholder]="copy.movementPlaceholder"
                          [options]="movements()"
                          [value]="movement()"
                          [disabled]="review.readOnly() || review.saving()"
                          (valueChange)="onMovement($event)"
                        />
                      </div>
                    }
                  }
                  @if (table.target) {
                    <app-button variant="outline" size="sm" (clicked)="openColumns(table.table_id, null)">
                      <app-icon slot="icon" name="columns-2" [size]="14" />
                      {{ copy.columns }}
                    </app-button>
                  }
                  @if (tableRelated()) {
                    <app-button variant="outline" size="sm" (clicked)="openRelations()">
                      <app-icon slot="icon" name="link" [size]="14" />
                      {{ copy.relations.list }}
                    </app-button>
                  }
                  @if (viewSource() && !viewerOpen()) {
                    <app-button variant="outline" size="sm" data-viewer (clicked)="openViewer()">
                      <app-icon slot="icon" name="eye" [size]="14" />
                      {{ copy.viewer.open }}
                    </app-button>
                  }
                  @if (table.handoff_url && primary().kind !== 'assistant' && !review.readOnly()) {
                    <app-button variant="outline" size="sm" (clicked)="handOff(table.handoff_url)">
                      <app-icon slot="icon" name="arrow-right" [size]="14" />
                      {{ handOffLabel(table.handoff_url) }}
                    </app-button>
                  }
                </div>
                @for (notice of notices(); track notice.text) {
                  <p class="flex items-start gap-1.5 text-xs text-text-secondary" data-testid="notice">
                    <app-icon [name]="notice.icon" [size]="12" class="mt-0.5 shrink-0" aria-hidden="true" />
                    <span>{{ notice.text }}</span>
                  </p>
                }
                @if (hasDocument()) {
                  <app-import-document-header
                    tabindex="-1"
                    class="focus:outline-none"
                    [attr.data-pending]="'header:' + table.table_id"
                    [table]="table"
                    [busy]="review.saving()"
                    [readOnly]="review.readOnly()"
                    [createsSupplier]="createsSupplier()"
                    (saved)="saveHeader(table.table_id, $event)"
                  />
                }
                @for (missing of missingColumns(); track missing.key) {
                  <div
                    tabindex="-1"
                    class="flex flex-wrap items-center gap-2 text-sm focus:outline-none"
                    [class]="columnsOptional() ? 'text-text-secondary' : 'text-error'"
                    [attr.data-pending]="columnsOptional() ? null : 'required:' + table.table_id"
                    data-testid="missing-column"
                  >
                    <app-icon [name]="columnsOptional() ? 'info' : 'alert-circle'" [size]="14" aria-hidden="true" />
                    {{ columnsOptional() ? copy.optionalColumn(missing.label) : copy.missingColumn(missing.label) }}
                    @if (!review.readOnly()) {
                      <app-button variant="outline" size="sm" (clicked)="openColumns(table.table_id, null)">{{
                        copy.choose
                      }}</app-button>
                    }
                  </div>
                }
                @if (review.errorGroups().length > 0 && !review.readOnly()) {
                  <ul class="flex flex-col gap-2" [attr.aria-label]="copy.errorsLabel">
                    @for (group of review.errorGroups(); track group.key) {
                      <li
                        class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-error/25 bg-error/5 p-2 text-xs text-text-primary"
                      >
                        <span class="min-w-0">{{ copy.errorGroup(group.count, groupError(group.message)) }}</span>
                        @if (group.account) {
                          <span class="flex flex-wrap gap-2">
                            @if (group.column !== null) {
                              <app-button variant="outline" size="sm" (clicked)="askValue(group)">
                                <app-icon slot="icon" name="pencil" [size]="14" />
                                {{ copy.accountMissing }}
                              </app-button>
                            }
                            @if (canCreateAccount) {
                              <app-button
                                variant="outline"
                                size="sm"
                                [loading]="review.saving()"
                                (clicked)="createAccount(group)"
                              >
                                <app-icon slot="icon" name="plus" [size]="14" />
                                {{ copy.createInChart }}
                              </app-button>
                            } @else {
                              <a
                                class="inline-flex min-h-8 items-center gap-1 text-xs font-semibold text-primary-on-tint underline underline-offset-2"
                                target="_blank"
                                rel="noopener"
                                routerLink="/admin/accounting/chart-of-accounts"
                              >
                                {{ copy.createInChart }}
                                <span class="sr-only">, {{ copy.match.openHint }}</span>
                                <app-icon name="external-link" [size]="12" aria-hidden="true" />
                              </a>
                            }
                            <app-button variant="outline" size="sm" [loading]="review.saving()" (clicked)="excludeGroup(group)">
                              <app-icon slot="icon" name="eye-off" [size]="14" />
                              {{ copy.excludeRows(group.count) }}
                            </app-button>
                          </span>
                        } @else {
                          <span class="flex flex-wrap gap-2">
                            @if (group.column !== null) {
                              <app-button variant="outline" size="sm" (clicked)="askValue(group)">
                                <app-icon slot="icon" name="pencil" [size]="14" />
                                {{ copy.sameValue(group.count) }}
                              </app-button>
                            }
                            <app-button
                              variant="outline"
                              size="sm"
                              [loading]="review.saving()"
                              (clicked)="excludeGroup(group)"
                            >
                              <app-icon slot="icon" name="eye-off" [size]="14" />
                              {{ copy.excludeRows(group.count) }}
                            </app-button>
                          </span>
                        }
                      </li>
                    }
                    @if (review.errorGroupsLeft(); as left) {
                      <li class="px-2 text-xs text-text-secondary" data-testid="errors-left">{{ copy.errorsLeft(left) }}</li>
                    }
                  </ul>
                }
              </div>

              @if (review.rowsRefused(); as reason) {
                <app-alert-banner class="mx-3 md:mx-4" tone="token" variant="info" icon="lock">{{ reason }}</app-alert-banner>
              } @else if (review.rowsFailed()) {
                <app-alert-banner class="mx-3 md:mx-4" tone="token" variant="danger" icon="alert-circle">
                  {{ copy.loadError }}
                  <div bannerActions class="mt-2">
                    <app-button variant="outline" size="sm" (clicked)="review.retryRows()">{{ copy.retry }}</app-button>
                  </div>
                </app-alert-banner>
              }
              <div [class]="viewerOpen() && panel() ? 'viewer-grid grid items-start gap-3 pr-3' : ''">
                <div [class]="viewerOpen() && panel() ? 'min-w-0' : ''">
                  @if (review.rows(); as page) {
                    @if ((page.rows.length > 0 || table.extracted_by === 'manual') && review.columns()) {
                      <app-import-table-editor
                        [page]="page"
                        [tableColumns]="review.columns()"
                        [target]="table.target"
                        [label]="tableName()"
                        [undecided]="undecided()"
                        [busy]="review.saving() || review.rowsLoading()"
                        [readOnly]="review.readOnly()"
                        (cellsEdited)="onCells($event)"
                        (excludedChange)="onExcluded($event)"
                        (pageChange)="review.setPage($event)"
                        (openColumns)="openColumns(table.table_id, $event)"
                        [manual]="table.extracted_by === 'manual'"
                        [addable]="!!table.target && !!viewSource()"
                        [added]="addedLine()"
                        (changeAdded)="changePlug()"
                        (addRow)="addRow(table.table_id)"
                        (removeRow)="review.removeRow(table.table_id, $event)"
                        (rowFocused)="lookAt($event)"
                        (nextPending)="nextPending()"
                      >
                        @if (table.extracted_by === 'manual' && viewSource(); as source) {
                          <ng-template #rowPhoto>
                            <app-import-page-photo [source]="source" [page]="tablePage()" [reader]="reader" />
                          </ng-template>
                        }
                        @if (choosable() && !review.readOnly()) {
                          <app-import-choice-for-all
                            choiceForAll
                            [table]="table"
                            [busy]="review.saving()"
                            (chosen)="onChoiceForAll($event)"
                          />
                        }
                        <ng-template #rowChoice let-row>
                          <app-import-row-choice
                            [row]="row"
                            [target]="table.target"
                            [columns]="review.columns()"
                            [readOnly]="review.readOnly()"
                            [inGrid]="wide()"
                            (chosen)="onRowChoice(row, $event)"
                            (writeKey)="editor()?.editField(row.row_ref, $event)"
                          />
                        </ng-template>
                      </app-import-table-editor>
                      @if (creates() || ignoredColumns().length > 0) {
                        <div class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs text-text-secondary md:px-4">
                          @if (creates(); as text) {
                            <div class="min-w-0">
                              <p class="break-words" data-testid="creates">{{ text }}</p>
                              @if (createsMore()) {
                                <button
                                  type="button"
                                  class="rounded-md font-medium text-text-primary underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                                  data-testid="creates-all"
                                  [attr.aria-expanded]="allNames()"
                                  (click)="allNames.set(!allNames())"
                                >
                                  {{ allNames() ? copy.createsLess : copy.createsAll }}
                                </button>
                              }
                            </div>
                          }
                          @if (ignoredColumns().length > 0) {
                            <p data-testid="ignored-columns">{{ copy.ignoredColumns(ignoredColumns()) }}</p>
                          }
                          @if (table.target && !review.readOnly()) {
                            <button
                              type="button"
                              class="inline-flex min-h-8 items-center rounded-md font-semibold text-primary-on-tint underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                              data-testid="change-columns"
                              (click)="openColumns(table.table_id, null)"
                            >
                              {{ copy.changeColumns }}
                            </button>
                          }
                        </div>
                      }
                    } @else if (page.rows.length === 0) {
                      <p class="px-4 py-10 text-center text-sm text-text-secondary">
                        {{ review.filter() === 'all' ? copy.noRowsAtAll : copy.noRows }}
                      </p>
                    }
                  } @else if (table.target && !review.rowsFailed()) {
                    <div class="mx-3 mb-3 h-64 rounded-xl bg-text-secondary/10 motion-safe:animate-pulse md:mx-4" aria-hidden="true"></div>
                  }
                </div>
                @if (viewSource(); as source) {
                  <app-import-page-viewer
                    [isOpen]="viewerOpen()"
                    [page]="viewerPage()"
                    [source]="source"
                    [reader]="reader"
                    [extractedBy]="table.extracted_by"
                    [row]="lookedValues()"
                    [canImprove]="canImprove()"
                    [busy]="review.saving() || asking() === 'improve'"
                    [readOnly]="review.readOnly()"
                    (isOpenChange)="onViewer($event)"
                    (pageChange)="viewerPage.set($event)"
                    (exclude)="excludePage(source.source_id, $event)"
                    (writeByHand)="writeByHand([{ source, page: $event }])"
                    (improve)="askReread('improve', { pages: [{ source_id: source.source_id, n: $event }] })"
                  />
                }
              </div>
            </section>
          </div>
        }

        <!-- What is already answered, what results and where it came from -->
        <div class="more flex min-w-0 flex-col gap-3">
          @if (decided().length > 0) {
            <section class="rounded-2xl border border-border bg-surface p-4" aria-labelledby="import-answered-title" data-testid="answered">
              <h2 id="import-answered-title" class="flex items-center gap-2 text-sm font-bold text-text-primary">
                <app-icon name="check-circle" [size]="16" class="text-success" aria-hidden="true" />
                {{ decidedByVendix() ? copy.recognizedTitle : copy.answeredTitle }}
              </h2>
              <ul class="mt-2 flex flex-col divide-y divide-border">
                @for (line of decidedShown(); track line.decision.id) {
                  <li class="py-2 last:pb-0">
                    @if (reopened() === line.decision.id) {
                      <app-import-decision-card
                        [attr.data-pending]="'decision:' + line.decision.id"
                        [decision]="line.decision"
                        [title]="line.text.title"
                        [busy]="review.saving()"
                        (answer)="onDecide(line.decision, $event)"
                        (correctFile)="correctFileOf(line.decision)"
                      />
                    } @else {
                      <div class="flex items-center justify-between gap-2">
                        <p class="flex min-w-0 flex-col">
                          <span class="text-xs text-text-secondary">{{ line.text.name }}</span>
                          <span class="break-words text-sm font-medium text-text-primary">{{ line.option }}</span>
                        </p>
                        @if (!review.readOnly()) {
                          <app-button
                            class="shrink-0"
                            variant="ghost"
                            size="sm"
                            [attr.data-change]="line.decision.id"
                            [ariaLabel]="copy.changeOf(line.text.name)"
                            (clicked)="reopen(line.decision)"
                            >{{ copy.change }}</app-button
                          >
                        }
                      </div>
                    }
                  </li>
                }
              </ul>
              @if (decidedShown().length < decided().length) {
                <app-button class="mt-1" variant="ghost" size="sm" data-testid="answered-all" (clicked)="decidedOpen.set(true)">{{
                  copy.answeredAll(decided().length)
                }}</app-button>
              }
            </section>
          }

          @if (summaryItems().length > 0) {
            <dl class="flex flex-col gap-2 rounded-2xl border border-border bg-surface p-4" [attr.aria-label]="copy.summaryLabel">
              @for (item of summaryItems(); track item.key) {
                <div class="flex items-start justify-between gap-3" [attr.data-summary]="item.key">
                  <dt class="text-sm text-text-secondary">{{ item.label }}</dt>
                  <dd class="text-right text-sm font-bold tabular-nums text-text-primary">
                    {{ thousands(item.count) }}
                    @if (item.hint) {
                      <span class="block text-xs font-normal text-text-secondary">{{ item.hint }}</span>
                    }
                  </dd>
                </div>
              }
            </dl>
          }
          @if (stock(); as entry) {
            <div class="flex flex-col gap-1 rounded-2xl border border-border bg-surface p-4 text-xs text-text-secondary" data-testid="stock-entry">
              @if (entry.entries) {
                <p class="text-text-primary">{{ entry.entries }}</p>
              }
              @for (line of entry.counts; track $index) {
                <p class="text-text-primary" data-testid="stock-count">{{ line }}</p>
              }
              @if (entry.withoutCost) {
                <p>{{ entry.withoutCost }}</p>
              }
              @if (entry.withoutLocation) {
                <p class="flex items-center gap-1.5 text-warning" data-testid="without-location">
                  <app-icon name="alert-triangle" [size]="12" aria-hidden="true" />
                  {{ entry.withoutLocation }}
                </p>
              }
            </div>
          }

          <app-import-files-panel
            [sources]="review.view()?.sources ?? []"
            [tables]="review.view()?.tables ?? []"
            [localFiles]="localFiles()"
            [modules]="moduleOptions"
            [busy]="review.saving()"
            [readOnly]="review.readOnly()"
            (filesAdded)="run.addFiles($event)"
            (removeSource)="run.removeSource($event)"
            (removeLocal)="run.removeFile($event)"
            [divided]="!!review.view()?.split || rowLimitCard()"
            [splitting]="run.busy() === 'split'"
            [registering]="review.registering()"
            (importSheet)="review.setTarget($event.table_id, $event.target)"
            (split)="run.split()"
            (fileCorrected)="run.addFiles([$event.file], $event.source_id)"
            (writeByHand)="writeByHand(pagesOf($event))"
            (registerDocument)="review.registerDocument($event)"
          />

          <app-import-relations-map
            [tables]="review.tables()"
            [relations]="review.view()?.relations ?? []"
            [linksOnly]="many()"
            [readOnly]="review.readOnly()"
            (openTable)="showTable($event)"
            (relate)="openRelations()"
          />
        </div>
      </div>

      <p class="sr-only" role="status" data-testid="saved">{{ review.announcement() }}</p>

      <!-- What comes next, outside of the rows -->
      @if (!review.readOnly() && !allOut()) {
        <app-import-action-bar role="group" [attr.aria-label]="copy.barLabel">
          <div class="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
            <p
              class="flex items-center gap-1.5 text-sm font-semibold"
              [class]="summary().errors > 0 ? 'text-error' : 'text-text-secondary'"
              aria-live="polite"
              data-testid="counters"
            >
              <app-icon
                [name]="summary().errors > 0 ? 'alert-circle' : decisionCount() > 0 ? 'help-circle' : otherBlockers().length > 0 ? 'alert-triangle' : 'check-circle'"
                [size]="16"
                class="shrink-0"
                aria-hidden="true"
              />
              <span>{{ copy.counters(summary().errors, decisionCount(), otherBlockers().length) }}</span>
            </p>
            @if (aiRun(); as view) {
              <app-import-ai-usage-chip [run]="view" (topupPurchased)="run.refresh()" />
            }
          </div>
          @if (canDiscard()) {
            <app-button
              class="shrink-0"
              variant="ghost"
              size="sm"
              [iconOnlyMobile]="true"
              [ariaLabel]="discardLabel"
              (clicked)="run.discardOpen.set(true)"
            >
              <app-icon slot="icon" name="trash-2" [size]="14" />
              {{ copy.discardOther }}
            </app-button>
          }
          <!-- On a phone the two ways on go in their own row, so the bar takes little of the screen. -->
          <span class="w-full sm:hidden" aria-hidden="true"></span>
          @if (blockers().length > 0 || summary().errors > 0) {
            <app-button class="shrink-0" variant="outline" size="sm" [ariaLabel]="copy.nextPending" (clicked)="nextPending()">
              <app-icon slot="icon" name="arrow-right" [size]="14" />
              {{ copy.nextWord }}<span class="hidden sm:inline">&ngsp;{{ copy.pendingWord }}</span>
            </app-button>
          }
          <app-button
            class="min-w-0 flex-1 sm:w-auto sm:flex-none"
            variant="primary"
            [fullWidth]="true"
            customClasses="!h-11"
            [loading]="run.busy() === 'analyze'"
            data-testid="primary"
            (clicked)="onPrimary()"
          >
            <app-icon slot="icon" [name]="primaryIcons[primary().kind]" [size]="16" />
            {{ primary().label }}
          </app-button>
        </app-import-action-bar>
      } @else if (canDiscard()) {
        <div class="flex justify-end">
          <app-button variant="ghost" size="sm" (clicked)="run.discardOpen.set(true)">
            <app-icon slot="icon" name="trash-2" [size]="14" />
            {{ discardLabel }}
          </app-button>
        </div>
      }
    </div>

    <app-import-column-mapper
      [(isOpen)]="columnsOpen"
      [columns]="review.columns()"
      [decisions]="tableDecisions()"
      [focusColumn]="focusColumn()"
      [busy]="review.saving()"
      [readOnly]="review.readOnly()"
      [resetKey]="review.refused()"
      [rows]="review.rows()?.rows ?? []"
      [canImprove]="canImprove() && review.table()?.extracted_by !== 'manual'"
      (adjust)="adjust($event)"
      (undoSplit)="undoSplit($event)"
      (improve)="improveTable()"
      (fieldChange)="onColumn($event)"
      (decide)="review.decide($event.decision, $event.answer.value, $event.answer.typed)"
    />
    <app-import-bulk-value-modal
      [(isOpen)]="valueOpen"
      [field]="valueGroup()?.label ?? ''"
      [spec]="valueField()"
      [count]="valueGroup()?.count ?? null"
      (applied)="applyValue($event)"
    />
    <app-import-relation-modal
      [(isOpen)]="relationsOpen"
      [table]="review.table()"
      [tables]="review.tables()"
      [columns]="review.allColumns()"
      [relations]="review.view()?.relations ?? []"
      [busy]="review.saving()"
      [readOnly]="review.readOnly()"
      [counter]="relationCounter"
      (saved)="saveRelation($event)"
    />
    <app-import-manual-entry
      [(isOpen)]="manualOpen"
      [pages]="manualPages()"
      [modules]="moduleOptions"
      [reader]="reader"
      [busy]="review.saving()"
      (started)="startManual($event)"
    />
    @if (reread(); as ask) {
      <app-import-reread-confirm
        [preview]="ask.preview"
        [kind]="ask.kind"
        [available]="review.view()?.ai_consent?.available ?? null"
        (confirmed)="confirmReread(ask)"
        (closed)="reread.set(null)"
      />
    }
    @if (losing(); as ask) {
      <app-import-edits-lost-confirm
        [by]="ask.by"
        [edits]="ask.edits"
        (confirmed)="losing.set(null); ask.go()"
        (closed)="losing.set(null)"
      />
    }
    @if (discarding(); as other) {
      <app-confirmation-modal
        [isOpen]="true"
        [title]="copy.discardOtherOf(other.number)"
        [message]="discardMessage"
        [confirmText]="copy.discardOther"
        [cancelText]="copy.cancel"
        confirmVariant="danger"
        (confirm)="discardOther(other)"
        (cancel)="discarding.set(null)"
        (dismissed)="discarding.set(null)"
      />
    }
  `,
  styles: `
    /* Questions first on a phone and for the keyboard; from a wide screen on, beside a large table. */
    .layout {
      display: grid;
      gap: 1rem;
      align-items: start;
      grid-template-columns: minmax(0, 1fr);
      grid-template-areas: 'ask' 'rows' 'more';
    }

    .ask {
      grid-area: ask;
    }

    .ask:empty {
      display: none;
    }

    .rows-area {
      grid-area: rows;
    }

    .more {
      grid-area: more;
    }

    /* Vex takes the place of the icon. */
    .with-vex ::ng-deep .empty-state-icon {
      display: none;
    }

    /* The original document takes the place of a third of the rows. */
    .viewer-grid {
      grid-template-columns: minmax(0, 2fr) minmax(0, 1fr);
    }

    @media (min-width: 1280px) {
      .layout--rows {
        grid-template-columns: minmax(0, 1fr) 20rem;
        grid-template-rows: auto 1fr;
        grid-template-areas: 'rows ask' 'rows more';
      }
    }
  `,
})
export class ReviewStepComponent {
  readonly run = inject(ImportRunStore);
  readonly review = inject(ReviewStore);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly currency = inject(CurrencyFormatService);
  private readonly toast = inject(ToastService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly router = inject(Router);
  readonly editor = viewChild(ImportTableEditorComponent);
  readonly files = viewChild(ImportFilesPanelComponent);
  readonly wide = inject(IMPORT_WIDE_SCREEN);
  readonly panel = inject(IMPORT_PANEL_SCREEN);

  /** Nothing blocks the primary: whoever confirms (u5-04a) takes it from here. */
  readonly confirmRequested = output<'load' | 'save_only'>();

  readonly copy = IMPORT_REVIEW_COPY;
  readonly targetLabels = IMPORT_TARGET_LABELS;
  readonly actionLabels = IMPORT_ACTION_LABELS;
  readonly discardLabel = IMPORT_COMMON_COPY.discard;
  readonly discardMessage = IMPORT_COMMON_COPY.discardConfirmMessage;
  readonly importsRoute = IMPORTS_BASE_ROUTE;
  readonly canCreateAccount = importTargetEnabled('chart_of_accounts');
  readonly primaryIcons = { analyze: 'arrow-right', save: 'save', load: 'upload', assistant: 'arrow-right' } as const;
  readonly thousands = importThousands;
  readonly groupError = importGroupError;
  readonly panelId = 'import-review-table';

  readonly moduleOptions: SelectorOption[] = IMPORT_TARGET_KEYS.filter(importTargetEnabled).map((target) => ({
    value: target,
    label: IMPORT_TARGET_LABELS[target],
  }));
  readonly moduleChoices: SelectorOption[] = [...this.moduleOptions, { value: NO_TARGET, label: this.copy.moduleNone }];

  // ─── Draft ────────────────────────────────────────────────────────────────

  readonly expiresText = computed(() => {
    const expires = this.review.view()?.expires_at;
    if (!expires) return '';
    const [date, time] = formatStoreDateTime(expires, this.settings.timezone()).split(' ');
    return `${importShortDate(date, this.today())}, ${time}`;
  });
  readonly expiresSoon = computed(() => {
    const expires = this.review.view()?.expires_at;
    return !!expires && new Date(expires).getTime() - Date.now() < TWO_HOURS_MS;
  });

  /** A stored file is already in «Archivos»; here only the ones on their way or refused. */
  readonly localFiles = computed(() => this.run.files().filter((file) => file.status !== 'uploaded'));

  // ─── Summary ──────────────────────────────────────────────────────────────

  readonly summary = computed(() => {
    const view = this.review.view();
    return importReviewSummary({ tables: view?.tables ?? [], missing_permissions: view?.missing_permissions });
  });

  /** Several modules: first all of them, then the rows of the one the person opens. */
  readonly many = computed(() => this.review.tables().length > 1);
  private readonly inTable = signal(false);
  readonly panorama = computed(() => this.many() && !this.inTable());
  readonly modulesInOrder = computed(() => {
    const view = this.review.view();
    const known = this.review.tables().filter((table) => !!table.target);
    const unknown = this.review.tables().filter((table) => !table.target);
    return view ? [...importInLoadOrder(view, known, (table) => table.target as ImportTargetKey), ...unknown] : [];
  });
  /** What the file brings and has no rows to review here. */
  readonly leftTables = computed(() => {
    const loads = new Set(this.review.tables().map((table) => table.table_id));
    return (this.review.view()?.tables ?? []).filter((table) => !loads.has(table.table_id));
  });
  /** Accounting sheets kept in consultation-only for the next delivery (QUI-1471 B1). */
  readonly accountingDeferredNotice = computed(() => {
    const kinds = [
      ...new Set(
        (this.review.view()?.tables ?? [])
          .filter(isAccountingDeferredTable)
          .map((table) => IMPORT_TARGET_LABELS[table.deferred_kind!]),
      ),
    ];
    if (kinds.length === 0) return null;
    const names = kinds.length < 2 ? kinds[0] : `${kinds.slice(0, -1).join(', ')} y ${kinds[kinds.length - 1]}`;
    return this.copy.accountingScopeNotice(names);
  });
  /** Modules with something that keeps them from loading: the same list that stops «Cargar». */
  readonly waitingTables = computed<ReadonlySet<string>>(
    () =>
      new Set([
        ...this.open().flatMap((decision) => (decision.table_id ? [decision.table_id] : [])),
        ...this.blockers().flatMap(({ module }) => (module ? [module] : [])),
      ]),
  );
  readonly panoramaHint = computed(() =>
    this.copy.foundInHint(
      this.review.view()?.sources.length ?? 0,
      this.review.tables().reduce((sum, table) => sum + table.counts.total, 0),
    ),
  );

  /** «Encontré 8 productos». */
  readonly title = computed(() => {
    const table = this.review.table();
    if (this.panorama()) {
      const tables = this.review.tables();
      // Three sheets of products are one module; one nobody knows is none yet.
      if (tables.some(({ target }) => !target)) return this.copy.foundTables(tables.length);
      return this.copy.foundIn(new Set(tables.map(({ target }) => target)).size);
    }
    if (!table?.target || table.counts.total === 0) return this.copy.title;
    if (this.many()) return IMPORT_TARGET_LABELS[table.target];
    return this.copy.found(table.counts.total, table.target);
  });

  readonly canDiscard = computed(() => {
    const view = this.review.view();
    return !!view && canDiscardImport(view);
  });

  readonly summaryItems = computed<SummaryItem[]>(() => {
    const sum = this.summary();
    const labels = this.copy.summary;
    const leftOut = sum.errors + sum.excluded + sum.skipped + sum.left_out + sum.kept + sum.out_of_scope;
    const kept = importChoicesOn() ? this.copy.keptHint : '';
    const items: SummaryItem[] = [
      { key: 'create', label: labels.create, count: sum.create, hint: '' },
      { key: 'update', label: labels.update, count: sum.update, hint: '' },
      { key: 'replace', label: labels.replace, count: sum.replace, hint: '' },
      { key: 'existing', label: labels.existing, count: sum.existing, hint: kept },
      { key: 'possible', label: labels.possible, count: sum.possible, hint: kept },
      {
        key: 'other_store',
        label: labels.other_store,
        count: sum.other_store,
        hint: sum.other_store ? this.copy.otherStoreSummary(sum.other_store) : '',
      },
      {
        key: 'left_out',
        label: labels.left_out,
        count: leftOut,
        hint: this.copy.leftOutParts({
          errors: sum.errors,
          excluded: sum.excluded,
          skipped: sum.skipped,
          leftOut: sum.left_out,
          kept: sum.kept,
          outOfScope: sum.out_of_scope,
        }),
      },
    ];
    // «Se crean» always answers, even with 0; the rest only when there is any.
    return this.allOut() ? [] : items.filter((item) => item.key === 'create' || item.count > 0);
  });

  /** Every table is out of reach: the screen only offers to keep the file. */
  readonly allOut = computed(() => {
    const view = this.review.view();
    return (
      !!view && view.tables.length > 0 && view.tables.every(importTableStaysOut) && this.pendingAnalysis().length === 0 && !this.rowLimits().length
    );
  });
  /** Nothing loads: the file is only kept, and the server asks for no required column nor account. */
  readonly saveOnly = computed(() => this.review.view()?.confirm_mode === 'save_only');
  readonly nothingToLoad = computed(
    () => this.saveOnly() && this.pendingAnalysis().length === 0 && this.primary().kind !== 'assistant',
  );
  readonly nothingText = computed(() => {
    const sum = this.summary();
    return this.copy.nothingToLoad(
      this.copy.nothingReasons({
        existing: sum.existing + sum.possible + sum.other_store,
        kept: sum.kept,
        outOfScope: sum.out_of_scope,
        errors: sum.errors,
        leftOut: sum.excluded + sum.skipped + sum.left_out,
      }),
    );
  });

  readonly sameNameModules = computed(() => importModulesAcrossFiles(this.review.view()?.tables ?? []));

  readonly stock = computed(() => {
    const entry = this.review.view()?.stock_entry;
    if (!entry) return null;
    const account = (value: { code: string; name: string } | null): string => (value ? `${value.code} ${value.name}` : '');
    const entries =
      entry.applies && !entry.block && entry.entries_count > 0
        ? this.copy.stockEntries(
            entry.entries_count,
            this.currency.format(entry.total),
            account(entry.debit_account),
            account(entry.credit_account),
          )
        : null;
    const costless = entry.without_cost + (entry.counts?.without_cost ?? 0);
    const withoutCost = entry.applies && costless > 0 ? this.copy.stockWithoutCost(costless) : null;
    const withoutLocation = entry.without_location > 0 ? this.copy.stockWithoutLocation(entry.without_location) : null;
    const counts = (['surplus', 'shrinkage'] as const).flatMap((kind) => {
      const side = entry.applies && !entry.block ? entry.counts?.[kind] : undefined;
      if (!side?.entries_count) return [];
      return [
        this.copy.stockCountEntries(
          kind,
          side.entries_count,
          this.currency.format(side.total),
          account(side.debit_account),
          account(side.credit_account),
        ),
      ];
    });
    return entries || withoutCost || withoutLocation || counts.length > 0
      ? { entries, withoutCost, withoutLocation, counts }
      : null;
  });

  // ─── Strips ───────────────────────────────────────────────────────────────

  readonly subscriptionOff = computed(() => this.review.view()?.needs_input_reason === 'subscription_state');
  readonly stockBlock = computed(() =>
    this.saveOnly() ? null : (this.review.view()?.stock_entry?.block ?? null),
  );
  readonly permissions = computed(() =>
    (this.review.view()?.missing_permissions ?? []).map((missing) => ({
      key: `permission:${missing.table_id}:${missing.column ?? ''}`,
      missing,
      text: missing.column
        ? this.copy.noPermissionColumn(importColumnHeader(missing.column, this.review.allColumns()[missing.table_id]))
        : this.copy.noPermission(IMPORT_TARGET_LABELS[missing.target]),
    })),
  );
  private readonly rowLimits = computed(() => importRowLimited(this.review.view()));
  private readonly pendingAnalysis = computed(() =>
    importPendingAnalysis(this.review.view()?.sources ?? [], !!this.review.view()?.split),
  );

  // ─── Parts, pages and AI ──────────────────────────────────────────────────

  readonly part = computed(() => {
    const split = this.review.view()?.split;
    if (!split) return null;
    return {
      label: this.copy.part(split.part, split.total),
      // Of several, the one before; the progress of all of them opens the rest.
      sibling: split.siblings.find((sibling) => (split.periods ? sibling.part === split.blocked_by_part : sibling.part !== split.part)) ?? null,
    };
  });
  readonly blockedByPart = computed(() => this.review.view()?.split?.blocked_by_part ?? null);
  /** The list the person came from goes with them to the other import. */
  readonly returnParams = computed(() => ({ return: this.run.returnTo() ?? undefined }));

  readonly aiUnavailable = computed(() => this.review.view()?.needs_input_reason === 'ai_unavailable');
  readonly unread = computed(() => importUnreadPages(this.review.view()?.sources ?? []));
  /** «Seguir sin IA» takes the pages out of the wait; they can still be written in this visit. */
  private readonly skipped = signal<readonly { source_id: number; page: number }[]>([]);
  readonly withoutAi = computed<ImportManualPage[]>(() => {
    const view = this.review.view();
    if (!view || view.ai_plan_enabled || !this.withPages()) return [];
    const done = new Set(
      view.tables.filter((table) => table.extracted_by === 'manual').map((table) => `${table.source_id}:${importTablePage(table)}`),
    );
    const skipped = this.skipped().flatMap(({ source_id, page }) => {
      const source = view.sources.find((entry) => entry.source_id === source_id);
      return source && !source.pages_unread.includes(page) ? [{ source, page }] : [];
    });
    return [...this.unread(), ...skipped].filter(({ source, page }) => !done.has(`${source.source_id}:${page}`));
  });
  private readonly withPages = computed(() => (this.review.view()?.sources ?? []).some((source) => importHasPages(source)));

  readonly failedPages = computed(() => this.problems('pages_failed_ai', this.copy.failedPages));
  readonly rereadFailed = computed(() => this.problems('pages_reread_failed', this.copy.rereadFailed));
  readonly failedManual = computed<ImportManualPage[]>(() =>
    (this.review.view()?.sources ?? []).flatMap((source) => source.pages_failed_ai.map(({ page }) => ({ source, page }))),
  );
  readonly emptyManual = computed(() =>
    this.review
      .tables()
      .filter(importEmptyManual)
      .map((table) => {
        const page = importTablePage(table) ?? 1;
        const file = this.sourceOf(table.source_id)?.file_name ?? '';
        return {
          table_id: table.table_id,
          source_id: table.source_id,
          page,
          /** It has a row waiting, still without data. */
          blank: table.counts.total > 0,
          text: this.copy.emptyManual(importPageList([page]), file),
        };
      }),
  );

  /** The AI line: only while the importer uses AI and this import has something to say (D21). */
  readonly aiRun = computed(() => {
    const view = this.review.view();
    if (!view || !importAiOn()) return null;
    return view.counters.ai_tokens > 0 || !!view.ai_consent || !!view.classifier_estimate || this.withPages() ? view : null;
  });

  // ─── Decisions ────────────────────────────────────────────────────────────

  /** Of the run, or of a table that loads: nobody has to answer about a sheet left out. */
  private readonly decisions = computed<ImportDecisionView[]>(() => {
    const ids = new Set(this.review.tables().map((table) => table.table_id));
    return (this.review.view()?.decisions ?? []).filter((decision) => !decision.table_id || ids.has(decision.table_id));
  });
  private readonly open = computed(() => this.decisions().filter((decision) => decision.status === 'open'));

  /** The file could not be divided (`null` is «may be possible», §12.1): its card has the ways out, instead of the notice in «Archivos». */
  readonly rowLimitCard = computed(
    () =>
      this.open().some((decision) => decision.kind === 'row_limit') &&
      this.rowLimits().every((source) => source.row_limit?.can_split !== null),
  );

  readonly openCards = computed(() =>
    this.open()
      .filter((decision) => !importIsActionDecision(decision) && !importIsColumnDecision(decision))
      .map((decision) => ({ decision, text: this.textOf(decision) })),
  );

  /** `row_limit` has its own notice in «Archivos» while the file can be divided. */
  readonly actionCards = computed<ActionCard[]>(() =>
    this.open()
      .filter((decision) => importIsActionDecision(decision) && (decision.kind !== 'row_limit' || this.rowLimitCard()))
      .map((decision) => ({
        id: decision.id,
        title: this.textOf(decision).title,
        kind: decision.kind,
        large: decision.kind === 'row_limit' ? (this.rowLimits()[0]?.row_limit?.large_options ?? []) : [],
        source_id: this.rowLimits()[0]?.source_id ?? this.review.view()?.sources[0]?.source_id ?? null,
        runs: Array.isArray(decision.details?.['runs']) ? (decision.details['runs'] as ActionCard['runs']) : [],
      })),
  );

  readonly pendingColumns = computed<PendingColumns[]>(() => {
    const byTable = new Map<string, ImportDecisionView[]>();
    for (const decision of this.open()) {
      if (!importIsColumnDecision(decision) || !decision.table_id || !decision.column) continue;
      byTable.set(decision.table_id, [...(byTable.get(decision.table_id) ?? []), decision]);
    }
    return [...byTable].map(([table_id, list]) => {
      const refs = [...new Set(list.map((decision) => decision.column as string))];
      const columns = this.review.allColumns()[table_id];
      return {
        table_id,
        first: refs[0],
        text: this.copy.pendingColumns(
          refs.length,
          refs.map((ref) => importColumnHeader(ref, columns)),
        ),
        ignorable: list.filter((decision) => decision.kind === 'column').map((decision) => decision.column as string),
      };
    });
  });

  /** Everything to answer, in the order it is solved. */
  readonly questions = computed<Question[]>(() => [
    ...this.actionCards().map((action) => ({ key: `decision:${action.id}`, module: '', action })),
    ...this.openCards().map((card) => ({
      key: `decision:${card.decision.id}`,
      module: this.moduleOf(card.decision.table_id),
      card,
    })),
    ...this.pendingColumns().map((columns) => ({
      key: `columns:${columns.table_id}`,
      module: this.moduleOf(columns.table_id),
      columns,
    })),
  ]);
  /** The question asked for, or the first one while nobody asks for another. Once answered, the one that followed it. */
  private readonly asked = linkedSignal<readonly Question[], string | null>({
    source: this.questions,
    computation: (questions, previous) => {
      const key = previous?.value ?? null;
      if (!key || questions.some((question) => question.key === key)) return key;
      const at = previous!.source.findIndex((question) => question.key === key);
      const left = new Set(questions.map((question) => question.key));
      return previous!.source.slice(at + 1).find((question) => left.has(question.key))?.key ?? null;
    },
  });
  readonly questionIndex = computed(() =>
    Math.max(
      0,
      this.questions().findIndex((question) => question.key === this.asked()),
    ),
  );
  readonly question = computed<Question | null>(() => this.questions()[this.questionIndex()] ?? null);
  readonly decisionCount = computed(() => this.questions().length);
  readonly mood = computed(() => {
    const errors = this.summary().errors > 0;
    if (this.question()) return { title: '', hint: errors ? this.copy.thenErrorsHint : this.copy.questionsHint };
    // A missing column is in red in its table; the other ones are notices.
    if (this.otherBlockers().some((pending) => !pending.table_id)) return { title: this.copy.fixTitle, hint: this.copy.blockedHint };
    if (errors || this.blockers().length > 0) return { title: this.copy.fixTitle, hint: this.copy.errorsHint };
    if (this.saveOnly()) return { title: this.copy.nothingTitle, hint: this.copy.nothingHint };
    return { title: this.copy.readyTitle, hint: this.copy.readyHint };
  });

  readonly decided = computed(() =>
    this.decisions()
      .filter((decision) => decision.status === 'resolved' && !!decision.chosen && decision.kind !== 'column' && !importIsActionDecision(decision))
      .map((decision) => ({
        decision,
        text: this.textOf(decision),
        option: importOptionLabel(decision, decision.chosen ?? ''),
      })),
  );
  readonly decidedByVendix = computed(() => this.decided().every((line) => line.decision.chosen_by === 'suggested'));
  readonly decidedOpen = signal(false);
  readonly decidedShown = computed(() => (this.decidedOpen() ? this.decided() : this.decided().slice(0, DECIDED_SHOWN)));
  /** Decision whose card «Cambiar» opened in its place. */
  readonly reopened = signal<string | null>(null);

  readonly tableDecisions = computed(() =>
    this.decisions().filter((decision) => decision.table_id === this.review.table()?.table_id),
  );
  readonly undecided = computed<ReadonlySet<string>>(
    () =>
      new Set(
        this.tableDecisions()
          .filter((decision) => decision.status === 'open' && !!decision.column)
          .map((decision) => decision.column as string),
      ),
  );

  // ─── Table ────────────────────────────────────────────────────────────────

  private readonly tableId = computed(() => this.review.table()?.table_id ?? null);
  readonly tableName = computed(() => {
    const table = this.review.table();
    return table ? importTableName(table, this.review.view()?.sources ?? []) : '';
  });

  readonly tabs = computed<ScrollableTab[]>(() => {
    const tables = this.review.tables();
    const sources = this.review.view()?.sources ?? [];
    return tables.map((table) => {
      const name = importTableName(table, sources);
      const label = table.target ? IMPORT_TARGET_LABELS[table.target] : name;
      // Two sheets of the same module are told apart by their name.
      const repeated = tables.filter((other) => other.target === table.target).length > 1;
      return {
        id: table.table_id,
        label: this.copy.tableTab(repeated && table.target ? `${label} · ${name}` : label, table.counts.total, table.counts.error),
        icon: table.target ? IMPORT_TARGET_ICONS[table.target] : 'help-circle',
      };
    });
  });

  readonly notices = computed(() => {
    const table = this.review.table();
    if (!table) return [];
    const lines: { icon: string; text: string }[] = [];
    const detected = importDetectedText(table);
    const truncated = importTruncatedText(table);
    if (detected) lines.push({ icon: 'check-circle', text: detected });
    for (const { key, params } of table.notices ?? []) {
      switch (key) {
        case 'imports.notice.columns_truncated':
          if (truncated) lines.push({ icon: 'alert-triangle', text: truncated });
          break;
        case 'imports.notice.supplier_column_not_loaded':
          lines.push({ icon: 'info', text: this.copy.supplierColumn });
          break;
        case 'imports.notice.price_total':
          if (params?.['columns']) lines.push({ icon: 'alert-triangle', text: this.copy.priceTotal(params['columns']) });
          break;
        case 'imports.notice.price_tax':
          if (params?.['columns']) lines.push({ icon: 'alert-triangle', text: this.copy.priceTax(params['columns']) });
          break;
        case 'imports.notice.count_used':
          if (params?.['used'] && params['columns']) lines.push({ icon: 'info', text: this.copy.countUsed(params['used'], params['columns']) });
          break;
        case 'imports.notice.file_brings_target': {
          const target = params?.['target'];
          const module = isImportTargetKey(target) ? IMPORT_TARGET_LABELS[target] : target;
          if (module) lines.push({ icon: 'info', text: this.copy.bringsTarget(module) });
          break;
        }
        case 'imports.notice.remembered':
          if (params?.['date']) lines.push({ icon: 'history', text: this.copy.remembered(this.shortDate(params['date'])) });
          break;
        case 'imports.notice.opening_totals':
          if (params) {
            lines.push({
              icon: params['difference'] === '0' ? 'check-circle' : 'alert-triangle',
              text: this.copy.openingTotals(params['debits'], params['credits'], params['difference']),
            });
          }
          break;
        case 'imports.notice.doubtful_format':
          lines.push({ icon: 'alert-triangle', text: this.copy.doubtfulFormat });
          break;
        // The server writes them: how many entries load, who shares the books, what waits to be counted.
        case 'imports.notice.journal_entries':
        case 'imports.notice.organization_accounting':
        case 'imports.notice.wallet_flow_off':
        case 'imports.notice.layaway_flow_off':
          if (params?.['message']) lines.push({ icon: 'alert-triangle', text: params['message'] });
          break;
        // Who hears of the future bookings, and what they bring paid in advance.
        case 'imports.notice.bookings':
          if (params?.['message']) lines.push({ icon: 'info', text: params['message'] });
          break;
        case 'imports.notice.initial_stock_waiting':
        case 'imports.notice.initial_stock_missing':
        case 'imports.notice.initial_stock_elsewhere':
        case 'imports.notice.inventory_other_accounts':
          if (params?.['message']) lines.push({ icon: 'alert-triangle', text: params['message'] });
          break;
      }
    }
    // «Reemplazar» clears what comes empty, but not what nobody said which data it is.
    if (importReplacedRows(table) > 0) {
      for (const { header, empty_of } of this.review.columns()?.columns ?? []) {
        if (empty_of) lines.push({ icon: 'info', text: this.copy.emptyNotCleared(header, empty_of.label) });
      }
    }
    return lines;
  });

  /** «Cuadre de apertura»: it is not in the file, so it goes after its rows and in no filter (D16). */
  readonly addedLine = computed<ImportAddedLine | null>(() => {
    const params = this.review.table()?.notices?.find((notice) => notice.key === 'imports.notice.opening_plug')?.params;
    if (!params || this.review.filter() !== 'all') return null;
    const [code, ...name] = params['account'].split(' ');
    return {
      name: params['line'],
      values: {
        account_code: code,
        account_name: name.join(' '),
        [params['side'].startsWith('d') ? 'debit' : 'credit']: `$${params['amount']}`,
      },
      detail: this.copy.plug.side(params['amount'], params['side']),
    };
  });

  /** «Se creará» beside the supplier of the document. */
  readonly createsSupplier = computed(() =>
    this.tableDecisions().some(({ kind, status, chosen }) => kind === 'supplier' && status === 'resolved' && chosen === CREATE_SUPPLIER),
  );

  /** The person says what to do with the repeated rows of this table (§18.4.3). */
  readonly choosable = computed(() => importChoosable(this.review.table()?.target ?? null));

  readonly movements = computed<SelectorOption[]>(() => {
    const target = this.review.table()?.target;
    if (!target) return [];
    return IMPORT_TARGET_MOVEMENTS[target]
      .filter((movement) => importMovementEnabled(movement))
      .map((movement) => ({ value: movement, label: IMPORT_MOVEMENT_LABELS[movement] }));
  });
  /** Nothing is chosen beforehand while its card waits (§14.4 «Qué hacer»). */
  readonly movement = computed(() =>
    this.tableDecisions().some((decision) => decision.kind === 'movement' && decision.status === 'open')
      ? null
      : (this.review.table()?.movement ?? null),
  );

  /** Only the file is kept: no column is missed. An assistant does need them. */
  readonly columnsOptional = computed(() => this.saveOnly() && this.review.table()?.delivery !== 'assistant');
  readonly missingColumns = computed(() => {
    const columns = this.review.columns();
    return (columns?.fields ?? []).filter((field) => columns?.required_missing.includes(field.key));
  });
  /** Categories and brands the rows on screen create, each name once. */
  private readonly createdNames = computed(() => {
    const byNoun = new Map<string, Set<string>>();
    for (const row of this.review.rows()?.rows ?? []) {
      if (row.excluded) continue;
      for (const issue of row.issues) {
        const created = importCreatedReference(issue);
        if (created) byNoun.set(created.noun, (byNoun.get(created.noun) ?? new Set()).add(created.name));
      }
    }
    return [...byNoun].map(([noun, names]) => ({ noun, names: [...names] }));
  });
  readonly allNames = signal(false);
  readonly createsMore = computed(() => this.createdNames().some(({ names }) => names.length > IMPORT_CREATES_SHOWN));
  /** «También se crean la categoría «Lácteos» y la marca «Prueba»». */
  readonly creates = computed(() => {
    const page = this.review.rows();
    if (!page || this.createdNames().length === 0) return '';
    return this.copy.creates(this.createdNames(), {
      everything: this.review.filter() === 'all' && page.total <= page.rows.length,
      allNames: this.allNames(),
    });
  });
  readonly ignoredColumns = computed(
    () =>
      (this.review.columns()?.columns ?? []).flatMap((column, index) =>
        column.field === null && !this.undecided().has(column.column) ? [column.header || this.copy.columnUnnamed(index + 1)] : [],
      ),
  );

  // ─── Document of the table ────────────────────────────────────────────────

  readonly hasDocument = computed(() => {
    const table = this.review.table();
    const check = table?.document_check;
    return (
      (table?.document_header?.fields.length ?? 0) > 0 ||
      (check?.header_doubts.length ?? 0) > 0 ||
      check?.total?.balanced === false ||
      check?.debit_credit?.balanced === false
    );
  });
  /** The file of the open table, when it has pages to look at. */
  readonly viewSource = computed(() => {
    const source = this.sourceOf(this.review.table()?.source_id);
    return importHasPages(source) ? (source ?? null) : null;
  });
  readonly tablePage = computed(() => {
    const table = this.review.table();
    const first = this.review.rows()?.rows.map((row) => importRowPage(row.row_ref)).find((page) => page !== null);
    return (table && importTablePage(table)) ?? first ?? 1;
  });
  readonly relationCounter: ImportRelationCounter = (tableId, relation) => this.review.relationCounts(tableId, relation);
  readonly reader: ImportPageReader = (source, page) => this.review.readPage(source, page);
  readonly viewerOpen = signal(false);
  readonly viewerPage = signal(1);
  private readonly looked = signal<ImportReviewRow | null>(null);
  readonly lookedValues = computed(() => (this.looked()?.cells ?? []).map((cell) => cell.value));
  readonly canImprove = computed(
    () => !!this.review.view()?.ai_plan_enabled && importAiOn() && !!this.viewSource() && !this.aiUnavailable(),
  );
  readonly tableRelated = computed(() =>
    (this.review.view()?.relations ?? []).some((relation) => relation.from_table_id === this.review.table()?.table_id),
  );

  readonly relationsOpen = signal(false);
  readonly manualOpen = signal(false);
  readonly manualPages = signal<readonly ImportManualPage[]>([]);
  /** A row just added: it is written as soon as its page arrives. */
  private readonly wantedRow = signal<string | null>(null);
  /** Data that go into a row just added. */
  private prefill: Readonly<Record<string, string>> | null = null;
  readonly reread = signal<RereadAsk | null>(null);
  readonly asking = signal<ImportRereadKind | null>(null);
  readonly losing = signal<EditsLostAsk | null>(null);
  private countingEdits = false;
  readonly discarding = signal<ActionCard['runs'][number] | null>(null);

  readonly columnsOpen = signal(false);
  readonly focusColumn = signal<string | null>(null);
  readonly valueOpen = signal(false);
  readonly valueGroup = signal<ImportErrorGroup | null>(null);
  readonly valueField = computed<ImportReviewField | null>(
    () => this.review.columns()?.fields.find((field) => field.key === this.valueGroup()?.field) ?? null,
  );

  /** «Siguiente pendiente» asked for a row to fix and its page is still coming. */
  private readonly wantsError = signal(false);

  constructor() {
    // Another file or sheet was analyzed meanwhile: the person goes on in the table they were in.
    const before = this.run.tableOnScreen();
    if (before && this.review.tables().some((table) => table.table_id === before)) this.openRows(before);
    effect(() => {
      const table = this.tableId();
      if (!table) return;
      const only = !this.many();
      const open = only || this.inTable();
      untracked(() => {
        if (only) this.openRows(table);
        this.run.tableOnScreen.set(open ? table : null);
      });
    });
    effect(() => {
      if (!this.wantsError() || !this.review.rowsCurrent()) return;
      untracked(() => this.wantsError.set(false));
      this.afterRender(() => this.editor()?.focusFirstError());
    });
    // Written by hand from «Analizando»: the table goes on here.
    effect(() => {
      const manual = this.run.manualTable();
      if (!manual || !this.review.tables().some((table) => table.table_id === manual.table_id)) return;
      untracked(() => {
        this.run.manualTable.set(null);
        this.openRows(manual.table_id);
        this.wantedRow.set(manual.row_ref);
      });
    });
    effect(() => {
      const wanted = this.wantedRow();
      const rows = this.review.rows()?.rows;
      const row = wanted && (wanted === FIRST_ROW ? rows?.[0] : rows?.find((entry) => entry.row_ref === wanted));
      if (!row || !this.review.columns()) return;
      const filled = untracked(() => {
        this.wantedRow.set(null);
        return this.fillRow(row);
      });
      if (!filled) {
        this.afterRender(() => this.editor()?.writeRow(row.row_ref));
        return;
      }
      // It opens once its data are in, unless the person already went on with something else.
      const tableId = untracked(this.tableId);
      void filled.then(() => {
        if (this.tableId() === tableId && !this.editor()?.editing()) this.wantedRow.set(row.row_ref);
      });
    });
    // Another table is another document: the page on screen is the one it was read from.
    effect(() => {
      if (!this.tableId()) return;
      untracked(() => {
        this.looked.set(null);
        this.viewerPage.set(this.tablePage());
      });
    });
  }

  // ─── Primary ──────────────────────────────────────────────────────────────

  /** What keeps the import from loading, in the order the person solves it; each one is a `data-pending`. */
  readonly blockers = computed(() => this.pendingFor(this.handOffUrl() !== null));

  /** With lines alone the server says `save_only`: `toAssistant` still asks for the columns they need. */
  private pendingFor(toAssistant: boolean): Pending[] {
    const view = this.review.view();
    if (!view) return [];
    const columns = this.review.allColumns();
    return [
      ...(this.review.conflict() ? [{ key: 'conflict' }] : []),
      ...(this.subscriptionOff() ? [{ key: 'subscription' }] : []),
      ...(this.blockedByPart() ? [{ key: 'split' }] : []),
      ...(this.aiUnavailable() ? [{ key: 'ai_unavailable' }] : []),
      ...(this.failedPages().length > 0 ? [{ key: 'failed_ai' }] : []),
      ...(this.rowLimitCard() ? [] : this.rowLimits().map((source) => ({ key: `row_limit:${source.source_id}` }))),
      ...(this.pendingAnalysis().length > 0 ? [{ key: 'analysis' }] : []),
      ...this.permissions().map((entry) => ({ key: entry.key, module: entry.missing.table_id })),
      ...(this.stockBlock() ? [{ key: 'stock' }] : []),
      ...this.actionCards().map((card) => ({ key: `decision:${card.id}` })),
      ...this.openCards().map((card) => ({ key: `decision:${card.decision.id}` })),
      ...this.pendingColumns().map((group) => ({ key: `columns:${group.table_id}` })),
      ...this.review
        .tables()
        .filter((table) => !this.saveOnly() || (toAssistant && table.delivery === 'assistant'))
        .filter((table) => (columns[table.table_id]?.required_missing.length ?? 0) > 0)
        .map((table) => ({ key: `required:${table.table_id}`, module: table.table_id, table_id: table.table_id })),
      ...this.review
        .tables()
        .filter((table) => importTableLoads(table) && importMissingHeader(table).length > 0)
        .map((table) => ({ key: `header:${table.table_id}`, module: table.table_id, table_id: table.table_id })),
      ...this.emptyManual()
        .filter((empty) => !this.warned().has(empty.table_id))
        .map((empty) => ({ key: `manual:${empty.table_id}`, module: empty.table_id })),
    ];
  }

  /** Empty tables the person was already taken to: loading without them is then their choice. */
  private readonly warned = signal<ReadonlySet<string>>(new Set<string>());

  /** Lines for an assistant and nothing else to load (§5.3). */
  private readonly handOffUrl = computed(() => {
    const tables = this.review.tables();
    if (tables.some((table) => importTableLoads(table))) return null;
    const taken = tables.filter((table) => table.delivery === 'assistant' && !!table.handoff_url);
    // With a purchase and a dispatch note, the one on screen.
    return (taken.find((table) => table.table_id === this.tableId()) ?? taken[0])?.handoff_url ?? null;
  });

  /** The ones that are not a question: a notice, a permission, an account or a missing column. */
  readonly otherBlockers = computed(() => {
    const questions = new Set(this.questions().map((question) => question.key));
    return this.blockers().filter((pending) => !questions.has(pending.key));
  });

  readonly primary = computed<{ kind: 'analyze' | 'save' | 'load' | 'assistant'; label: string }>(() => {
    const waiting = this.pendingAnalysis().length;
    if (waiting > 0 && this.rowLimits().length === 0) return { kind: 'analyze', label: IMPORT_UPLOAD_COPY.analyze(waiting) };
    const handOff = this.handOffUrl();
    if (handOff) return { kind: 'assistant', label: this.handOffLabel(handOff) };
    if (this.saveOnly()) return { kind: 'save', label: this.copy.saveFile };
    const { create, update, replace } = this.summary();
    return { kind: 'load', label: this.copy.load(create + update + replace, importOnlyTarget(this.review.tables())) };
  });

  private lastPending = { key: '', index: -1 };

  async onPrimary(): Promise<void> {
    if (this.review.readOnly()) return;
    if (this.primary().kind === 'analyze') {
      await this.run.analyze();
      return;
    }
    const handOff = this.handOffUrl();
    if (handOff && this.primary().kind === 'assistant') {
      this.handOff(handOff);
      return;
    }
    if (this.stopsAt(this.blockers())) return;
    // An edit may still be on its way: the server has the last word.
    if (!this.review.view()?.can_confirm) await this.run.refresh();
    const view = this.review.view();
    if (view?.can_confirm) this.confirmRequested.emit(view.confirm_mode);
    else if (this.blockers().length === 0) this.toast.info(this.review.saving() ? this.copy.busy : this.copy.cannotConfirm);
  }

  /** Takes the person to the first pending, if there is one. */
  private stopsAt([first]: readonly Pending[]): boolean {
    if (!first) return false;
    if (first.key.startsWith('manual:')) {
      this.warned.update((warned) => new Set([...warned, first.key.slice('manual:'.length)]));
    }
    this.lastPending = { key: first.key, index: 0 };
    this.goTo(first);
    return true;
  }

  /** Walks what blocks and then the tables with rows to fix, one after another. */
  nextPending(): void {
    const withErrors = this.review.tables().filter((table) => table.counts.error > 0);
    const all = [...this.blockers(), ...withErrors.map((table) => ({ key: `rows:${table.table_id}`, table_id: table.table_id }))];
    if (all.length === 0) return;
    // What was solved left the list and its place is the next one's.
    const last = all.findIndex((pending) => pending.key === this.lastPending.key);
    const index = (last >= 0 ? last + 1 : Math.max(0, this.lastPending.index)) % all.length;
    this.lastPending = { key: all[index].key, index };
    this.goTo(all[index]);
  }

  /** Another question, without answering this one. */
  ask(step: 1 | -1): void {
    const all = this.questions();
    if (all.length === 0) return;
    this.showPending(all[(this.questionIndex() + step + all.length) % all.length].key);
  }

  private goTo(pending: Pending): void {
    if (pending.table_id) this.openRows(pending.table_id);
    if (pending.key.startsWith('rows:')) {
      this.review.setFilter('error');
      this.wantsError.set(true);
      return;
    }
    this.showPending(pending.key);
  }

  /** The question has to be on screen before it takes the focus. */
  private showPending(key: string): void {
    if (this.questions().some((question) => question.key === key)) this.asked.set(key);
    this.afterRender(() => this.focusPending(key));
  }

  private focusPending(key: string): void {
    const zone = this.find('data-pending', key);
    if (key.startsWith('header:')) {
      // The first one that must be there, before any other that is just empty.
      const empty =
        zone?.querySelector<HTMLElement>('[data-header] [aria-invalid="true"]') ??
        zone?.querySelector<HTMLElement>('[data-header] input:placeholder-shown');
      (empty ?? zone)?.focus();
      return;
    }
    const target = zone?.matches('app-import-decision-card') ? zone.querySelector<HTMLElement>('h3') : zone;
    target?.scrollIntoView({ block: 'center' });
    target?.focus({ preventScroll: true });
  }

  // ─── Answers and edits ────────────────────────────────────────────────────

  async onDecide(decision: ImportDecisionView, answer: ImportDecisionAnswer): Promise<void> {
    if (!(await this.review.decide(decision, answer.value, answer.typed))) return;
    this.reopened.set(null);
    if (importPicksLoads(decision, answer.value)) {
      // Nothing was decided: the same card comes back with how the stock would end, or with why those cannot be reverted.
      const back = this.decisions().find(({ id }) => id === decision.id) ?? decision;
      this.review.announcement.set(importOffersLoads(back, answer.value) ? this.copy.stockLoads.picked : this.textOf(back).title);
      this.showPending(`decision:${decision.id}`);
      return;
    }
    this.review.announcement.set(this.copy.saved(this.textOf(decision).name, importOptionLabel(decision, answer.value)));
    if (decision.kind === 'duplicate' && answer.value === 'review' && decision.table_id) {
      this.openRows(decision.table_id);
      this.review.setFilter('repeated');
    }
    const next = this.question();
    if (next) {
      this.showPending(next.key);
      return;
    }
    this.showDecided(decision.id);
    this.afterRender(() =>
      (this.find('data-change', decision.id)?.querySelector<HTMLElement>('button') ?? this.heading())?.focus(),
    );
  }

  /** They went to configure Accounting: on coming back it is checked by itself. */
  private wentToAccounting = false;

  leaveForAccounting(): void {
    this.wentToAccounting = true;
  }

  onVisible(): void {
    if (!this.wentToAccounting || document.visibilityState !== 'visible') return;
    this.wentToAccounting = false;
    if (!this.review.readOnly()) void this.checkAccounting();
  }

  async checkAccounting(): Promise<void> {
    if (!(await this.review.checkAccounting())) return;
    const waits = this.review.waitingAccounting().length > 0;
    if (waits) this.toast.info(this.copy.accountingWaits);
    else this.toast.success(this.copy.accountingReady);
  }

  reopen(decision: ImportDecisionView): void {
    if (importIsColumnDecision(decision) && decision.table_id) {
      this.openColumns(decision.table_id, decision.column ?? null);
      return;
    }
    this.showDecided(decision.id);
    this.reopened.set(decision.id);
    this.afterRender(() => this.focusPending(`decision:${decision.id}`));
  }

  private showDecided(id: string): void {
    if (this.decided().findIndex((line) => line.decision.id === id) >= DECIDED_SHOWN) this.decidedOpen.set(true);
  }

  /** «Cambiar cuenta» of the line that squares the balance: its card has the accounts it may take. */
  changePlug(): void {
    const decision = this.tableDecisions().find((entry) => entry.kind === 'opening_plug');
    if (!decision) return;
    this.reopen(decision);
  }

  leaveOut(missing: ImportMissingPermission): void {
    if (missing.column) void this.review.setColumn(missing.table_id, missing.column, null);
    else void this.review.setTarget(missing.table_id, null);
  }

  onModule(value: string | number | null): void {
    const table = this.review.table();
    if (!table || value === null || value === table.target) return;
    if (value === NO_TARGET) void this.review.setTarget(table.table_id, null);
    else if (isImportTargetKey(value)) void this.review.setTarget(table.table_id, value as ImportTargetKey);
  }

  onMovement(value: string | number | null): void {
    const table = this.review.table();
    if (table && isImportMovementKind(value) && value !== this.movement()) void this.review.setMovement(table.table_id, value);
  }

  openColumns(tableId: string, column: string | null): void {
    this.openRows(tableId);
    this.focusColumn.set(column);
    this.columnsOpen.set(true);
  }

  onColumn(choice: ImportColumnChoice): void {
    const table = this.review.table();
    if (table) void this.review.setColumn(table.table_id, choice.column, choice.field);
  }

  onCells(edit: ImportCellsEdit): void {
    const table = this.review.table();
    if (!table) return edit.settled?.(false);
    void this.review.editRow(table.table_id, edit.row, edit.cells).then((saved) => edit.settled?.(saved));
  }

  onExcluded(change: { row: ImportReviewRow; excluded: boolean }): void {
    const table = this.review.table();
    if (table) void this.review.setExcluded(table.table_id, change.row, change.excluded);
  }

  async onRowChoice(row: ImportReviewRow, choice: ImportRowChoice): Promise<void> {
    const table = this.review.table();
    const saved = table && (await this.review.setExistingChoice(table.table_id, row, choice));
    if (!saved) return;
    const label = importChoiceLabel(choice, !!row.match?.other_store);
    this.review.announcement.set(this.copy.choice.savedRow(row.row_number, label, saved.updated - 1));
  }

  async onChoiceForAll({ match, choice }: ImportChoiceForAll): Promise<void> {
    const table = this.review.table();
    const saved = table && (await this.review.setExistingChoices(table.table_id, match, choice));
    if (!saved) return;
    this.review.announcement.set(this.copy.choice.savedAll(saved.updated, importChoiceLabel(choice, match === 'other_store')));
    if (saved.left > 0) this.toast.info(this.copy.choice.left(saved.left));
  }

  askValue(group: ImportErrorGroup): void {
    this.valueGroup.set(group);
    this.valueOpen.set(true);
  }

  applyValue(value: string): void {
    const table = this.review.table();
    const group = this.valueGroup();
    if (!table || !group?.column) return;
    void this.review.editRows(table.table_id, {
      filter: { error_code: group.code, column: group.column, ...this.onlyThatAccount(group) },
      set: { column: group.column, value },
    });
  }

  excludeGroup(group: ImportErrorGroup): void {
    const table = this.review.table();
    if (!table) return;
    void this.review.editRows(table.table_id, {
      // Without its column, the data it is about: never the other rows with the same code.
      filter: {
        error_code: group.code,
        ...(group.column ? { column: group.column } : { field: group.field }),
        ...this.onlyThatAccount(group),
      },
      exclude: true,
    });
  }

  /** One account for the rows that bring this code, in every page, not for every missing one. */
  private onlyThatAccount(group: ImportErrorGroup): { message?: string } {
    return group.code === ACCOUNT_MISSING ? { message: group.message } : {};
  }

  // ─── Relations, document and pages ────────────────────────────────────────

  /** From here on the screen is that table, also when it was in the panorama. */
  private openRows(tableId: string): void {
    this.inTable.set(true);
    this.review.openTable(tableId);
  }

  showTable(tableId: string): void {
    this.openRows(tableId);
    this.toHeading();
  }

  onTab(tableId: string): void {
    this.openRows(tableId);
  }

  toPanorama(): void {
    const from = this.tableId();
    this.inTable.set(false);
    this.afterRender(() => (from && this.find('data-module', from) ? this.find('data-module', from) : this.heading())?.focus());
  }

  private toHeading(): void {
    this.afterRender(() => {
      const heading = this.heading();
      heading?.scrollIntoView({ block: 'center' });
      heading?.focus({ preventScroll: true });
    });
  }

  openRelations(): void {
    this.relationsOpen.set(true);
  }

  async saveRelation(change: ImportRelationChange): Promise<void> {
    const { table_id, ...relation } = change;
    if (!(await this.review.setRelation(table_id, relation))) return;
    this.relationsOpen.set(false);
    this.review.announcement.set(this.copy.relations.saved);
  }

  async saveHeader(tableId: string, fields: Record<string, ImportHeaderChange>): Promise<void> {
    if (await this.review.setHeader(tableId, fields)) this.review.announcement.set(this.copy.document.saved);
  }

  adjust(op: ImportLayoutOp): void {
    const table = this.review.table();
    if (table) void this.review.adjust(table.table_id, op);
  }

  undoSplit(column: number): void {
    const table = this.review.table();
    if (table) void this.review.undoSplit(table.table_id, column);
  }

  openViewer(): void {
    this.viewerPage.set(this.pageOfLooked() ?? this.tablePage());
    this.viewerOpen.set(true);
    if (this.panel()) this.afterRender(() => this.host.nativeElement.querySelector<HTMLElement>('app-import-page-viewer h2')?.focus());
  }

  onViewer(open: boolean): void {
    this.viewerOpen.set(open);
    if (!open && this.panel()) {
      this.afterRender(() => this.host.nativeElement.querySelector<HTMLElement>('[data-viewer] button')?.focus());
    }
  }

  /** The original follows the row being looked at. */
  lookAt(row: ImportReviewRow): void {
    this.looked.set(row);
    const page = this.pageOfLooked();
    if (page !== null) this.viewerPage.set(page);
  }

  offers(action: ImportRunActionId): boolean {
    return !this.review.readOnly() && !!this.review.view()?.available_actions.includes(action);
  }

  skipAi(): Promise<void> {
    return this.warnEditsLost('skip_ai', undefined, () => this.skipAiNow());
  }

  /** With corrections in those rows, the person accepts losing them first; without them, it goes straight on. */
  private async warnEditsLost(
    by: ImportEditsLostBy,
    asked: readonly ImportPagesOfSource[] | undefined,
    go: () => Promise<void>,
  ): Promise<void> {
    if (this.countingEdits) return;
    this.countingEdits = true;
    const edits = await this.review.editsLost(asked);
    this.countingEdits = false;
    if (edits === null) return;
    if (edits === 0) return go();
    if (!this.panel()) this.viewerOpen.set(false);
    this.losing.set({ by, edits, go: () => void go() });
  }

  private async skipAiNow(): Promise<void> {
    const waiting = this.unread().map(({ source, page }) => ({ source_id: source.source_id, page }));
    if (await this.run.readWithAi({ mode: 'skip' })) this.skipped.set(waiting);
  }

  pagesOf({ source_id, pages }: { source_id: number; pages: readonly number[] }): ImportManualPage[] {
    const source = this.sourceOf(source_id);
    return source ? pages.map((page) => ({ source, page })) : [];
  }

  /** A page with its table goes on there, whoever read it (§14.4); without one, the person says first what it has. */
  writeByHand(pages: readonly ImportManualPage[]): void {
    if (pages.length === 0) return;
    const table = pages.length === 1 ? this.tableOf(pages[0]) : undefined;
    if (table) {
      if (table.target) void this.writeEmpty(table.table_id, importEmptyManual(table) && table.counts.total > 0);
      else this.askTarget(table.table_id);
      return;
    }
    this.manualPages.set(pages);
    this.manualOpen.set(true);
  }

  private tableOf({ source, page }: ImportManualPage): ImportReviewTable | undefined {
    // A page nobody could read is only solved by a table of its own.
    const waiting = source.pages_unread.includes(page) || source.pages_failed_ai.some((failed) => failed.page === page);
    const found = this.review
      .tables()
      .filter((table) => importTableHasPage(table, source, page) && (!waiting || table.extracted_by === 'manual'));
    return found.find((table) => table.table_id === this.tableId()) ?? found[0];
  }

  /** Nobody said yet what the table is: without a module it has no columns to write in. */
  private askTarget(tableId: string): void {
    if (!this.panel()) this.viewerOpen.set(false);
    const card = this.openCards().find(({ decision }) => decision.kind === 'target' && decision.table_id === tableId);
    if (card) this.goTo({ key: `decision:${card.decision.id}`, table_id: tableId });
    else this.showTable(tableId);
  }

  async startManual(page: ImportManualStart): Promise<void> {
    const created = await this.review.createTable(page);
    if (!created) return;
    this.inTable.set(true);
    this.manualOpen.set(false);
    if (!this.panel()) this.viewerOpen.set(false);
    else this.viewerOpen.set(!!this.viewSource());
    this.wantedRow.set(created.row_ref);
  }

  /** `blank`: it already has a row nobody wrote; that one is used. */
  async writeEmpty(tableId: string, blank = false): Promise<void> {
    if (!this.panel()) this.viewerOpen.set(false);
    this.openRows(tableId);
    if (blank) {
      this.review.setFilter('all');
      this.wantedRow.set(FIRST_ROW);
      return;
    }
    await this.addRow(tableId);
  }

  async addRow(tableId: string): Promise<void> {
    this.wantedRow.set(await this.review.addRow(tableId));
  }

  excludePage(sourceId: number, page: number): Promise<void> {
    return this.warnEditsLost('exclude', [{ source_id: sourceId, pages: [page] }], () => this.excludePageNow(sourceId, page));
  }

  private async excludePageNow(sourceId: number, page: number): Promise<void> {
    const removed = await this.review.excludePages(sourceId, [page]);
    if (removed === null) return;
    this.review.announcement.set(this.copy.viewer.excluded(removed));
    this.toast.info(this.copy.viewer.excluded(removed));
  }

  excludeFailed(): Promise<void> {
    const failed = (this.review.view()?.sources ?? [])
      .filter((source) => source.pages_failed_ai.length > 0)
      .map(({ source_id, file_name, pages_failed_ai }) => ({ source_id, file_name, pages: pages_failed_ai.map(({ page }) => page) }));
    return this.warnEditsLost('exclude', failed, () => this.excludeFailedNow(failed));
  }

  private async excludeFailedNow(failed: readonly (ImportPagesOfSource & { file_name: string })[]): Promise<void> {
    const left: string[] = [];
    // One file that could not be saved does not stop the others, and it is named.
    for (const { source_id, file_name, pages } of failed) {
      if ((await this.review.excludePages(source_id, pages)) === null) {
        left.push(this.copy.pagesOf(importPageList(pages), file_name));
      }
    }
    if (left.length > 0) this.toast.warning(left.length < failed.length ? this.copy.failedLeft(left) : this.copy.failedLeftAll(left));
  }

  /** The call that spends nothing; its answer opens the one confirmation. */
  async askReread(kind: ImportRereadKind, scope: ImportRereadScope): Promise<void> {
    if (this.asking()) return;
    this.asking.set(kind);
    const answer = await this.review.previewReread(scope);
    this.asking.set(null);
    if ('refused' in answer) {
      this.toast.info(answer.refused);
      return;
    }
    this.columnsOpen.set(false);
    if (!this.panel()) this.viewerOpen.set(false);
    this.reread.set({ kind, scope, preview: answer.preview });
  }

  confirmReread(ask: RereadAsk): void {
    this.reread.set(null);
    void this.review.confirmReread(ask.scope);
  }

  /** «Mejorar con IA» of the whole table: all its pages in one call. */
  async improveTable(): Promise<void> {
    const table = this.review.table();
    if (!table || this.asking()) return;
    const pages = await this.review.tablePages(table.table_id, this.tablePage());
    if (!pages) {
      this.toast.error(this.copy.reread.error);
      return;
    }
    if (pages.length === 0) {
      this.toast.info(this.copy.reread.nothing);
      return;
    }
    await this.askReread('improve', { pages: pages.map((n) => ({ source_id: table.source_id, n })) });
  }

  correctFileOf(decision: ImportDecisionView): void {
    const table = this.review.view()?.tables.find((entry) => entry.table_id === decision.table_id);
    const source = table?.source_id ?? this.review.view()?.sources[0]?.source_id;
    if (source !== undefined) this.files()?.pickCorrected(source);
  }

  async discardOther(other: ActionCard['runs'][number]): Promise<void> {
    this.discarding.set(null);
    if (await this.run.discardOther(other.public_id)) this.toast.info(this.copy.discardedOther(other.number));
  }

  /** «Crear en el PUC»: a table of the chart with the code and the name the row brings. */
  async createAccount(group: ImportErrorGroup): Promise<void> {
    if (!group.account) return;
    const { code, name } = group.account;
    const table = this.review.table();
    const known = this.review.tables().find((entry) => entry.target === 'chart_of_accounts' && entry.extracted_by === 'manual');
    this.prefill = { code, ...(name ? { name } : {}) };
    if (known) {
      this.openRows(known.table_id);
      await this.addRow(known.table_id);
      // Without its row, the data must not end in the next one.
      if (!this.wantedRow()) this.prefill = null;
      return;
    }
    const created = await this.review.createTable({
      target_key: 'chart_of_accounts',
      movement: 'chart_upsert',
      source_id: table?.source_id,
    });
    this.inTable.set(true);
    if (created?.row_ref) this.wantedRow.set(created.row_ref);
    else this.prefill = null;
  }

  handOffLabel(url: string): string {
    return url.includes('dispatch') ? this.copy.toDispatch : this.copy.toPurchase;
  }

  /** The assistant takes the lines once nothing is pending: what is left here would not go with them. */
  handOff(url: string): void {
    if (this.stopsAt(this.pendingFor(true))) return;
    if (url.startsWith('/admin/')) void this.router.navigateByUrl(url);
  }

  // ─── Internals ────────────────────────────────────────────────────────────

  /** Saves the data that wait for a row just added; `null` when there are none. */
  private fillRow(row: ImportReviewRow): Promise<boolean> | null {
    const table = this.review.table();
    const values = this.prefill;
    this.prefill = null;
    if (!table || !values) return null;
    const cells = Object.fromEntries(
      (this.review.columns()?.columns ?? [])
        .filter((column) => column.field !== null && column.field in values)
        .map((column) => [column.column, values[column.field as string]]),
    );
    return Object.keys(cells).length > 0 ? this.review.editRow(table.table_id, row, cells) : null;
  }

  private pageOfLooked(): number | null {
    const row = this.looked();
    return row ? importRowPage(row.row_ref) : null;
  }

  /** Name of the module a question is about; with a single one, there is nothing to tell apart. */
  private moduleOf(tableId: string | null | undefined): string {
    const table = this.many() ? this.review.tables().find((entry) => entry.table_id === tableId) : undefined;
    return table?.target ? IMPORT_TARGET_LABELS[table.target] : table ? importTableName(table, this.review.view()?.sources ?? []) : '';
  }

  private sourceOf(sourceId: number | undefined): ImportSourceView | undefined {
    return this.review.view()?.sources.find((source) => source.source_id === sourceId);
  }

  /** One line per file and reason. */
  private problems(
    list: 'pages_failed_ai' | 'pages_reread_failed',
    say: (pages: string, file: string) => string,
  ): PageProblem[] {
    return (this.review.view()?.sources ?? []).flatMap((source) => {
      const byReason = new Map<ImportAiBatchReason, number[]>();
      for (const { page, code } of source[list] ?? []) byReason.set(code, [...(byReason.get(code) ?? []), page]);
      return [...byReason].map(([code, pages]) => ({
        key: `${source.source_id}:${code}`,
        text: `${say(importPageList(pages), source.file_name)}. ${IMPORT_AI_PAGE_REASONS[code] ?? IMPORT_AI_PAGE_REASONS.provider_error}`,
        source_id: source.source_id,
        pages,
      }));
    });
  }

  private textOf(decision: ImportDecisionView): { title: string; name: string } {
    const view = this.review.view();
    if (!view) return { title: '', name: '' };
    return importDecisionTextOf(decision, view, this.review.allColumns()[decision.table_id ?? '']);
  }

  private today(): string {
    return formatStoreDateTime(new Date(), this.settings.timezone()).split(' ')[0];
  }

  private shortDate(value: string): string {
    return importShortDate(formatStoreDate(value, this.settings.timezone()), this.today());
  }

  private heading(): HTMLElement | null {
    return this.host.nativeElement.querySelector<HTMLElement>('h1');
  }

  private find(attribute: string, value: string): HTMLElement | null {
    return this.host.nativeElement.querySelector<HTMLElement>(`[${attribute}="${CSS.escape(value)}"]`);
  }

  private afterRender(run: () => void): void {
    afterNextRender(run, { injector: this.injector });
  }
}
