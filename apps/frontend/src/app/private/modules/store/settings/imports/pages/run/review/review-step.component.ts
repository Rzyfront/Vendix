import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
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
import { ExpandableCardComponent } from '../../../../../../../../shared/components/expandable-card/expandable-card.component';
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
  type ImportRunActionId,
  type ImportSourceView,
  type ImportTargetKey,
  importTargetEnabled,
  isImportMovementKind,
  isImportTargetKey,
} from '../../../../../../../../shared/constants/imports-contract';
import { CurrencyFormatService } from '../../../../../../../../shared/pipes/currency';
import { formatStoreDate, formatStoreDateTime } from '../../../../../../../../shared/utils/date.util';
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
import { ImportTableEditorComponent } from '../../../components/import-table-editor/import-table-editor.component';
import { IMPORT_PANEL_SCREEN, IMPORT_WIDE_SCREEN, type ImportAddedLine, type ImportCellsEdit } from '../../../components/import-table-editor/table-editor-model';
import { IMPORT_ACTION_LABELS, IMPORT_COMMON_COPY, IMPORT_TARGET_LABELS, IMPORT_UPLOAD_COPY, importThousands } from '../../../constants/copy/common';
import { importShortDate } from '../../../constants/copy/history';
import {
  IMPORT_AI_PAGE_REASONS,
  IMPORT_MOVEMENT_LABELS,
  IMPORT_REVIEW_COPY,
  importChoicesOn,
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
import { ImportRunStore, importRowLimited } from '../../../state/import-run.store';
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
  runs: { public_id: string; number: number; rows: number }[];
}

