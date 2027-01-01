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
import { RouterLink } from '@angular/router';

import { StoreSettingsFacade } from '../../../../../../../../core/store/store-settings/store-settings.facade';
import { AlertBannerComponent } from '../../../../../../../../shared/components/alert-banner/alert-banner.component';
import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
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
  type ImportDecisionView,
  type ImportRowChoice,
  type ImportTargetKey,
  importTargetEnabled,
  isImportMovementKind,
  isImportTargetKey,
} from '../../../../../../../../shared/constants/imports-contract';
import { CurrencyFormatService } from '../../../../../../../../shared/pipes/currency';
import { formatStoreDate, formatStoreDateTime } from '../../../../../../../../shared/utils/date.util';
import { ImportActionBarComponent } from '../../../components/import-action-bar/import-action-bar.component';
import { ImportColumnMapperComponent, type ImportColumnChoice } from '../../../components/import-column-mapper/import-column-mapper.component';
import {
  ImportDecisionCardComponent,
  type ImportDecisionAnswer,
} from '../../../components/import-decision-card/import-decision-card.component';
import { importChoosable } from '../../../components/import-existing-match/existing-choice';
import {
  ImportChoiceForAllComponent,
  type ImportChoiceForAll,
} from '../../../components/import-existing-match/import-choice-for-all.component';
import { importChoiceLabel } from '../../../components/import-existing-match/import-choice-pills.component';
import { ImportRowChoiceComponent } from '../../../components/import-existing-match/import-row-choice.component';
import { ImportFilesPanelComponent } from '../../../components/import-files-panel/import-files-panel.component';
import { ImportFilterPillsComponent } from '../../../components/import-filter-pills/import-filter-pills.component';
import { ImportModulesOverviewComponent } from '../../../components/import-modules-overview/import-modules-overview.component';
import { ImportTableEditorComponent } from '../../../components/import-table-editor/import-table-editor.component';
import {
  IMPORT_WIDE_SCREEN,
  type ImportCellsEdit,
  importCreatedReference,
} from '../../../components/import-table-editor/table-editor-model';
import { ImportVexComponent } from '../../../components/import-vex/import-vex.component';
import { IMPORT_COMMON_COPY, IMPORT_TARGET_LABELS, IMPORT_UPLOAD_COPY, importThousands } from '../../../constants/copy/common';
import { importShortDate } from '../../../constants/copy/history';
import {
  IMPORT_CREATES_SHOWN,
  IMPORT_MOVEMENT_LABELS,
  IMPORT_REVIEW_COPY,
  importChoicesOn,
  importOptionLabel,
} from '../../../constants/copy/review';
import { IMPORT_TARGET_ICONS } from '../../../constants/import-target-icons';
import type { ImportMissingPermission, ImportReviewRow } from '../../../services/review.api';
import { canDiscardImport } from '../../../state/import-run-screen';
import { ImportRunStore } from '../../../state/import-run.store';
import { ImportBulkValueModalComponent } from './bulk-value-modal.component';
import {
  type ImportModuleCard,
  importColumnHeader,
  importDecisionTextOf,
  importDetectedText,
  importIsActionDecision,
  importIsColumnDecision,
  importModuleCards,
  importModulesAcrossFiles,
  importPendingAnalysis,
  importReviewSummary,
  importTableName,
  importTableStaysOut,
  importTruncatedText,
} from './review-model';
import { type ImportErrorGroup, ReviewStore } from './review.store';

/** Value of «No importar esta hoja» in «Módulo». */
const NO_TARGET = 'none';
const TWO_HOURS_MS = 2 * 3_600_000;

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
  canRetry: boolean;
  runs: { public_id: string; number: number; rows: number }[];
}

/** One thing to answer: a card, an action or the columns of a table. */
interface Question {
  key: string;
  action?: ActionCard;
  card?: { decision: ImportDecisionView; text: { title: string; name: string } };
  columns?: PendingColumns;
}

