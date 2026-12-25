import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DatePipe, NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { Observable, Subscription } from 'rxjs';
import {
  BadgeComponent,
  ButtonComponent,
  DialogService,
  IconComponent,
  InputComponent,
  ModalComponent,
  StickyHeaderComponent,
  ToastService,
} from '../../../../../../shared/components';
import type {
  StickyHeaderActionButton,
  StickyHeaderTab,
} from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ReportDownloadService } from '../../../../../../shared/services/report-download.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { BankReconciliationService } from '../../services/bank-reconciliation.service';
import {
  AdjustmentApproval,
  AdjustmentChoice,
  ReconciliationAdjustments,
  ReconciliationCause,
  ReconciliationPendingItem,
  ReconciliationReview,
  ReconciliationReviewLine,
  ReconciliationReviewMatch,
  ReconciliationSuggestion,
  ReconciliationSupport,
  ReconciliationSupportRef,
} from '../../interfaces/accounting.interface';
import { bankReconciliationPath } from './bank-reconciliation-path.util';
import { parseMoneyField } from './money-field.util';
import {
  MatchOption,
  ReconciliationMatchModalComponent,
} from './reconciliation-match-modal.component';
import { ReconciliationAdjustmentsComponent } from './reconciliation-adjustments.component';
import { ReconciliationManualAdjustmentModalComponent } from './reconciliation-manual-adjustment-modal.component';
import { ReconciliationNoteModalComponent } from './reconciliation-note-modal.component';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';

/** Un cruce como lo ve la persona: uno a varios o varios a uno. */
interface MatchGroup {
  key: string;
  /** Cualquiera del grupo: deshacerlo deshace el grupo completo. */
  match: ReconciliationReviewMatch;
  lines: NonNullable<ReconciliationReviewMatch['bank_transaction']>[];
  supports: ReconciliationReviewMatch['supports'];
  supported: boolean;
}

/** Lo que se cruza a mano: un movimiento o un registro. */
type PickerTarget =
  | { line: ReconciliationReviewLine; support?: undefined }
  | { support: ReconciliationSupport; line?: undefined };

const keyOf = (item: ReconciliationSupportRef): string =>
  `${item.kind}:${item.id}`;
const dayLabel = (value: string): string =>
  value.slice(0, 10).split('-').reverse().join('/');

/**
 * QUI-1330 — revisión de una conciliación (interruptor por tienda encendido).
 * Tres grupos: Cruzados, Por revisar y Sin explicación. Compara el banco con
 * los libros o, sin contabilidad, con ventas y gastos.
 */