/** One group of pages of a file with the same problem. */
interface PageProblem {
  key: string;
  text: string;
  source_id: number;
  pages: number[];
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
 * Zones follow the fixed order of §14.4 and an empty one is not painted.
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
    ExpandableCardComponent,
    IconComponent,
    ImportAiUsageChipComponent,
    ImportBulkValueModalComponent,
    ImportChoiceForAllComponent,
    ImportColumnMapperComponent,
    ImportDecisionCardComponent,
    ImportDocumentHeaderComponent,
    ImportFilesPanelComponent,
    ImportFilterPillsComponent,
    ImportManualEntryComponent,
    ImportPagePhotoComponent,
    ImportPageViewerComponent,
    ImportRelationModalComponent,
    ImportRelationsMapComponent,
    ImportRereadConfirmComponent,
    ImportRowChoiceComponent,
    ImportTableEditorComponent,
    RouterLink,
    ScrollableTabsComponent,
    SelectorComponent,
  ],
  providers: [ReviewStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block', '(document:visibilitychange)': 'onVisible()' },
  template: `
    <div class="flex flex-col gap-3 md:gap-4">
      <!-- 1 · Heading and draft -->
      <header class="flex flex-wrap items-center justify-between gap-2">
        <h1 tabindex="-1" class="text-lg font-bold text-text-primary focus:outline-none md:text-xl">
          {{ copy.title }}
          @if (part(); as split) {
            <span class="text-sm font-normal text-text-secondary" data-testid="part"> · {{ split.label }}</span>
          }
        </h1>
        <div class="flex flex-wrap items-center gap-2">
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

      <!-- What the file leaves -->
      @if (summaryItems().length > 0) {
        <dl class="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5" [attr.aria-label]="copy.summaryLabel">
          @for (item of summaryItems(); track item.key) {
            <div class="rounded-2xl border border-border bg-surface p-3" [attr.data-summary]="item.key">
              <dt class="text-xs font-semibold text-text-secondary">{{ item.label }}</dt>
              <dd class="text-lg font-bold text-text-primary">
                {{ thousands(item.count) }}
                @if (item.hint) {
                  <span class="block text-xs font-normal text-text-secondary">{{ item.hint }}</span>
                }
              </dd>
            </div>
          }
        </dl>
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
      @if (stock(); as entry) {
        <div class="flex flex-col gap-1 text-xs text-text-secondary" data-testid="stock-entry">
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

      <!-- 2 · One strip per reason -->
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
      @if (blockedByPart()) {
        <div tabindex="-1" class="focus:outline-none" data-pending="split">
          <app-alert-banner tone="token" variant="info" icon="layers">
            {{ copy.partOrder }}
            @if (part()?.sibling; as sibling) {
              <div bannerActions class="mt-2">
                <a
                  class="text-xs font-semibold underline underline-offset-2"
                  [routerLink]="[importsRoute, sibling.public_id]"
                  [queryParams]="returnParams()"
                  >{{ copy.goToPart1 }}</a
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

      <!-- 3 · Files -->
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

      <!-- 4 · What was found and how it is related -->
      <app-import-relations-map
        [tables]="review.tables()"
        [relations]="review.view()?.relations ?? []"
        [readOnly]="review.readOnly()"
        (openTable)="showTable($event)"
        (relate)="openRelations()"
      />

      @if (allOut()) {
        <app-empty-state
          icon="ban"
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

      <!-- 5 · Open decisions -->
      @if (decisionCount() > 0) {
        <section class="flex flex-col gap-2" aria-labelledby="import-decisions-title">
          <h2 id="import-decisions-title" class="text-sm font-semibold text-text-primary">
            {{ copy.decisionsTitle(decisionCount()) }}
          </h2>
          @for (card of actionCards(); track card.id) {
            <div
              tabindex="-1"
              class="flex flex-col gap-2 rounded-2xl border border-warning/25 bg-surface p-3 focus:outline-none md:p-4"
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
          @for (card of openCards(); track card.decision.id) {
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
          @for (group of pendingColumns(); track group.table_id) {
            <div
              tabindex="-1"
              class="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-surface p-3 focus:outline-none md:p-4"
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
        </section>
      }

      <!-- 6 · Decisions already taken -->
      @if (decided().length > 0) {
        <app-expandable-card [(expanded)]="decidedOpen">
          <span slot="header" class="flex items-center gap-2 text-sm text-text-primary">
            <app-icon name="check-circle" [size]="16" class="text-success" aria-hidden="true" />
            {{ copy.decidedTitle(decided().length, decidedByVendix()) }}
          </span>
          <ul class="flex flex-col gap-2">
            @for (line of decided(); track line.decision.id) {
              <li>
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
                  <div class="flex flex-wrap items-center justify-between gap-2 text-sm text-text-primary">
                    <span>{{ line.text.name }}: {{ line.option }}</span>
                    @if (!review.readOnly()) {
                      <app-button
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
        </app-expandable-card>
      }

      <!-- 7 · One tab per table -->
      @if (tabs().length > 1) {
        <app-scrollable-tabs
          size="sm"
          [tabs]="tabs()"
          [activeTab]="review.table()?.table_id ?? ''"
          [ariaLabel]="copy.tablesLabel"
          [panelId]="panelId"
          (tabChange)="review.openTable($event)"
        />
      }

      @if (review.table(); as table) {
        <section
          class="flex flex-col gap-3"
          [id]="panelId"
          [attr.role]="tabs().length > 1 ? 'tabpanel' : null"
          [attr.aria-label]="tableName()"
        >
          @for (notice of notices(); track notice.text) {
            <p class="flex items-start gap-1.5 text-xs text-text-secondary" data-testid="notice">
              <app-icon [name]="notice.icon" [size]="12" class="mt-0.5 shrink-0" aria-hidden="true" />
              <span>{{ notice.text }}</span>
            </p>
          }

          <!-- 8 · Data of the document -->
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

          <!-- 9 · Bar of the table -->
          <div class="flex flex-wrap items-end gap-2">
            @for (key of [table.table_id + ':' + review.refused()]; track key) {
              <app-selector
                class="w-full sm:w-56"
                size="sm"
                [label]="copy.module"
                [placeholder]="copy.modulePlaceholder"
                [options]="moduleChoices"
                [value]="table.target"
                [disabled]="review.readOnly() || review.saving()"
                (valueChange)="onModule($event)"
              />
              @if (movements().length > 1) {
                <app-selector
                  class="w-full sm:w-72"
                  size="sm"
                  [label]="copy.movement"
                  [placeholder]="copy.movementPlaceholder"
                  [options]="movements()"
                  [value]="movement()"
                  [disabled]="review.readOnly() || review.saving()"
                  (valueChange)="onMovement($event)"
                />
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

          <!-- 10 · Filters -->
          <app-import-filter-pills
            [pills]="review.filters()"
            [active]="review.filter()"
            (activeChange)="review.setFilter($event)"
          />
          @if (review.errorGroups().length > 0 && !review.readOnly()) {
            <ul class="flex flex-col gap-2" [attr.aria-label]="copy.errorsLabel">
              @for (group of review.errorGroups(); track group.key) {
                <li
                  class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-error/25 bg-error/5 p-2 text-xs text-text-primary"
                >
                  <span class="min-w-0">{{ copy.errorGroup(group.count, group.message) }}</span>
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

          <!-- 11 · Rows -->
          @if (review.rowsFailed()) {
            <app-alert-banner tone="token" variant="danger" icon="alert-circle">
              {{ copy.loadError }}
              <div bannerActions class="mt-2">
                <app-button variant="outline" size="sm" (clicked)="review.retryRows()">{{ copy.retry }}</app-button>
              </div>
            </app-alert-banner>
          }
          <div [class]="viewerOpen() && panel() ? 'grid grid-cols-3 items-start gap-3' : ''">
            <div [class]="viewerOpen() && panel() ? 'col-span-2 min-w-0' : ''">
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
                  @if (ignoredColumns() > 0) {
                    <p class="text-xs text-text-secondary" data-testid="ignored-columns">
                      {{ copy.ignoredColumns(ignoredColumns()) }}
                    </p>
                  }
                } @else if (page.rows.length === 0) {
                  <p class="py-6 text-center text-sm text-text-secondary">
                    {{ review.filter() === 'all' ? copy.noRowsAtAll : copy.noRows }}
                  </p>
                }
              } @else if (table.target && !review.rowsFailed()) {
                <div class="h-40 w-full rounded-2xl bg-text-secondary/10 motion-safe:animate-pulse" aria-hidden="true"></div>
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
      }

      <p class="sr-only" role="status" data-testid="saved">{{ review.announcement() }}</p>

      <!-- Fixed bar -->
      @if (!review.readOnly() && !allOut()) {
        <div
          class="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-2 border-t border-border bg-surface py-3"
          role="group"
          [attr.aria-label]="copy.barLabel"
        >
          <div class="flex flex-wrap items-center gap-2">
            <p class="flex flex-wrap items-center gap-1 text-xs text-text-secondary" aria-live="polite" data-testid="counters">
              @if (summary().errors > 0) {
                <app-icon name="alert-circle" [size]="12" class="text-error" aria-hidden="true" />
              }
              <span>{{ copy.errorsCount(summary().errors) }}</span>
              <span aria-hidden="true"> · </span>
              @if (decisionCount() > 0) {
                <app-icon name="help-circle" [size]="12" aria-hidden="true" />
              }
              <span>{{ copy.decisionsCount(decisionCount()) }}</span>
            </p>
            @if (aiRun(); as view) {
              <app-import-ai-usage-chip [run]="view" (topupPurchased)="run.refresh()" />
            }
          </div>
          <div class="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            @if (blockers().length > 0 || summary().errors > 0) {
              <app-button variant="ghost" size="sm" (clicked)="nextPending()">
                <app-icon slot="icon" name="arrow-right" [size]="14" />
                {{ copy.nextPending }}
              </app-button>
            }
            <app-button
              class="flex-1 sm:flex-none"
              variant="primary"
              [fullWidth]="true"
              [loading]="run.busy() === 'analyze'"
              data-testid="primary"
              (clicked)="onPrimary()"
            >
              <app-icon slot="icon" [name]="primaryIcons[primary().kind]" [size]="16" />
              {{ primary().label }}
            </app-button>
          </div>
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

  readonly summaryItems = computed<SummaryItem[]>(() => {
    const sum = this.summary();
    const labels = this.copy.summary;
    const leftOut = sum.errors + sum.excluded + sum.skipped + sum.left_out + sum.out_of_scope;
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
      sibling: split.siblings.find((sibling) => sibling.part !== split.part) ?? null,
    };
  });
  readonly blockedByPart = computed(() => !!this.review.view()?.split?.blocked_by_part);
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

  readonly decisionCount = computed(
    () => this.openCards().length + this.actionCards().length + this.pendingColumns().length,
  );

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
          if (params?.['message']) lines.push({ icon: 'alert-triangle', text: params['message'] });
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
  readonly ignoredColumns = computed(
    () =>
      (this.review.columns()?.columns ?? []).filter(
        (column) => column.field === null && !this.undecided().has(column.column),
      ).length,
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
        this.review.openTable(manual.table_id);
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
      ...this.permissions().map((entry) => ({ key: entry.key })),
      ...(this.stockBlock() ? [{ key: 'stock' }] : []),
      ...this.actionCards().map((card) => ({ key: `decision:${card.id}` })),
      ...this.openCards().map((card) => ({ key: `decision:${card.decision.id}` })),
      ...this.pendingColumns().map((group) => ({ key: `columns:${group.table_id}` })),
      ...this.review
        .tables()
        .filter((table) => !this.saveOnly() || (toAssistant && table.delivery === 'assistant'))
        .filter((table) => (columns[table.table_id]?.required_missing.length ?? 0) > 0)
        .map((table) => ({ key: `required:${table.table_id}`, table_id: table.table_id })),
      ...this.review
        .tables()
        .filter((table) => importTableLoads(table) && importMissingHeader(table).length > 0)
        .map((table) => ({ key: `header:${table.table_id}`, table_id: table.table_id })),
      ...this.emptyManual()
        .filter((empty) => !this.warned().has(empty.table_id))
        .map((empty) => ({ key: `manual:${empty.table_id}` })),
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

  readonly primary = computed<{ kind: 'analyze' | 'save' | 'load' | 'assistant'; label: string }>(() => {
    const waiting = this.pendingAnalysis().length;
    if (waiting > 0 && this.rowLimits().length === 0) return { kind: 'analyze', label: IMPORT_UPLOAD_COPY.analyze(waiting) };
    const handOff = this.handOffUrl();
    if (handOff) return { kind: 'assistant', label: this.handOffLabel(handOff) };
    if (this.saveOnly()) return { kind: 'save', label: this.copy.saveFile };
    return { kind: 'load', label: this.copy.load(this.summary().create + this.summary().update + this.summary().replace) };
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

  private goTo(pending: Pending): void {
    if (pending.table_id) this.review.openTable(pending.table_id);
    if (pending.key.startsWith('rows:')) {
      this.review.setFilter('error');
      this.wantsError.set(true);
      return;
    }
    this.afterRender(() => this.focusPending(pending.key));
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
      this.afterRender(() => this.focusPending(`decision:${decision.id}`));
      return;
    }
    this.review.announcement.set(this.copy.saved(this.textOf(decision).name, importOptionLabel(decision, answer.value)));
    if (decision.kind === 'duplicate' && answer.value === 'review' && decision.table_id) {
      this.review.openTable(decision.table_id);
      this.review.setFilter('repeated');
    }
    const [next] = this.openCards();
    if (!next) this.decidedOpen.set(true);
    this.afterRender(() => {
      if (next) this.focusPending(`decision:${next.decision.id}`);
      else (this.find('data-change', decision.id)?.querySelector<HTMLElement>('button') ?? this.heading())?.focus();
    });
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
    this.reopened.set(decision.id);
    this.afterRender(() => this.focusPending(`decision:${decision.id}`));
  }

  /** «Cambiar cuenta» of the line that squares the balance: its card has the accounts it may take. */
  changePlug(): void {
    const decision = this.tableDecisions().find((entry) => entry.kind === 'opening_plug');
    if (!decision) return;
    this.decidedOpen.set(true);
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
    this.review.openTable(tableId);
    this.focusColumn.set(column);
    this.columnsOpen.set(true);
  }

  onColumn(choice: ImportColumnChoice): void {
    const table = this.review.table();
    if (table) void this.review.setColumn(table.table_id, choice.column, choice.field);
  }

  onCells(edit: ImportCellsEdit): void {
    const table = this.review.table();
    if (table) void this.review.editRow(table.table_id, edit.row, edit.cells);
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

  showTable(tableId: string): void {
    this.review.openTable(tableId);
    this.afterRender(() => {
      const panel = this.host.nativeElement.querySelector<HTMLElement>(`#${this.panelId}`);
      panel?.scrollIntoView({ block: 'start' });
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

  async skipAi(): Promise<void> {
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
    this.manualOpen.set(false);
    if (!this.panel()) this.viewerOpen.set(false);
    else this.viewerOpen.set(!!this.viewSource());
    this.wantedRow.set(created.row_ref);
  }

  /** `blank`: it already has a row nobody wrote; that one is used. */
  async writeEmpty(tableId: string, blank = false): Promise<void> {
    if (!this.panel()) this.viewerOpen.set(false);
    this.review.openTable(tableId);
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

  async excludePage(sourceId: number, page: number): Promise<void> {
    const removed = await this.review.excludePages(sourceId, [page]);
    if (removed === null) return;
    this.review.announcement.set(this.copy.viewer.excluded(removed));
    this.toast.info(this.copy.viewer.excluded(removed));
  }

  async excludeFailed(): Promise<void> {
    const failed = (this.review.view()?.sources ?? []).filter((source) => source.pages_failed_ai.length > 0);
    const left: string[] = [];
    // One file that could not be saved does not stop the others, and it is named.
    for (const source of failed) {
      const pages = source.pages_failed_ai.map(({ page }) => page);
      if ((await this.review.excludePages(source.source_id, pages)) === null) {
        left.push(this.copy.pagesOf(importPageList(pages), source.file_name));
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
      this.review.openTable(known.table_id);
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