/**
 * Screen «Revisar» for Excel and CSV (ODD §14.4, §14.5, §18.4): what each
 * file brings, what is pending, and the rows with the repeated ones in sight.
 * The rows are the center of the screen; beside them, one question at a time
 * and what was already answered. With several modules, a card per module comes
 * first and each one opens its table. An empty zone is not painted.
 *
 * Where others join: u5-03 puts the document header above «Módulo», the page
 * viewer beside the table and «Dividir» in the files; the choices for the
 * repeated rows, one by one and for all, are projected into
 * `app-import-table-editor` (§18.4.3); u5-04a listens to `confirmRequested`,
 * emitted once nothing blocks the primary.
 */
@Component({
  selector: 'app-import-review-step',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    EmptyStateComponent,
    IconComponent,
    ImportActionBarComponent,
    ImportBulkValueModalComponent,
    ImportChoiceForAllComponent,
    ImportColumnMapperComponent,
    ImportDecisionCardComponent,
    ImportFilesPanelComponent,
    ImportFilterPillsComponent,
    ImportModulesOverviewComponent,
    ImportRowChoiceComponent,
    ImportTableEditorComponent,
    ImportVexComponent,
    RouterLink,
    ScrollableTabsComponent,
    SelectorComponent,
  ],
  providers: [ReviewStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <div class="flex flex-col gap-3 md:gap-4">
      <!-- 1 · What the file brings and until when it is kept -->
      <header class="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
        <div class="flex min-w-0 flex-col gap-1">
          <h1 tabindex="-1" class="text-xl font-bold tracking-tight text-text-primary focus:outline-none md:text-2xl">
            {{ title() }}
          </h1>
          @if (summaryItems().length > 0) {
            <dl class="flex flex-wrap gap-x-4 gap-y-1 text-sm text-text-secondary" [attr.aria-label]="copy.summaryLabel">
              @for (item of summaryItems(); track item.key) {
                <div class="flex flex-wrap items-baseline gap-x-1" [attr.data-summary]="item.key">
                  <dt class="order-2">{{ item.label }}</dt>
                  <dd class="contents">
                    <strong class="order-1 font-bold tabular-nums text-text-primary">{{ thousands(item.count) }}</strong>
                    @if (item.hint) {
                      <span class="order-3">({{ item.hint }})</span>
                    }
                  </dd>
                </div>
              }
            </dl>
          }
        </div>
        <div class="flex flex-wrap items-center gap-2">
          @if (!expiresSoon()) {
            <p class="flex items-center gap-1.5 text-xs text-text-secondary" data-testid="expires">
              <app-icon name="clock" [size]="12" aria-hidden="true" />
              {{ copy.savedUntil(expiresText()) }}
            </p>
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
      @if (nothingToLoad() && !allOut()) {
        <p
          class="flex items-start gap-2 rounded-xl border border-primary/25 bg-primary/10 p-3 text-sm text-text-primary"
          role="status"
          data-testid="nothing-to-load"
        >
          <app-icon name="info" [size]="16" class="mt-0.5 shrink-0" aria-hidden="true" />
          {{ nothingText() }}
        </p>
      }

      <!-- 2 · One strip per reason -->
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
            <div bannerActions class="mt-2">
              <a class="text-xs font-semibold underline underline-offset-2" routerLink="/admin/subscription">{{
                copy.goToSubscription
              }}</a>
            </div>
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

      <div class="layout" [class.layout--table]="!!review.table()">
        <!-- 3 · One question at a time -->
        <section class="ask flex min-w-0 flex-col gap-3" [attr.aria-labelledby]="question() ? 'import-decisions-title' : null">
          @if (!allOut() && !review.readOnly()) {
            <div class="flex items-center gap-3 rounded-2xl border border-primary/25 bg-primary/10 px-4 py-3">
              <app-import-vex pose="checklist" class="h-16" [animated]="false" />
              <div class="min-w-0">
                @if (question()) {
                  <h2 id="import-decisions-title" class="text-sm font-bold text-text-primary md:text-base">
                    {{ copy.decisionsTitle(decisionCount()) }}
                  </h2>
                } @else {
                  <p class="text-sm font-bold text-text-primary md:text-base">{{ mood().title }}</p>
                }
                <p class="text-xs text-text-secondary md:text-sm">{{ mood().hint }}</p>
              </div>
            </div>
          }
          @for (item of question() ? [question()!] : []; track item.key) {
            @if (questions().length > 1) {
              <div class="flex items-center justify-between gap-2">
                <p class="text-xs font-semibold text-text-secondary" data-testid="question-of">
                  {{ copy.questionOf(questionIndex() + 1, questions().length) }}
                </p>
                <div class="flex gap-1">
                  <app-button variant="ghost" size="xsm" [ariaLabel]="copy.questionPrevious" (clicked)="ask(-1)">
                    <app-icon slot="icon" name="chevron-left" [size]="16" />
                  </app-button>
                  <app-button variant="ghost" size="xsm" [ariaLabel]="copy.questionNext" (clicked)="ask(1)">
                    <app-icon slot="icon" name="chevron-right" [size]="16" />
                  </app-button>
                </div>
              </div>
            }
            @if (item.action; as card) {
              <div
                tabindex="-1"
                class="flex flex-col gap-2 rounded-2xl border border-warning/25 bg-surface p-4 focus:outline-none"
                [attr.data-pending]="item.key"
              >
                <h3 class="flex items-start gap-2 text-sm font-semibold text-text-primary">
                  <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
                  <span>{{ card.title }}</span>
                </h3>
                @for (other of card.runs; track other.public_id) {
                  <a
                    class="w-fit text-xs font-semibold text-primary-on-tint underline underline-offset-2"
                    [routerLink]="['/admin/settings/imports', other.public_id]"
                    >{{ copy.openImport(other.number) }} · {{ copy.rowsRead(other.rows) }}</a
                  >
                }
                @if (card.canRetry && !review.readOnly()) {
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
            } @else if (item.card; as card) {
              <app-import-decision-card
                [attr.data-pending]="item.key"
                [decision]="card.decision"
                [title]="card.text.title"
                [busy]="review.saving()"
                [readOnly]="review.readOnly()"
                (answer)="onDecide(card.decision, $event)"
              />
            } @else if (item.columns; as group) {
              <div
                tabindex="-1"
                class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-4 focus:outline-none"
                [attr.data-pending]="item.key"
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

        <!-- 4 · The modules of the file, or the rows of the open one -->
        @if (overview()) {
          <app-import-modules-overview class="rows-zone min-w-0" [cards]="modules()" (opened)="openModule($event)" />
        } @else if (review.table(); as table) {
        <section
          tabindex="-1"
          class="rows-zone min-w-0 overflow-hidden rounded-2xl border border-border bg-surface focus:outline-none"
          [id]="panelId"
          [attr.role]="tabs().length > 1 ? 'tabpanel' : null"
          [attr.aria-label]="tableName()"
        >
          @if (modules().length > 1) {
            <div class="border-b border-border px-2 py-2 md:px-3">
              <app-button variant="ghost" size="sm" data-testid="all-modules" (clicked)="closeModule()">
                <app-icon slot="icon" name="arrow-left" [size]="14" />
                {{ copy.overview.back }}
              </app-button>
            </div>
          }
          @if (tabs().length > 1) {
            <app-scrollable-tabs
              class="block border-b border-border px-3 pt-3 md:px-4"
              size="sm"
              [tabs]="tabs()"
              [activeTab]="review.table()?.table_id ?? ''"
              [ariaLabel]="copy.tablesLabel"
              [panelId]="panelId"
              (tabChange)="review.openTable($event)"
            />
          }
          <div class="flex flex-wrap items-center gap-2 p-3 md:p-4">
            <app-import-filter-pills
              class="mr-auto"
              [pills]="review.filters()"
              [active]="review.filter()"
              (activeChange)="review.setFilter($event)"
            />
            @for (key of [table.table_id + ':' + review.refused()]; track key) {
              <app-selector
                class="min-w-36 flex-1 sm:w-40 sm:flex-none"
                size="sm"
                [ariaLabel]="copy.module"
                [placeholder]="copy.modulePlaceholder"
                [options]="moduleChoices"
                [value]="table.target"
                [disabled]="review.readOnly() || review.saving()"
                (valueChange)="onModule($event)"
              />
              @if (movements().length > 1) {
                <app-selector
                  class="min-w-36 flex-1 sm:w-56 sm:flex-none"
                  size="sm"
                  [ariaLabel]="copy.movement"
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
                <app-icon slot="icon" name="columns" [size]="14" />
                {{ copy.columns }}
              </app-button>
            }
          </div>
          @if (notices().length > 0) {
            <ul class="flex flex-col gap-1 px-3 pb-3 md:px-4">
              @for (notice of notices(); track notice.text) {
                <li class="flex items-start gap-1.5 text-xs text-text-secondary" data-testid="notice">
                  <app-icon [name]="notice.icon" [size]="12" class="mt-0.5 shrink-0" aria-hidden="true" />
                  <span>{{ notice.text }}</span>
                </li>
              }
            </ul>
          }
          @for (missing of missingColumns(); track missing.key) {
            <div
              tabindex="-1"
              class="mx-3 mb-3 flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-sm focus:outline-none md:mx-4"
              [class]="saveOnly() ? 'border-border text-text-secondary' : 'border-error/25 bg-error/5 text-error'"
              [attr.data-pending]="saveOnly() ? null : 'required:' + table.table_id"
              data-testid="missing-column"
            >
              <app-icon [name]="saveOnly() ? 'info' : 'alert-circle'" [size]="14" aria-hidden="true" />
              {{ saveOnly() ? copy.optionalColumn(missing.label) : copy.missingColumn(missing.label) }}
              @if (!review.readOnly()) {
                <app-button variant="outline" size="sm" (clicked)="openColumns(table.table_id, null)">{{
                  copy.choose
                }}</app-button>
              }
            </div>
          }

          @if (review.errorGroups().length > 0 && !review.readOnly()) {
            <ul class="flex max-h-40 flex-col gap-2 overflow-y-auto px-3 pb-3 md:px-4" [attr.aria-label]="copy.errorsLabel">
              @for (group of review.errorGroups(); track group.key) {
                <li
                  class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-error/25 bg-error/5 py-2 pl-3 pr-2 text-sm text-text-primary"
                >
                  <span class="min-w-0">{{ copy.errorGroup(group.count, group.message) }}</span>
                  @if (group.column !== null || group.field === null) {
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
            </ul>
          }

          @if (review.rowsFailed()) {
            <app-alert-banner class="mx-3 mb-3 md:mx-4" tone="token" variant="danger" icon="alert-circle">
              {{ copy.loadError }}
              <div bannerActions class="mt-2">
                <app-button variant="outline" size="sm" (clicked)="review.retryRows()">{{ copy.retry }}</app-button>
              </div>
            </app-alert-banner>
          }
          @if (review.rows(); as page) {
            @if (page.rows.length > 0 && review.columns()) {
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
                (nextPending)="nextPending()"
              >
                @if (choosable() && !review.readOnly()) {
                  <app-import-choice-for-all
                    class="mx-3 md:mx-4"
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
              @if (creates() || ignoredColumns() > 0) {
                <div class="flex flex-wrap gap-x-4 gap-y-1 px-3 py-3 text-sm text-text-secondary md:px-4">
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
                  @if (ignoredColumns() > 0) {
                    <p data-testid="ignored-columns">{{ copy.ignoredColumns(ignoredColumns()) }}</p>
                  }
                </div>
              }
            } @else if (page.rows.length === 0) {
              <p class="px-4 py-10 text-center text-sm text-text-secondary">
                {{ review.filter() === 'all' ? copy.noRowsAtAll : copy.noRows }}
              </p>
            }
          } @else if (table.target && !review.rowsFailed()) {
            <div class="mx-3 mb-3 h-64 rounded-xl bg-text-secondary/10 md:mx-4 motion-safe:animate-pulse" aria-hidden="true"></div>
          }
        </section>
        }

        <!-- 5 · What was answered, the stock and the files -->
        <div class="more flex min-w-0 flex-col gap-4">
          @if (decided().length > 0) {
            <section class="rounded-2xl border border-border bg-surface p-4" aria-labelledby="import-decided-title">
              <h2 id="import-decided-title" class="flex items-center gap-2 text-sm font-semibold text-text-primary">
                <app-icon name="check-circle" [size]="16" class="text-success" aria-hidden="true" />
                {{ decidedByVendix() ? copy.recognizedTitle : copy.answeredTitle }}
              </h2>
              <ul class="mt-2 flex max-h-80 flex-col divide-y divide-border overflow-y-auto">
                @for (line of decided(); track line.decision.id) {
                  <li class="py-2 last:pb-0">
                    @if (reopened() === line.decision.id) {
                      <app-import-decision-card
                        [attr.data-pending]="'decision:' + line.decision.id"
                        [decision]="line.decision"
                        [title]="line.text.title"
                        [busy]="review.saving()"
                        (answer)="onDecide(line.decision, $event)"
                      />
                    } @else {
                      <div class="flex items-center justify-between gap-2 text-sm">
                        <span class="min-w-0">
                          <span class="block text-xs text-text-secondary">{{ line.text.name }}</span>
                          <span class="block font-medium text-text-primary">{{ line.option }}</span>
                        </span>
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
            </section>
          }
          @if (stock(); as entry) {
            <div
              class="flex flex-col gap-1 rounded-2xl border border-border bg-surface p-4 text-sm text-text-secondary"
              data-testid="stock-entry"
            >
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
                <p class="flex items-start gap-1.5 text-warning" data-testid="without-location">
                  <app-icon name="alert-triangle" [size]="14" class="mt-0.5 shrink-0" aria-hidden="true" />
                  {{ entry.withoutLocation }}
                </p>
              }
            </div>
          }
          @for (module of sameNameModules(); track module) {
            <p class="text-xs text-text-secondary" data-testid="same-name">
              {{ copy.sameNameAcrossFiles(targetLabels[module]) }}
            </p>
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
            (importSheet)="review.setTarget($event.table_id, $event.target)"
          />

        </div>
      </div>

      <p class="sr-only" role="status" data-testid="saved">{{ review.announcement() }}</p>

      @if (!review.readOnly() && !allOut()) {
        <app-import-action-bar role="group" [attr.aria-label]="copy.barLabel">
          <p
            class="w-full text-sm font-medium sm:mr-auto sm:w-auto"
            [class]="summary().errors > 0 ? 'text-error' : 'text-text-secondary'"
            aria-live="polite"
            data-testid="counters"
          >
            {{ copy.counters(summary().errors, decisionCount(), otherBlockers().length) }}
          </p>
          @if (canDiscard()) {
            <app-button variant="ghost" size="sm" (clicked)="run.discardOpen.set(true)">
              <app-icon slot="icon" name="trash-2" [size]="14" />
              {{ common.discard }}
            </app-button>
          }
          @if (blockers().length > 0 || summary().errors > 0) {
            <app-button class="ml-auto sm:ml-0" variant="outline" size="sm" (clicked)="nextPending()">
              <app-icon slot="icon" name="arrow-right" [size]="14" />
              {{ copy.nextPending }}
            </app-button>
          }
          <app-button
            class="w-full sm:w-auto"
            variant="primary"
            [fullWidth]="true"
            customClasses="!h-11"
            [loading]="run.busy() === 'analyze'"
            data-testid="primary"
            (clicked)="onPrimary()"
            >{{ primary().label }}</app-button
          >
        </app-import-action-bar>
      } @else if (canDiscard()) {
        <div class="flex justify-end">
          <app-button variant="ghost" size="sm" (clicked)="run.discardOpen.set(true)">
            <app-icon slot="icon" name="trash-2" [size]="14" />
            {{ common.discard }}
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
      (fieldChange)="onColumn($event)"
      (decide)="review.decide($event.decision, $event.answer.value, $event.answer.typed)"
    />
    <app-import-bulk-value-modal
      [(isOpen)]="valueOpen"
      [field]="valueGroup()?.label ?? ''"
      [count]="valueGroup()?.count ?? null"
      (applied)="applyValue($event)"
    />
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

    .rows-zone {
      grid-area: rows;
    }

    .more {
      grid-area: more;
    }

    @media (min-width: 1280px) {
      .layout--table {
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
  readonly editor = viewChild(ImportTableEditorComponent);
  readonly wide = inject(IMPORT_WIDE_SCREEN);

  /** Nothing blocks the primary: whoever confirms (u5-04a) takes it from here. */
  readonly confirmRequested = output<'load' | 'save_only'>();

  readonly copy = IMPORT_REVIEW_COPY;
  readonly common = IMPORT_COMMON_COPY;
  readonly targetLabels = IMPORT_TARGET_LABELS;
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

  /** «Encontré 8 productos». */
  readonly title = computed(() => {
    const tables = this.review.tables();
    const rows = tables.reduce((sum, table) => sum + table.counts.total, 0);
    if (rows === 0) return this.copy.title;
    if (this.modules().length > 1) return this.copy.foundModules(rows, this.modules().length);
    return tables.length > 1 ? this.copy.foundIn(rows, tables.length) : this.copy.found(rows, tables[0].target);
  });

  readonly canDiscard = computed(() => {
    const view = this.review.view();
    return !!view && canDiscardImport(view);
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
  readonly nothingToLoad = computed(() => this.saveOnly() && this.pendingAnalysis().length === 0);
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
  private readonly rowLimits = computed(() => (this.review.view()?.sources ?? []).filter((source) => !!source.row_limit));
  private readonly pendingAnalysis = computed(() => importPendingAnalysis(this.review.view()?.sources ?? []));

  // ─── Decisions ────────────────────────────────────────────────────────────

  /** Of the run, or of a table that loads: nobody has to answer about a sheet left out. */
  private readonly decisions = computed<ImportDecisionView[]>(() => {
    const ids = new Set(this.review.tables().map((table) => table.table_id));
    return (this.review.view()?.decisions ?? []).filter((decision) => !decision.table_id || ids.has(decision.table_id));
  });
  private readonly open = computed(() => this.decisions().filter((decision) => decision.status === 'open'));

  readonly openCards = computed(() =>
    this.open()
      .filter((decision) => !importIsActionDecision(decision) && !importIsColumnDecision(decision))
      .map((decision) => ({ decision, text: this.textOf(decision) })),
  );

  /** `row_limit` has its own notice with «Quitar archivo» in «Archivos» while a file carries it. */
  readonly actionCards = computed<ActionCard[]>(() =>
    this.open()
      .filter((decision) => importIsActionDecision(decision) && !(decision.kind === 'row_limit' && this.rowLimits().length > 0))
      .map((decision) => ({
        id: decision.id,
        title: this.textOf(decision).title,
        canRetry: decision.kind === 'staging_capacity',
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

  /** Everything to answer, in the order it is solved; the screen shows one at a time. */
  readonly questions = computed<Question[]>(() => [
    ...this.actionCards().map((action) => ({ key: `decision:${action.id}`, action })),
    ...this.openCards().map((card) => ({ key: `decision:${card.decision.id}`, card })),
    ...this.pendingColumns().map((columns) => ({ key: `columns:${columns.table_id}`, columns })),
  ]);
  /** The question asked for; the first one while nobody asks for another, or once it is answered. */
  private readonly asked = signal<string | null>(null);
  readonly questionIndex = computed(() =>
    Math.max(
      0,
      this.questions().findIndex((question) => question.key === this.asked()),
    ),
  );
  readonly question = computed<Question | null>(() => this.questions()[this.questionIndex()] ?? null);
  readonly decisionCount = computed(() => this.questions().length);
  readonly mood = computed(() => {
    if (this.question()) return { title: '', hint: this.copy.questionsHint };
    // A missing column is in red in its table; the other ones are notices.
    if (this.otherBlockers().some((pending) => !pending.table_id)) return { title: this.copy.fixTitle, hint: this.copy.blockedHint };
    if (this.blockers().length > 0 || this.summary().errors > 0) return { title: this.copy.fixTitle, hint: this.copy.fixHint };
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

  // ─── Modules ──────────────────────────────────────────────────────────────

  readonly modules = computed<ImportModuleCard[]>(() => {
    const view = this.review.view();
    const columns = this.review.allColumns();
    const tables = this.review.tables();
    const missing = tables.filter((table) => !this.saveOnly() && (columns[table.table_id]?.required_missing.length ?? 0) > 0);
    return importModuleCards(tables, {
      sources: view?.sources ?? [],
      missing: new Set(missing.map((table) => table.table_id)),
      asking: new Set(this.open().flatMap((decision) => (decision.table_id ? [decision.table_id] : []))),
      missing_permissions: view?.missing_permissions ?? [],
    });
  });
  /** The person went into a table. */
  private readonly inTable = signal(false);
  /** Several kinds of data: first one card for each, and the tables when one is opened. */
  readonly overview = computed(() => this.modules().length > 1 && !this.inTable());

  // ─── Table ────────────────────────────────────────────────────────────────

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
        case 'imports.notice.opening_plug':
          if (params) {
            lines.push({
              icon: 'info',
              text: this.copy.openingPlug(params['line'], params['account'], params['side'], params['amount']),
            });
          }
          break;
        case 'imports.notice.doubtful_format':
          lines.push({ icon: 'alert-triangle', text: this.copy.doubtfulFormat });
          break;
      }
    }
    return lines;
  });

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
      (this.review.columns()?.columns ?? []).filter(
        (column) => column.field === null && !this.undecided().has(column.column),
      ).length,
  );

  readonly columnsOpen = signal(false);
  readonly focusColumn = signal<string | null>(null);
  readonly valueOpen = signal(false);
  readonly valueGroup = signal<ImportErrorGroup | null>(null);

  /** «Siguiente pendiente» asked for a row to fix and its page is still coming. */
  private readonly wantsError = signal(false);

  constructor() {
    effect(() => {
      if (!this.wantsError() || !this.review.rowsCurrent()) return;
      untracked(() => this.wantsError.set(false));
      this.afterRender(() => this.editor()?.focusFirstError());
    });
  }

  // ─── Primary ──────────────────────────────────────────────────────────────

  /** What keeps the import from loading, in the order the person solves it; each one is a `data-pending`. */
  readonly blockers = computed<{ key: string; table_id?: string }[]>(() => {
    const view = this.review.view();
    if (!view) return [];
    const columns = this.review.allColumns();
    return [
      ...(this.review.conflict() ? [{ key: 'conflict' }] : []),
      ...(this.subscriptionOff() ? [{ key: 'subscription' }] : []),
      ...this.rowLimits().map((source) => ({ key: `row_limit:${source.source_id}` })),
      ...(this.pendingAnalysis().length > 0 ? [{ key: 'analysis' }] : []),
      ...this.permissions().map((entry) => ({ key: entry.key })),
      ...(this.stockBlock() ? [{ key: 'stock' }] : []),
      ...this.actionCards().map((card) => ({ key: `decision:${card.id}` })),
      ...this.openCards().map((card) => ({ key: `decision:${card.decision.id}` })),
      ...this.pendingColumns().map((group) => ({ key: `columns:${group.table_id}` })),
      ...this.review
        .tables()
        .filter((table) => !this.saveOnly() && (columns[table.table_id]?.required_missing.length ?? 0) > 0)
        .map((table) => ({ key: `required:${table.table_id}`, table_id: table.table_id })),
    ];
  });

  /** The ones that are not a question: a notice, a permission, an account or a missing column. */
  readonly otherBlockers = computed(() => {
    const questions = new Set(this.questions().map((question) => question.key));
    return this.blockers().filter((pending) => !questions.has(pending.key));
  });

  readonly primary = computed<{ kind: 'analyze' | 'save' | 'load'; label: string }>(() => {
    const waiting = this.pendingAnalysis().length;
    if (waiting > 0 && this.rowLimits().length === 0) return { kind: 'analyze', label: IMPORT_UPLOAD_COPY.analyze(waiting) };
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
    const [first] = this.blockers();
    if (first) {
      this.lastPending = { key: first.key, index: 0 };
      this.goTo(first);
      return;
    }
    // An edit may still be on its way: the server has the last word.
    if (!this.review.view()?.can_confirm) await this.run.refresh();
    const view = this.review.view();
    if (view?.can_confirm) this.confirmRequested.emit(view.confirm_mode);
    else if (this.blockers().length === 0) this.toast.info(this.review.saving() ? this.copy.busy : this.copy.cannotConfirm);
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

  openModule(card: ImportModuleCard): void {
    // Already in one of its tables: that one stays open.
    if (!card.tables.includes(this.review.table()?.table_id ?? '')) this.review.openTable(card.tables[0]);
    this.inTable.set(true);
    this.afterRender(() => this.host.nativeElement.querySelector<HTMLElement>(`#${this.panelId}`)?.focus());
  }

  /** Back to the cards, on the one it came from. */
  closeModule(): void {
    const table = this.review.table()?.table_id ?? '';
    const from = this.modules().find((card) => card.tables.includes(table));
    this.inTable.set(false);
    this.afterRender(() => this.find('data-module', from?.key ?? '')?.focus());
  }

  private showTable(tableId: string): void {
    this.review.openTable(tableId);
    this.inTable.set(true);
  }

  /** Another question, without answering this one. */
  ask(step: 1 | -1): void {
    const all = this.questions();
    if (all.length === 0) return;
    const next = all[(this.questionIndex() + step + all.length) % all.length];
    this.showPending(next.key);
  }

  private goTo(pending: { key: string; table_id?: string }): void {
    if (pending.table_id) this.showTable(pending.table_id);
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
    const target = zone?.matches('app-import-decision-card') ? zone.querySelector<HTMLElement>('h3') : zone;
    target?.scrollIntoView({ block: 'center' });
    target?.focus({ preventScroll: true });
  }

  // ─── Answers and edits ────────────────────────────────────────────────────

  async onDecide(decision: ImportDecisionView, answer: ImportDecisionAnswer): Promise<void> {
    if (!(await this.review.decide(decision, answer.value, answer.typed))) return;
    this.reopened.set(null);
    this.review.announcement.set(this.copy.saved(this.textOf(decision).name, importOptionLabel(decision, answer.value)));
    if (decision.kind === 'duplicate' && answer.value === 'review' && decision.table_id) {
      this.showTable(decision.table_id);
      this.review.setFilter('warning');
    }
    const [next] = this.openCards();
    if (next) this.showPending(`decision:${next.decision.id}`);
    else {
      this.afterRender(() =>
        (this.find('data-change', decision.id)?.querySelector<HTMLElement>('button') ?? this.heading())?.focus(),
      );
    }
  }

  reopen(decision: ImportDecisionView): void {
    if (importIsColumnDecision(decision) && decision.table_id) {
      this.openColumns(decision.table_id, decision.column ?? null);
      return;
    }
    this.reopened.set(decision.id);
    this.afterRender(() => this.focusPending(`decision:${decision.id}`));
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
      filter: { error_code: group.code, column: group.column },
      set: { column: group.column, value },
    });
  }

  excludeGroup(group: ImportErrorGroup): void {
    const table = this.review.table();
    if (!table) return;
    void this.review.editRows(table.table_id, {
      filter: { error_code: group.code, ...(group.column ? { column: group.column } : {}) },
      exclude: true,
    });
  }

  // ─── Internals ────────────────────────────────────────────────────────────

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