@Component({
  selector: 'vendix-reconciliation-review',
  standalone: true,
  imports: [
    PanelDatePipe,
    BadgeComponent,
    ButtonComponent,
    FormsModule,
    IconComponent,
    InputComponent,
    ModalComponent,
    NgTemplateOutlet,
    ReconciliationAdjustmentsComponent,
    ReconciliationManualAdjustmentModalComponent,
    ReconciliationMatchModalComponent,
    ReconciliationNoteModalComponent,
    StickyHeaderComponent,
    DatePipe,
    RouterLink,
  ],
  template: `
    <div class="w-full">
      @if (review(); as rec) {
        <app-sticky-header
          [title]="rec.bank_account?.name || 'Conciliación'"
          [subtitle]="period()"
          icon="landmark"
          [showBackButton]="true"
          [backRoute]="basePath + '/reconciliations'"
          [badgeText]="statusLabel()"
          [badgeVariant]="completed() ? 'success' : 'warning'"
          [badgeOnMobile]="true"
          [actions]="actions()"
          (actionClicked)="onAction($event)"
          [tabs]="tabs()"
          [activeTab]="activeTab()"
          (tabChanged)="activeTab.set($event)"
          tabsAriaLabel="Resultado del cruce"
        ></app-sticky-header>

        <div class="space-y-3 p-2 md:p-4">
          <p class="px-1 text-xs text-text-secondary sm:hidden">{{ period() }}</p>
          @if (rec.statement_balance !== null) {
            <div class="grid grid-cols-2 md:grid-cols-4 gap-2" data-testid="balances">
              <div class="bg-[var(--color-surface-secondary)] rounded-xl px-3 py-2">
                <div class="text-xs text-text-secondary">Saldo en el banco</div>
                <div class="text-sm font-bold text-text-primary">
                  {{ money(rec.statement_balance) }}
                </div>
              </div>
              <div class="bg-[var(--color-surface-secondary)] rounded-xl px-3 py-2">
                <div class="text-xs text-text-secondary">{{ comparedLabel() }}</div>
                <div class="text-sm font-bold text-text-primary">{{ money(comparedBalance()) }}</div>
              </div>
              <div
                class="rounded-xl px-3 py-2"
                [class]="difference() === 0 ? 'bg-success-light text-success' : 'bg-error-light text-error'"
              >
                <div class="text-xs">Diferencia</div>
                <div class="text-sm font-bold">{{ money(difference()) }}</div>
              </div>
              <div class="bg-[var(--color-surface-secondary)] rounded-xl px-3 py-2">
                <div class="text-xs text-text-secondary">Sin cruzar</div>
                <div class="text-sm font-bold text-text-primary">
                  {{ pendingCount() }}
                </div>
              </div>
            </div>
          }

          @if (laterMatched(); as amount) {
            <p class="px-1 text-xs text-text-secondary" data-testid="later-matched">
              Cruzado con registros posteriores al periodo: {{ money(amount) }}
            </p>
          }
          @if (unidentified(); as amount) {
            <p class="px-1 text-xs text-text-secondary" data-testid="unidentified">
              Sin identificar: {{ money(amount) }}
            </p>
          }

          @if (booksProblem(); as problem) {
            <div class="flex flex-wrap items-center gap-2 bg-warning-light text-warning rounded-xl px-3 py-2 text-sm" role="alert">
              <app-icon name="alert-triangle" [size]="16"></app-icon>
              <span class="flex-1 min-w-[200px]">{{ problem }}</span>
              <a class="font-semibold underline" [routerLink]="basePath">Ir a Bancos</a>
            </div>
          }
          @for (notice of notices(); track notice) {
            <div class="flex items-start gap-2 bg-warning-light text-warning rounded-xl px-3 py-2 text-sm" role="status" data-testid="notice">
              <app-icon name="alert-triangle" [size]="16" class="shrink-0 mt-0.5"></app-icon>
              <span class="min-w-0 flex-1">{{ notice }}</span>
              @if (notice === gapNotice() && canEdit()) {
                <button type="button" class="font-semibold underline whitespace-nowrap" [disabled]="busy()" (click)="openBalances()">
                  Corregir saldos
                </button>
              }
            </div>
          }

          @switch (activeTab()) {
            @case ('matched') {
              @if (probableCount() > 0) {
                <div class="flex gap-2" role="group" aria-label="Filtrar cruces">
                  @for (option of matchFilters(); track option.id) {
                    <button
                      type="button"
                      class="min-h-11 rounded-full border px-4 text-xs font-semibold md:min-h-8"
                      [class]="
                        onlyProbable() === option.id
                          ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                          : 'border-border bg-surface text-text-secondary'
                      "
                      [attr.aria-pressed]="onlyProbable() === option.id"
                      (click)="onlyProbable.set(option.id)"
                    >
                      {{ option.label }}
                    </button>
                  }
                </div>
              }
              <div class="grid grid-cols-1 gap-3 xl:grid-cols-2">
                @for (group of visibleMatches(); track group.key) {
                  <ng-container
                    [ngTemplateOutlet]="matchCard"
                    [ngTemplateOutletContext]="{ $implicit: group }"
                  ></ng-container>
                }
                @if (!onlyProbable()) {
                  @for (line of zeroLines(); track line.id) {
                    <article class="rounded-2xl border border-border bg-surface" data-testid="zero-line">
                      <ng-container
                        [ngTemplateOutlet]="row"
                        [ngTemplateOutletContext]="{ $implicit: lineOption(line) }"
                      ></ng-container>
                      <p class="border-t border-border px-3 py-2 text-xs text-text-secondary">
                        No requiere cruce
                      </p>
                    </article>
                  }
                }
              </div>
              @if (matchedCount() === 0) {
                <p class="py-12 text-center text-sm text-text-secondary">Nada cruzado todavía</p>
              }
            }
            @case ('review') {
              <div class="grid grid-cols-1 gap-3 xl:grid-cols-2">
                @for (group of invalidMatches(); track group.key) {
                  <ng-container
                    [ngTemplateOutlet]="matchCard"
                    [ngTemplateOutletContext]="{ $implicit: group }"
                  ></ng-container>
                }
                @for (line of reviewLines(); track line.id) {
                  <article class="rounded-2xl border border-border bg-surface" data-testid="review-line">
                    <ng-container
                      [ngTemplateOutlet]="row"
                      [ngTemplateOutletContext]="{ $implicit: lineOption(line) }"
                    ></ng-container>
                    @if (line.blocked_by) {
                      <p class="border-t border-border px-3 py-2 text-xs text-text-secondary">
                        En otra conciliación
                      </p>
                    } @else {
                      <ul class="border-t border-border bg-surface-secondary/50">
                        @for (item of line.suggestions; track $index) {
                          <li
                            class="flex items-center justify-between gap-3 border-b border-border px-3 py-2"
                            data-testid="suggestion"
                          >
                            <span class="min-w-0">
                              @for (support of suggestedSupports(item); track support.kind + support.id) {
                                <span class="block truncate text-sm text-text-primary">
                                  {{ support.label }}@if (support.description) { · {{ support.description }} }
                                  · {{ signed(support) }}
                                </span>
                              }
                              <span class="block text-xs text-text-secondary">
                                {{ item.reason }}
                                @if (item.line_ids.length > 1) {
                                  · Junto con {{ item.line_ids.length - 1 }} más del banco
                                }
                              </span>
                            </span>
                            @if (canMatch()) {
                              <app-button
                                variant="outline"
                                size="sm"
                                [disabled]="busy()"
                                (clicked)="accept(item)"
                                >Cruzar</app-button
                              >
                            }
                          </li>
                        }
                      </ul>
                      <ng-container
                        [ngTemplateOutlet]="lineActions"
                        [ngTemplateOutletContext]="{ $implicit: line, label: 'Elegir otros registros', adjust: true }"
                      ></ng-container>
                    }
                  </article>
                }
              </div>
              @if (reviewCount() === 0) {
                <p class="py-12 text-center text-sm text-text-secondary">Nada por revisar</p>
              }
            }
            @case ('adjustments') {
              @if (adjustments(); as overview) {
                <vendix-reconciliation-adjustments
                  [overview]="overview"
                  [lines]="rec.bank_transactions"
                  [canApprove]="canPost()"
                  [needsApprover]="needsApprover()"
                  [busy]="adjustmentsBusy()"
                  (approved)="approveAdjustments($event)"
                  (discarded)="discardAdjustment($event)"
                ></vendix-reconciliation-adjustments>
              } @else if (adjustmentsFailed()) {
                <div class="py-12 text-center text-sm text-text-secondary">
                  <p class="mb-3">No pudimos cargar los ajustes.</p>
                  <app-button variant="outline" size="sm" (clicked)="loadAdjustments()">Reintentar</app-button>
                </div>
              } @else {
                <p class="py-12 text-center text-sm text-text-secondary" role="status">Cargando...</p>
              }
            }
            @default {
              @if (canAskAi()) {
                <div class="flex justify-end">
                  <app-button variant="ai" size="sm" [disabled]="adjustmentsBusy()" (clicked)="askAi()">
                    <app-icon name="sparkles" [size]="14" slot="icon"></app-icon>
                    Pedir ayuda a la IA ({{ adjustments()!.can_ask_ai }})
                  </app-button>
                </div>
              }
              <div class="grid grid-cols-1 items-start gap-3 md:grid-cols-2">
                <section class="rounded-2xl border border-border bg-surface">
                  <h2 class="border-b border-border px-3 py-3 text-sm font-bold text-text-primary">
                    En el banco, sin registro en Vendix ({{ unexplainedLines().length + closedBank().length }})
                  </h2>
                  @for (item of closedBank(); track $index) {
                    <div class="border-b border-border last:border-b-0" data-testid="closed-pending">
                      <ng-container
                        [ngTemplateOutlet]="row"
                        [ngTemplateOutletContext]="{ $implicit: item }"
                      ></ng-container>
                    </div>
                  }
                  @for (line of unexplainedLines(); track line.id) {
                    <div class="border-b border-border last:border-b-0" data-testid="bank-line">
                      <ng-container
                        [ngTemplateOutlet]="row"
                        [ngTemplateOutletContext]="{ $implicit: lineOption(line) }"
                      ></ng-container>
                      @if (causes().get(line.id); as cause) {
                        <div class="px-3 pb-1 text-xs text-text-secondary" data-testid="cause">
                          <p>
                            <span class="font-semibold text-text-primary">{{ cause.label }}</span>
                            · {{ cause.reason }}
                          </p>
                          @if (cause.notice) {
                            <p class="mt-1 font-semibold text-text-primary">{{ cause.notice }}</p>
                          }
                          @for (item of cause.candidates; track item.kind + item.id) {
                            <a
                              class="flex min-h-11 items-center font-semibold text-primary-on-tint underline md:min-h-8"
                              [routerLink]="item.kind === 'order' ? ['/admin/orders', item.id] : '/admin/cartera/receivables'"
                              >{{ item.label }}</a
                            >
                          }
                        </div>
                      }
                      <ng-container
                        [ngTemplateOutlet]="lineActions"
                        [ngTemplateOutletContext]="{ $implicit: line, label: 'Buscar registros', adjust: true }"
                      ></ng-container>
                    </div>
                  }
                  @if (unexplainedLines().length + closedBank().length === 0) {
                    <p class="py-8 text-center text-sm text-text-secondary">Todo tiene explicación</p>
                  }
                </section>
                <section class="rounded-2xl border border-border bg-surface">
                  <h2 class="border-b border-border px-3 py-3 text-sm font-bold text-text-primary">
                    {{ supportsTitle() }}, sin movimiento en el banco ({{ unexplainedSupports().length + closedRecords().length }})
                  </h2>
                  @for (item of closedRecords(); track $index) {
                    <div class="border-b border-border last:border-b-0" data-testid="closed-pending">
                      <ng-container
                        [ngTemplateOutlet]="row"
                        [ngTemplateOutletContext]="{ $implicit: item }"
                      ></ng-container>
                    </div>
                  }
                  @for (item of unexplainedSupports(); track item.kind + item.id) {
                    <div class="border-b border-border last:border-b-0" data-testid="support">
                      <ng-container
                        [ngTemplateOutlet]="row"
                        [ngTemplateOutletContext]="{ $implicit: supportOption(item) }"
                      ></ng-container>
                      @if (canMatch() && item.selectable) {
                        <div class="flex px-2 pb-2">
                          <app-button
                            variant="ghost"
                            size="sm"
                            [disabled]="busy()"
                            (clicked)="openPicker({ support: item })"
                          >
                            <app-icon name="search" [size]="14" slot="icon"></app-icon>
                            Buscar movimientos
                          </app-button>
                        </div>
                      }
                    </div>
                  }
                  @if (unexplainedSupports().length + closedRecords().length === 0) {
                    <p class="py-8 text-center text-sm text-text-secondary">Todo tiene explicación</p>
                  }
                </section>
              </div>
            }
          }

          @if (closings().length > 0) {
            <section class="rounded-2xl border border-border bg-surface">
              <h2 class="border-b border-border px-3 py-3 text-sm font-bold text-text-primary">Cierres</h2>
              @for (item of closings(); track item.id) {
                <div
                  class="flex items-start justify-between gap-3 border-b border-border px-3 py-2 last:border-b-0"
                  data-testid="closing"
                >
                  <div class="min-w-0 text-sm text-text-primary">
                    <p>
                      Cerrada {{ item.closed_at | panelDate: 'dd/MM/yyyy HH:mm' }}
                      @if (item.closed_by) { · {{ item.closed_by }} }
                    </p>
                    @if (item.note) {
                      <p class="whitespace-pre-line break-words text-xs text-text-secondary">{{ item.note }}</p>
                    }
                    @if (item.reopened_at) {
                      <p class="mt-1">
                        Reabierta {{ item.reopened_at | panelDate: 'dd/MM/yyyy HH:mm' }}
                        @if (item.reopened_by) { · {{ item.reopened_by }} }
                      </p>
                      <p class="whitespace-pre-line break-words text-xs text-text-secondary">{{ item.reopen_reason }}</p>
                    }
                  </div>
                  <button
                    type="button"
                    aria-label="Descargar informe"
                    title="Descargar informe"
                    class="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-text-secondary hover:bg-primary/10 hover:text-primary"
                    [disabled]="downloading()"
                    (click)="downloadReport(item.id)"
                  >
                    <app-icon name="download" [size]="16"></app-icon>
                  </button>
                </div>
              }
            </section>
          }
        </div>

        <ng-template #row let-item>
          <div class="flex items-center justify-between gap-3 px-3 py-2">
            <span class="min-w-0">
              <span class="block truncate text-sm text-text-primary">{{ item.title }}</span>
              <span class="block text-xs text-text-secondary">
                {{ item.date | date: 'dd/MM/yyyy' : 'UTC' }}
                @if (item.detail) { · {{ item.detail }} }
              </span>
            </span>
            <span
              class="whitespace-nowrap text-sm font-bold"
              [class]="item.type === 'credit' ? 'text-success' : 'text-error'"
              >{{ item.type === 'credit' ? '+' : '-' }}{{ money(item.amount) }}</span
            >
          </div>
        </ng-template>

        <ng-template #lineActions let-line let-label="label" let-adjust="adjust">
          @if (canEdit()) {
            <div class="flex flex-wrap items-center justify-between gap-2 px-2 py-1">
              <app-button
                variant="ghost"
                size="sm"
                [disabled]="busy() || !canMatch()"
                (clicked)="openPicker({ line })"
              >
                <app-icon name="search" [size]="14" slot="icon"></app-icon>
                {{ label }}
              </app-button>
              @if (adjust && canPost()) {
                @if (proposedLines().has(line.id)) {
                  <app-button variant="ghost" size="sm" (clicked)="activeTab.set('adjustments')">Ver ajuste</app-button>
                } @else {
                  <app-button variant="ghost" size="sm" [disabled]="adjustmentsBusy()" (clicked)="manualLine.set(line)">Registrar ajuste</app-button>
                }
              }
              <button
                type="button"
                aria-label="Eliminar movimiento"
                class="flex h-11 w-11 items-center justify-center rounded-md text-text-secondary hover:bg-error/10 hover:text-error"
                [disabled]="busy()"
                (click)="removeLine(line)"
              >
                <app-icon name="trash-2" [size]="16"></app-icon>
              </button>
            </div>
          }
        </ng-template>

        <ng-template #matchCard let-group>
          <article class="rounded-2xl border border-border bg-surface" data-testid="match">
            @for (line of group.lines; track line.id) {
              <ng-container
                [ngTemplateOutlet]="row"
                [ngTemplateOutletContext]="{ $implicit: lineOption(line) }"
              ></ng-container>
            }
            <div class="flex items-center justify-between gap-2 border-t border-border px-3 py-2">
              <div class="min-w-0">
                @for (support of group.supports; track support.kind + support.id) {
                  <p class="flex items-center gap-2 text-sm text-text-primary">
                    <app-icon name="link" [size]="12" class="shrink-0 text-text-secondary"></app-icon>
                    <span class="truncate">
                      {{ support.label }}@if (support.description) { · {{ support.description }} }
                      @if (group.supports.length > 1) { · {{ signed(support) }} }
                    </span>
                  </p>
                } @empty {
                  <p class="text-sm text-text-primary">Sin registro</p>
                }
                <p class="mt-1 text-xs text-text-secondary">
                  @if (group.match.probable) {
                    <app-badge variant="warning" size="xsm">Probable</app-badge>
                  }
                  {{ matchLabel(group.match) }}
                </p>
                @if (!group.supported) {
                  <p class="text-xs font-semibold text-error">Este cruce ya no es válido</p>
                }
              </div>
              @if (canMatch()) {
                <button
                  type="button"
                  aria-label="Deshacer cruce"
                  title="Deshacer cruce"
                  class="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-text-secondary hover:bg-error/10 hover:text-error"
                  [disabled]="busy()"
                  (click)="unmatch(group.match)"
                >
                  <app-icon name="undo-2" [size]="16"></app-icon>
                </button>
              }
            </div>
          </article>
        </ng-template>

        @if (picker(); as chosen) {
          <vendix-reconciliation-match-modal
            [title]="chosen.line ? 'Elegir registros' : 'Elegir movimientos del banco'"
            [listLabel]="chosen.line ? supportsTitle() : 'Movimientos del banco'"
            [target]="chosen.line ? lineOption(chosen.line) : supportOption(chosen.support!)"
            [options]="pickerOptions()"
            [busy]="busy()"
            (confirmed)="matchPicked($event)"
            (closed)="picker.set(null)"
          ></vendix-reconciliation-match-modal>
        }

        @if (manualLine(); as line) {
          <vendix-reconciliation-manual-adjustment-modal
            [target]="lineOption(line)"
            [notice]="causes().get(line.id)?.notice"
            [busy]="busy()"
            (confirmed)="createAdjustment(line, $event)"
            (closed)="manualLine.set(null)"
          ></vendix-reconciliation-manual-adjustment-modal>
        }

        @if (noteFor() === 'close') {
          <vendix-reconciliation-note-modal
            title="Cerrar con pendientes"
            label="Nota del cierre"
            confirmLabel="Cerrar"
            [message]="closeMessage()"
            [pending]="pendingItems()"
            [busy]="busy()"
            (confirmed)="close($event)"
            (closed)="noteFor.set(null)"
          ></vendix-reconciliation-note-modal>
        }
        @if (noteFor() === 'reopen') {
          <vendix-reconciliation-note-modal
            title="Reabrir conciliación"
            label="Motivo"
            confirmLabel="Reabrir"
            [minLength]="5"
            [maxLength]="500"
            [busy]="busy()"
            (confirmed)="reopen($event)"
            (closed)="noteFor.set(null)"
          ></vendix-reconciliation-note-modal>
        }

        @if (balancesOpen()) {
          <app-modal
            [isOpen]="true"
            (isOpenChange)="balancesOpen.set($event)"
            (cancel)="balancesOpen.set(false)"
            size="sm"
            title="Corregir saldos"
          >
            <div class="space-y-4">
              <app-input
                label="Saldo inicial del extracto"
                [currency]="true"
                [currencyDecimals]="2"
                [allowNegative]="true"
                [ngModel]="openingBalance()"
                (ngModelChange)="openingBalance.set($event)"
              ></app-input>
              <app-input
                label="Saldo final del extracto"
                [currency]="true"
                [currencyDecimals]="2"
                [allowNegative]="true"
                [ngModel]="statementBalance()"
                (ngModelChange)="statementBalance.set($event)"
              ></app-input>
            </div>
            <div slot="footer" class="flex justify-end gap-3 pt-4 border-t border-border mt-4">
              <app-button variant="outline" (clicked)="balancesOpen.set(false)">Cancelar</app-button>
              <app-button variant="primary" (clicked)="saveBalances()" [disabled]="busy() || !balancesReady()">Guardar</app-button>
            </div>
          </app-modal>
        }
      } @else if (loading()) {
        <div class="flex items-center justify-center py-24">
          <div class="animate-spin rounded-full h-10 w-10 border-b-2 border-[var(--color-primary)]"></div>
        </div>
      } @else {
        <div class="py-24 text-center text-sm text-text-secondary">
          <p class="mb-3">No pudimos cargar la conciliación.</p>
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        </div>
      }
    </div>
  `,
})
export class ReconciliationReviewComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly route = inject(ActivatedRoute);
  private readonly service = inject(BankReconciliationService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly auth = inject(AuthFacade);
  private readonly reports = inject(ReportDownloadService);

  private readonly id = Number(this.route.snapshot.paramMap.get('id'));
  readonly basePath = bankReconciliationPath(true);

  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly review = signal<ReconciliationReview | null>(null);
  readonly activeTab = signal('review');
  readonly onlyProbable = signal(false);
  readonly picker = signal<PickerTarget | null>(null);
  readonly manualLine = signal<ReconciliationReviewLine | null>(null);
  readonly noteFor = signal<'close' | 'reopen' | null>(null);
  readonly downloading = signal(false);
  readonly adjustments = signal<ReconciliationAdjustments | null>(null);
  readonly adjustmentsFailed = signal(false);
  private readonly adjustmentsLoading = signal(false);
  /** Lo que se ve puede ser de antes del último cambio. */
  readonly adjustmentsBusy = computed(
    () => this.busy() || this.loading() || this.adjustmentsLoading(),
  );
  private adjustmentsRequest?: Subscription;
  /** Hay una confirmación en pantalla: otro toque no abre una segunda. */
  private asking = false;

  readonly completed = computed(() => this.review()?.status === 'completed');
  readonly statusLabel = computed(() => {
    if (!this.completed()) return 'Abierta';
    return this.review()?.previous_method ? 'Método anterior' : 'Completada';
  });
  readonly supportsTitle = computed(() =>
    this.review()?.basis === 'sales' ? 'Ventas y gastos' : 'Libros',
  );
  readonly period = computed(() => {
    const rec = this.review();
    return rec
      ? `${dayLabel(rec.period_start)} - ${dayLabel(rec.period_end)}`
      : '';
  });

  private readonly groups = computed<MatchGroup[]>(() => {
    const groups = new Map<string, MatchGroup>();
    for (const match of this.review()?.matches ?? []) {
      const group = groups.get(match.group_key) ?? {
        key: match.group_key,
        match,
        lines: [],
        supports: [],
        supported: true,
      };
      if (match.bank_transaction) group.lines.push(match.bank_transaction);
      const known = new Set(group.supports.map(keyOf));
      group.supports.push(
        ...match.supports.filter((item) => !known.has(keyOf(item))),
      );
      group.supported &&= match.supported;
      groups.set(group.key, group);
    }
    return [...groups.values()];
  });
  private readonly validMatches = computed(() =>
    this.groups().filter((group) => group.supported),
  );
  /** Lo cruzado que dejó de ser cierto (venta cancelada, valor distinto). */
  readonly invalidMatches = computed(() =>
    this.groups().filter((group) => !group.supported),
  );
  readonly probableCount = computed(
    () => this.validMatches().filter((group) => group.match.probable).length,
  );
  readonly matchFilters = computed(() => [
    { id: false, label: 'Todos' },
    { id: true, label: `Probables (${this.probableCount()})` },
  ]);
  readonly visibleMatches = computed(() =>
    this.onlyProbable()
      ? this.validMatches().filter((group) => group.match.probable)
      : this.validMatches(),
  );

  private readonly openLines = computed(() =>
    (this.review()?.bank_transactions ?? []).filter(
      (line) => line.match_id === null && !line.is_matched,
    ),
  );
  /** Una línea de $0 no movió plata: no hay nada que cruzar. */
  readonly zeroLines = computed(() =>
    this.openLines().filter((line) => this.isZero(line)),
  );
  private readonly pendingLines = computed(() =>
    this.openLines().filter((line) => !this.isZero(line)),
  );
  /** En lo cerrado, los pendientes son los que guardó el cierre. */
  private readonly closedPending = computed(() =>
    this.completed() ? (this.review()?.closing_pending ?? null) : null,
  );
  readonly closedBank = computed(() =>
    (this.closedPending()?.bank ?? []).map((item) => this.pendingOption(item)),
  );
  readonly closedRecords = computed(() =>
    (this.closedPending()?.records ?? []).map((item) =>
      this.pendingOption(item),
    ),
  );
  readonly reviewLines = computed(() =>
    this.closedPending()
      ? []
      : this.pendingLines().filter((line) => this.needsReview(line)),
  );
  readonly unexplainedLines = computed(() =>
    this.closedPending()
      ? []
      : this.pendingLines().filter((line) => !this.needsReview(line)),
  );
  /** Sin los que ya se ven como candidatos ni los de días vecinos. */
  readonly unexplainedSupports = computed(() => {
    const suggested = new Set(
      this.reviewLines().flatMap((line) =>
        (line.suggestions ?? []).flatMap((item) => item.supports.map(keyOf)),
      ),
    );
    return (this.review()?.supports ?? []).filter(
      (item) =>
        !item.neighbor && !item.opening && !suggested.has(keyOf(item)),
    );
  });
  readonly matchedCount = computed(
    () => this.validMatches().length + this.zeroLines().length,
  );
  readonly reviewCount = computed(
    () => this.invalidMatches().length + this.reviewLines().length,
  );
  private readonly unexplainedCount = computed(
    () =>
      this.unexplainedLines().length +
      this.unexplainedSupports().length +
      this.closedBank().length +
      this.closedRecords().length,
  );
  /** Los ajustes son asientos: sin contabilidad no existen (P1). */
  private readonly showsAdjustments = computed(() => {
    const rec = this.review();
    return !!rec?.can_operate && rec.basis === 'ledger';
  });
  readonly tabs = computed<StickyHeaderTab[]>(() => [
    { id: 'matched', label: `Cruzados (${this.matchedCount()})` },
    { id: 'review', label: `Por revisar (${this.reviewCount()})` },
    { id: 'unexplained', label: `Sin explicación (${this.unexplainedCount()})` },
    ...(this.showsAdjustments()
      ? [
          {
            id: 'adjustments',
            label: `Ajustes (${this.adjustments()?.proposals.length ?? 0})`,
          },
        ]
      : []),
  ]);
  readonly pendingCount = computed(() => {
    const closed = this.closedPending();
    if (closed) return closed.bank.length + closed.records.length;
    const summary = this.review()?.summary;
    return summary ? summary.unmatched_bank + summary.unmatched_accounting : 0;
  });
  /** Si los saldos del extracto no cuadran, ese aviso ya lo dice. */
  readonly unidentified = computed(() =>
    this.gapNotice() ? null : (this.review()?.unidentified ?? null),
  );
  /** El banco ya lo tiene; los libros, a la fecha de corte, todavía no. */
  readonly laterMatched = computed(() => this.review()?.later_matched ?? null);
  readonly closings = computed(() => this.review()?.closings ?? []);

  /** Contra los libros solo si hay contabilidad (y no cerró con el método viejo). */
  private readonly againstBooks = computed(
    () => this.review()?.basis === 'ledger',
  );
  readonly comparedLabel = computed(() =>
    this.againstBooks() ? 'Saldo en libros' : 'Saldo cruzado',
  );
  readonly comparedBalance = computed(() => {
    const rec = this.review();
    return this.againstBooks()
      ? (rec?.books?.balance ?? null)
      : (rec?.reconciled_balance ?? null);
  });
  readonly difference = computed(() => {
    const rec = this.review();
    return this.againstBooks()
      ? (rec?.books?.difference ?? null)
      : (rec?.difference ?? null);
  });
  readonly booksProblem = computed(() => {
    switch (this.review()?.books?.status) {
      case 'missing_ledger_account':
        return 'Esta cuenta bancaria no tiene cuenta contable asignada.';
      case 'shared_ledger_account':
        return 'Otra cuenta bancaria usa la misma cuenta contable.';
      default:
        return null;
    }
  });
  /** Las cifras escritas del extracto no coinciden con lo importado. */
  readonly gapNotice = computed(() => {
    const gap = this.review()?.statement_gap;
    return gap
      ? `Los saldos y los movimientos del extracto no cuadran: hay ${this.money(Math.abs(gap))} de diferencia.`
      : null;
  });
  /** También en lo cerrado: el saldo comparado no era el de toda la cuenta. */
  private readonly partialNotice = computed(() =>
    this.review()?.books?.partial
      ? 'Hay registros de la organización u otra tienda que no se suman aquí.'
      : null,
  );
  readonly notices = computed(() =>
    [this.gapNotice(), this.partialNotice()].filter(
      (notice): notice is string => !!notice,
    ),
  );
  readonly booksReady = computed(() => this.booksProblem() === null);

  readonly canEdit = computed(
    () => !!this.review()?.can_operate && !this.completed(),
  );
  readonly canMatch = computed(() => this.canEdit() && this.booksReady());

  /** T37.7: aprobar es del dueño y del contador; cruzar y preparar, de más roles. */
  private readonly isApprover = computed(
    () =>
      this.auth.isOwner() ||
      this.auth.hasPermission(
        'store:accounting:bank_reconciliation:approve_adjustments',
      ),
  );
  private readonly adjustable = computed(
    () =>
      this.canMatch() &&
      this.showsAdjustments() &&
      this.adjustments()?.can_adjust === true,
  );
  readonly canPost = computed(() => this.adjustable() && this.isApprover());
  /** Se podrían aprobar, pero no por esta persona. */
  readonly needsApprover = computed(
    () => this.adjustable() && !this.isApprover(),
  );
  readonly canAskAi = computed(() => {
    const overview = this.adjustments();
    return (
      this.canMatch() &&
      overview?.ai === 'available' &&
      overview.can_ask_ai > 0 &&
      this.auth.hasPermission('store:accounting:bank_reconciliation:update')
    );
  });
  readonly causes = computed(
    () =>
      new Map<number, ReconciliationCause>(
        (this.adjustments()?.causes ?? []).map((cause) => [
          cause.bank_transaction_id,
          cause,
        ]),
      ),
  );
  readonly proposedLines = computed(
    () =>
      new Set(
        (this.adjustments()?.proposals ?? []).flatMap(
          (item) => item.bank_transaction_ids,
        ),
      ),
  );
  /** Lo que pasa al periodo siguiente si se cierra así. */
  readonly pendingItems = computed<ReconciliationPendingItem[]>(() => {
    const signedOf = (item: { type: 'credit' | 'debit'; amount: number }) =>
      (item.type === 'credit' ? 1 : -1) * Number(item.amount);
    return [
      ...this.pendingLines().map((line) => ({
        date: String(line.transaction_date).slice(0, 10),
        description: line.description,
        amount: signedOf(line),
      })),
      ...(this.review()?.supports ?? [])
        .filter(
          (item) =>
            !item.neighbor &&
            !item.opening &&
            (this.againstBooks() || item.required),
        )
        .map((item) => ({
          date: item.date.slice(0, 10),
          label: [item.label, item.description].filter(Boolean).join(' · '),
          description: item.description,
          amount: signedOf(item),
        })),
    ];
  });
  readonly closeMessage = computed(() =>
    [
      ...this.notices(),
      this.unidentified()
        ? `Sin identificar: ${this.money(this.unidentified())}.`
        : null,
      this.pendingItems().length > 0
        ? 'Los pendientes pasan a la siguiente conciliación.'
        : null,
    ]
      .filter(Boolean)
      .join(' '),
  );

  readonly balancesOpen = signal(false);
  readonly openingBalance = signal<number | string | null>(null);
  readonly statementBalance = signal<number | string | null>(null);
  readonly balancesReady = computed(
    () =>
      parseMoneyField(this.openingBalance()) !== null &&
      parseMoneyField(this.statementBalance()) !== null,
  );
  readonly actions = computed<StickyHeaderActionButton[]>(() =>
    this.canEdit()
      ? [
          {
            id: 'auto',
            label: 'Cruce automático',
            variant: 'outline',
            icon: 'zap',
            disabled: this.busy() || !this.booksReady(),
          },
          {
            id: 'complete',
            label: 'Completar',
            variant: 'primary',
            icon: 'check-circle',
            disabled: this.busy() || !this.booksReady(),
          },
        ]
      : [
          {
            id: 'reopen',
            label: 'Reabrir',
            variant: 'outline',
            icon: 'unlock',
            disabled: this.busy(),
            visible:
              this.review()?.can_reopen === true &&
              this.auth.hasPermission(
                'store:accounting:bank_reconciliation:reopen',
              ),
          },
          {
            id: 'report',
            label: 'Informe',
            variant: 'outline',
            icon: 'download',
            disabled: this.downloading(),
            visible: this.completed() && this.closings().length > 0,
          },
        ],
  );

  private readonly supportsByKey = computed(
    () =>
      new Map(
        (this.review()?.supports ?? []).map((item) => [keyOf(item), item]),
      ),
  );
  readonly pickerOptions = computed<MatchOption[]>(() => {
    const target = this.picker();
    if (!target) return [];
    return target.line
      ? (this.review()?.supports ?? [])
          .filter((item) => item.selectable)
          .map((item) => this.supportOption(item))
      : this.pendingLines()
          .filter((line) => !line.blocked_by)
          .map((line) => this.lineOption(line));
  });

  constructor() {
    this.currency.loadCurrency();
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.service
      .getReconciliationReview(this.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const first = this.review() === null;
          this.review.set(res.data);
          this.picker.set(null);
          // Si falló, lo escrito se conserva mientras siga teniendo sentido.
          const manual = this.manualLine();
          if (manual && !this.pendingLines().some((l) => l.id === manual.id)) {
            this.manualLine.set(null);
          }
          this.loadAdjustments();
          if (this.probableCount() === 0) this.onlyProbable.set(false);
          if (first) this.activeTab.set(this.firstTab());
          this.loading.set(false);
        },
        error: (err) => {
          this.loading.set(false);
          this.showError(err, 'No pudimos cargar la conciliación');
        },
      });
  }

  /** Causas, ajustes sugeridos y lo aprobado. */
  loadAdjustments(): void {
    this.adjustmentsRequest?.unsubscribe();
    const rec = this.review();
    if (!rec?.can_operate || rec.previous_method) {
      this.adjustments.set(null);
      this.adjustmentsLoading.set(false);
      return;
    }
    this.adjustmentsFailed.set(false);
    this.adjustmentsLoading.set(true);
    this.adjustmentsRequest = this.service
      .getAdjustments(this.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.adjustments.set(res.data);
          this.adjustmentsLoading.set(false);
        },
        // Las causas son una ayuda: sin ellas se puede conciliar igual.
        error: () => {
          this.adjustments.set(null);
          this.adjustmentsLoading.set(false);
          this.adjustmentsFailed.set(true);
        },
      });
  }

  /** Abre donde hay algo por hacer. */
  private firstTab(): string {
    if (this.reviewCount() > 0) return 'review';
    return this.unexplainedCount() > 0 ? 'unexplained' : 'matched';
  }

  private isZero(line: ReconciliationReviewLine): boolean {
    return Math.round(Number(line.amount) * 100) === 0;
  }

  private needsReview(line: ReconciliationReviewLine): boolean {
    return !!line.blocked_by || !!line.suggestions?.length;
  }

  private pendingOption(item: ReconciliationPendingItem): MatchOption {
    return {
      key: '',
      title: [item.label, item.description].filter(Boolean).join(' · '),
      detail: '',
      date: item.date,
      amount: Math.abs(item.amount),
      type: item.amount < 0 ? 'debit' : 'credit',
    };
  }

  lineOption(
    line: NonNullable<ReconciliationReviewMatch['bank_transaction']> & {
      carried?: boolean;
    },
  ): MatchOption {
    return {
      key: String(line.id),
      title: line.description,
      detail: [line.reference, line.carried && 'De un periodo anterior']
        .filter(Boolean)
        .join(' · '),
      date: String(line.transaction_date).slice(0, 10),
      amount: Number(line.amount),
      type: line.type,
    };
  }

  supportOption(item: ReconciliationSupport): MatchOption {
    return {
      key: keyOf(item),
      title: [item.label, item.description].filter(Boolean).join(' · '),
      detail: this.supportNote(item),
      date: item.date.slice(0, 10),
      amount: item.amount,
      type: item.type,
    };
  }

  private supportNote(item: ReconciliationSupport): string {
    if (item.blocked_by === 'other_period_reversal') {
      return 'Anula un registro de otro periodo';
    }
    if (item.blocked_by) return 'En otra conciliación abierta';
    if (!item.selectable) return 'Anulado';
    if (item.opening) return 'Saldo inicial';
    if (item.carried) return 'De un periodo anterior';
    if (item.closed_period) return 'De un periodo ya conciliado';
    return item.neighbor ? 'Fuera del periodo' : '';
  }

  suggestedSupports(item: ReconciliationSuggestion): ReconciliationSupport[] {
    return item.supports.flatMap(
      (support) => this.supportsByKey().get(keyOf(support)) ?? [],
    );
  }

  onAction(id: string): void {
    if (id === 'auto') this.autoMatch();
    if (id === 'complete') void this.complete();
    if (id === 'reopen') this.noteFor.set('reopen');
    if (id === 'report') this.downloadReport();
  }

  openBalances(): void {
    const rec = this.review();
    if (!rec || !this.canEdit()) return;
    this.openingBalance.set(rec.opening_balance);
    this.statementBalance.set(rec.statement_balance);
    this.balancesOpen.set(true);
  }

  saveBalances(): void {
    const opening_balance = parseMoneyField(this.openingBalance());
    const statement_balance = parseMoneyField(this.statementBalance());
    if (opening_balance === null || statement_balance === null) return;
    this.run(
      this.service.updateStatementBalances(this.id, {
        opening_balance,
        statement_balance,
      }),
      'No pudimos guardar los saldos',
      () => {
        this.balancesOpen.set(false);
        this.toast.success('Saldos corregidos');
      },
    );
  }

  async removeLine(line: ReconciliationReviewLine): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Eliminar movimiento',
      message: `Se quitará «${line.description}» por ${this.money(line.amount)} del extracto.`,
      confirmText: 'Eliminar',
      cancelText: 'Cancelar',
    });
    if (!confirmed) return;
    this.run(
      this.service.deleteTransaction(line.id),
      'No pudimos eliminar el movimiento',
      () => this.toast.success('Movimiento eliminado'),
    );
  }

  autoMatch(): void {
    this.run(this.service.runAutoMatch(this.id), 'No pudimos cruzar', (res) => {
      const total = res.data.total_matched;
      if (total === 0) {
        this.toast.info('No encontramos cruces nuevos');
      } else {
        const probable = res.data.probable_matches ?? 0;
        this.toast.success(
          (total === 1
            ? '1 movimiento cruzado'
            : `${total} movimientos cruzados`) +
            (probable === 0
              ? ''
              : probable === 1
                ? ', 1 probable'
                : `, ${probable} probables`),
        );
      }
    });
  }

  accept(item: ReconciliationSuggestion): void {
    this.matchTogether(item.line_ids, item.supports);
  }

  openPicker(target: PickerTarget): void {
    if (this.canMatch()) this.picker.set(target);
  }

  matchPicked(keys: string[]): void {
    const target = this.picker();
    if (!target) return;
    if (target.line) {
      this.matchTogether(
        [target.line.id],
        keys.flatMap((key) => this.supportsByKey().get(key) ?? []),
      );
    } else {
      this.matchTogether(keys.map(Number), [target.support]);
    }
  }

  private matchTogether(
    bank_transaction_ids: number[],
    supports: ReconciliationSupportRef[],
  ): void {
    if (!this.canMatch()) return;
    this.run(
      this.service.createGroupMatch(this.id, {
        bank_transaction_ids,
        supports: supports.map(({ kind, id }) => ({ kind, id })),
      }),
      'No pudimos cruzar',
      () => this.toast.success('Movimiento cruzado'),
    );
  }

  unmatch(item: ReconciliationReviewMatch): void {
    this.run(
      this.service.unmatch(this.id, item.id),
      'No pudimos deshacer el cruce',
      () => this.toast.success('Cruce deshecho'),
    );
  }

  approveAdjustments(items: AdjustmentApproval[]): void {
    this.run(
      this.service.approveAdjustments(this.id, items),
      'No pudimos aprobar el ajuste',
      () =>
        this.toast.success(
          items.length === 1
            ? 'Ajuste contabilizado'
            : `${items.length} ajustes contabilizados`,
        ),
    );
  }

  discardAdjustment(item: AdjustmentChoice): void {
    this.run(
      this.service.discardAdjustment(this.id, item),
      'No pudimos descartar el ajuste',
      () => this.toast.success('Ajuste descartado'),
    );
  }

  createAdjustment(
    line: ReconciliationReviewLine,
    dto: { account_id: number; description?: string },
  ): void {
    this.run(
      this.service.createManualAdjustment(this.id, {
        bank_transaction_ids: [line.id],
        ...dto,
      }),
      'No pudimos registrar el ajuste',
      () => {
        this.manualLine.set(null);
        this.toast.success('Ajuste contabilizado');
      },
    );
  }

  askAi(): void {
    this.run(
      this.service.explainWithAi(this.id),
      'No pudimos consultar a la IA',
      ({ data }) =>
        data.recognized > 0
          ? this.toast.success(
              `Reconoció ${data.recognized} de ${data.asked}. Revísalos antes de aprobar.`,
            )
          : this.toast.info('La IA tampoco los reconoció'),
    );
  }

  /** Cuadrada se completa; con pendientes se cierra con una nota (P10). */
  async complete(): Promise<void> {
    if (this.busy() || this.asking || !this.booksReady()) return;
    if (!this.review()?.can_complete) {
      if (this.review()?.has_invalid_matches) {
        this.activeTab.set('review');
        this.toast.warning('Primero deshaz los cruces que ya no son válidos');
        return;
      }
      this.noteFor.set('close');
      return;
    }
    this.asking = true;
    const confirmed = await this.dialog
      .confirm({
        title: 'Completar conciliación',
        message: [...this.notices(), 'Al completarla queda bloqueada.'].join(
          ' ',
        ),
        confirmText: 'Completar',
        cancelText: 'Cancelar',
      })
      .finally(() => (this.asking = false));
    if (confirmed) this.close();
  }

  close(note?: string): void {
    this.run(
      this.service.completeReconciliation(this.id, note),
      'No pudimos completar la conciliación',
      () => {
        this.noteFor.set(null);
        this.toast.success('Conciliación completada');
      },
    );
  }

  reopen(reason: string): void {
    this.run(
      this.service.reopenReconciliation(this.id, reason),
      'No pudimos reabrir la conciliación',
      () => {
        this.noteFor.set(null);
        this.toast.success('Conciliación reabierta');
      },
    );
  }

  /** Sin `closing_id`, el del último cierre. */
  downloadReport(closing_id?: number): void {
    const rec = this.review();
    if (!rec) return;
    this.reports.download(
      this.service.getClosingReport(this.id, closing_id),
      {
        base: 'conciliacion_bancaria',
        range: {
          start_date: rec.period_start.slice(0, 10),
          end_date: rec.period_end.slice(0, 10),
        },
        dayOnly: true,
      },
      this.downloading,
    );
  }

  /** H16: la confianza llega entre 0 y 1. */
  matchLabel(item: ReconciliationReviewMatch): string {
    if (item.match_type !== 'auto') return 'Manual';
    const score = item.confidence_score;
    return [
      'Automático',
      item.match_reason,
      score === null || score === undefined
        ? null
        : `${Math.round(Number(score) * 100)} % de confianza`,
    ]
      .filter(Boolean)
      .join(' · ');
  }

  signed(item: Pick<ReconciliationSupport, 'amount' | 'type'>): string {
    return (item.type === 'credit' ? '+' : '-') + this.money(item.amount);
  }

  /** Los centavos se muestran solo si existen: explican una diferencia. */
  money(value: number | null): string {
    return value === null
      ? '—'
      : this.currency.format(value, Number.isInteger(value) ? 0 : 2);
  }

  private run<T>(
    request: Observable<T>,
    fallback: string,
    done: (result: T) => void,
  ): void {
    if (this.busy()) return;
    this.busy.set(true);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (result) => {
        this.busy.set(false);
        done(result);
        this.load();
      },
      error: (err) => {
        this.busy.set(false);
        this.showError(err, fallback);
        // Otra persona pudo cambiarla: se muestra lo que hay ahora.
        this.load();
      },
    });
  }

  private showError(err: unknown, fallback: string): void {
    this.toast.error(parseApiError(err).userMessage || fallback);
  }
}
