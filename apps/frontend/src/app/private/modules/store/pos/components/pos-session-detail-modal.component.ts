import { printFailureMessage } from '../../../../../shared/services/vendix-print/direct-print.service';
import {Component, input, output, effect, untracked, inject, signal, computed, DestroyRef, afterNextRender} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize } from 'rxjs';
import { NgTemplateOutlet } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import {
  BadgeComponent,
  ButtonComponent,
  ModalComponent,
  IconComponent,
} from '../../../../../shared/components';
import { CurrencyPipe } from '../../../../../shared/pipes/currency';
import { markdownToHtml } from '../../../../../shared/utils/markdown.util';
import {
  PosCashRegisterService,
  CashRegisterSession,
  CashRegisterMovement,
  CashSessionCloseReport,
  SessionReversalKind,
} from '../services/pos-cash-register.service';
import { CashSessionReportComponent, cashMethodLabel } from './cash-session-report.component';
import { CashSessionProductsComponent } from './cash-session-products.component';
import { CashSessionReversalsComponent } from './cash-session-reversals.component';
import {
  CASH_SESSION_OPEN_PARAM,
  CASH_SESSION_RETURN_PARAM,
  CashSessionReturn,
} from '../services/cash-session-return.service';
import { CashSessionSendsComponent } from './cash-session-sends.component';
import { PosAISummaryModalComponent } from './pos-ai-summary-modal.component';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { CashSessionReportPrintService } from '../services/cash-session-report-print.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { StoreSettingsService } from '../../settings/general/services/store-settings.service';
import { extractApiError } from '../../../../../shared/utils/http-error.util';
import { PanelDatePipe } from '../../../../../shared/pipes/panel-date.pipe';

/** QUI-1171 — 403 de `close-report` de una caja abierta con cierre ciego. */
const BLIND_CLOSE_CODE = 'CASH_SESSION_BLIND_CLOSE_001';
export const BLIND_CLOSE_OPEN_NOTICE =
  'No disponible mientras la caja esté abierta: cierre de caja ciego activo';

/**
 * QUI-1288 — al volver de una orden abierta desde el detalle de una sesión,
 * devuelve el id de la sesión a reabrir (o null) y limpia el parámetro de la
 * URL tras el primer render. Llamar en contexto de inyección (constructor).
 */
