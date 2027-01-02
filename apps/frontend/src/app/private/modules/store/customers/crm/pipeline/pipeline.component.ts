import {
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import {
  CdkDrag,
  CdkDragDrop,
  CdkDropList,
  CdkDropListGroup,
} from '@angular/cdk/drag-drop';
import { CdkScrollable, ScrollDispatcher } from '@angular/cdk/scrolling';
import { firstValueFrom, fromEvent } from 'rxjs';
import {
  BadgeComponent,
  ButtonComponent,
  ConfirmationModalComponent,
  EmptyStateComponent,
  IconComponent,
  InputComponent,
  InputsearchComponent,
  ModalComponent,
  OptionsDropdownComponent,
  RowActionsMenuComponent,
  SelectorComponent,
  SpinnerComponent,
  ToastService,
} from '../../../../../../shared/components';
import type {
  FilterConfig,
  FilterValues,
  TableAction,
} from '../../../../../../shared/components';
import { CurrencyFormatService, CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { FillScreenDirective } from '../inbox/fill-screen.directive';
import { figureLabel } from '../inbox/crm-inbox.utils';
import {
  CrmCompactHeaderComponent,
  CrmHeaderAction,
  CrmHeaderFigure,
} from '../shared/crm-compact-header.component';
import { CrmService } from '../shared/crm.service';
import {
  CrmBoard,
  CrmBoardStage,
  CrmOpportunity,
  CrmOpportunitySource,
  CrmCustomer,
  CrmPerson,
  CrmSegmentOrigin,
  CRM_DEFAULT_LOST_REASONS,
  CRM_OPPORTUNITY_SOURCE_LABELS,
  CrmTag,
  personName,
} from '../shared/crm.interface';
import {
  crmCanSeeAll,
  escapeHtml,
  formatDateOnly,
  formatDateTime,
  stageDisplayColor,
} from '../shared/crm.utils';
import { StoreUserLookupService } from '../../../../../../shared/services/store-user-lookup.service';
import {
  OpportunityFormModalComponent,
  OpportunityModalAction,
} from './opportunity-form-modal.component';
import { OpportunityDetailModalComponent } from './opportunity-detail-modal.component';
import {
  OpportunityQuickActionsComponent,
  OpportunityQuickAction,
} from './opportunity-quick-actions.component';
import { OpportunityTagsModalComponent } from './opportunity-tags-modal.component';
import { TaskFormModalComponent } from '../shared/task-form-modal.component';
import { CrmCustomerSegmentsComponent } from '../shared/crm-customer-segments.component';
import { SegmentFormModalComponent } from '../segments/segment-form-modal.component';
import {
  SegmentPreset,
  pipelineSegmentPreset,
  stageSegmentPreset,
} from '../segments/segment-conditions.utils';
import { StageSegmentRuleModalComponent } from './stage-segment-rule-modal.component';
import { CARD_HOLD_MS, CardPressDirective } from './card-press.directive';
import { RowClickDirective } from '../../../../../../shared/directives/row-click.directive';
import { rememberInHomePanel } from '../../../dashboard/home-panels/home-panel-memory.service';

type PipelineView = 'board' | 'list';

/** Below `md` the pipeline picker sits in the header and the view switch in the options. */
const MOBILE_QUERY = '(max-width: 767.98px)';

/** Compact relative date for the last activity of a card («hoy», «hace 3 d»). */
function relativeDays(iso: string, now: Date = new Date()): string {
  const days = Math.floor((now.getTime() - new Date(iso).getTime()) / 86_400_000);
  if (!Number.isFinite(days) || days <= 0) return 'hoy';
  if (days === 1) return 'ayer';
  if (days < 30) return `hace ${days} d`;
  if (days < 365) return `hace ${Math.floor(days / 30)} m`;
  return `hace ${Math.floor(days / 365)} a`;
}

/** Avatars shown on a card before the «+N» chip. */
const MAX_CARD_PEOPLE = 3;

const STATUS_LABELS: Record<CrmOpportunity['status'], string> = {
  open: 'Abierta',
  won: 'Ganada',
  lost: 'Perdida',
};

/** Nearest ancestor that scrolls vertically (the admin layout's `<main>`). */
function verticalScrollParent(element: HTMLElement): HTMLElement | null {
  let node = element.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
    node = node.parentElement;
  }
  return null;
}

/**
 * Clientes → Pipeline (PLAN-CRM §7, H4; QUI-1220): compact kanban by stage with
 * drag and drop (`@angular/cdk/drag-drop`) and a list view. Dropping on a
 * "lost" stage asks for the reason first.
 *
 * Cards (QUI-1253, same on desktop and phones): no drag handle. A long press
 * (`CARD_HOLD_MS`, mouse and finger) picks the whole card up, a short click or
 * tap opens the opportunity and a swipe scrolls the board natively. The «…»
 * button opens the actions dropdown and never starts a drag. While dragging,
 * CDK auto-scrolls every registered scroll container near the pointer: the
 * stages row (`cdkScrollable`), each column (the drop list itself) and the page.
 *
 * QUI-1348: compact like the Bandeja. The figures sit in the header line and the
 * board (or the list) reaches the bottom of the screen, scrolling inside.
 */
@Component({
  selector: 'app-crm-pipeline',
  standalone: true,
  hostDirectives: [FillScreenDirective],
  host: { class: 'block w-full overflow-hidden' },
  imports: [
    RowClickDirective,
    NgTemplateOutlet,
    FormsModule,
    RouterLink,
    CdkDrag,
    CdkDropList,
    CdkDropListGroup,
    CdkScrollable,
    BadgeComponent,
    ButtonComponent,
    ConfirmationModalComponent,
    CurrencyPipe,
    InputComponent,
    EmptyStateComponent,
    IconComponent,
    InputsearchComponent,
    ModalComponent,
    OptionsDropdownComponent,
    RowActionsMenuComponent,
    SelectorComponent,
    SpinnerComponent,
    CrmCompactHeaderComponent,
    OpportunityFormModalComponent,
    OpportunityDetailModalComponent,
    OpportunityQuickActionsComponent,
    OpportunityTagsModalComponent,
    TaskFormModalComponent,
    CrmCustomerSegmentsComponent,
    StageSegmentRuleModalComponent,
    SegmentFormModalComponent,
    CardPressDirective,
  ],
  styles: [
    `
      .board-column {
        width: 16rem;
        min-width: 16rem;
      }
      /* QUI-1253: the long-press menu of the phone never covers a card. */
      .opp-card {
        -webkit-touch-callout: none;
        transition-property: box-shadow, border-color, scale;
        transition-duration: 160ms;
      }
      /* Held long enough: the card lifts before it moves. The scale property, not
         transform, because CDK positions the preview with an inline transform. */
      .opp-card.is-armed {
        scale: 1.02;
        border-color: var(--color-primary);
        box-shadow: var(--shadow-md);
        cursor: grabbing;
      }
      .cdk-drag-preview {
        scale: 1.02;
        box-shadow: var(--shadow-lg);
        cursor: grabbing;
      }
      .cdk-drag-placeholder {
        opacity: 0.4;
        border-style: dashed;
      }
      .cdk-drag-animating,
      .cdk-drop-list-dragging .cdk-drag {
        transition: transform 200ms cubic-bezier(0, 0, 0.2, 1);
      }
      @media (prefers-reduced-motion: reduce) {
        .opp-card.is-armed,
        .cdk-drag-preview {
          scale: none;
        }
      }
    `,
  ],
  template: `
    <!-- On a phone it goes in the header, next to «Nueva oportunidad»; wider, in the bar of the board. -->
    <ng-template #pipelinePicker>
      <div class="flex min-w-0 flex-1 items-center gap-1 md:flex-none md:gap-2" data-testid="pipeline-picker">
        <div class="min-w-0 flex-1 md:w-52 md:flex-none">
          <app-selector
            size="sm"
            placeholder="Pipeline"
            [options]="pipelineOptions()"
            [searchable]="pipelineOptions().length > 6"
            [value]="currentPipelineId()"
            (valueChange)="onPipelineSelect($event)"
          ></app-selector>
        </div>
        @if (board(); as current) {
          <button
            type="button"
            class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md hover:bg-[var(--color-background)]"
            [class.text-primary]="isPinned()"
            [disabled]="pinning()"
            [attr.aria-pressed]="isPinned()"
            [attr.aria-label]="isPinned() ? 'Quitar pipeline fijado' : 'Fijar este pipeline'"
            [title]="isPinned() ? 'Pipeline fijado: se abre al entrar. Clic para quitar' : 'Fijar este pipeline para abrirlo al entrar'"
            (click)="togglePin()"
          >
            <app-icon name="pin" [size]="16"></app-icon>
          </button>
          @if (current.pipeline.is_default) {
            <app-badge class="hidden shrink-0 lg:block" variant="info" size="xs">Predeterminado</app-badge>
          }
        }
        @if (canCreateSegments() && board()) {
          <button
            type="button"
            class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-text-secondary hover:bg-[var(--color-background)]"
            aria-label="Crear segmento con los clientes de este pipeline"
            title="Crear segmento con los clientes de este pipeline"
            data-test="pipeline-segment"
            (click)="createPipelineSegment()"
          >
            <app-icon name="pie-chart" [size]="16"></app-icon>
          </button>
        }
        @if (canConfigure()) {
          <a
            class="inline-flex h-8 min-w-8 shrink-0 items-center justify-center gap-1 rounded-md px-2 text-xs font-semibold text-primary hover:bg-[var(--color-background)]"
            routerLink="/admin/customers/pipeline/manage"
            aria-label="Gestionar pipelines"
            title="Gestionar pipelines"
          >
            <app-icon name="settings" [size]="14"></app-icon>
            <span class="hidden xl:inline">Gestionar pipelines</span>
            <span class="hidden md:inline xl:hidden">Gestionar</span>
          </a>
        }
      </div>
    </ng-template>

    <section class="flex h-full min-h-0 w-full flex-col pb-1 md:pb-2">
      <!-- Over the bar and the board: the pipeline options open from here on a phone. -->
      <app-crm-compact-header
        class="relative z-20"
        title="Pipeline"
        icon="trending-up"
        testPrefix="pipeline"
        [figures]="figures()"
        [wrapFigures]="true"
        [actions]="headerActions()"
        (actionClicked)="openNew()"
      >
        @if (isMobile()) {
          <ng-container [ngTemplateOutlet]="pipelinePicker"></ng-container>
        }
      </app-crm-compact-header>

      <div
        class="flex min-h-0 flex-1 flex-col md:overflow-hidden md:rounded-2xl md:border md:border-border md:bg-surface"
      >
        <!-- Over the board: the filters open on top of it. -->
        <div
          class="relative z-10 flex shrink-0 items-center gap-2 px-1 pb-1.5 md:flex-wrap md:justify-between md:border-b md:border-border md:p-2"
          data-testid="pipeline-toolbar"
        >
          @if (!isMobile()) {
          <div class="flex min-w-0 flex-wrap items-center gap-2">
            <ng-container [ngTemplateOutlet]="pipelinePicker"></ng-container>
            <div class="inline-flex w-fit shrink-0 rounded-xl border border-[var(--color-border)] p-0.5" role="group" aria-label="Vista">
              <button
                type="button"
                class="inline-flex h-8 items-center gap-1 rounded-md px-3 text-sm font-semibold"
                [class.bg-primary]="view() === 'board'"
                [class.text-white]="view() === 'board'"
                [attr.aria-pressed]="view() === 'board'"
                (click)="view.set('board')"
              >
                <app-icon name="columns" [size]="14"></app-icon> Tablero
              </button>
              <button
                type="button"
                class="inline-flex h-8 items-center gap-1 rounded-md px-3 text-sm font-semibold"
                [class.bg-primary]="view() === 'list'"
                [class.text-white]="view() === 'list'"
                [attr.aria-pressed]="view() === 'list'"
                (click)="view.set('list')"
              >
                <app-icon name="list" [size]="14"></app-icon> Lista
              </button>
            </div>
          </div>
          }
          <div class="flex min-w-0 flex-1 items-center gap-2 md:flex-none">
            <app-inputsearch
              class="min-w-0 flex-1 md:w-64 md:flex-none"
              placeholder="Buscar oportunidad o cliente..."
              [debounceTime]="350"
              [ngModel]="search()"
              (searchChange)="search.set($event)"
            ></app-inputsearch>
            <app-options-dropdown
              [adaptive]="true"
              [filters]="filterConfigs()"
              [filterValues]="filterValues()"
              [isLoading]="loading()"
              [panelFit]="true"
              (filterChange)="onFilterChange($event)"
              (clearAllFilters)="onClearFilters()"
            ></app-options-dropdown>
          </div>
        </div>

        @if (error() && !board()) {
          <div class="min-h-0 flex-1 overflow-y-auto p-2">
          <app-empty-state
            icon="alert-triangle"
            title="No pudimos cargar el pipeline"
            [description]="error()!"
            [showActionButton]="false"
            [showRefreshButton]="true"
            (refreshClick)="load()"
          ></app-empty-state>
          </div>
        } @else if (!board()) {
          <div class="flex justify-center py-12"><app-spinner></app-spinner></div>
        } @else if (view() === 'board') {
          <div class="flex min-h-0 flex-1 flex-col md:p-2">
          @if (board()!.truncated) {
            <p class="mb-1 shrink-0 px-1 text-xs text-[var(--color-text-muted)]">
              Se muestran las 500 oportunidades más recientes. Usa el buscador para encontrar otras.
            </p>
          }
          <div
            class="flex min-h-0 flex-1 gap-2 overflow-x-auto overflow-y-hidden"
            cdkDropListGroup
            cdkScrollable
          >
            @for (stage of stages(); track stage.id) {
              <div class="board-column flex min-h-0 flex-col rounded-xl border border-[var(--color-border)] bg-[var(--color-background)]">
                <div class="flex shrink-0 items-center justify-between gap-1 border-b border-[var(--color-border)] px-2 py-1.5">
                  <div class="min-w-0">
                    <div class="flex items-center gap-1.5">
                      <span class="h-2 w-2 shrink-0 rounded-full" [style.background]="stageColor(stage)"></span>
                      <span class="truncate text-xs font-semibold text-[var(--color-text-primary)]">{{ stage.name }}</span>
                      <span class="text-xs text-[var(--color-text-muted)]">{{ stage.count }}</span>
                      @if (stage.stale_count) {
                        <span
                          class="inline-flex items-center gap-0.5 text-xs text-[var(--color-warning)]"
                          [title]="stage.stale_count + ' estancadas'"
                          data-test="stale-count"
                        >
                          <app-icon name="hourglass" [size]="11"></app-icon>{{ stage.stale_count }}
                        </span>
                      }
                    </div>
                    <div class="text-xs text-[var(--color-text-muted)]" data-test="stage-totals">
                      {{ +stage.total_amount | currency }}
                      @if (stage.weighted_amount !== undefined) {
                        · pond. {{ +stage.weighted_amount | currency }}
                      }
                    </div>
                  </div>
                  @if (canCreateSegments()) {
                    <button
                      type="button"
                      class="-mr-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--color-text-muted)] hover:bg-[var(--color-surface)]"
                      [attr.aria-label]="'Crear segmento con los clientes de ' + stage.name"
                      title="Crear segmento con los clientes de esta etapa"
                      data-test="stage-segment"
                      (click)="createStageSegment(stage)"
                    >
                      <app-icon name="pie-chart" [size]="14"></app-icon>
                    </button>
                  }
                  @if (canConfigure()) {
                    <button
                      type="button"
                      class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-[var(--color-surface)]"
                      [style.color]="hasSegmentRule(stage) ? 'var(--color-primary)' : 'var(--color-text-muted)'"
                      [attr.aria-label]="'Segmentación automática de ' + stage.name"
                      [title]="hasSegmentRule(stage) ? 'Segmentación automática activa' : 'Segmentación automática'"
                      (click)="openStageRule(stage)"
                    >
                      <app-icon name="users" [size]="14"></app-icon>
                    </button>
                  } @else if (hasSegmentRule(stage)) {
                    <span class="inline-flex shrink-0 text-primary" title="Segmentación automática activa">
                      <app-icon name="users" [size]="14"></app-icon>
                    </span>
                  }
                </div>
                <div
                  class="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-1.5"
                  cdkDropList
                  [id]="'stage-' + stage.id"
                  [cdkDropListData]="stage"
                  [cdkDropListDisabled]="!canManage()"
                  (cdkDropListDropped)="onDrop($event)"
                >
                  @for (card of stage.opportunities; track card.id) {
                    <!--
                      QUI-1253: one layout for desktop and phones. Title (2 lines), customer,
                      amount | close date, then the footer: metrics, and people | channel.
                      A long press picks the card up (same hold with mouse and finger); a short
                      click or tap opens it; a swipe scrolls the board; «…» opens the actions.
                    -->
                    <article
                      class="opp-card flex shrink-0 cursor-pointer select-none flex-col gap-2 rounded-xl border border-border bg-surface p-3 hover:shadow-sm"
                      [style.border-color]="card.is_stale ? 'var(--color-warning)' : null"
                      data-test="opportunity-card"
                      cdkDrag
                      appCrmCardPress
                      [cardPressDisabled]="!canManage()"
                      [cdkDragDisabled]="!canManage()"
                      [cdkDragStartDelay]="dragHold"
                      [cdkDragData]="card"
                      (cdkDragStarted)="dragging = true"
                      (cdkDragEnded)="onDragEnded()"
                      (click)="openDetail(card)"
                    >
                      <div class="flex items-start gap-1">
                        <button
                          type="button"
                          class="min-w-0 flex-1 rounded-md text-left text-sm font-semibold leading-snug text-text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                          data-test="card-title"
                          [title]="card.title"
                          (click)="$event.stopPropagation(); openDetail(card)"
                        ><span class="line-clamp-2 break-words">{{ card.title }}</span></button>
                        @if (hasQuickActions()) {
                          <!-- Never starts a press or a drag: it only opens the actions. -->
                          <button
                            type="button"
                            class="-mr-1 -mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 aria-expanded:bg-primary/10 aria-expanded:text-primary"
                            aria-label="Más acciones"
                            title="Más acciones"
                            aria-haspopup="menu"
                            [attr.aria-expanded]="quickOpen() && quickCard()?.id === card.id"
                            data-test="card-menu"
                            (pointerdown)="$event.stopPropagation()"
                            (mousedown)="$event.stopPropagation()"
                            (touchstart)="$event.stopPropagation()"
                            (click)="openQuickActions(card, $event)"
                          >
                            <app-icon name="more-horizontal" [size]="16"></app-icon>
                          </button>
                        }
                      </div>
                      @if (card.customer) {
                        <a
                          class="-mt-1 flex w-fit max-w-full items-center gap-1.5 text-xs text-text-secondary hover:text-text-primary hover:underline"
                          data-test="card-customer"
                          [routerLink]="['/admin/customers', card.customer.id]"
                          [queryParams]="{ tab: 'crm' }"
                          (click)="$event.stopPropagation()"
                        >
                          <app-icon name="user" [size]="12" class="shrink-0"></app-icon>
                          <span class="truncate">{{ name(card.customer) }}</span>
                        </a>
                      } @else {
                        <span class="-mt-1 flex items-center gap-1.5 text-xs text-text-secondary" data-test="card-customer">
                          <app-icon name="user" [size]="12" class="shrink-0"></app-icon>Sin cliente
                        </span>
                      }
                      <div class="flex items-center justify-between gap-2" data-test="card-money">
                        @if (card.amount !== null) {
                          <span class="min-w-0 truncate text-sm font-bold text-text-primary" data-test="card-amount">{{ +card.amount | currency }}</span>
                        } @else {
                          <span class="min-w-0 truncate text-xs text-text-secondary" data-test="card-amount">Sin valor</span>
                        }
                        @if (card.expected_close_date) {
                          <span
                            class="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-text-secondary"
                            title="Cierre esperado"
                            data-test="close-date"
                          >
                            <app-icon name="calendar" [size]="12"></app-icon>{{ dateOnly(card.expected_close_date) }}
                          </span>
                        }
                      </div>
                      @if (card.next_task; as next) {
                        <div class="flex min-w-0 items-center gap-1.5 text-xs text-text-secondary" data-test="next-task">
                          <app-icon name="calendar-plus" [size]="12" class="shrink-0"></app-icon>
                          <span class="truncate">{{ next.title }}</span>
                          @if (next.due_at) {
                            <span class="shrink-0">· {{ dateTime(next.due_at) }}</span>
                          }
                        </div>
                      }
                      @if (card.status === 'lost' && card.lost_reason) {
                        <p class="line-clamp-2 text-xs text-error" data-test="lost-reason">{{ card.lost_reason }}</p>
                      }
                      @if (hasMetrics(card) || people(card).length || card.source) {
                        <div class="flex flex-col gap-2 border-t border-border pt-2" data-test="card-footer">
                          @if (hasMetrics(card)) {
                            <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-secondary" data-test="card-metrics">
                              @if (card.days_in_stage !== undefined) {
                                <span
                                  class="inline-flex items-center gap-1 whitespace-nowrap"
                                  [style.color]="card.is_stale ? 'var(--color-warning)' : null"
                                  [class.font-semibold]="card.is_stale"
                                  [title]="card.is_stale ? 'Estancada en esta etapa' : 'Días en esta etapa'"
                                  data-test="days-in-stage"
                                >
                                  <app-icon [name]="card.is_stale ? 'alert-triangle' : 'clock'" [size]="12"></app-icon>{{ card.days_in_stage }} d
                                </span>
                              }
                              @if (card.last_activity_at) {
                                <span class="inline-flex items-center gap-1 whitespace-nowrap" title="Última actividad" data-test="last-activity">
                                  <app-icon name="activity" [size]="12"></app-icon>{{ relative(card.last_activity_at) }}
                                </span>
                              }
                              @if (card.products?.length) {
                                <span class="inline-flex items-center gap-1 whitespace-nowrap" title="Productos de interés" data-test="products">
                                  <app-icon name="package" [size]="12"></app-icon>{{ card.products!.length }}
                                </span>
                              }
                              @if (card.pending_tasks) {
                                <span class="inline-flex items-center gap-1 whitespace-nowrap" title="Tareas pendientes" data-test="pending-tasks">
                                  <app-icon name="calendar-plus" [size]="12"></app-icon>{{ card.pending_tasks }}
                                </span>
                              }
                              @if (card.attachments_count) {
                                <span class="inline-flex items-center gap-1 whitespace-nowrap" title="Adjuntos" data-test="attachments">
                                  <app-icon name="paperclip" [size]="12"></app-icon>{{ card.attachments_count }}
                                </span>
                              }
                              @if (card.quotation) {
                                <span class="inline-flex min-w-0 items-center gap-1" title="Cotización" data-test="quotation">
                                  <app-icon name="file-text" [size]="12" class="shrink-0"></app-icon>
                                  <span class="truncate">{{ card.quotation.quotation_number }}</span>
                                </span>
                              }
                            </div>
                          }
                          @if (people(card).length || card.source) {
                            <div class="flex h-6 items-center justify-between gap-2">
                              <span class="flex items-center -space-x-1.5" data-test="card-people">
                                @for (person of visiblePeople(card); track person.id) {
                                  <span
                                    class="inline-flex h-6 w-6 items-center justify-center rounded-full bg-primary/15 text-xs font-bold text-primary-on-tint ring-2 ring-surface"
                                    [title]="name(person)"
                                  >{{ initials(person) }}</span>
                                }
                                @if (hiddenPeople(card); as hidden) {
                                  <span
                                    class="inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-text-secondary/10 px-1 text-xs font-semibold text-text-secondary ring-2 ring-surface"
                                    [title]="hidden + ' más'"
                                  >+{{ hidden }}</span>
                                }
                              </span>
                              @if (card.source) {
                                <app-badge variant="neutral" size="xs" data-test="card-source">{{ sourceLabel(card.source) }}</app-badge>
                              }
                            </div>
                          }
                        </div>
                      }
                    </article>
                  } @empty {
                    <p class="px-1 py-4 text-center text-xs text-[var(--color-text-muted)]">Suelta aquí</p>
                  }
                </div>
              </div>
            }
          </div>
          </div>
        } @else {
          <div
            class="min-h-0 flex-1 overflow-auto rounded-xl border border-border bg-surface md:rounded-none md:border-0"
            data-testid="pipeline-list"
          >
          @if (!allCards().length) {
            <app-empty-state
              icon="trending-up"
              title="Sin oportunidades"
              description="Crea la primera oportunidad para empezar a seguir tus ventas."
              actionButtonText="Nueva oportunidad"
              [showActionButton]="canManage()"
              (actionClick)="openNew()"
            ></app-empty-state>
          } @else {
              <table class="w-full text-left text-sm">
                <thead class="sticky top-0 z-[1] bg-surface text-xs uppercase text-[var(--color-text-muted)] shadow-[0_1px_0_var(--color-border)]">
                  <tr>
                    <th class="px-3 py-2">Oportunidad</th>
                    <th class="px-3 py-2">Cliente</th>
                    <th class="px-3 py-2">Etapa</th>
                    <th class="px-3 py-2 text-right">Valor</th>
                    <th class="px-3 py-2 text-right">Prob.</th>
                    <th class="px-3 py-2">Cierre esperado</th>
                    <th class="px-3 py-2">Origen</th>
                    <th class="px-3 py-2 text-right">Días en etapa</th>
                    <th class="px-3 py-2">Responsable</th>
                    <th class="px-3 py-2">Estado</th>
                    @if (canManage()) {
                      <th class="px-3 py-2 text-right"><span class="sr-only">Acciones</span></th>
                    }
                  </tr>
                </thead>
                <tbody class="divide-y divide-[var(--color-border)]">
                  @for (card of allCards(); track card.id) {
                    <tr class="hover:bg-[var(--color-background)] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary" (appRowClick)="openDetail(card)">
                      <td class="px-3 py-2">
                        <button type="button" class="inline-flex items-center gap-1.5 text-left font-semibold hover:underline" (click)="openDetail(card)">
                          <app-icon name="briefcase" [size]="14" class="shrink-0 text-[var(--color-text-muted)]"></app-icon>{{ card.title }}
                        </button>
                      </td>
                      <td class="px-3 py-2">
                        <a class="hover:underline" [routerLink]="['/admin/customers', card.customer?.id]" [queryParams]="{ tab: 'crm' }">{{ name(card.customer) }}</a>
                      </td>
                      <td class="px-3 py-2">{{ card.stage?.name }}</td>
                      <td class="px-3 py-2 text-right">{{ card.amount !== null ? (+card.amount | currency) : '—' }}</td>
                      <td class="px-3 py-2 text-right">{{ card.probability !== null ? card.probability + ' %' : '—' }}</td>
                      <td class="px-3 py-2">{{ dateOnly(card.expected_close_date) || '—' }}</td>
                      <td class="px-3 py-2">{{ card.source ? sourceLabel(card.source) : '—' }}</td>
                      <td
                        class="px-3 py-2 text-right"
                        [style.color]="card.is_stale ? 'var(--color-warning)' : null"
                        [class.font-semibold]="card.is_stale"
                      >{{ card.days_in_stage !== undefined ? card.days_in_stage : '—' }}</td>
                      <td class="px-3 py-2">{{ name(card.owner) || 'Sin responsable' }}</td>
                      <td class="px-3 py-2">
                        <app-badge [variant]="card.status === 'won' ? 'success' : card.status === 'lost' ? 'error' : 'info'" size="xs">
                          {{ statusLabel(card) }}
                        </app-badge>
                        @if (card.status === 'lost' && card.lost_reason) {
                          <div class="text-xs text-[var(--color-text-muted)]">{{ card.lost_reason }}</div>
                        }
                      </td>
                      @if (canManage()) {
                        <td class="px-3 py-2">
                          <div class="flex justify-end">
                            <app-row-actions-menu [actions]="rowActions" [item]="card" [label]="card.title" />
                          </div>
                        </td>
                      }
                    </tr>
                  }
                </tbody>
              </table>
          }
          </div>
        }
      </div>

      <app-modal
        [isOpen]="!!segmentsCard()"
        (isOpenChange)="!$event && segmentsCard.set(null)"
        title="Agregar a segmento"
        [subtitle]="segmentsSubtitle()"
        size="md"
      >
        @if (segmentsCard()?.customer; as customer) {
          <app-crm-customer-segments
            [customerId]="customer.id"
            [origin]="segmentsOrigin()"
          ></app-crm-customer-segments>
        }
        <div slot="footer" class="flex justify-end">
          <app-button variant="outline" size="md" (clicked)="segmentsCard.set(null)">Cerrar</app-button>
        </div>
      </app-modal>

      <app-crm-stage-segment-rule-modal
        [(isOpen)]="stageRuleOpen"
        [stage]="stageRule()"
        (saved)="load()"
      ></app-crm-stage-segment-rule-modal>

      @if (canCreateSegments()) {
        @defer (when segmentOpen()) {
          <app-crm-segment-form-modal
            [isOpen]="segmentOpen()"
            (isOpenChange)="segmentOpen.set($event)"
            [preset]="segmentPreset()"
          ></app-crm-segment-form-modal>
        }
      }

      <app-crm-opportunity-detail-modal
        [(isOpen)]="detailOpen"
        [opportunity]="detailCard()"
        [canManage]="canManage()"
        (editRequested)="editFromDetail()"
        (deleteRequested)="deleteFromDetail()"
        (tasksChanged)="load()"
        (changed)="load()"
      ></app-crm-opportunity-detail-modal>

      <app-confirmation-modal
        [isOpen]="!!toDelete()"
        (isOpenChange)="!$event && toDelete.set(null)"
        title="Eliminar oportunidad"
        [message]="deleteMessage()"
        confirmText="Eliminar"
        cancelText="Cancelar"
        confirmVariant="danger"
        (confirm)="confirmDelete()"
        (cancel)="toDelete.set(null)"
      ></app-confirmation-modal>

      <app-crm-opportunity-quick-actions
        [isOpen]="quickOpen()"
        (isOpenChange)="quickOpen.set($event)"
        [opportunity]="quickCard()"
        [anchor]="quickAnchor()"
        [stages]="stages()"
        [canTask]="canManageTasks()"
        [canSegment]="canSegmentCustomers() && !!quickCard()?.customer"
        [canTags]="canSegmentCustomers() && !!quickCard()?.customer"
        [canManage]="canManage()"
        [canAssign]="canConfigure()"
        (action)="onQuickAction($event)"
        (stageSelected)="onQuickStage($event)"
        (ownerSelected)="onQuickOwner($event)"
      ></app-crm-opportunity-quick-actions>

      <app-crm-opportunity-tags-modal
        [isOpen]="!!tagsCard()"
        (isOpenChange)="!$event && tagsCard.set(null)"
        [customer]="tagsCard()?.customer ?? null"
        (saved)="load()"
      ></app-crm-opportunity-tags-modal>

      <app-crm-opportunity-form-modal
        [isOpen]="formOpen()"
        (isOpenChange)="formOpen.set($event)"
        [opportunity]="editing()"
        [stages]="stages()"
        (saved)="load()"
        (action)="onModalAction($event)"
      ></app-crm-opportunity-form-modal>

      <app-modal
        [isOpen]="loseOpen()"
        (isOpenChange)="onLoseOpenChange($event)"
        title="¿Por qué se perdió?"
        subtitle="El motivo queda en la oportunidad y ayuda a entender las pérdidas."
        size="sm"
      >
        <div class="flex flex-col gap-2">
          <app-input
            label="Motivo de pérdida"
            placeholder="Elige un motivo o escribe otro"
            [maxlength]="160"
            [ngModel]="lostReason()"
            (ngModelChange)="lostReason.set($event ?? '')"
            (keydown.enter)="confirmLose()"
          ></app-input>
          <div class="flex flex-wrap gap-1" role="group" aria-label="Motivos sugeridos">
            @for (reason of lostReasons(); track reason) {
              <button
                type="button"
                class="inline-flex min-h-11 items-center rounded-full border px-3 text-xs font-medium"
                [class]="lostReason() === reason ? 'border-primary/40 bg-primary/15 text-primary-on-tint' : 'border-[var(--color-border)] hover:bg-[var(--color-background)]'"
                [attr.aria-pressed]="lostReason() === reason"
                (click)="lostReason.set(reason)"
              >
                {{ reason }}
              </button>
            }
          </div>
        </div>
        <div slot="footer" class="flex justify-end gap-3">
          <app-button variant="outline" size="md" (clicked)="onLoseOpenChange(false)">Cancelar</app-button>
          <app-button variant="danger" size="md" [disabled]="!lostReason().trim()" [loading]="moving()" (clicked)="confirmLose()">
            Marcar perdida
          </app-button>
        </div>
      </app-modal>

      @if (canManageTasks()) {
        <app-crm-task-form-modal
          [isOpen]="taskFormOpen()"
          (isOpenChange)="taskFormOpen.set($event)"
          [fixedCustomer]="taskCustomer()"
          [presetOpportunityId]="taskOpportunityId()"
          (saved)="load()"
        ></app-crm-task-form-modal>
      }
    </section>
  `,
})
export class PipelineComponent {
  private readonly crm = inject(CrmService);
  private readonly toast = inject(ToastService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly auth = inject(AuthFacade);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly scrollDispatcher = inject(ScrollDispatcher);
  private readonly destroyRef = inject(DestroyRef);
  private readonly staffLookup = inject(StoreUserLookupService);

  protected readonly board = signal<CrmBoard | null>(null);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly moving = signal(false);
  protected readonly view = signal<PipelineView>('board');
  protected readonly isMobile = signal(
    typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia(MOBILE_QUERY).matches,
  );
  protected readonly pipelineId = signal<number | null>(null);
  private loadRequest = 0;
  protected readonly owner = signal<string>('');
  // QUI-1220 filters (sent to the board as tag_id, source, close_from, close_to, stale).
  protected readonly tagId = signal<number | null>(null);
  protected readonly source = signal<CrmOpportunitySource | ''>('');
  protected readonly closeFrom = signal('');
  protected readonly closeTo = signal('');
  protected readonly staleOnly = signal(false);
  protected readonly tags = signal<CrmTag[]>([]);
  /** Team members offered by the «Responsable» filter (same staff lookup as the opportunity form). */
  protected readonly team = signal<{ id: number; name: string }[]>([]);
  /** True while the pin request is in flight. */
  protected readonly pinning = signal(false);
  /** Long-press hold before a card picks up (CDK `cdkDragStartDelay`, mouse and touch). */
  protected readonly dragHold = CARD_HOLD_MS;
  protected readonly quickOpen = signal(false);
  protected readonly quickCard = signal<CrmOpportunity | null>(null);
  /** The «…» button the card actions hang from (and give the focus back to). */
  protected readonly quickAnchor = signal<HTMLElement | null>(null);
  protected readonly tagsCard = signal<CrmOpportunity | null>(null);
  protected readonly search = signal('');
  protected readonly formOpen = signal(false);
  protected readonly editing = signal<CrmOpportunity | null>(null);
  protected readonly loseOpen = signal(false);
  protected readonly lostReason = signal('');
  protected readonly detailOpen = signal(false);
  private readonly detailId = signal<number | null>(null);
  protected readonly toDelete = signal<CrmOpportunity | null>(null);
  protected readonly taskFormOpen = signal(false);
  protected readonly taskCustomer = signal<CrmCustomer | null>(null);
  protected readonly taskOpportunityId = signal<number | null>(null);
  /** True while a card is being dragged, so the trailing click opens nothing. */
  protected dragging = false;
  /** Pending lose: the card and, when dropped, the target stage and index. */
  private readonly pendingLose = signal<{
    card: CrmOpportunity;
    stageId: number | null;
    index?: number;
  } | null>(null);

  /** Reasons offered when moving to «Perdido»: the pipeline's own list or the stock one. */
  protected readonly lostReasons = computed<string[]>(() => {
    const own = (this.board()?.pipeline?.lost_reasons ?? []).filter((reason) => !!reason?.trim());
    return own.length ? own : CRM_DEFAULT_LOST_REASONS;
  });
  protected readonly pipelineOptions = computed(() =>
    (this.board()?.pipelines ?? []).map((pipeline) => ({
      value: pipeline.id,
      label: pipeline.is_default ? `${pipeline.name} · Predeterminado` : pipeline.name,
    })),
  );
  protected readonly currentPipelineId = computed(() => this.board()?.pipeline?.id ?? null);
  protected readonly isPinned = computed(() => {
    const board = this.board();
    return !!board && board.pinned_pipeline_id === board.pipeline.id;
  });
  /** Anything to put in the quick-actions sheet (tasks, segments/tags or pipeline manage). */
  protected readonly hasQuickActions = computed(
    () => this.canManage() || this.canManageTasks() || this.canSegmentCustomers(),
  );
  protected readonly name = personName;
  protected readonly dateOnly = formatDateOnly;
  protected readonly dateTime = formatDateTime;
  protected readonly relative = relativeDays;
  protected readonly canSeeAll = computed(() => crmCanSeeAll(this.auth));
  protected readonly canManage = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_pipeline:manage'),
  );
  protected readonly canManageTasks = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_tasks:manage'),
  );
  /** QUI-1135: «Agregar a segmento» on a card needs to update customers. */
  protected readonly canSegmentCustomers = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:customers:update'),
  );
  /** Card whose customer is being segmented from the board (QUI-1135). */
  protected readonly segmentsCard = signal<CrmOpportunity | null>(null);
  protected readonly segmentsOrigin = computed<CrmSegmentOrigin | undefined>(() => {
    const card = this.segmentsCard();
    return card ? { source: 'pipeline', opportunity_id: card.id } : undefined;
  });
  protected readonly segmentsSubtitle = computed(() => {
    const card = this.segmentsCard();
    return card ? `${personName(card.customer)} · ${card.title}` : '';
  });
  protected readonly stageRuleOpen = signal(false);
  protected readonly stageRule = signal<CrmBoardStage | null>(null);
  /** Only owner/admin (see-all) with manage permission configure stage templates. */
  protected readonly canConfigure = computed(() => this.canSeeAll() && this.canManage());
  /** QUI-1480: segment form opened from a pipeline or a stage; saving is up to the user. */
  protected readonly segmentOpen = signal(false);
  protected readonly segmentPreset = signal<SegmentPreset | null>(null);
  protected readonly canCreateSegments = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_segments:manage'),
  );
  protected readonly detailCard = computed(
    () => this.allCards().find((card) => card.id === this.detailId()) ?? null,
  );
  protected readonly deleteMessage = computed(
    () =>
      `¿Eliminar la oportunidad «${escapeHtml(this.toDelete()?.title ?? '')}»?<br>Esta acción no se puede deshacer. Las tareas vinculadas se conservan.`,
  );
  protected readonly headerActions = computed<CrmHeaderAction[]>(() =>
    this.canManage()
      ? [{ id: 'new', label: 'Nueva oportunidad', shortLabel: 'Nueva', icon: 'plus', variant: 'primary' }]
      : [],
  );
  /** View (mobile), owner (only see-all), tag, source, close dates and stale filters for the dropdown. */
  protected readonly filterConfigs = computed<FilterConfig[]>(() => {
    const filters: FilterConfig[] = [];
    if (this.isMobile()) {
      filters.push({
        key: 'view',
        label: 'Vista',
        type: 'select',
        placeholder: 'Tablero',
        options: [
          { value: 'board', label: 'Tablero' },
          { value: 'list', label: 'Lista' },
        ],
      });
    }
    if (this.canSeeAll()) {
      filters.push({
        key: 'owner',
        label: 'Responsable',
        type: 'select',
        placeholder: 'Todo el equipo',
        options: [
          { value: '', label: 'Todo el equipo' },
          { value: 'me', label: 'Mías' },
          ...this.team().map((person) => ({ value: String(person.id), label: person.name })),
        ],
      });
    }
    if (this.tags().length) {
      filters.push({
        key: 'tag_id',
        label: 'Etiqueta',
        type: 'select',
        placeholder: 'Todas',
        options: [
          { value: '', label: 'Todas' },
          ...this.tags().map((tag) => ({ value: String(tag.id), label: tag.name })),
        ],
      });
    }
    filters.push(
      {
        key: 'source',
        label: 'Origen',
        type: 'select',
        placeholder: 'Todos',
        options: [
          { value: '', label: 'Todos' },
          ...(Object.keys(CRM_OPPORTUNITY_SOURCE_LABELS) as CrmOpportunitySource[]).map((value) => ({
            value,
            label: CRM_OPPORTUNITY_SOURCE_LABELS[value],
          })),
        ],
      },
      {
        key: 'close_date',
        label: 'Fecha de cierre',
        type: 'date-range',
        startKey: 'close_from',
        endKey: 'close_to',
        calendar: true,
        presetRange: 'fullPeriod',
        emptyWhenUnset: true,
      },
      {
        key: 'stale',
        label: 'Estancadas',
        type: 'select',
        placeholder: 'Todas',
        options: [
          { value: '', label: 'Todas' },
          { value: 'true', label: 'Solo estancadas' },
        ],
      },
    );
    return filters;
  });
  /** Only explicit choices count as active filters: "Todo el equipo" and the default view stay null. */
  protected readonly filterValues = computed<FilterValues>(() => ({
    // Only the non-default view counts as a choice, so "Tablero" never shows as an active filter.
    ...(this.isMobile() ? { view: this.view() === 'list' ? 'list' : null } : {}),
    owner: this.owner() || null,
    tag_id: this.tagId() !== null ? String(this.tagId()) : null,
    source: this.source() || null,
    close_from: this.closeFrom() || null,
    close_to: this.closeTo() || null,
    stale: this.staleOnly() ? 'true' : null,
  }));
  protected readonly stages = computed<CrmBoardStage[]>(() => this.board()?.stages ?? []);
  protected readonly allCards = computed(() =>
    this.stages().flatMap((stage) => stage.opportunities),
  );
  protected readonly totals = computed(() => {
    const server = this.board()?.totals;
    if (server) {
      return {
        openCount: server.open_count,
        openAmount: Number(server.open_amount),
        weighted: Number(server.weighted_amount),
        wonCount: this.allCards().filter((card) => card.status === 'won').length,
      };
    }
    let openCount = 0;
    let openAmount = 0;
    let weighted = 0;
    let wonCount = 0;
    for (const card of this.allCards()) {
      const amount = Number(card.amount ?? 0);
      if (card.status === 'open') {
        openCount++;
        openAmount += amount;
        weighted += (amount * (card.probability ?? 0)) / 100;
      } else if (card.status === 'won') {
        wonCount++;
      }
    }
    return { openCount, openAmount, weighted, wonCount };
  });
  /** QUI-1348 · The figures of the header line. */
  protected readonly figures = computed<CrmHeaderFigure[]>(() => {
    const { openCount, openAmount, weighted, wonCount } = this.totals();
    // Not loaded is «—», never a 0 that reads as «none».
    const shown = <T>(value: T): T | string =>
      this.board() ? value : this.loading() ? '…' : '—';
    return [
      { id: 'open', value: shown(openCount), label: figureLabel(openCount, 'abierta', 'abiertas') },
      { id: 'open-amount', value: shown(this.currency.format(openAmount)), label: 'abierto' },
      {
        id: 'weighted',
        value: shown(this.currency.format(weighted)),
        label: 'ponderado',
        hint: 'Valor × probabilidad de la etapa',
        explained: true,
      },
      { id: 'won', value: shown(wonCount), label: figureLabel(wonCount, 'ganada', 'ganadas') },
    ];
  });

  constructor() {
    rememberInHomePanel('filters', {
      view: this.view,
      pipelineId: this.pipelineId,
      owner: this.owner,
      tagId: this.tagId,
      source: this.source,
      closeFrom: this.closeFrom,
      closeTo: this.closeTo,
      staleOnly: this.staleOnly,
      search: this.search,
    });
    effect(() => {
      this.pipelineId();
      this.owner();
      this.search();
      this.tagId();
      this.source();
      this.closeFrom();
      this.closeTo();
      this.staleOnly();
      untracked(() => void this.load());
    });
    afterNextRender(() => {
      void this.loadTags();
      void this.loadTeam();
      this.watchMobileViewport();
      this.registerPageScroller();
    });
  }

  /**
   * The admin layout scrolls a `<main>`, not the window, and CDK only
   * auto-scrolls (and keeps drop positions right for) containers registered in
   * the ScrollDispatcher. Register it while the board lives, without touching
   * the shared layout.
   */
  private registerPageScroller(): void {
    const element = verticalScrollParent(this.host.nativeElement);
    if (!element) return;
    const elementRef = new ElementRef(element);
    const scrolled = fromEvent(element, 'scroll');
    const scrollable = {
      getElementRef: () => elementRef,
      elementScrolled: () => scrolled,
    } as unknown as CdkScrollable;
    this.scrollDispatcher.register(scrollable);
    this.destroyRef.onDestroy(() => this.scrollDispatcher.deregister(scrollable));
  }

  /** Keeps `isMobile` in step with the viewport (rotation, resize). */
  private watchMobileViewport(): void {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const watch = (query: string, target: { set(value: boolean): void }) => {
      const list = window.matchMedia(query);
      const listener = (event: MediaQueryListEvent) => target.set(event.matches);
      list.addEventListener('change', listener);
      this.destroyRef.onDestroy(() => list.removeEventListener('change', listener));
    };
    watch(MOBILE_QUERY, this.isMobile);
  }

  openTask(card: CrmOpportunity): void {
    this.taskCustomer.set(card.customer);
    this.taskOpportunityId.set(card.id);
    this.taskFormOpen.set(true);
  }

  onFilterChange(values: FilterValues): void {
    if ('view' in values) this.view.set(values['view'] === 'list' ? 'list' : 'board');
    const text = (key: string): string => {
      const value = values[key];
      return typeof value === 'string' ? value : '';
    };
    this.owner.set(text('owner'));
    this.tagId.set(text('tag_id') ? +text('tag_id') : null);
    this.source.set(text('source') as CrmOpportunitySource | '');
    this.closeFrom.set(text('close_from'));
    this.closeTo.set(text('close_to'));
    this.staleOnly.set(text('stale') === 'true');
  }

  onClearFilters(): void {
    this.owner.set('');
    this.tagId.set(null);
    this.source.set('');
    this.closeFrom.set('');
    this.closeTo.set('');
    this.staleOnly.set(false);
  }

  /** Header selector: switch pipeline (the backend keeps the default/pinned one when null). */
  onPipelineSelect(value: string | number | null): void {
    const id = value === null || value === '' ? null : Number(value);
    this.pipelineId.set(Number.isFinite(id) ? id : null);
  }

  async togglePin(): Promise<void> {
    const board = this.board();
    if (!board || this.pinning()) return;
    const next = this.isPinned() ? null : board.pipeline.id;
    this.pinning.set(true);
    try {
      await firstValueFrom(this.crm.pinPipeline(next));
      this.board.update((current) => (current ? { ...current, pinned_pipeline_id: next } : current));
      this.toast.success(next === null ? 'Pipeline desfijado' : 'Pipeline fijado: se abrirá al entrar');
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.pinning.set(false);
    }
  }

  /** Owner + auxiliary assignees, no repeats, for the card avatars. */
  protected people(card: CrmOpportunity): CrmPerson[] {
    const list = [...(card.owner ? [card.owner] : []), ...(card.assignees ?? [])];
    return list.filter((person, index) => list.findIndex((row) => row.id === person.id) === index);
  }

  /** Up to three avatars on a card; the rest goes into a «+N» chip. */
  protected visiblePeople(card: CrmOpportunity): CrmPerson[] {
    return this.people(card).slice(0, MAX_CARD_PEOPLE);
  }

  protected hiddenPeople(card: CrmOpportunity): number {
    return Math.max(0, this.people(card).length - MAX_CARD_PEOPLE);
  }

  /** Days in stage, last activity, products, tasks, attachments or quotation: the metrics row. */
  protected hasMetrics(card: CrmOpportunity): boolean {
    return (
      card.days_in_stage !== undefined ||
      !!card.last_activity_at ||
      !!card.products?.length ||
      !!card.pending_tasks ||
      !!card.attachments_count ||
      !!card.quotation
    );
  }

  protected initials(person: CrmPerson): string {
    const letters = [person.first_name, person.last_name]
      .map((part) => part?.trim().charAt(0).toUpperCase() ?? '')
      .join('');
    return letters || '?';
  }

  protected sourceLabel(source: CrmOpportunitySource): string {
    return CRM_OPPORTUNITY_SOURCE_LABELS[source] ?? source;
  }

  private async loadTeam(): Promise<void> {
    if (!this.canSeeAll()) return;
    try {
      const people = await firstValueFrom(this.staffLookup.search('', { mode: 'staff', limit: 20 }));
      this.team.set(people.map((person) => ({ id: person.id, name: person.name })));
    } catch {
      this.team.set([]);
    }
  }

  private async loadTags(): Promise<void> {
    try {
      this.tags.set(await firstValueFrom(this.crm.tags()));
    } catch {
      this.tags.set([]);
    }
  }

  openQuickActions(card: CrmOpportunity, event?: Event): void {
    event?.stopPropagation();
    if (this.dragging) return;
    const trigger = event?.currentTarget;
    this.quickAnchor.set(trigger instanceof HTMLElement ? trigger : null);
    this.quickCard.set(card);
    this.quickOpen.set(true);
  }

  onQuickAction(action: OpportunityQuickAction): void {
    const card = this.quickCard();
    this.quickOpen.set(false);
    if (!card) return;
    if (action === 'task') this.openTask(card);
    else if (action === 'segment') this.openSegments(card);
    else if (action === 'tags') this.tagsCard.set(card);
    else if (action === 'edit') this.openEdit(card);
    else this.askDelete(card);
  }

  onQuickStage(stageId: number): void {
    const card = this.quickCard();
    this.quickOpen.set(false);
    if (card) this.moveTo(card, stageId);
  }

  onQuickOwner(ownerId: number | null): void {
    const card = this.quickCard();
    this.quickOpen.set(false);
    if (!card) return;
    void this.run(
      () => this.crm.updateOpportunity(card.id, { owner_user_id: ownerId }),
      'Responsable actualizado',
    );
  }

  statusLabel(card: CrmOpportunity): string {
    return STATUS_LABELS[card.status];
  }

  protected readonly stageColor = stageDisplayColor;

  /**
   * Only the latest request paints the board. Once a board is on screen it stays
   * on that pipeline (the pinned/default one the backend picked on entry), so
   * unpinning or filtering never jumps to another pipeline.
   */
  async load(): Promise<void> {
    const request = ++this.loadRequest;
    this.loading.set(true);
    this.error.set(null);
    try {
      const board = await firstValueFrom(
          this.crm.board({
            pipeline_id: this.pipelineId() ?? this.board()?.pipeline?.id ?? undefined,
            owner: this.owner() || undefined,
            q: this.search().trim() || undefined,
            tag_id: this.tagId() ?? undefined,
            source: this.source() || undefined,
            close_from: this.closeFrom() || undefined,
            close_to: this.closeTo() || undefined,
            stale: this.staleOnly() ? 'true' : undefined,
          }),
      );
      if (request !== this.loadRequest) return;
      this.board.set(board);
    } catch (error) {
      if (request !== this.loadRequest) return;
      if (!this.board() && this.pipelineId() && parseApiError(error).errorCode === 'CRM_PIPELINE_001') {
        // The pipeline remembered by the Panel Principal was deleted: open the default one.
        this.pipelineId.set(null);
        return;
      }
      this.error.set(parseApiError(error).userMessage);
      if (this.board()) this.toast.error(parseApiError(error).userMessage);
    } finally {
      if (request === this.loadRequest) this.loading.set(false);
    }
  }

  /** Acciones de cada fila de la vista de lista. */
  protected readonly rowActions: TableAction[] = [
    { label: 'Editar', icon: 'pencil', action: (card: CrmOpportunity) => this.openEdit(card) },
    {
      label: 'Eliminar',
      icon: 'trash-2',
      variant: 'danger',
      show: (card: CrmOpportunity) => this.canDelete(card),
      action: (card: CrmOpportunity) => this.askDelete(card),
    },
  ];

  openNew(): void {
    this.editing.set(null);
    this.formOpen.set(true);
  }

  openEdit(card: CrmOpportunity): void {
    this.editing.set(card);
    this.formOpen.set(true);
  }

  openSegments(card: CrmOpportunity): void {
    if (this.dragging) return;
    this.segmentsCard.set(card);
  }

  createPipelineSegment(): void {
    const pipeline = this.board()?.pipeline;
    if (pipeline) this.openSegment(pipelineSegmentPreset(pipeline));
  }

  createStageSegment(stage: CrmBoardStage): void {
    const pipeline = this.board()?.pipeline;
    if (pipeline) this.openSegment(stageSegmentPreset(pipeline, stage));
  }

  private openSegment(preset: SegmentPreset): void {
    this.segmentPreset.set(preset);
    this.segmentOpen.set(true);
  }

  openStageRule(stage: CrmBoardStage): void {
    this.stageRule.set(stage);
    this.stageRuleOpen.set(true);
  }

  protected hasSegmentRule(stage: CrmBoardStage): boolean {
    return !!(stage.on_enter_add_segment_id || stage.on_enter_remove_segment_id);
  }

  openDetail(card: CrmOpportunity): void {
    if (this.dragging) return;
    this.detailId.set(card.id);
    this.detailOpen.set(true);
  }

  onDragEnded(): void {
    setTimeout(() => (this.dragging = false));
  }

  editFromDetail(): void {
    const card = this.detailCard();
    if (!card) return;
    this.detailOpen.set(false);
    this.openEdit(card);
  }

  deleteFromDetail(): void {
    const card = this.detailCard();
    if (card) this.askDelete(card);
  }

  /** Only the main owner or see-all deletes; an auxiliary owner may not (H1). */
  canDelete(card: CrmOpportunity): boolean {
    return this.canSeeAll() || card.owner?.id === this.auth.userId();
  }

  askDelete(card: CrmOpportunity): void {
    if (!this.canDelete(card)) {
      this.toast.warning('Solo el responsable principal puede eliminar esta oportunidad');
      return;
    }
    this.toDelete.set(card);
  }

  async confirmDelete(): Promise<void> {
    const card = this.toDelete();
    this.toDelete.set(null);
    if (!card) return;
    try {
      await firstValueFrom(this.crm.deleteOpportunity(card.id));
      this.detailOpen.set(false);
      this.toast.success('Oportunidad eliminada');
      void this.load();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  onDrop(event: CdkDragDrop<CrmBoardStage>): void {
    const card = event.item.data as CrmOpportunity;
    const target = event.container.data;
    if (event.previousContainer === event.container && event.previousIndex === event.currentIndex) {
      return;
    }
    if (target.kind === 'lost' && card.status !== 'lost') {
      this.askLose(card, target.id, event.currentIndex);
      return;
    }
    void this.move(card, target.id, event.currentIndex);
  }

  moveTo(card: CrmOpportunity, stageId: number): void {
    const target = this.stages().find((stage) => stage.id === stageId);
    if (target?.kind === 'lost' && card.status !== 'lost') {
      this.askLose(card, stageId);
      return;
    }
    void this.move(card, stageId);
  }

  onModalAction(action: OpportunityModalAction): void {
    const card = this.editing();
    if (!card) return;
    if (action === 'won') {
      this.formOpen.set(false);
      void this.run(() => this.crm.winOpportunity(card.id), 'Oportunidad ganada');
    } else if (action === 'lose') {
      this.formOpen.set(false);
      this.askLose(card, null);
    }
  }

  onLoseOpenChange(open: boolean): void {
    this.loseOpen.set(open);
    if (!open) this.pendingLose.set(null);
  }

  async confirmLose(): Promise<void> {
    const pending = this.pendingLose();
    const reason = this.lostReason().trim();
    if (!pending || !reason || this.moving()) return;
    const ok =
      pending.stageId === null
        ? await this.run(() => this.crm.loseOpportunity(pending.card.id, reason), 'Oportunidad perdida')
        : await this.move(pending.card, pending.stageId, pending.index, reason);
    if (ok) this.onLoseOpenChange(false);
  }

  private askLose(card: CrmOpportunity, stageId: number | null, index?: number): void {
    this.pendingLose.set({ card, stageId, index });
    this.lostReason.set('');
    this.loseOpen.set(true);
  }

  /** Optimistic move; the board is re-read afterwards either way. */
  private async move(
    card: CrmOpportunity,
    stageId: number,
    index?: number,
    lostReason?: string,
  ): Promise<boolean> {
    this.board.update((board) => {
      if (!board) return board;
      const stages = board.stages.map((stage) => ({
        ...stage,
        opportunities: stage.opportunities.filter((row) => row.id !== card.id),
      }));
      const target = stages.find((stage) => stage.id === stageId);
      if (target) {
        const list = [...target.opportunities];
        list.splice(index ?? list.length, 0, { ...card, stage_id: stageId });
        target.opportunities = list;
      }
      return { ...board, stages };
    });
    return this.run(
      () =>
        this.crm.moveOpportunity(card.id, {
          stage_id: stageId,
          ...(index !== undefined ? { sort_order: index } : {}),
          ...(lostReason ? { lost_reason: lostReason } : {}),
        }),
      null,
    );
  }

  private async run(
    request: () => ReturnType<CrmService['moveOpportunity']>,
    success: string | null,
  ): Promise<boolean> {
    this.moving.set(true);
    try {
      await firstValueFrom(request());
      if (success) this.toast.success(success);
      return true;
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      return false;
    } finally {
      this.moving.set(false);
      void this.load();
    }
  }
}