export function takeCashSessionReturnParam(): number | null {
  const route = inject(ActivatedRoute);
  const router = inject(Router);
  const opened = inject(CashSessionReturn);
  const id = Number(route.snapshot.queryParamMap.get(CASH_SESSION_RETURN_PARAM));
  if (!Number.isInteger(id) || id <= 0) return null;
  // QUI-1378 — los listados que estaban desplegados vuelven desplegados.
  opened.remember(id, route.snapshot.queryParamMap.get(CASH_SESSION_OPEN_PARAM));
  afterNextRender(() => {
    router.navigate([], {
      relativeTo: route,
      queryParams: { [CASH_SESSION_RETURN_PARAM]: null, [CASH_SESSION_OPEN_PARAM]: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  });
  return id;
}

@Component({
  selector: 'app-pos-session-detail-modal',
  standalone: true,
  imports: [PanelDatePipe, NgTemplateOutlet, RouterLink, BadgeComponent, ButtonComponent, ModalComponent, IconComponent, CurrencyPipe, CashSessionReportComponent, CashSessionProductsComponent, CashSessionReversalsComponent, CashSessionSendsComponent, PosAISummaryModalComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onClose()"
      [size]="'lg'"
      [showCloseButton]="true"
      [dialog]="true"
    >
      <!-- Header -->
      <div slot="header" class="sd-header">
        <div class="sd-header-icon">
          <app-icon name="receipt" [size]="20"></app-icon>
        </div>
        <div>
          <h2 class="sd-title">
            {{ session()?.register?.name || 'Caja' }}
          </h2>
          <p class="sd-subtitle">
            Sesion #{{ session()?.id }}
            @if (session()?.status === 'closed') {
              <app-badge variant="success" size="sm">Cerrada</app-badge>
            } @else if (session()?.status === 'open') {
              <app-badge variant="info" size="sm">Abierta</app-badge>
            } @else if (session()?.status === 'suspended') {
              <app-badge variant="warning" size="sm">Suspendida</app-badge>
            }
          </p>
        </div>
      </div>

      <!-- Body -->
      <div class="sd-body">
        <!-- Session Info -->
        <div class="sd-meta session-header-details">
          <div>
            <span class="sd-meta-label">Cajero:</span>
            <span class="sd-meta-value">{{ session()?.opened_by_user?.first_name }} {{ session()?.opened_by_user?.last_name }}</span>
          </div>
          <div>
            <span class="sd-meta-label">Apertura:</span>
            <span class="sd-meta-value">{{ session()?.opened_at | panelDate: 'd/MM/y, h:mm a' : undefined : 'es-CO' }}</span>
          </div>
          <div>
            <span class="sd-meta-label">Cierre:</span>
            <span class="sd-meta-value">{{ session()?.closed_at ? (session()?.closed_at | panelDate: 'd/MM/y, h:mm a' : undefined : 'es-CO') : '—' }}</span>
          </div>
          @if (!blindView()) {
          <div>
            <span class="sd-meta-label">Diferencia:</span>
            @if (session()?.difference != null) {
              <span class="sd-diff" [class]="getDifferenceClass()">
                {{ getDifferencePrefix() }}{{ session()?.difference | currency:0 }}
              </span>
            } @else {
              <span class="sd-meta-empty">—</span>
            }
          </div>
          }
        </div>

        @if (settingsPending()) {
          <div class="sd-loading">
            <app-icon name="loader" [size]="20" class="sd-spin"></app-icon>
            Cargando detalle...
          </div>
        } @else if (blindView()) {
          <!-- QUI-1171: cierre de caja ciego, el POS no muestra montos ni historial -->
          <div class="sd-blind" data-testid="blind-close-detail-notice">
            <app-icon name="info" [size]="16"></app-icon>
            <span>Cierre de caja ciego activo: el detalle de la caja lo ve el administrador en Cajas registradoras.</span>
          </div>
        } @else {
        <!-- QUI-1288: pestañas Resumen / Productos vendidos -->
        @if (!blindOpenNotice()) {
          <div class="sd-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              class="sd-tab"
              [class.sd-tab-active]="activeTab() === 'summary'"
              [attr.aria-selected]="activeTab() === 'summary'"
              (click)="activeTab.set('summary')"
            >Resumen</button>
            <button
              type="button"
              role="tab"
              class="sd-tab"
              data-testid="session-products-tab"
              [class.sd-tab-active]="activeTab() === 'products'"
              [attr.aria-selected]="activeTab() === 'products'"
              (click)="activeTab.set('products')"
            >Productos vendidos</button>
          </div>
        }
        @if (activeTab() === 'products' && !blindOpenNotice()) {
          <app-cash-session-products [sessionId]="session()!.id"></app-cash-session-products>
        } @else {
        <!-- Summary Cards -->
        <div class="sd-cards">
          <div class="sd-card sd-card-open">
            <p class="sd-card-label">Apertura</p>
            <p class="sd-card-amount">
              {{ session()?.opening_amount | currency:0 }}
            </p>
          </div>
          @if (salesCardsVisible()) {
          <div class="sd-card sd-card-sales">
            <p class="sd-card-label">Ventas</p>
            <p class="sd-card-amount">
              {{ totalSales() | currency:0 }}
            </p>
          </div>
          <div class="sd-card sd-card-refunds">
            <p class="sd-card-label">Reembolsos</p>
            <p class="sd-card-amount">
              {{ totalRefunds() | currency:0 }}
            </p>
          </div>
          }
          <div class="sd-card sd-card-movs">
            <p class="sd-card-label">Movimientos</p>
            <p class="sd-card-amount">
              {{ movements().length }}
            </p>
          </div>
        </div>

        <!-- AI Summary -->
        <div class="ai-saved-summary">
          <div class="ai-saved-summary-header">
            <app-icon name="sparkles" [size]="16"></app-icon>
            <span class="sd-ai-title">Resumen IA</span>
            @if (session()?.status === 'closed') {
              <app-button
                class="sd-ai-open"
                variant="outline"
                size="sm"
                data-testid="open-ai-summary"
                (clicked)="showAiSummary.set(true)"
              >
                {{ renderedAiSummary() ? 'Abrir resumen' : 'Generar resumen' }}
              </app-button>
            }
          </div>
          @if (renderedAiSummary()) {
            <div class="ai-saved-summary-content" [innerHTML]="renderedAiSummary()"></div>
          } @else {
            <div class="ai-no-summary">
              <p class="sd-ai-empty">No se generó resumen IA para esta sesión</p>
            </div>
          }
        </div>

        <!-- Resumen consolidado (mismo componente y ticket que el cierre) -->
        @if (reportLoading()) {
          <div class="sd-loading">
            <app-icon name="loader" [size]="20" class="sd-spin"></app-icon>
            Cargando resumen...
          </div>
        } @else if (report(); as rep) {
          <app-cash-session-report [report]="rep"></app-cash-session-report>
          @if (rep.reversals; as reversals) {
            <app-cash-session-reversals
              [sessionId]="rep.session.id"
              [totals]="reversals"
              [returnUrl]="returnUrl()"
              [(open)]="openReversals"
              (explained)="refreshReport()"
              (leave)="onOpenOrder()"
            ></app-cash-session-reversals>
          }
        } @else if (blindOpenNotice()) {
          <div class="sd-empty" data-testid="blind-open-notice">
            <app-icon name="lock" [size]="24" class="sd-empty-icon"></app-icon>
            <p class="sd-empty-text">{{ blindOpenNoticeText }}</p>
          </div>
        } @else {
          <div class="sd-empty">
            <p class="sd-empty-text">No pudimos cargar el resumen de la sesión</p>
            <app-button variant="outline" size="sm" (clicked)="loadReport()">
              <app-icon name="refresh-cw" [size]="14" slot="icon"></app-icon>
              Reintentar
            </app-button>
          </div>
        }

        <!-- QUI-1379: a quién le llegó este cierre -->
        @if (sendsVisible()) {
          <app-cash-session-sends [sessionId]="session()!.id"></app-cash-session-sends>
        }

        <!-- Movements List -->
        @if (loading()) {
          <div class="sd-loading">
            <app-icon name="loader" [size]="20" class="sd-spin"></app-icon>
            Cargando movimientos...
          </div>
        } @else if (movements().length === 0) {
          <div class="sd-empty">
            <app-icon name="inbox" [size]="32" class="sd-empty-icon"></app-icon>
            <p class="sd-empty-text">No hay movimientos registrados</p>
          </div>
        } @else {
          <div class="sd-list">
            <div class="sd-list-scroll">
              @for (mov of movements(); track mov.id) {
                <!-- Rafael 17-dic: toda fila ligada a una orden (venta,
                     reembolso, anulación) abre su orden; el regreso vuelve a
                     esta sesión. Entradas/salidas sin orden no son enlace. -->
                @if (movementOrderId(mov); as orderId) {
                  <a
                    class="sd-row sd-row-link"
                    data-testid="session-movement-order-link"
                    [routerLink]="['/admin/orders', orderId]"
                    [queryParams]="{ return_to: returnUrl() }"
                    [attr.aria-label]="movementAriaLabel(mov)"
                    (click)="onOpenOrder()"
                  >
                    <ng-container
                      *ngTemplateOutlet="movRow; context: { $implicit: mov, link: true }"
                    ></ng-container>
                  </a>
                } @else {
                  <div class="sd-row">
                    <ng-container
                      *ngTemplateOutlet="movRow; context: { $implicit: mov, link: false }"
                    ></ng-container>
                  </div>
                }
              }
            </div>
          </div>
        }
        }
        }
      </div>

      <!-- Footer -->
      <div slot="footer" class="sd-footer">
        @if (!blindView() && !settingsPending()) {
          <app-button
            variant="outline"
            size="md"
            (clicked)="printReport()"
            [disabled]="!report() || printing()"
          >
            <app-icon name="printer" [size]="16" slot="icon"></app-icon>
            Imprimir
          </app-button>
        }
        <app-button variant="secondary" size="md" (clicked)="onClose()">
          Cerrar
        </app-button>
      </div>
    </app-modal>

    <app-pos-ai-summary-modal
      [isOpen]="showAiSummary()"
      [sessionId]="session()?.id ?? null"
      (isOpenChange)="showAiSummary.set($event)"
      (summaryReady)="onAiSummaryReady($event)"
    ></app-pos-ai-summary-modal>

    <ng-template #movRow let-mov let-link="link">
                  <!-- Type icon -->
                  <div
                    class="sd-mov-icon"
                    [class]="getMovementIconClass(mov.type)"
                  >
                    <app-icon
                      [name]="getMovementIcon(mov.type)"
                      [size]="16"
                    ></app-icon>
                  </div>

                  <!-- Info -->
                  <div class="sd-row-main">
                    <p class="sd-row-title">
                      {{ getMovementLabel(mov.type) }}
                      @if (mov.order?.order_number) {
                        <span class="sd-row-order">{{ mov.order?.order_number }}</span>
                      }
                    </p>
                    <p class="sd-row-sub">
                      {{ mov.created_at | panelDate: 'h:mm a' : undefined : 'es-CO' }}
                      @if (mov.payment_method && mov.type === 'sale') {
                        · {{ paymentMethodLabel(mov.payment_method) }}
                      }
                      @if (mov.reference) {
                        · {{ mov.reference }}
                      }
                    </p>
                    @if (mov.notes) {
                      <p class="sd-row-notes">{{ mov.notes }}</p>
                    }
                  </div>

                  <!-- Amount -->
                  <p
                    class="sd-row-amount"
                    [class.sd-plus]="isPositiveMovement(mov.type)"
                    [class.sd-minus]="!isPositiveMovement(mov.type)"
                  >
                    {{ isPositiveMovement(mov.type) ? '+' : '-' }}{{ mov.amount | currency:0 }}
                  </p>
                  @if (link) {
                    <app-icon name="chevron-right" [size]="16" class="sd-row-chevron"></app-icon>
                  }
    </ng-template>
  `,
  styles: [`
    /* Stitch paso 7 — detalle de sesión: estado con app-badge sólido,
       tarjetas de totales en tints token, movimientos con signo en 700.
       Textos informativos en neutral-600 (text-secondary falla AA). */
    .sd-header {
      display: flex;
      align-items: center;
      gap: 12px;
    }

    .sd-header-icon {
      width: 40px;
      height: 40px;
      border-radius: 999px;
      background: var(--color-info-50);
      color: var(--color-info-700);
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }

    .sd-title {
      font-size: 18px;
      font-weight: 600;
      color: var(--color-text-primary);
      margin: 0;
    }

    .sd-subtitle {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 14px;
      color: var(--color-neutral-600);
      margin: 0;
    }

    .sd-tabs {
      display: flex;
      gap: 4px;
      padding: 4px;
      border-radius: 10px;
      background: var(--color-surface-secondary);
    }

    .sd-tab {
      flex: 1;
      border: 0;
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 14px;
      font-weight: 500;
      background: transparent;
      color: var(--color-neutral-600);
      cursor: pointer;
    }

    .sd-tab-active {
      background: var(--color-surface);
      color: var(--color-text-primary);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
    }

    .sd-body {
      display: flex;
      flex-direction: column;
      gap: 16px;
    }

    .sd-meta {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      column-gap: 24px;
      row-gap: 8px;
      font-size: 14px;
      padding: 8px 12px;
      background: var(--color-surface-secondary);
      border-radius: 8px;
    }

    @media (min-width: 640px) {
      .sd-meta { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    }

    .sd-meta-label {
      color: var(--color-neutral-600);
    }

    .sd-meta-value {
      font-weight: 500;
      color: var(--color-text-primary);
      margin-left: 4px;
    }

    .sd-meta-empty {
      color: var(--color-neutral-600);
      margin-left: 4px;
    }

    .sd-diff {
      font-weight: 700;
      margin-left: 4px;
    }

    .sd-diff-zero { color: var(--color-success-700); }
    .sd-diff-plus { color: var(--color-info-700); }
    .sd-diff-minus { color: var(--color-error-700); }

    .sd-cards {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
    }

    @media (min-width: 640px) {
      .sd-cards { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    }

    .sd-card {
      border: 1px solid;
      border-radius: 12px;
      padding: 12px;
      text-align: center;
    }

    .sd-card-label {
      font-size: 10px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      margin: 0 0 4px;
    }

    .sd-card-amount {
      font-size: 18px;
      font-weight: 700;
      margin: 0;
    }

    .sd-card-open {
      background: var(--color-surface-secondary);
      border-color: var(--color-border);
    }

    .sd-card-open .sd-card-label { color: var(--color-neutral-600); }
    .sd-card-open .sd-card-amount { color: var(--color-text-primary); }

    .sd-card-sales {
      background: var(--color-success-50);
      border-color: var(--color-success-200);
    }

    .sd-card-sales .sd-card-label { color: var(--color-success-700); }
    .sd-card-sales .sd-card-amount { color: var(--color-success-800); }

    .sd-card-refunds {
      background: var(--color-error-50);
      border-color: var(--color-error-200);
    }

    .sd-card-refunds .sd-card-label { color: var(--color-error-700); }
    .sd-card-refunds .sd-card-amount { color: var(--color-error-800); }

    .sd-card-movs {
      background: var(--color-info-50);
      border-color: var(--color-info-200);
    }

    .sd-card-movs .sd-card-label { color: var(--color-info-700); }
    .sd-card-movs .sd-card-amount { color: var(--color-info-800); }

    .sd-ai-title {
      font-size: 14px;
      font-weight: 500;
    }

    .sd-ai-open { margin-left: auto; }

    .sd-ai-empty {
      font-size: 14px;
      color: var(--color-neutral-600);
      margin: 0;
    }

    .sd-blind {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding: 10px 12px;
      border: 1px solid var(--color-border);
      border-radius: 12px;
      background: var(--color-surface-secondary);
      color: var(--color-text-secondary);
      font-size: 13px;
      line-height: 1.4;
    }

    .sd-loading {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 32px 0;
      color: var(--color-neutral-600);
      font-size: 14px;
    }

    .sd-spin {
      animation: sd-spin 0.8s linear infinite;
    }

    @keyframes sd-spin {
      to { transform: rotate(360deg); }
    }

    @media (prefers-reduced-motion: reduce) {
      .sd-spin { animation: none; }
    }

    .sd-empty {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 32px 0;
      color: var(--color-neutral-600);
    }

    .sd-empty-icon {
      margin-bottom: 8px;
      color: var(--color-neutral-400);
    }

    .sd-empty-text {
      font-size: 14px;
      margin: 0;
    }

    .sd-list {
      border: 1px solid var(--color-border);
      border-radius: 12px;
      overflow: hidden;
    }

    .sd-list-scroll {
      max-height: 360px;
      overflow-y: auto;
    }

    .sd-row {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 12px 16px;
      transition: background-color 0.2s ease;
    }

    .sd-row + .sd-row {
      border-top: 1px solid var(--color-border);
    }

    .sd-row:hover {
      background: var(--color-surface-secondary);
    }

    .sd-mov-icon {
      width: 32px;
      height: 32px;
      border-radius: 999px;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }

    .sd-mov-balance {
      background: var(--color-info-50);
      color: var(--color-info-700);
    }

    .sd-mov-sale {
      background: var(--color-success-50);
      color: var(--color-success-700);
    }

    .sd-mov-refund {
      background: var(--color-error-50);
      color: var(--color-error-700);
    }

    .sd-mov-in {
      background: var(--color-info-50);
      color: var(--color-info-700);
    }

    .sd-mov-out {
      background: var(--color-warning-50);
      color: var(--color-warning-800);
    }

    .sd-mov-unknown {
      background: var(--color-neutral-100);
      color: var(--color-neutral-600);
    }

    .sd-row-main {
      flex: 1;
      min-width: 0;
    }

    /* Rafael 17-dic: el número de orden se ve completo en celular (se parte
       en su propia línea si no cabe), nunca cortado con «…». */
    .sd-row-title {
      font-size: 14px;
      font-weight: 500;
      color: var(--color-text-primary);
      margin: 0;
      display: flex;
      flex-wrap: wrap;
      column-gap: 6px;
    }

    .sd-row-order {
      color: var(--color-neutral-600);
      font-weight: 400;
      overflow-wrap: anywhere;
    }

    /* Fila ligada a una orden: toda la fila es el área táctil. */
    .sd-row-link {
      color: inherit;
      text-decoration: none;
      cursor: pointer;
    }

    .sd-row-link .sd-row-order {
      color: var(--vx-primary-text, var(--color-primary));
      text-decoration: underline;
      text-underline-offset: 2px;
    }

    .sd-row-link:focus-visible {
      outline: 2px solid var(--color-primary);
      outline-offset: -2px;
    }

    .sd-row-chevron {
      flex-shrink: 0;
      color: var(--color-neutral-600);
    }

    .sd-row-sub {
      font-size: 12px;
      color: var(--color-neutral-600);
      margin: 0;
    }

    .sd-row-notes {
      font-size: 12px;
      color: var(--color-neutral-600);
      margin: 2px 0 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    .sd-row-amount {
      font-size: 14px;
      font-weight: 700;
      flex-shrink: 0;
      margin: 0;
    }

    .sd-plus { color: var(--color-success-700); }
    .sd-minus { color: var(--color-error-700); }

    .sd-footer {
      display: flex;
      justify-content: flex-end;
    }

    .ai-saved-summary {
      background: linear-gradient(135deg, rgba(var(--color-primary-rgb), 0.04) 0%, rgba(var(--color-primary-rgb), 0.01) 100%);
      border: 1px solid rgba(var(--color-primary-rgb), 0.08);
      border-radius: 12px;
      overflow: hidden;
    }
    .ai-saved-summary-header {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 10px 16px;
      background: rgba(var(--color-primary-rgb), 0.06);
      color: color-mix(in srgb, rgb(var(--color-primary-rgb)) var(--dark-ink-share, 100%), var(--color-text-primary));
      font-size: 13px;
    }
    .ai-saved-summary-content {
      padding: 12px 16px;
      font-size: 13px;
      line-height: 1.6;
      color: var(--color-text-primary);
    }
    .ai-saved-summary-content ::ng-deep p { margin: 4px 0; }
    .ai-saved-summary-content ::ng-deep ul { margin: 4px 0; padding-left: 20px; }
    .ai-saved-summary-content ::ng-deep li { margin: 2px 0; }
    .ai-saved-summary-content ::ng-deep strong { font-weight: 600; }
    .ai-no-summary {
      padding: 16px;
      text-align: center;
    }
    .session-header-details {
      padding: 8px 12px;
      background: var(--color-bg-secondary, #f9fafb);
      border-radius: 8px;
    }
  `],
})
export class PosSessionDetailModalComponent {
  private destroyRef = inject(DestroyRef);
  readonly isOpen = input<boolean>(false);
  readonly session = input<CashRegisterSession | null>(null);
  readonly isOpenChange = output<boolean>();

  readonly movements = signal<CashRegisterMovement[]>([]);
  readonly loading = signal(false);
  readonly renderedAiSummary = signal('');
  /** QUI-1396 — ventana del resumen con IA; solo de una caja cerrada. */
  readonly showAiSummary = signal(false);
  /** El resumen que quedó guardado, para que la lista de atrás no muestre el viejo. */
  readonly aiSummaryChange = output<{ sessionId: number; summary: string }>();

  readonly report = signal<CashSessionCloseReport | null>(null);
  /** QUI-1288 — pestaña visible del detalle. */
  readonly activeTab = signal<'summary' | 'products'>('summary');
  readonly reportLoading = signal(false);
  /** QUI-1378 — listados desplegados; viajan en `returnUrl()`. */
  readonly openReversals = signal<SessionReversalKind[]>([]);
  private reversalsOf: number | null = null;
  readonly printing = signal(false);
  /**
   * QUI-1171 — Cajas registradoras pidió el reporte de una caja abierta con
   * «Cierre de caja ciego» activo (403): se avisa en vez de un reporte vacío.
   * El backend además solo entrega los movimientos manuales de esa caja.
   */
  readonly blindOpenNotice = signal(false);
  readonly blindOpenNoticeText = BLIND_CLOSE_OPEN_NOTICE;
  /**
   * QUI-1171 — Ventas y Reembolsos de una caja no cerrada esperan al reporte:
   * así no parpadean en $0 antes de que llegue el 403 del cierre ciego.
   */
  readonly salesCardsVisible = computed(
    () =>
      !this.blindOpenNotice() &&
      !(this.reportLoading() && this.session()?.status !== 'closed'),
  );

  readonly totalSales = signal(0);
  readonly totalRefunds = signal(0);

  private sessionReturn = inject(CashSessionReturn);
  private cashRegisterService = inject(PosCashRegisterService);
  private reportPrint = inject(CashSessionReportPrintService);
  private toastService = inject(ToastService);
  private settingsFacade = inject(StoreSettingsFacade);
  private storeSettingsService = inject(StoreSettingsService);
  private auth = inject(AuthFacade);

  /** QUI-1379 — solo de una caja cerrada y con el permiso de reportes de caja. */
  readonly sendsVisible = computed(
    () =>
      this.session()?.status === 'closed' &&
      (this.auth.isOwner() || this.auth.hasPermission('store:cash_registers:reports')),
  );

  /**
   * QUI-1171 — el POS pasa `true`: con «Cierre de caja ciego» activo el cajero
   * no ve montos, reportes ni historial. Cajas registradoras no lo pasa y
   * sigue mostrando el detalle completo (lo gobiernan los permisos del módulo).
   */
  readonly applyBlindClose = input<boolean>(false);

  readonly blindView = computed(
    () =>
      this.applyBlindClose() &&
      this.settingsFacade.pos()?.cash_register?.blind_close === true,
  );

  /** True mientras el POS relee los ajustes al abrir: no se pinta ni carga nada. */
  readonly settingsPending = signal(false);

  constructor() {
    effect(() => {
      if (this.isOpen() && this.session()) {
        untracked(() => {
          this.movements.set([]);
          this.report.set(null);
          const id = this.session()!.id;
          const reopened = this.sessionReturn.take(id);
          // La misma sesión refrescada conserva lo que la persona desplegó.
          if (reopened.length || this.reversalsOf !== id) this.openReversals.set(reopened);
          this.reversalsOf = id;
          this.activeTab.set('summary');
          this.showAiSummary.set(false);
          this.blindOpenNotice.set(false);
          this.totalSales.set(0);
          this.totalRefunds.set(0);
          this.renderedAiSummary.set(markdownToHtml(this.session()?.ai_summary || ''));
          if (!this.applyBlindClose()) return;
          // El snapshot de ajustes es del login: releerlo para respetar un
          // cambio reciente del dueño antes de pedir cifras (best-effort).
          this.settingsPending.set(true);
          this.storeSettingsService
            .getSettings({ forceRefresh: true })
            .pipe(
              finalize(() => this.settingsPending.set(false)),
              takeUntilDestroyed(this.destroyRef),
            )
            .subscribe({ error: () => undefined });
        });
      }
    });

    // Carga movimientos y reporte solo cuando el cierre ciego no aplica.
    effect(() => {
      if (
        this.isOpen() &&
        this.session() &&
        !this.settingsPending() &&
        !this.blindView()
      ) {
        untracked(() => {
          this.loadMovements();
          this.loadReport();
        });
      }
    });
  }

  onAiSummaryReady(summary: string): void {
    this.renderedAiSummary.set(markdownToHtml(summary));
    const sessionId = this.session()?.id;
    if (sessionId) this.aiSummaryChange.emit({ sessionId, summary });
  }

  loadReport(): void {
    const session = this.session();
    if (!session || this.blindView()) return;
    const id = session.id;
    this.report.set(null);
    this.blindOpenNotice.set(false);
    this.reportLoading.set(true);
    this.cashRegisterService
      .getCloseReport(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (report) => {
          if (this.session()?.id !== id) return;
          this.report.set(report);
          this.reportLoading.set(false);
        },
        error: (err: unknown) => {
          if (this.session()?.id !== id) return;
          this.report.set(null);
          this.blindOpenNotice.set(
            extractApiError(err).code === BLIND_CLOSE_CODE,
          );
          this.reportLoading.set(false);
        },
      });
  }

  /** QUI-1378 — cifras al día tras aclarar un producto, sin cerrar el listado. */
  refreshReport(): void {
    const id = this.session()?.id;
    if (!id || this.blindView()) return;
    this.cashRegisterService
      .getCloseReport(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (report) => {
          if (this.session()?.id === id) this.report.set(report);
        },
        error: () => undefined,
      });
  }

  async printReport(): Promise<void> {
    const report = this.report();
    if (!report || this.printing() || this.blindView()) return;
    this.printing.set(true);
    try {
      await this.reportPrint.print(report);
    } catch (error) {
      this.toastService.error(printFailureMessage(error, 'No se pudo imprimir el resumen de la sesión'));
    } finally {
      this.printing.set(false);
    }
  }

  private loadMovements(): void {
    if (!this.session() || this.blindView()) return;
    this.loading.set(true);

    this.cashRegisterService.getMovements(this.session()!.id).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (movements) => {
        this.movements.set(movements);
        this.calculateTotals();
        this.loading.set(false);
      },
      error: () => {
        this.movements.set([]);
        this.loading.set(false);
      },
    });
  }

  private calculateTotals(): void {
    const movs = this.movements();
    this.totalSales.set(movs
      .filter((m) => m.type === 'sale')
      .reduce((sum, m) => sum + Number(m.amount), 0));

    this.totalRefunds.set(movs
      .filter((m) => m.type === 'refund')
      .reduce((sum, m) => sum + Number(m.amount), 0));
  }

  getMovementIcon(type: string): string {
    const icons: Record<string, string> = {
      opening_balance: 'unlock',
      closing_balance: 'lock',
      sale: 'shopping-cart',
      refund: 'rotate-ccw',
      cash_in: 'trending-up',
      cash_out: 'trending-down',
    };
    return icons[type] || 'circle';
  }

  getMovementIconClass(type: string): string {
    // Stitch paso 7 — incluye la base sd-mov-icon porque [class] reemplaza
    // el atributo class estático; tonos token con AA sobre tint.
    const classes: Record<string, string> = {
      opening_balance: 'sd-mov-icon sd-mov-balance',
      closing_balance: 'sd-mov-icon sd-mov-balance',
      sale: 'sd-mov-icon sd-mov-sale',
      refund: 'sd-mov-icon sd-mov-refund',
      cash_in: 'sd-mov-icon sd-mov-in',
      cash_out: 'sd-mov-icon sd-mov-out',
    };
    return classes[type] || 'sd-mov-icon sd-mov-unknown';
  }

  /**
   * Orden a la que lleva la fila (venta, reembolso o anulación con orden), o
   * null: entradas y salidas de efectivo sin orden no son enlace.
   */
  movementOrderId(mov: CashRegisterMovement): number | null {
    const id = mov.order?.id ?? mov.order_id ?? null;
    return id != null && Number(id) > 0 ? Number(id) : null;
  }

  /** Método de pago en español, el mismo nombre del resumen del cierre. */
  paymentMethodLabel(method: string | undefined): string {
    return method ? cashMethodLabel(method) : '';
  }

  movementAriaLabel(mov: CashRegisterMovement): string {
    const order = mov.order?.order_number ?? `#${this.movementOrderId(mov)}`;
    return `${this.getMovementLabel(mov.type)} ${order}: ver la orden`;
  }

  /**
   * URL actual con `cash_session=<id>`: el «Volver» de la orden la usa para
   * reabrir este detalle de sesión.
   */
  returnUrl(): string {
    return this.sessionReturn.url(this.session()?.id, this.openReversals());
  }

  /** La navegación la hace el enlace; el modal se cierra para no quedar encima. */
  onOpenOrder(): void {
    this.isOpenChange.emit(false);
  }

  getMovementLabel(type: string): string {
    const labels: Record<string, string> = {
      opening_balance: 'Apertura de caja',
      closing_balance: 'Cierre de caja',
      sale: 'Venta',
      refund: 'Reembolso',
      cash_in: 'Entrada de efectivo',
      cash_out: 'Salida de efectivo',
    };
    return labels[type] || type;
  }

  isPositiveMovement(type: string): boolean {
    return ['opening_balance', 'closing_balance', 'sale', 'cash_in'].includes(type);
  }

  getDifferenceClass(): string {
    // Stitch paso 7 — incluye la base sd-diff porque [class] reemplaza el
    // atributo class estático; tonos 700 con AA.
    const diff = Number(this.session()?.difference || 0);
    if (diff === 0) return 'sd-diff sd-diff-zero';
    if (diff > 0) return 'sd-diff sd-diff-plus';
    return 'sd-diff sd-diff-minus';
  }

  getDifferencePrefix(): string {
    const diff = Number(this.session()?.difference || 0);
    if (diff > 0) return '+';
    if (diff < 0) return '';
    return '';
  }

  onClose(): void {
    this.isOpenChange.emit(false);
  }
}
