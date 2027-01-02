import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { map, switchMap } from 'rxjs/operators';
import {
  AlertBannerComponent,
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  DialogService,
  IconComponent,
  InputComponent,
  ItemListCardConfig,
  ModalComponent,
  PaginationComponent,
  ResponsiveDataViewComponent,
  SaveRequirementsModalComponent,
  SelectorComponent,
  SelectorOption,
  TableAction,
  TableColumn,
  TooltipComponent,
} from '../../../shared/components/index';
import type { BadgeVariant } from '../../../shared/components/index';
import { CurrencyFormatService } from '../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { ApiMissingListComponent } from '../../../shared/components/api-missing-list/api-missing-list.component';
import { toApiErrorView } from '../../../core/utils/api-error-view';
import { parseApiError } from '../../../core/utils/parse-api-error';
import { OrganizationStoresService } from '../organization/stores/services/organization-stores.service';
import type {
  ApiMissingItem,
  ApiSuggestedAction,
} from '../../../core/utils/parse-api-error';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { fiscalChecklistRoute } from './utils/fiscal-checklist-route.util';
import { FiscalRequirementsService } from '../../../shared/services/fiscal-requirements.service';
import { formatDateOnlyUTC, storeToday } from '../../../shared/utils/date.util';
import {
  FiscalApiScope,
  FiscalCloseCheck,
  FiscalCloseSession,
  FiscalEvidence,
  FiscalObligation,
  FiscalOperationEvent,
  FiscalOverview,
  GenerateObligationsResult,
  POS_UNCOVERED_SALE_EVENT_TYPE,
  DeclarationWarningView,
  TaxDeclarationDraft,
  TaxDeclarationLine,
} from './interfaces/fiscal-operations.interface';
import { FiscalOperationsService } from './services/fiscal-operations.service';
import { FiscalOperationsHeaderActionsService } from './services/fiscal-operations-header-actions.service';
import { FiscalDashboardComponent } from './components/fiscal-dashboard.component';
import { FiscalRulesTabComponent } from './components/fiscal-rules-tab.component';
import {
  REOPEN_REASON_MIN_LENGTH,
  ReopenPeriodModalComponent,
  YEAR_LOCKED_TEXT,
  canReopenFiscalPeriods,
} from '../../../shared/components/reopen-period-modal/reopen-period-modal.component';
import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { finanzasSectionForUrl } from '../../../core/guards/panel-ui.guard';

type FiscalTab =
  | 'dashboard'
  | 'obligations'
  | 'declarations'
  | 'close'
  // `audit` unifies the former `evidence` + `history` tabs behind an
  // internal toggle. The legacy ids remain valid as internal aliases so
  // old route data keeps rendering the right section.
  | 'audit'
  | 'evidence'
  | 'history'
  | 'rules';

type AuditView = 'evidence' | 'history' | 'uncovered-sales';

/** Pending operation that asks for a filing number or a support file first. */
interface PendingEvidenceAction {
  kind: 'evidence' | 'submit' | 'void';
  target: 'obligation' | 'declaration' | 'close';
  id: number;
}

/** Legacy internal prefix of `blocking_reason`; never shown to the user. */
const CALENDAR_UNVERIFIED_PREFIX = '[CALENDAR_UNVERIFIED]';

@Component({
  selector: 'app-fiscal-operations',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ApiMissingListComponent,
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    FiscalDashboardComponent,
    FiscalRulesTabComponent,
    FormsModule,
    IconComponent,
    InputComponent,
    ModalComponent,
    PaginationComponent,
    ReopenPeriodModalComponent,
    ResponsiveDataViewComponent,
    RouterLink,
    SaveRequirementsModalComponent,
    SelectorComponent,
    TooltipComponent,
  ],
  styles: [`
    @media (max-width: 767px) {
      :host ::ng-deep .uncovered-sales-list .card-details-grid {
        grid-template-columns: minmax(0, 1fr);
      }

      :host ::ng-deep .uncovered-sales-list .detail-item,
      :host ::ng-deep .uncovered-sales-list .detail-value-wrap {
        min-width: 0;
      }

      :host ::ng-deep .uncovered-sales-list .detail-value {
        overflow-wrap: anywhere;
        white-space: normal;
      }
    }
  `],
  template: `
    <section class="w-full space-y-4 pb-6">
      @if (errorMessage(); as msg) {
        <app-alert-banner variant="danger" heading="Operación fiscal">
          {{ msg }}
          <app-api-missing-list [items]="errorMissing()" />
          @if (errorAction(); as action) {
            <div bannerActions class="mt-2">
              <a
                class="text-sm font-semibold underline underline-offset-2"
                [routerLink]="action.route"
                >{{ action.label }}</a
              >
            </div>
          }
        </app-alert-banner>
      }

      @if (showStoreSelector()) {
        <!-- Organización que declara por tienda (fiscal_scope STORE): la
             operación se hace tienda por tienda (FISCAL_STORE_REQUIRED_001). -->
        <div #storeSelectorHost class="max-w-sm" data-testid="store-selector">
          <app-selector
            label="Tienda"
            size="sm"
            placeholder="Elige una tienda"
            [options]="storeOptions()"
            [ngModel]="selectedStoreId()"
            (valueChange)="onStoreChange($event)"
          />
        </div>
      }

      @if (activeTab() === 'dashboard') {
        <!-- Centro Fiscal: configuración que falta + próximas obligaciones
             primero. El hijo carga su propio checklist/overview. -->
        <app-fiscal-dashboard
          [scope]="fiscalScope"
          [reloadToken]="dashboardReload()"
        />
      }

      @if (activeTab() === 'obligations') {
        <app-card [responsive]="true" [padding]="false">
          <div
            class="flex flex-col gap-2 px-4 py-3 md:flex-row md:items-center md:justify-between md:px-6 md:py-4 md:border-b md:border-border"
          >
            <div class="flex items-center gap-2">
              <h2 class="text-sm font-semibold text-text-primary md:text-base">
                Obligaciones fiscales ({{ obligations().length }})
              </h2>
              <app-tooltip
                content="Compromisos con la DIAN (declarar, reportar o pagar) con fecha límite."
                position="bottom"
                size="sm"
              >
                <app-icon
                  name="info"
                  [size]="15"
                  class="text-text-secondary"
                />
              </app-tooltip>
              <app-tooltip
                content="Estados: Pendiente → En progreso → Lista → Aprobada → Presentada → Pagada."
                position="bottom"
                size="sm"
              >
                <app-icon
                  name="help-circle"
                  [size]="15"
                  class="text-text-secondary"
                />
              </app-tooltip>
            </div>
            <app-button
              variant="primary"
              size="sm"
              [disabled]="working()"
              (clicked)="generateCurrentMonthObligations()"
            >
              Generar obligaciones
            </app-button>
          </div>
          <div class="px-2 pb-2 pt-3 md:p-4">
            @if (generation(); as gen) {
              <div
                class="mb-3 rounded-xl border p-3 md:p-4"
                [class]="
                  !gen.can_proceed
                    ? 'border-error/40 bg-error/5'
                    : 'border-border bg-[var(--color-surface)]'
                "
                data-testid="generation-result"
                role="status"
              >
                <div class="flex items-start justify-between gap-2">
                  <p class="text-sm font-semibold text-text-primary">
                    {{ generationHeading(gen) }}
                  </p>
                  <app-button
                    variant="ghost"
                    size="sm"
                    (clicked)="generation.set(null)"
                  >
                    Cerrar
                  </app-button>
                </div>
                <ul class="mt-2 space-y-2">
                  @for (item of gen.items; track item.key) {
                    <li class="text-sm" data-testid="preflight-item">
                      <div class="flex flex-wrap items-center gap-2">
                        <app-badge
                          [variant]="preflightVariant(item.status)"
                          size="sm"
                        >
                          {{ preflightLabel(item.status) }}
                        </app-badge>
                        <span class="font-medium text-text-primary">{{
                          item.label
                        }}</span>
                      </div>
                      <p class="mt-1 text-xs text-text-secondary">
                        {{ item.detail }}
                      </p>
                      @if (item.action; as action) {
                        <a
                          class="mt-1 inline-block text-xs font-semibold text-primary underline underline-offset-2"
                          [routerLink]="action.route"
                          >{{ action.label }}</a
                        >
                      }
                    </li>
                  }
                </ul>
              </div>
            }
            @if (focusedObligation(); as focused) {
              <!-- Deep link desde el recordatorio del calendario tributario. -->
              <div
                class="mb-3 rounded-xl border border-primary/30 bg-primary/5 p-3 md:p-4"
                data-testid="focused-obligation"
              >
                <p class="text-xs font-semibold text-primary">
                  Vencimiento del calendario tributario
                </p>
                <p class="mt-1 text-sm font-medium text-text-primary">
                  {{ typeLabel(focused.type) }} · {{ periodLabel(focused) }}
                </p>
                <p class="mt-0.5 text-xs text-text-secondary">
                  @if (focused.due_date) {
                    Vence el {{ dueDateLabel(focused) }} ·
                  } @else {
                    {{ dueDateLabel(focused) }} ·
                  }
                  {{ statusLabel(focused.status) }}
                </p>
                @if (obligationDetail(focused); as detail) {
                  <p class="mt-0.5 text-xs text-text-secondary">{{ detail }}</p>
                }
                @if (isExogenousObligation(focused)) {
                  <!-- C2 (Parte C): la exógena se prepara solo en Contabilidad. -->
                  <p class="mt-1 text-xs text-text-secondary">
                    El reporte anual a la DIAN se prepara en Contabilidad ›
                    Retenciones y declaraciones.
                  </p>
                } @else {
                  <p class="mt-1 text-xs text-text-secondary">
                    Prepara la declaración de este periodo con las cifras de tus
                    ventas y compras: el borrador queda listo para revisar.
                  </p>
                }
                <div class="mt-2 flex flex-wrap gap-2">
                  @if (isExogenousObligation(focused)) {
                    @if (fiscalScope !== 'platform') {
                      @if (canOpenExogenous()) {
                        <a
                          class="inline-flex items-center rounded-xl bg-primary px-3 py-1.5 text-xs font-semibold text-on-primary"
                          data-testid="exogenous-link"
                          [routerLink]="exogenousRoute"
                          [queryParams]="exogenousQueryParams(focused)"
                          >Ir a Retenciones y declaraciones</a
                        >
                      } @else {
                        <p
                          class="text-xs text-text-secondary"
                          data-testid="exogenous-owner"
                        >
                          {{ fixOwnerText(exogenousRoute) }}
                        </p>
                      }
                    }
                  } @else if (canPrepareDeclaration(focused)) {
                    <app-button
                      variant="primary"
                      size="sm"
                      [disabled]="working()"
                      (clicked)="prepareDeclaration(focused)"
                    >
                      Preparar declaración del periodo
                    </app-button>
                  }
                  <app-button
                    variant="outline"
                    size="sm"
                    [disabled]="working()"
                    (clicked)="clearFocusedObligation()"
                  >
                    Ver todas
                  </app-button>
                </div>
              </div>
            }
            <app-responsive-data-view
              [data]="obligations()"
              [columns]="obligationColumns"
              [cardConfig]="obligationCardConfig"
              [actions]="obligationActions"
              [loading]="loading()"
              emptyTitle="Sin obligaciones"
              emptyMessage="Sin obligaciones"
              emptyDescription="Genera obligaciones para el periodo actual."
              emptyIcon="calendar-days"
              [showEmptyAction]="false"
            />
          </div>
        </app-card>
      }

      @if (activeTab() === 'declarations') {
        <div class="space-y-4">
          <app-card [responsive]="true" [padding]="false">
            <div
              class="flex flex-col gap-2 px-4 py-3 md:flex-row md:items-center md:justify-between md:px-6 md:py-4 md:border-b md:border-border"
            >
              <div class="flex items-center gap-2">
                <h2
                  class="text-sm font-semibold text-text-primary md:text-base"
                >
                  Borradores de declaraciones ({{ declarations().length }})
                </h2>
                <app-tooltip
                  content="Cálculo previo y editable del período; no se envía a la DIAN."
                  position="bottom"
                  size="sm"
                >
                  <app-icon
                    name="info"
                    [size]="15"
                    class="text-text-secondary"
                  />
                </app-tooltip>
              </div>
              <div class="flex flex-wrap gap-2">
                <app-button
                  variant="outline"
                  size="sm"
                  [disabled]="working()"
                  (clicked)="createDraft('vat')"
                >
                  IVA cobrado en ventas
                </app-button>
                <app-button
                  variant="outline"
                  size="sm"
                  [disabled]="working()"
                  (clicked)="createDraft('withholding')"
                >
                  Retención en la fuente
                </app-button>
                <app-button
                  variant="outline"
                  size="sm"
                  [disabled]="working()"
                  (clicked)="createDraft('reteiva')"
                >
                  Retención de IVA
                </app-button>
                <app-button
                  variant="outline"
                  size="sm"
                  [disabled]="working()"
                  (clicked)="createDraft('reteica')"
                >
                  Retención de ICA
                </app-button>
                <app-button
                  variant="outline"
                  size="sm"
                  [disabled]="working()"
                  (clicked)="createDraft('ica')"
                >
                  Industria y comercio (ICA)
                </app-button>
                <app-button
                  variant="outline"
                  size="sm"
                  [disabled]="working()"
                  (clicked)="createDraft('inc')"
                >
                  Impuesto al consumo (INC)
                </app-button>
              </div>
            </div>
            <div class="px-2 pb-2 pt-3 md:p-4">
              <app-responsive-data-view
                [data]="declarations()"
                [columns]="declarationColumns"
                [cardConfig]="declarationCardConfig"
                [actions]="declarationActions"
                [loading]="loading()"
                emptyTitle="Sin borradores"
                emptyMessage="Sin borradores"
                emptyDescription="No hay borradores creados."
                emptyIcon="file-spreadsheet"
                [showEmptyAction]="false"
              />
            </div>
          </app-card>

          @if (selectedDeclaration()) {
            <app-card [responsive]="true" [padding]="false">
              <div
                class="px-4 py-3 md:px-6 md:py-4 md:border-b md:border-border"
              >
                <div class="flex items-center gap-2">
                  <h3
                    class="text-sm font-semibold text-text-primary md:text-base"
                  >
                    Líneas:
                    {{
                      declarationLabel(selectedDeclaration()!.declaration_type)
                    }}
                  </h3>
                  <app-tooltip
                    content="Cada línea explica de dónde sale cada valor del borrador."
                    position="bottom"
                    size="sm"
                  >
                    <app-icon
                      name="info"
                      [size]="15"
                      class="text-text-secondary"
                    />
                  </app-tooltip>
                </div>
              </div>
              @if (declarationWarnings(selectedDeclaration()); as warnings) {
                @if (warnings.length) {
                  <div class="space-y-2 px-4 pt-3 md:px-6">
                    @for (warning of warnings; track $index) {
                      <app-alert-banner variant="warning" [heading]="warning.message">
                        <ul class="declaration-warning-items list-disc pl-5 text-sm">
                          @for (item of warning.items; track $index) {
                            <li>{{ item }}</li>
                          }
                        </ul>
                      </app-alert-banner>
                    }
                  </div>
                }
              }
              <div class="px-2 pb-2 pt-3 md:p-4">
                <app-responsive-data-view
                  [data]="declarationLines()"
                  [columns]="declarationLineColumns"
                  [cardConfig]="declarationLineCardConfig"
                  [loading]="working()"
                  emptyTitle="Sin líneas"
                  emptyMessage="Sin líneas"
                  emptyDescription="El borrador no tiene líneas explicativas."
                  emptyIcon="list-checks"
                  [showEmptyAction]="false"
                />
              </div>
            </app-card>
          }
        </div>
      }

      @if (activeTab() === 'close') {
        <div class="space-y-4">
          <app-card [responsive]="true" [padding]="false">
            <div
              class="flex flex-col gap-2 px-4 py-3 md:flex-row md:items-center md:justify-between md:px-6 md:py-4"
            >
              <div class="flex items-center gap-2">
                <h2
                  class="text-sm font-semibold text-text-primary md:text-base"
                >
                  Cierre fiscal ({{ closeSessions().length }})
                </h2>
                <app-tooltip
                  content="El cierre congela el período; reabrirlo queda auditado."
                  position="bottom"
                  size="sm"
                >
                  <app-icon
                    name="info"
                    [size]="15"
                    class="text-text-secondary"
                  />
                </app-tooltip>
              </div>
              <div
                class="flex flex-col gap-2 sm:flex-row sm:items-end sm:gap-3"
              >
                <app-selector
                  label="Periodicidad"
                  size="sm"
                  class="min-w-[12rem]"
                  [options]="closeTypeOptions"
                  [ngModel]="closeType()"
                  (valueChange)="onCloseTypeChange($event)"
                  [disabled]="working()"
                />
                @if (closeType() === 'annual') {
                  <app-selector
                    label="Año"
                    size="sm"
                    class="min-w-[8rem]"
                    data-testid="close-year"
                    [options]="closeYearOptions"
                    [ngModel]="closeYear()"
                    (valueChange)="onCloseYearChange($event)"
                    [disabled]="working()"
                  />
                }
                <app-button
                  variant="primary"
                  size="sm"
                  [disabled]="working()"
                  (clicked)="createCloseSession()"
                >
                  {{ createCloseLabel() }}
                </app-button>
              </div>
            </div>
          </app-card>

          @for (session of closeSessions(); track session.id) {
            <app-card [responsive]="true">
              <div
                class="flex flex-col gap-3 md:flex-row md:items-start md:justify-between"
              >
                <div>
                  <div class="flex flex-wrap items-center gap-2">
                    <h3 class="font-medium text-text-primary">
                      {{ periodLabel(session) }}
                    </h3>
                    <app-badge
                      [variant]="statusVariant(session.status)"
                      size="sm"
                    >
                      {{ statusLabel(session.status) }}
                    </app-badge>
                    @if (isYearLocked(session)) {
                      <app-badge
                        variant="neutral"
                        size="sm"
                        data-testid="year-locked-badge"
                      >
                        Año cerrado
                      </app-badge>
                    }
                  </div>
                  <p class="mt-1 text-sm text-text-secondary">
                    {{ entityLabel(session) }}
                  </p>
                </div>
                <div class="flex flex-wrap gap-2">
                  <app-tooltip
                    content="Validaciones automáticas que deben pasar antes de poder cerrar."
                    position="bottom"
                    size="sm"
                  >
                    <app-button
                      variant="outline"
                      size="sm"
                      [disabled]="working()"
                      (clicked)="runCloseChecks(session)"
                    >
                      Ejecutar checks
                    </app-button>
                  </app-tooltip>
                  <app-button
                    variant="outline"
                    size="sm"
                    [disabled]="working()"
                    (clicked)="attachCloseEvidence(session)"
                  >
                    Evidencia
                  </app-button>
                  <app-button
                    variant="success"
                    size="sm"
                    [disabled]="working() || session.status !== 'ready'"
                    (clicked)="approveClose(session)"
                  >
                    Aprobar
                  </app-button>
                  <app-button
                    variant="primary"
                    size="sm"
                    [disabled]="
                      working() ||
                      (session.status !== 'approved' &&
                        session.status !== 'ready') ||
                      !canCloseSession(session)
                    "
                    (clicked)="closeFiscalSession(session)"
                    data-testid="close-session"
                  >
                    Cerrar
                  </app-button>
                  @if (session.close_type === 'annual' && session.status !== 'closed') {
                    <p
                      class="w-full text-xs font-medium text-text-secondary"
                      data-testid="annual-close-warning"
                    >
                      El cierre del año es irreversible. Hazlo después de que la asamblea apruebe los estados financieros.
                    </p>
                    @if (!canCloseSession(session)) {
                      <p
                        class="w-full text-xs font-medium text-text-secondary"
                        data-testid="annual-close-forbidden"
                      >
                        Solo el dueño o un administrador puede cerrar el año
                      </p>
                    }
                  }
                  @if (isYearLocked(session)) {
                    <p
                      class="self-center text-xs font-medium text-text-secondary"
                      data-testid="year-locked"
                    >
                      {{ yearLockedText }}
                    </p>
                  } @else if (canReopen()) {
                  <app-button
                    variant="outline-warning"
                    size="sm"
                    [disabled]="working() || session.status !== 'closed'"
                    (clicked)="openReopenModal(session)"
                    data-testid="reopen-close"
                  >
                    Reabrir
                  </app-button>
                  }
                </div>
              </div>
              <div class="mt-4 grid gap-2 md:grid-cols-2 xl:grid-cols-3">
                @for (check of session.checks || []; track check.id) {
                  <div class="rounded-md border border-border p-3">
                    <div class="flex items-center justify-between gap-3">
                      <span class="text-sm font-medium text-text-primary">{{
                        check.title
                      }}</span>
                      <app-badge
                        [variant]="statusVariant(check.status)"
                        size="sm"
                      >
                        {{ statusLabel(check.status) }}
                      </app-badge>
                    </div>
                    <p class="mt-2 text-xs text-text-secondary">
                      {{ check.result_summary || check.description }}
                    </p>
                    @if (checkFixRoute(check); as fixRoute) {
                      @if (canOpenFixRoute(fixRoute)) {
                        <a
                          class="mt-1 inline-block text-xs font-semibold text-primary underline underline-offset-2"
                          data-testid="check-fix-link"
                          [routerLink]="fixRoute"
                          >Ir a arreglar</a
                        >
                      } @else {
                        <p
                          class="mt-1 text-xs text-text-secondary"
                          data-testid="check-fix-owner"
                        >
                          {{ fixOwnerText(fixRoute) }}
                        </p>
                      }
                    }
                  </div>
                } @empty {
                  <div
                    class="rounded-md border border-dashed border-border p-4 text-sm text-text-secondary"
                  >
                    Ejecuta checks para ver el estado del cierre.
                  </div>
                }
              </div>
            </app-card>
          } @empty {
            <app-card [responsive]="true">
              <p class="py-8 text-center text-sm text-text-secondary">
                No hay sesiones de cierre creadas.
              </p>
            </app-card>
          }
        </div>
      }

      <!-- Tab Auditoría: toggle interno Evidencias ↔ Historial -->
      @if (activeTab() === 'audit') {
        <div class="flex">
          <div
            class="inline-flex items-center gap-1 rounded-lg border border-border bg-[var(--color-surface)] p-1"
            role="tablist"
            aria-label="Vista de auditoría"
          >
            <button
              type="button"
              role="tab"
              [attr.aria-selected]="auditView() === 'evidence'"
              class="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors md:text-sm"
              [class]="
                auditView() === 'evidence'
                  ? 'bg-primary text-[var(--color-text-on-primary)]'
                  : 'text-text-secondary hover:text-text-primary'
              "
              (click)="auditView.set('evidence')"
            >
              <app-icon name="folder-open" [size]="14" />
              Evidencias
            </button>
            <button
              type="button"
              role="tab"
              [attr.aria-selected]="auditView() === 'history'"
              class="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors md:text-sm"
              [class]="
                auditView() === 'history'
                  ? 'bg-primary text-[var(--color-text-on-primary)]'
                  : 'text-text-secondary hover:text-text-primary'
              "
              (click)="auditView.set('history')"
            >
              <app-icon name="clipboard-list" [size]="14" />
              Historial
            </button>
            @if (fiscalScope === 'store') {
              <button
                type="button"
                role="tab"
                [attr.aria-selected]="auditView() === 'uncovered-sales'"
                class="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors md:text-sm"
                [class]="auditView() === 'uncovered-sales'
                  ? 'bg-primary text-[var(--color-text-on-primary)]'
                  : 'text-text-secondary hover:text-text-primary'"
                (click)="auditView.set('uncovered-sales')"
              >
                <app-icon name="alert-triangle" [size]="14" />
                Ventas sin documento ({{ uncoveredTotal() }})
              </button>
            }
          </div>
        </div>
      }

      @if (showEvidence()) {
        <app-card [responsive]="true" [padding]="false">
          <div class="px-4 py-3 md:px-6 md:py-4 md:border-b md:border-border">
            <h2 class="text-sm font-semibold text-text-primary md:text-base">
              Evidencias fiscales ({{ evidence().length }})
            </h2>
          </div>
          <div class="px-2 pb-2 pt-3 md:p-4">
            <app-responsive-data-view
              [data]="evidence()"
              [columns]="evidenceColumns"
              [cardConfig]="evidenceCardConfig"
              [loading]="loading()"
              emptyTitle="Sin evidencias"
              emptyMessage="Sin evidencias"
              emptyDescription="No hay evidencias adjuntas."
              emptyIcon="folder-open"
              [showEmptyAction]="false"
            />
          </div>
        </app-card>
      }

      @if (activeTab() === 'rules') {
        <!-- Tab Reglas: CRUD de reglas fiscales delegado al componente hijo
             (carga sus propios datos, igual que el Centro Fiscal). -->
        <app-fiscal-rules-tab
          [scope]="fiscalScope"
          [reloadToken]="rulesReload()"
        />
      }

      @if (showHistory()) {
        <app-card [responsive]="true" [padding]="false">
          <div class="px-4 py-3 md:px-6 md:py-4 md:border-b md:border-border">
            <h2 class="text-sm font-semibold text-text-primary md:text-base">
              Historial fiscal ({{ history().length }})
            </h2>
          </div>
          <div class="px-2 pb-2 pt-3 md:p-4">
            <app-responsive-data-view
              [data]="history()"
              [columns]="historyColumns"
              [cardConfig]="historyCardConfig"
              [loading]="loading()"
              emptyTitle="Sin eventos"
              emptyMessage="Sin eventos"
              emptyDescription="Todavía no hay eventos auditables para esta entidad fiscal."
              emptyIcon="clipboard-list"
              [showEmptyAction]="false"
            />
          </div>
        </app-card>
      }
      @if (activeTab() === 'audit' && auditView() === 'uncovered-sales' && fiscalScope === 'store') {
        <app-card [responsive]="true" [padding]="false">
          <div class="px-4 py-3 md:px-6 md:py-4 md:border-b md:border-border">
            <h2 class="text-sm font-semibold text-text-primary md:text-base">
              Ventas POS cobradas sin documento fiscal ({{ uncoveredTotal() }})
            </h2>
            <p class="text-xs text-text-secondary mt-1">
              Constancias históricas. Abre la orden para consultar su estado fiscal actual y emitir el documento si corresponde.
            </p>
          </div>
          <div class="px-2 pb-2 pt-3 md:p-4">
            <app-responsive-data-view
              class="uncovered-sales-list"
              [data]="uncoveredSales()"
              [columns]="uncoveredColumns"
              [cardConfig]="uncoveredCardConfig"
              [actions]="uncoveredActions"
              [loading]="uncoveredLoading()"
              emptyTitle="Sin ventas descubiertas"
              emptyMessage="Sin ventas descubiertas"
              emptyDescription="No hay constancias de ventas POS cobradas sin documento fiscal."
              emptyIcon="file-check"
              [showEmptyAction]="false"
            />
            <app-pagination
              [currentPage]="uncoveredPage()"
              [totalPages]="uncoveredTotalPages()"
              [total]="uncoveredTotal()"
              [limit]="uncoveredLimit"
              (pageChange)="onUncoveredPageChange($event)"
            />
          </div>
        </app-card>
      }
    </section>

    <!-- Evidencia / presentación: piden el radicado o un archivo de soporte
         antes de registrar nada. -->
    <app-modal
      [(isOpen)]="actionModalOpen"
      [title]="actionModalTitle()"
      size="md"
      [closeOnBackdrop]="false"
    >
      <div class="space-y-4">
        @if (actionModalError(); as msg) {
          <app-alert-banner variant="danger" heading="Revisa los datos">
            {{ msg }}
          </app-alert-banner>
        }
        @if (pendingAction()?.kind === 'void') {
          <app-input
            label="Motivo de la anulación (opcional)"
            [ngModel]="actionReason()"
            (ngModelChange)="actionReason.set($event)"
          />
        } @else {
          <p class="text-sm text-text-secondary">
            Indica el número de radicado de la DIAN o adjunta el archivo del
            soporte. Con uno de los dos basta.
          </p>
          <app-input
            label="Número de radicado"
            [ngModel]="actionFilingNumber()"
            (ngModelChange)="actionFilingNumber.set($event)"
          />
          <div>
            <label
              class="mb-1 block text-sm font-medium text-text-primary"
              for="fiscal-evidence-file"
              >Archivo de soporte</label
            >
            <input
              id="fiscal-evidence-file"
              type="file"
              class="block w-full text-sm text-text-secondary"
              (change)="onEvidenceFileChange($event)"
            />
            @if (actionFile(); as file) {
              <p class="mt-1 text-xs text-text-secondary">
                Archivo elegido: {{ file.name }}
              </p>
            }
          </div>
        }
      </div>
      <div slot="footer" class="flex justify-end gap-2">
        <app-button
          variant="outline"
          size="sm"
          [disabled]="working()"
          (clicked)="actionModalOpen.set(false)"
        >
          Cancelar
        </app-button>
        <app-button
          [variant]="pendingAction()?.kind === 'void' ? 'danger' : 'primary'"
          size="sm"
          [disabled]="working()"
          (clicked)="confirmAction()"
        >
          {{ actionConfirmLabel() }}
        </app-button>
      </div>
    </app-modal>

    <!-- C1 (Parte C, H12): the same «Reabrir mes» modal as Meses contables
         (audited reason of 20 characters or more). -->
    <vendix-reopen-period-modal
      [(isOpen)]="reopenModalOpen"
      [period]="reopenPeriod()"
      [loading]="working()"
      [errorMessage]="reopenError()"
      (confirmed)="confirmReopen($event)"
    ></vendix-reopen-period-modal>

    <!-- Aprobar un borrador con advertencias: se muestran antes de aprobar
         (TQ4.3 · RQ4.3), identificadas por número y proveedor, sin ids. -->
    <app-modal
      [(isOpen)]="approvalModalOpen"
      title="Aprobar con advertencias"
      size="md"
    >
      <div class="space-y-3">
        @for (warning of declarationWarnings(approvalCandidate()); track $index) {
          <app-alert-banner variant="warning" [heading]="warning.message">
            <ul class="declaration-warning-items list-disc pl-5 text-sm">
              @for (item of warning.items; track $index) {
                <li>{{ item }}</li>
              }
            </ul>
          </app-alert-banner>
        }
        <p class="text-sm text-text-secondary">
          Si apruebas ahora, el borrador queda con los valores actuales.
        </p>
      </div>
      <div slot="footer" class="flex justify-end gap-2">
        <app-button
          variant="outline"
          size="sm"
          [disabled]="working()"
          (clicked)="approvalModalOpen.set(false)"
        >
          Cancelar
        </app-button>
        <app-button
          variant="primary"
          size="sm"
          [disabled]="working()"
          (clicked)="confirmApproveDeclaration()"
        >
          Aprobar de todos modos
        </app-button>
      </div>
    </app-modal>

    <!-- Prevalidacion operativa: cualquier 4xx fiscal de una operacion del
         dashboard (generar obligaciones, aprobar/presentar, cierre, etc.) se
         explica con el mismo modal de requisitos del wizard, con CTA a la ruta
         de configuracion correcta. -->
    <app-save-requirements-modal
      [(isOpen)]="fiscalReq.isOpen"
      [requirements]="fiscalReq.requirements()"
      (action)="fiscalReq.handleAction($event)"
    />
  `,
})
export class FiscalOperationsComponent {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly service = inject(FiscalOperationsService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly headerActions = inject(FiscalOperationsHeaderActionsService);
  private readonly authFacade = inject(AuthFacade);
  private readonly menuFilter = inject(MenuFilterService);
  /** Modal compartido de requisitos fiscales (accedido desde el template). */
  readonly fiscalReq = inject(FiscalRequirementsService);

  private readonly routeData = toSignal(
    this.route.data.pipe(
      map((data) => (data['tab'] || 'dashboard') as FiscalTab),
    ),
    { initialValue: 'dashboard' as FiscalTab },
  );

  readonly activeTab = computed(() => this.routeData());

  /** Scope de API resuelto desde la ruta; el Centro Fiscal lo recibe como input. */
  readonly fiscalScope = this.apiScope();

  /**
   * Token de recarga para el Centro Fiscal (tab dashboard). El hijo carga sus
   * propios datos; al pulsar "refrescar" en el header solo incrementamos esto.
   */
  readonly dashboardReload = signal(0);

  /** Token de recarga para el tab Reglas (el hijo carga sus propios datos). */
  readonly rulesReload = signal(0);

  /**
   * Sub-view of the unified "Auditoría" tab. Evidencias and Historial
   * keep their full templates/logic — the toggle only switches which
   * section renders under the audit tab.
   */
  readonly auditView = signal<AuditView>('evidence');

  readonly showEvidence = computed(
    () =>
      this.activeTab() === 'evidence' ||
      (this.activeTab() === 'audit' && this.auditView() === 'evidence'),
  );

  readonly showHistory = computed(
    () =>
      this.activeTab() === 'history' ||
      (this.activeTab() === 'audit' && this.auditView() === 'history'),
  );
  /** Last «Generar obligaciones» result: preflight items, empty or created. */
  readonly generation = signal<GenerateObligationsResult | null>(null);

  // --- Tienda (organización con fiscal_scope STORE) ------------------------
  private readonly injector = inject(Injector);
  private readonly storeSelectorHost =
    viewChild<ElementRef<HTMLElement>>('storeSelectorHost');
  readonly stores = signal<{ id: number; name: string }[]>([]);
  readonly selectedStoreId = signal<number | 'all'>('all');
  readonly showStoreSelector = computed(
    () =>
      this.fiscalScope === 'organization' &&
      this.activeTab() !== 'dashboard' &&
      this.activeTab() !== 'rules',
  );
  readonly storeOptions = computed<SelectorOption[]>(() => [
    { value: 'all', label: 'Toda la organización' },
    ...this.stores().map((store) => ({ value: store.id, label: store.name })),
  ]);

  // --- Evidencia / presentar / anular ---------------------------------------
  readonly pendingAction = signal<PendingEvidenceAction | null>(null);
  readonly actionModalOpen = signal(false);
  readonly approvalModalOpen = signal(false);
  readonly approvalCandidate = signal<TaxDeclarationDraft | null>(null);
  readonly actionModalError = signal<string | null>(null);
  readonly actionFilingNumber = signal('');
  readonly actionReason = signal('');
  // C1 (Parte C): modal de reapertura con motivo obligatorio.
  readonly reopenModalOpen = signal(false);
  readonly reopenError = signal<string | null>(null);
  private readonly reopenTarget = signal<FiscalCloseSession | null>(null);
  /** Name shown in the shared modal title («Reabrir mes · <periodo>»). */
  readonly reopenPeriod = computed(() => {
    const session = this.reopenTarget();
    return session ? { name: this.periodLabel(session) } : null;
  });
  readonly yearLockedText = YEAR_LOCKED_TEXT;
  readonly actionFile = signal<{
    name: string;
    size: number;
    hash: string | null;
  } | null>(null);
  readonly actionModalTitle = computed(() => {
    const action = this.pendingAction();
    if (!action) return '';
    if (action.kind === 'void') return 'Anular declaración';
    return action.kind === 'submit' ? 'Presentar' : 'Adjuntar evidencia';
  });
  readonly actionConfirmLabel = computed(() => {
    const kind = this.pendingAction()?.kind;
    if (kind === 'void') return 'Anular';
    return kind === 'submit' ? 'Presentar' : 'Adjuntar';
  });

  readonly overview = signal<FiscalOverview | null>(null);
  readonly obligations = signal<FiscalObligation[]>([]);
  /**
   * Obligación abierta desde la bitácora (`?obligationId=`): el recordatorio
   * del calendario tributario enlaza aquí para preparar la declaración.
   */
  readonly focusedObligationId = signal<number | null>(null);
  readonly focusedObligation = computed(() => {
    const id = this.focusedObligationId();
    return id === null ? null : (this.obligations().find((o) => o.id === id) ?? null);
  });
  readonly declarations = signal<TaxDeclarationDraft[]>([]);
  readonly selectedDeclaration = signal<TaxDeclarationDraft | null>(null);
  readonly declarationLines = signal<TaxDeclarationLine[]>([]);
  readonly closeSessions = signal<FiscalCloseSession[]>([]);

  // --- Periodicidad de cierre ---------------------------------------------
  // Conjunto cerrado alineado a periodos DIAN reales (mismo vocabulario que el
  // backend: monthly / bimonthly / four_monthly / annual). NO trimestral ni
  // semestral. UI state observado por la plantilla => signal.
  readonly closeType = signal<
    'monthly' | 'bimonthly' | 'four_monthly' | 'annual'
  >('monthly');

  readonly closeTypeOptions: SelectorOption[] = [
    { value: 'monthly', label: 'Mensual' },
    { value: 'bimonthly', label: 'Bimestral' },
    { value: 'four_monthly', label: 'Cuatrimestral' },
    { value: 'annual', label: 'Anual' },
  ];

  /**
   * Año del cierre anual. Por defecto el último terminado en Colombia, que es
   * el único que el servidor deja cerrar; el año en curso sirve para ir
   * revisando los controles.
   */
  private readonly currentYear = Number(storeToday('America/Bogota').slice(0, 4));
  readonly closeYear = signal(this.currentYear - 1);
  readonly closeYearOptions: SelectorOption[] = [0, 1, 2, 3, 4].map((back) => ({
    value: this.currentYear - back,
    label: String(this.currentYear - back),
  }));

  onCloseYearChange(value: string | number | null): void {
    const year = Number(value);
    if (this.closeYearOptions.some((option) => option.value === year)) {
      this.closeYear.set(year);
    }
  }

  readonly createCloseLabel = computed(() => {
    switch (this.closeType()) {
      case 'bimonthly':
        return 'Crear cierre bimestral';
      case 'four_monthly':
        return 'Crear cierre cuatrimestral';
      case 'annual':
        return 'Crear cierre anual';
      default:
        return 'Crear cierre del mes';
    }
  });

  onCloseTypeChange(value: string | number | null): void {
    const allowed = ['monthly', 'bimonthly', 'four_monthly', 'annual'] as const;
    if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) {
      this.closeType.set(value as (typeof allowed)[number]);
    }
  }
  readonly evidence = signal<FiscalEvidence[]>([]);
  readonly history = signal<FiscalOperationEvent[]>([]);
  readonly uncoveredSales = signal<FiscalOperationEvent[]>([]);
  readonly uncoveredTotal = signal(0);
  readonly uncoveredPage = signal(1);
  readonly uncoveredLimit = 25;
  readonly uncoveredTotalPages = computed(() =>
    Math.ceil(this.uncoveredTotal() / this.uncoveredLimit) || 1,
  );
  readonly uncoveredLoading = signal(false);
  readonly loading = signal(false);
  readonly working = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly errorAction = signal<ApiSuggestedAction | null>(null);
  readonly errorMissing = signal<ApiMissingItem[]>([]);

  // --- ResponsiveDataView configuration -----------------------------------
  // Status badges use a `custom` colorFn returning theme hex so both the
  // desktop table and the mobile item-list render the soft-pill look that
  // the old hand-rolled `statusClass()` produced (bg ~15%, full-color text).

  private readonly statusBadge = {
    type: 'custom' as const,
    size: 'sm' as const,
    colorFn: (value: unknown) => this.statusColor(String(value ?? '')),
  };

  readonly obligationColumns: TableColumn[] = [
    { key: 'type', label: 'Tipo', priority: 1, transform: (_v, r) => this.typeLabel(r.type) },
    { key: 'period_year', label: 'Periodo', priority: 2, transform: (_v, r) => this.periodLabel(r) },
    { key: 'accounting_entity', label: 'Entidad fiscal', priority: 3, transform: (_v, r) => this.entityLabel(r) },
    { key: 'due_date', label: 'Vencimiento', priority: 2, transform: (_v, r) => this.dueDateLabel(r) },
    // Keyed by `currency` (never null): the table skips `transform` for a null value, and
    // an obligation without a final amount must still show its estimated amount.
    { key: 'currency', label: 'Monto', align: 'right', priority: 2, transform: (_v, r) => this.obligationAmount(r) },
    { key: 'status', label: 'Estado', align: 'center', priority: 1, badgeConfig: this.statusBadge, transform: (v) => this.statusLabel(String(v ?? '')) },
    { key: 'blocking_reason', label: 'Detalle', priority: 3, transform: (_v, r) => this.obligationDetail(r) },
  ];

  readonly obligationActions: TableAction[] = [
    { label: 'Ir a Retenciones y declaraciones', icon: 'arrow-right', variant: 'primary', action: (i) => this.goToExogenous(i), show: (i) => this.fiscalScope !== 'platform' && this.isExogenousObligation(i) && this.canOpenExogenous() },
    { label: 'Preparar declaración', icon: 'file-edit', variant: 'primary', action: (i) => this.prepareDeclaration(i), disabled: () => this.working(), show: (i) => this.canPrepareDeclaration(i) },
    { label: 'En progreso', icon: 'edit-3', variant: 'ghost', action: (i) => this.setObligationStatus(i, 'in_progress'), disabled: () => this.working() },
    { label: 'Lista', icon: 'check-square', variant: 'ghost', action: (i) => this.setObligationStatus(i, 'ready'), disabled: () => this.working() },
    { label: 'Evidencia', icon: 'folder-open', variant: 'ghost', action: (i) => this.attachObligationEvidence(i), disabled: () => this.working() },
    { label: 'Aprobar', icon: 'check-circle', variant: 'success', action: (i) => this.setObligationStatus(i, 'approved'), disabled: () => this.working(), show: (i) => i.status === 'ready' },
    { label: 'Presentar', icon: 'file-check', variant: 'primary', action: (i) => this.submitObligation(i), disabled: () => this.working(), show: (i) => i.status === 'ready' || i.status === 'approved' },
    { label: 'Pagar', icon: 'dollar-sign', variant: 'success', action: (i) => this.payObligation(i), disabled: () => this.working(), show: (i) => i.status === 'submitted' },
  ];

  readonly obligationCardConfig: ItemListCardConfig = {
    titleKey: 'type',
    titleTransform: (i) => this.typeLabel(i.type),
    subtitleTransform: (i) => this.periodLabel(i),
    avatarFallbackIcon: 'calendar-days',
    avatarShape: 'square',
    badgeKey: 'status',
    badgeConfig: this.statusBadge,
    badgeTransform: (v) => this.statusLabel(String(v ?? '')),
    detailKeys: [
      { key: 'accounting_entity', label: 'Entidad', icon: 'building-2', transform: (_v, i) => this.entityLabel(i) },
      { key: 'due_date', label: 'Vence', icon: 'calendar-clock', transform: (_v, i) => this.dueDateLabel(i) },
      { key: 'blocking_reason', label: 'Detalle', icon: 'info', transform: (_v, i) => this.obligationDetail(i) },
    ],
    footerKey: 'currency',
    footerLabel: 'Monto',
    footerStyle: 'prominent',
    footerTransform: (_v, i) => this.obligationAmount(i),
  };

  readonly declarationColumns: TableColumn[] = [
    { key: 'declaration_type', label: 'Tipo', priority: 1, transform: (v) => this.declarationLabel(String(v ?? '')) },
    { key: 'period_year', label: 'Periodo', priority: 2, transform: (_v, r) => this.periodLabel(r) },
    { key: 'accounting_entity', label: 'Entidad', priority: 3, transform: (_v, r) => this.entityLabel(r) },
    { key: 'total_payable', label: 'Total', align: 'right', priority: 2, transform: (v) => this.money(v) },
    { key: 'status', label: 'Estado', align: 'center', priority: 1, badgeConfig: this.statusBadge, transform: (v) => this.statusLabel(String(v ?? '')) },
  ];

  readonly declarationActions: TableAction[] = [
    { label: 'Líneas', icon: 'list-checks', variant: 'ghost', opensDetail: true, action: (i) => this.loadDeclarationLines(i), disabled: () => this.working() },
    { label: 'Recalcular', icon: 'refresh-cw', variant: 'ghost', action: (i) => this.recalculateDeclaration(i), disabled: () => this.working(), show: (i) => ['draft', 'ready', 'needs_review', 'rejected'].includes(i.status) },
    { label: 'Aprobar', icon: 'check-circle', variant: 'success', action: (i) => this.approveDeclaration(i), disabled: () => this.working(), show: (i) => i.status === 'ready' || i.status === 'needs_review' },
    { label: 'Evidencia', icon: 'folder-open', variant: 'ghost', action: (i) => this.attachDeclarationEvidence(i), disabled: () => this.working() },
    { label: 'Presentar', icon: 'file-check', variant: 'primary', action: (i) => this.submitDeclaration(i), disabled: () => this.working(), show: (i) => i.status === 'approved' },
    { label: 'Anular', icon: 'x-circle', variant: 'danger', action: (i) => this.voidDeclaration(i), disabled: () => this.working(), show: (i) => !['voided', 'submitted', 'accepted', 'paid'].includes(i.status) },
  ];

  readonly declarationCardConfig: ItemListCardConfig = {
    titleKey: 'declaration_type',
    titleTransform: (i) => this.declarationLabel(i.declaration_type),
    subtitleTransform: (i) => this.periodLabel(i),
    avatarFallbackIcon: 'file-spreadsheet',
    avatarShape: 'square',
    badgeKey: 'status',
    badgeConfig: this.statusBadge,
    badgeTransform: (v) => this.statusLabel(String(v ?? '')),
    detailKeys: [
      { key: 'accounting_entity', label: 'Entidad', icon: 'building-2', transform: (_v, i) => this.entityLabel(i) },
    ],
    footerKey: 'total_payable',
    footerLabel: 'Total',
    footerStyle: 'prominent',
    footerTransform: (v) => this.money(v),
  };

  readonly declarationLineColumns: TableColumn[] = [
    { key: 'description', label: 'Línea', priority: 1 },
    { key: 'line_type', label: 'Tipo', priority: 3, transform: (v) => this.lineTypeLabel(String(v ?? '')) },
    { key: 'source_type', label: 'Fuente', priority: 3, transform: (v) => this.sourceTypeLabel(String(v ?? '')) },
    { key: 'base_amount', label: 'Base', align: 'right', priority: 2, transform: (v) => this.money(v) },
    { key: 'tax_amount', label: 'Impuesto', align: 'right', priority: 2, transform: (v) => this.money(v) },
    { key: 'withholding_amount', label: 'Retención', align: 'right', priority: 2, transform: (v) => this.money(v) },
  ];

  readonly declarationLineCardConfig: ItemListCardConfig = {
    titleKey: 'description',
    subtitleKey: 'line_type',
    subtitleTransform: (i) => this.lineTypeLabel(i.line_type),
    avatarFallbackIcon: 'list-checks',
    avatarShape: 'square',
    detailKeys: [
      { key: 'source_type', label: 'Fuente', icon: 'file-text', transform: (v) => this.sourceTypeLabel(String(v ?? '')) },
      { key: 'base_amount', label: 'Base', transform: (v) => this.money(v) },
      { key: 'tax_amount', label: 'Impuesto', transform: (v) => this.money(v) },
      { key: 'withholding_amount', label: 'Retención', transform: (v) => this.money(v) },
    ],
  };

  readonly evidenceColumns: TableColumn[] = [
    { key: 'evidence_type', label: 'Tipo', priority: 1, transform: (v) => this.evidenceLabel(String(v ?? '')) },
    { key: 'source_type', label: 'Fuente', priority: 2, transform: (v) => this.sourceTypeLabel(String(v || '')) },
    { key: 'content_hash', label: 'Hash', priority: 3, transform: (v) => String(v || 'Sin hash') },
    { key: 'created_at', label: 'Fecha', priority: 2, transform: (v) => this.formatDate(v) },
  ];

  readonly evidenceCardConfig: ItemListCardConfig = {
    titleKey: 'evidence_type',
    titleTransform: (i) => this.evidenceLabel(i.evidence_type),
    subtitleTransform: (i) => this.sourceTypeLabel(String(i.source_type || '')),
    avatarFallbackIcon: 'folder-open',
    avatarShape: 'square',
    detailKeys: [
      { key: 'content_hash', label: 'Hash', icon: 'file-text', transform: (v) => String(v || 'Sin hash') },
      { key: 'created_at', label: 'Fecha', icon: 'calendar-clock', transform: (v) => this.formatDate(v) },
    ],
  };

  readonly historyColumns: TableColumn[] = [
    { key: 'event_type', label: 'Evento', priority: 1, transform: (v) => this.eventLabel(String(v ?? '')) },
    { key: 'resource_type', label: 'Recurso', priority: 3, transform: (_v, r) => this.resourceLabel(r.resource_type) },
    { key: 'accounting_entity', label: 'Entidad', priority: 3, transform: (_v, r) => this.historyEntityLabel(r) },
    { key: 'new_status', label: 'Estado', priority: 2, transform: (_v, r) => this.statusTransitionLabel(r) },
    { key: 'actor_user', label: 'Usuario', priority: 3, transform: (_v, r) => this.actorLabel(r) },
    { key: 'created_at', label: 'Fecha', priority: 2, transform: (v) => this.formatDate(v) },
  ];

  readonly historyCardConfig: ItemListCardConfig = {
    titleKey: 'event_type',
    titleTransform: (i) => this.eventLabel(String(i.event_type ?? '')),
    subtitleTransform: (i) => this.resourceLabel(i.resource_type),
    avatarFallbackIcon: 'clipboard-list',
    avatarShape: 'square',
    detailKeys: [
      { key: 'accounting_entity', label: 'Entidad', icon: 'building-2', transform: (_v, i) => this.historyEntityLabel(i) },
      { key: 'new_status', label: 'Estado', transform: (_v, i) => this.statusTransitionLabel(i) },
      { key: 'actor_user', label: 'Usuario', transform: (_v, i) => this.actorLabel(i) },
      { key: 'created_at', label: 'Fecha', icon: 'calendar-clock', transform: (v) => this.formatDate(v) },
    ],
  };

  readonly uncoveredColumns: TableColumn[] = [
    { key: 'resource_id', label: 'Pedido', priority: 1, transform: (v) => `#${v ?? '-'}` },
    { key: 'store', label: 'Tienda', priority: 2, transform: (_v, r) => r.store?.name || '-' },
    { key: 'accounting_entity', label: 'Entidad fiscal', priority: 2, transform: (_v, r) => this.historyEntityLabel(r) },
    { key: 'metadata', label: 'Motivo', priority: 2, transform: (_v, r) => this.uncoveredReason(r) },
    { key: 'created_at', label: 'Fecha', priority: 2, transform: (v) => this.formatDate(v) },
  ];

  readonly uncoveredCardConfig: ItemListCardConfig = {
    titleKey: 'resource_id',
    titleTransform: (i) => `Pedido #${i.resource_id ?? '-'}`,
    subtitleTransform: (i) => i.store?.name || 'Tienda',
    avatarFallbackIcon: 'alert-triangle',
    avatarShape: 'square',
    detailKeys: [
      { key: 'accounting_entity', label: 'Entidad fiscal', icon: 'building-2', transform: (_v, i) => this.historyEntityLabel(i) },
      { key: 'metadata', label: 'Motivo', transform: (_v, i) => this.uncoveredReason(i) },
      { key: 'created_at', label: 'Fecha', icon: 'calendar-clock', transform: (v) => this.formatDate(v) },
    ],
  };

  readonly uncoveredActions: TableAction[] = [
    {
      label: 'Abrir orden',
      icon: 'external-link',
      variant: 'primary',
      show: (item: FiscalOperationEvent) => item.resource_type === 'order' && !!item.resource_id,
      opensDetail: true,
      action: (item: FiscalOperationEvent) => void this.router.navigate(['/admin/orders', item.resource_id]),
    },
  ];

  constructor() {
    this.currency.loadCurrency();
    if (this.fiscalScope === 'organization') this.loadStores();

    // El recordatorio del calendario tributario enlaza a
    // `/admin/fiscal/obligations?obligationId=N`: esa obligación se muestra
    // arriba, con su acción «Preparar declaración del periodo».
    this.route.queryParamMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        const raw = Number(params.get('obligationId'));
        this.focusedObligationId.set(
          Number.isInteger(raw) && raw > 0 ? raw : null,
        );
      });

    effect(() => {
      const tab = this.activeTab();
      untracked(() => {
        // El dashboard (Centro Fiscal) carga su propio overview/checklist.
        if (tab !== 'dashboard') this.loadOverview();
        this.loadTab(tab);
      });
    });

    // Expose the header actions to the FiscalCoreShell sticky-header.
    // We capture `this` so the calls always hit the current instance.
    this.headerActions.register('refresh', () => this.reloadCurrentTab());
    this.headerActions.register('generate-obligations', () =>
      this.generateCurrentMonthObligations(),
    );

    this.destroyRef.onDestroy(() => {
      this.headerActions.unregister('refresh');
      this.headerActions.unregister('generate-obligations');
    });
  }

  reloadCurrentTab(): void {
    if (this.activeTab() === 'dashboard') {
      // El Centro Fiscal recarga sus propios datos al cambiar el token.
      this.dashboardReload.update((value) => value + 1);
      return;
    }
    if (this.activeTab() === 'rules') {
      // El tab Reglas también es autónomo: solo se incrementa su token.
      this.rulesReload.update((value) => value + 1);
      return;
    }
    this.loadOverview();
    this.loadTab(this.activeTab());
  }

  // --- Tienda ---------------------------------------------------------------

  private storeParam(): { store_id?: number } {
    const id = this.selectedStoreId();
    return this.fiscalScope === 'organization' && id !== 'all'
      ? { store_id: id }
      : {};
  }

  private loadStores(): void {
    this.injector
      .get(OrganizationStoresService)
      .getAllStores()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (stores) =>
          this.stores.set(stores.map((s) => ({ id: s.id, name: s.name }))),
        error: () => this.stores.set([]),
      });
  }

  onStoreChange(value: string | number | null): void {
    const id = Number(value);
    this.selectedStoreId.set(
      value === null || value === 'all' || !Number.isInteger(id) ? 'all' : id,
    );
    this.reloadCurrentTab();
  }

  /** Puts the keyboard focus on the store selector (FISCAL_STORE_REQUIRED_001). */
  private focusStoreSelector(): void {
    const host = this.storeSelectorHost()?.nativeElement;
    if (!host) return;
    host.scrollIntoView?.({ block: 'center' });
    host.querySelector<HTMLElement>('button, input, select')?.focus();
  }

  generateCurrentMonthObligations(): void {
    const period = this.currentPeriod();
    this.working.set(true);
    this.service
      .generateObligations(this.apiScope(), { ...period, ...this.storeParam() })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          const result = this.normalizeGeneration(response.data);
          this.generation.set(result);
          this.errorMessage.set(null);
          this.errorAction.set(null);
          this.errorMissing.set([]);
          if (!result.can_proceed) {
            this.toast.warning(
              'No se generó nada: revisa los puntos marcados antes de continuar.',
            );
          } else if (result.created_count === 0) {
            this.toast.info(
              result.message || this.noNewObligationsMessage(period),
              undefined,
              4000,
            );
          } else {
            this.toast.success(
              result.created_count === 1
                ? 'Se creó 1 obligación'
                : `Se crearon ${result.created_count} obligaciones`,
            );
          }
          this.reloadCurrentTab();
        },
        error: (err) =>
          this.presentOrHandle(err, 'No se pudieron generar las obligaciones'),
        complete: () => this.working.set(false),
      });
  }

  /** Tolerates the legacy array shape of the generate response. */
  private normalizeGeneration(
    data: GenerateObligationsResult | FiscalObligation[] | null | undefined,
  ): GenerateObligationsResult {
    if (Array.isArray(data)) {
      return {
        can_proceed: true,
        items: [],
        obligations: data,
        created_count: data.length,
        message: null,
      };
    }
    return {
      can_proceed: data?.can_proceed ?? true,
      items: data?.items ?? [],
      obligations: data?.obligations ?? [],
      created_count: data?.created_count ?? 0,
      message: data?.message ?? null,
    };
  }

  private noNewObligationsMessage(period: {
    period_year: number;
    period_month: number;
  }): string {
    const month = new Date(
      Date.UTC(period.period_year, period.period_month - 1, 1),
    ).toLocaleDateString('es-CO', {
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    });
    return `No hay obligaciones nuevas para ${month}`;
  }

  generationHeading(result: GenerateObligationsResult): string {
    if (!result.can_proceed) {
      return 'No se generó nada: resuelve esto y vuelve a intentarlo';
    }
    if (result.created_count === 0) {
      return (
        result.message ||
        this.noNewObligationsMessage(this.currentPeriod())
      );
    }
    return result.created_count === 1
      ? 'Se creó 1 obligación'
      : `Se crearon ${result.created_count} obligaciones`;
  }

  preflightLabel(status: string): string {
    if (status === 'blocking') return 'Bloquea';
    if (status === 'warning') return 'Aviso';
    return 'Listo';
  }

  preflightVariant(status: string): BadgeVariant {
    if (status === 'blocking') return 'error';
    if (status === 'warning') return 'warning';
    return 'success';
  }

  setObligationStatus(item: FiscalObligation, status: string): void {
    this.working.set(true);
    this.service
      .updateObligationStatus(this.apiScope(), item.id, status)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success('Obligación actualizada');
          this.loadObligations();
          this.loadOverview();
        },
        error: (err) =>
          this.presentOrHandle(err, 'No se pudo actualizar la obligación'),
        complete: () => this.working.set(false),
      });
  }

  attachObligationEvidence(item: FiscalObligation): void {
    this.openAction({ kind: 'evidence', target: 'obligation', id: item.id });
  }

  submitObligation(item: FiscalObligation): void {
    this.openAction({ kind: 'submit', target: 'obligation', id: item.id });
  }

  payObligation(item: FiscalObligation): void {
    this.working.set(true);
    this.service
      .updateObligationStatus(this.apiScope(), item.id, 'paid', {
        payment_info: { source: 'manual', paid_at: new Date().toISOString() },
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success('Obligación pagada');
          this.loadObligations();
          this.loadOverview();
          this.loadHistory();
        },
        error: (err) =>
          this.presentOrHandle(err, 'No se pudo marcar como pagada'),
        complete: () => this.working.set(false),
      });
  }

  createDraft(declarationType: string): void {
    this.working.set(true);
    this.service
      .createDeclarationDraft(this.apiScope(), {
        declaration_type: declarationType,
        ...this.currentPeriod(),
        ...this.storeParam(),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success('Borrador generado');
          this.loadDeclarations();
          this.loadOverview();
        },
        error: (err) =>
          this.presentOrHandle(err, 'No se pudo crear el borrador'),
        complete: () => this.working.set(false),
      });
  }

  /**
   * Readable warnings of a draft (`validation_summary.warnings`): the message
   * and each item by number, supplier and NIT — never internal ids (DT-68).
   */
  declarationWarnings(
    draft: TaxDeclarationDraft | null | undefined,
  ): DeclarationWarningView[] {
    const raw = draft?.validation_summary?.['warnings'];
    if (!Array.isArray(raw)) return [];
    const text = (value: unknown) =>
      typeof value === 'string' && value.trim() ? value.trim() : null;
    return raw.flatMap((warning) => {
      if (!warning || typeof warning !== 'object') return [];
      const entry = warning as Record<string, unknown>;
      const message = text(entry['message']);
      if (!message) return [];
      const items = Array.isArray(entry['items'])
        ? entry['items'].flatMap((item) => {
            if (!item || typeof item !== 'object') return [];
            const row = item as Record<string, unknown>;
            const number = text(row['document_number']);
            const supplier = text(row['supplier_name']);
            const nit = text(row['supplier_nit']);
            const parts = [
              `Factura ${number ?? 'sin número'}`,
              ...(supplier ? [supplier] : []),
              ...(nit ? [`NIT ${nit}`] : []),
            ];
            return [parts.join(' · ')];
          })
        : [];
      return [{ message, items }];
    });
  }

  approveDeclaration(item: TaxDeclarationDraft): void {
    if (this.declarationWarnings(item).length) {
      this.approvalCandidate.set(item);
      this.approvalModalOpen.set(true);
      return;
    }
    this.runApproveDeclaration(item);
  }

  confirmApproveDeclaration(): void {
    const item = this.approvalCandidate();
    this.approvalModalOpen.set(false);
    if (item) this.runApproveDeclaration(item);
  }

  private runApproveDeclaration(item: TaxDeclarationDraft): void {
    this.working.set(true);
    this.service
      .approveDeclaration(this.apiScope(), item.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success('Declaración aprobada');
          this.loadDeclarations();
          this.loadOverview();
        },
        error: (err) =>
          this.presentOrHandle(err, 'No se pudo aprobar la declaración'),
        complete: () => this.working.set(false),
      });
  }

  recalculateDeclaration(item: TaxDeclarationDraft): void {
    this.working.set(true);
    this.service
      .recalculateDeclaration(this.apiScope(), item.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success('Declaración recalculada');
          this.loadDeclarations();
          this.loadOverview();
          if (this.selectedDeclaration()?.id === item.id) {
            this.loadDeclarationLines(item);
          }
        },
        error: (err) =>
          this.presentOrHandle(err, 'No se pudo recalcular la declaración'),
        complete: () => this.working.set(false),
      });
  }

  voidDeclaration(item: TaxDeclarationDraft): void {
    this.openAction({ kind: 'void', target: 'declaration', id: item.id });
  }

  attachDeclarationEvidence(item: TaxDeclarationDraft): void {
    this.openAction({ kind: 'evidence', target: 'declaration', id: item.id });
  }

  submitDeclaration(item: TaxDeclarationDraft): void {
    this.openAction({ kind: 'submit', target: 'declaration', id: item.id });
  }

  // --- Evidencia / presentar / anular: piden radicado o archivo ------------

  private openAction(action: PendingEvidenceAction): void {
    this.pendingAction.set(action);
    this.actionFilingNumber.set('');
    this.actionReason.set('');
    this.actionFile.set(null);
    this.actionModalError.set(null);
    this.actionModalOpen.set(true);
  }

  onEvidenceFileChange(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) {
      this.actionFile.set(null);
      return;
    }
    this.actionFile.set({ name: file.name, size: file.size, hash: null });
    void this.hashFile(file).then((hash) => {
      const current = this.actionFile();
      if (current?.name === file.name) this.actionFile.set({ ...current, hash });
    });
  }

  private async hashFile(file: File): Promise<string | null> {
    try {
      const digest = await crypto.subtle.digest(
        'SHA-256',
        await file.arrayBuffer(),
      );
      return Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
    } catch {
      return null;
    }
  }

  confirmAction(): void {
    const action = this.pendingAction();
    if (!action) return;
    const filing = this.actionFilingNumber().trim();
    const file = this.actionFile();

    if (action.kind === 'void') {
      this.actionModalOpen.set(false);
      this.runVoid(action.id, this.actionReason().trim());
      return;
    }
    if (!filing && !file) {
      this.actionModalError.set(
        'Indica el número de radicado o adjunta un archivo de soporte.',
      );
      return;
    }
    this.actionModalOpen.set(false);
    this.runEvidence(action, filing, file);
  }

  private evidencePayload(
    action: PendingEvidenceAction,
    filing: string,
    file: { name: string; size: number; hash: string | null } | null,
  ) {
    const sourceType = {
      obligation: 'fiscal_obligation',
      declaration: 'tax_declaration_draft',
      close: 'fiscal_close_session',
    }[action.target];
    return {
      ...this.manualEvidencePayload(sourceType, action.id),
      ...(file?.hash ? { content_hash: file.hash } : {}),
      metadata: {
        captured_at: new Date().toISOString(),
        capture_mode: 'manual',
        ...(filing ? { filing_number: filing } : {}),
        ...(file ? { file_name: file.name, file_size: file.size } : {}),
      },
    };
  }

  private runEvidence(
    action: PendingEvidenceAction,
    filing: string,
    file: { name: string; size: number; hash: string | null } | null,
  ): void {
    const scope = this.apiScope();
    const payload = this.evidencePayload(action, filing, file);
    const attach$ =
      action.target === 'obligation'
        ? this.service.attachObligationEvidence(scope, action.id, payload)
        : action.target === 'declaration'
          ? this.service.attachDeclarationEvidence(scope, action.id, payload)
          : this.service.attachCloseEvidence(scope, action.id, payload);
    const note = filing
      ? `Presentada con radicado ${filing}.`
      : 'Presentada con archivo de soporte.';

    this.working.set(true);
    if (action.kind === 'evidence') {
      attach$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: () => {
          this.toast.success('Evidencia adjuntada');
          if (action.target === 'obligation') this.loadObligations();
          if (action.target === 'declaration') this.loadDeclarations();
          this.loadEvidence();
          this.loadHistory();
        },
        error: (err) =>
          this.presentOrHandle(err, 'No se pudo adjuntar la evidencia'),
        complete: () => this.working.set(false),
      });
      return;
    }

    const submit$ = attach$.pipe(
      switchMap((response) =>
        action.target === 'obligation'
          ? this.service.updateObligationStatus(scope, action.id, 'submitted', {
              evidence_id: response.data.id,
              notes: note,
            })
          : this.service.markDeclarationSubmitted(scope, action.id, {
              submitted_at: new Date().toISOString(),
              evidence_id: response.data.id,
              ...(filing ? { external_reference: filing } : {}),
              notes: note,
            }),
      ),
    );
    submit$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.toast.success(
          action.target === 'obligation'
            ? 'Obligación presentada'
            : 'Declaración presentada',
        );
        if (action.target === 'obligation') this.loadObligations();
        else this.loadDeclarations();
        this.loadOverview();
        this.loadEvidence();
        this.loadHistory();
      },
      error: (err) =>
        this.presentOrHandle(
          err,
          action.target === 'obligation'
            ? 'No se pudo presentar la obligación'
            : 'No se pudo presentar la declaración',
        ),
      complete: () => this.working.set(false),
    });
  }

  private runVoid(id: number, reason: string): void {
    this.working.set(true);
    this.service
      .voidDeclaration(this.apiScope(), id, reason || undefined)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success('Declaración anulada');
          this.loadDeclarations();
          this.loadOverview();
          this.loadHistory();
        },
        error: (err) =>
          this.presentOrHandle(err, 'No se pudo anular la declaración'),
        complete: () => this.working.set(false),
      });
  }

  loadDeclarationLines(item: TaxDeclarationDraft): void {
    this.selectedDeclaration.set(item);
    this.working.set(true);
    this.service
      .getDeclarationLines(this.apiScope(), item.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.declarationLines.set(response.data || []),
        error: (err) => this.handleError('No se pudieron cargar las líneas', err),
        complete: () => this.working.set(false),
      });
  }

  createCloseSession(): void {
    this.working.set(true);
    const closeType = this.closeType();
    const { period_year, period_month } = this.currentPeriod();
    // Anual: solo el año elegido (el backend resuelve 1-ene a 31-dic). El resto envía el
    // mes actual; para bimonthly/four_monthly el backend normaliza el mes de
    // cierre del periodo (p.ej. ene → bimestre que cierra en feb).
    const payload =
      closeType === 'annual'
        ? { period_year: this.closeYear(), close_type: closeType, ...this.storeParam() }
        : { period_year, period_month, close_type: closeType, ...this.storeParam() };
    this.service
      .createCloseSession(this.apiScope(), payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success('Cierre creado');
          this.loadCloseSessions();
          this.loadOverview();
        },
        error: (err) => this.presentOrHandle(err, 'No se pudo crear el cierre'),
        complete: () => this.working.set(false),
      });
  }

  runCloseChecks(session: FiscalCloseSession): void {
    this.working.set(true);
    this.service
      .runCloseChecks(this.apiScope(), session.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success('Checks actualizados');
          this.loadCloseSessions();
          this.loadOverview();
        },
        error: (err) =>
          this.presentOrHandle(err, 'No se pudieron ejecutar los checks'),
        complete: () => this.working.set(false),
      });
  }

  attachCloseEvidence(session: FiscalCloseSession): void {
    this.openAction({ kind: 'evidence', target: 'close', id: session.id });
  }

  approveClose(session: FiscalCloseSession): void {
    this.working.set(true);
    this.service
      .approveClose(this.apiScope(), session.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success('Cierre aprobado');
          this.loadCloseSessions();
          this.loadOverview();
          this.loadHistory();
        },
        error: (err) => this.presentOrHandle(err, 'No se pudo aprobar el cierre'),
        complete: () => this.working.set(false),
      });
  }

  async closeFiscalSession(session: FiscalCloseSession): Promise<void> {
    if (session.close_type === 'annual') {
      const confirmed = await this.dialog.confirm({
        title: `Cerrar el año ${session.period_year}`,
        message: `Cerrar el año ${session.period_year} es irreversible: no se puede reabrir (C. Comercio art. 57). Hazlo después de que la asamblea apruebe los estados financieros.`,
        confirmText: 'Cerrar el año',
        cancelText: 'Cancelar',
        confirmVariant: 'danger',
      });
      if (!confirmed) return;
    }
    this.working.set(true);
    this.service
      .closeSession(this.apiScope(), session.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success('Cierre completado');
          this.loadCloseSessions();
          this.loadOverview();
          this.loadHistory();
        },
        error: (err) => this.presentOrHandle(err, 'No se pudo cerrar el periodo'),
        complete: () => this.working.set(false),
      });
  }

  /** H2: el cierre anual es irreversible; solo dueño o administrador (el backend lo exige igual). */
  canCloseSession(session: FiscalCloseSession): boolean {
    return session.close_type !== 'annual' || this.canReopen();
  }

  /** C1 (Parte C): solo owner/admin reabren (el backend lo exige igual). */
  canReopen(): boolean {
    return (
      this.fiscalScope === 'platform' ||
      canReopenFiscalPeriods(this.authFacade.isOwner(), this.authFacade.userRoles())
    );
  }

  /**
   * Years with a closed annual session, keyed by accounting entity + year (same
   * rule as the backend lock, which answers 409 FISCAL_PERIOD_YEAR_LOCKED).
   */
  private readonly lockedYears = computed(
    () =>
      new Set(
        this.closeSessions()
          .filter((s) => s.close_type === 'annual' && s.status === 'closed')
          .map((s) => this.yearLockKey(s)),
      ),
  );

  private yearLockKey(session: FiscalCloseSession): string {
    return `${session.accounting_entity?.id ?? ''}:${session.period_year}`;
  }

  /**
   * A closed year is irreversible (C. Comercio art. 57): neither the annual
   * session nor the monthly sessions of that year can be reopened.
   */
  isYearLocked(session: FiscalCloseSession): boolean {
    if (session.close_type === 'annual' && session.status === 'closed') return true;
    return this.lockedYears().has(this.yearLockKey(session));
  }

  /** Enlace «Ir a arreglar» de un control no verde; sin enlaces /admin en plataforma. */
  checkFixRoute(check: FiscalCloseCheck): string | null {
    if (this.fiscalScope === 'platform') return null;
    if (['passed', 'manually_overridden', 'not_applicable'].includes(check.status)) return null;
    return fiscalChecklistRoute(check.fix_link_hint, {
      scope: this.fiscalScope === 'organization' ? 'organization' : 'store',
    });
  }

  /**
   * H10: the panel layers the URL guards apply (`panelUiGuard` /
   * `orgPanelUiGuard`), read through the public `MenuFilterService` API, so
   * «Ir a arreglar» never sends the user to a screen the guard rejects (e.g.
   * the accountant to Nómina). The owner skips the user/store panel layers, as
   * in the guards.
   */
  canOpenFixRoute(route: string): boolean {
    return this.menuFilter.canOpenFiscalRoute(
      route,
      this.fiscalScope === 'organization' ? 'organization' : 'store',
    );
  }

  /** H10: who fixes a check whose screen the user cannot open. */
  fixOwnerText(route: string): string {
    const section = finanzasSectionForUrl(route);
    return section
      ? `Lo revisa quien gestiona ${section.toLocaleLowerCase('es-CO')}`
      : 'Lo revisa quien gestiona esa área';
  }

  openReopenModal(session: FiscalCloseSession): void {
    if (this.isYearLocked(session) || !this.canReopen()) return;
    this.reopenTarget.set(session);
    this.reopenError.set(null);
    this.reopenModalOpen.set(true);
  }

  /** Receives the reason already validated by `ReopenPeriodModalComponent`. */
  confirmReopen(rawReason: string): void {
    const session = this.reopenTarget();
    if (!session) return;
    const reason = rawReason.trim();
    if (reason.length < REOPEN_REASON_MIN_LENGTH) {
      this.reopenError.set('Escribe un motivo de al menos 20 caracteres.');
      return;
    }

    this.working.set(true);
    this.service
      .reopenCloseSession(this.apiScope(), session.id, reason)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.reopenModalOpen.set(false);
          this.toast.success('Cierre reabierto');
          this.loadCloseSessions();
          this.loadOverview();
          this.loadHistory();
        },
        error: (err) => {
          this.reopenError.set(
            toApiErrorView(err, 'No se pudo reabrir el cierre').message,
          );
          this.working.set(false);
        },
        complete: () => this.working.set(false),
      });
  }

  formatDate(value?: string | null): string {
    return value ? formatDateOnlyUTC(value) : '-';
  }

  /**
   * Final amount, else the estimated one. A projection without amounts (the
   * NIT's obligations seen from a store, R12 · DT-78) shows «—», never «$0».
   */
  obligationAmount(row: { final_amount?: string | number | null; estimated_amount?: string | number | null }): string {
    const value = row.final_amount || row.estimated_amount;
    return value === null || value === undefined || value === '' ? '—' : this.money(value);
  }

  money(value?: string | number | null): string {
    return this.currency.format(this.toNumber(value));
  }

  toNumber(value?: string | number | null): number {
    const amount = Number(value ?? 0);
    return Number.isFinite(amount) ? amount : 0;
  }

  periodLabel(item: {
    period_year: number;
    period_month?: number | null;
    period_quarter?: number | null;
    close_type?: string | null;
  }): string {
    // Para cierres multi-mes, el period_month es el mes de cierre del periodo;
    // mostramos el rango de meses cubierto para que sea legible.
    if (item.close_type === 'bimonthly' && item.period_month) {
      return `${item.period_year} Bimestre ${this.monthSpanLabel(item.period_month, 2)}`;
    }
    if (item.close_type === 'four_monthly' && item.period_month) {
      return `${item.period_year} Cuatrimestre ${this.monthSpanLabel(item.period_month, 4)}`;
    }
    if (item.close_type === 'annual') return `${item.period_year} (Anual)`;
    if (item.period_month)
      return `${item.period_year}-${String(item.period_month).padStart(2, '0')}`;
    if (item.period_quarter)
      return `${item.period_year} T${item.period_quarter}`;
    return String(item.period_year);
  }

  /** "MM–MM" del periodo multi-mes que termina en `closingMonth`. */
  private monthSpanLabel(closingMonth: number, span: number): string {
    const start = String(closingMonth - span + 1).padStart(2, '0');
    const end = String(closingMonth).padStart(2, '0');
    return `${start}–${end}`;
  }

  entityLabel(item: {
    accounting_entity?: {
      legal_name?: string | null;
      business_name?: string | null;
      tax_id?: string | null;
    } | null;
    store?: { name?: string | null } | null;
  }): string {
    const entity = item.accounting_entity;
    const name = entity?.business_name || entity?.legal_name || entity?.tax_id;
    if (name && item.store?.name) return `${name} · ${item.store.name}`;
    return name || item.store?.name || 'Entidad fiscal';
  }

  typeLabel(type: string): string {
    const labels: Record<string, string> = {
      vat_return: 'IVA',
      withholding_return: 'Retención en la fuente',
      reteiva_return: 'Retención de IVA',
      reteica_return: 'Retención de ICA',
      ica_return: 'ICA',
      inc_return: 'Impuesto al consumo (INC)',
      income_tax_return: 'Declaración de renta',
      simple_advance_payment: 'Anticipo bimestral del Régimen Simple',
      simple_annual_return: 'Declaración anual del Régimen Simple',
      exogenous_report: 'Información exógena',
      income_tax_precierre: 'Pre-cierre de renta',
      electronic_invoice_review: 'Revisión factura electrónica',
      support_document_review: 'Documento soporte',
      payroll_electronic_review: 'Nómina electrónica',
      bank_reconciliation: 'Conciliación bancaria',
      inventory_valuation: 'Valoración inventario',
      monthly_close: 'Cierre mensual',
      annual_close: 'Cierre anual',
    };
    return labels[type] || this.humanize(type);
  }

  /**
   * Due date text: the date with its «Fecha estimada» tag when it is not
   * official, or the reason there is no date (never a bare dash).
   */
  dueDateLabel(item: FiscalObligation): string {
    if (!item.due_date && this.isExogenousObligation(item)) {
      return 'Consulta el vencimiento en el calendario DIAN';
    }
    if (!item.due_date) {
      return item.due_date_source || 'Fecha por confirmar';
    }
    const date = this.formatDate(item.due_date);
    return item.due_date_verified === false ? `${date} · Fecha estimada` : date;
  }

  /**
   * Extra explanation for a row: the reason of a blocked obligation (always
   * shown with the badge) or where an unverified/estimated date comes from.
   */
  obligationDetail(item: FiscalObligation): string {
    if (item.status === 'blocked') {
      return (
        this.cleanBlockingReason(item.blocking_reason) ||
        'Bloqueada: revisa la configuración fiscal de tu empresa.'
      );
    }
    return item.due_date && item.due_date_verified === false
      ? item.due_date_source || ''
      : '';
  }

  /** Strips the internal legacy prefix from a stored blocking reason. */
  cleanBlockingReason(reason?: string | null): string {
    const text = (reason ?? '').trim();
    return text.startsWith(CALENDAR_UNVERIFIED_PREFIX)
      ? text.slice(CALENDAR_UNVERIFIED_PREFIX.length).trim()
      : text;
  }

  /** `snake_case` code → readable text, for codes without a curated label. */
  private humanize(code: string): string {
    const text = code.replace(/[_.]/g, ' ').trim();
    return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
  }

  lineTypeLabel(type: string): string {
    const labels: Record<string, string> = {
      vat_generated: 'IVA generado',
      vat_deductible: 'IVA descontable',
      vat_withholding_suffered: 'ReteIVA sufrida',
      inc_generated: 'INC generado',
      ica_base: 'Base de ICA',
      income_tax_estimate: 'Estimación de renta',
      withholding_practiced: 'Retención practicada',
      withholding_suffered_credit: 'Retención sufrida a favor',
      exogenous_third_party: 'Tercero de exógena',
    };
    return labels[type] || this.humanize(type);
  }

  sourceTypeLabel(type: string): string {
    const labels: Record<string, string> = {
      accounting_entry_line: 'Asiento contable',
      exogenous_generator: 'Generador de exógena',
      fiscal_rule: 'Regla fiscal',
      invoice: 'Factura',
      withholding_calculation: 'Cálculo de retención',
      fiscal_obligation: 'Obligación',
      tax_declaration_draft: 'Declaración',
      fiscal_close_session: 'Cierre',
      manual: 'Soporte manual',
    };
    return labels[type] || (type ? this.humanize(type) : 'Soporte manual');
  }

  /**
   * Borrador de declaración del periodo de una obligación: cierra el ciclo que
   * el recordatorio de la bitácora anuncia («preparar el reporte del periodo»).
   */
  canPrepareDeclaration(item: FiscalObligation): boolean {
    if (item.status === 'paid' || item.status === 'not_applicable') return false;
    return this.declarationTypeFor(item.type) !== null;
  }

  readonly exogenousRoute = '/admin/accounting/taxes/exogenous';

  /** H5: the exogenous screen needs its own read permission and a panel the guards accept. */
  canOpenExogenous(): boolean {
    if (!this.canOpenFixRoute(this.exogenousRoute)) return false;
    return (
      this.authFacade.isOwner() ||
      this.authFacade.hasAnyPermission(['exogenous:read', 'organization:exogenous:read'])
    );
  }

  isExogenousObligation(item: FiscalObligation): boolean {
    return item.type === 'exogenous_report';
  }

  exogenousQueryParams(item: FiscalObligation): Record<string, number> {
    return { year: item.period_year, ...this.storeParam() };
  }

  goToExogenous(item: FiscalObligation): void {
    void this.router.navigate([this.exogenousRoute], {
      queryParams: this.exogenousQueryParams(item),
    });
  }

  prepareDeclaration(item: FiscalObligation): void {
    const declarationType = this.declarationTypeFor(item.type);
    if (!declarationType) return;
    this.working.set(true);
    this.service
      .createDeclarationDraft(this.apiScope(), {
        declaration_type: declarationType,
        period_year: item.period_year,
        period_month: item.period_month ?? undefined,
        period_quarter: item.period_quarter ?? undefined,
        obligation_id: item.id,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success(
            'Borrador del periodo listo en Declaraciones',
          );
          this.loadDeclarations();
          this.loadObligations();
          this.loadOverview();
        },
        error: (err) =>
          this.presentOrHandle(err, 'No se pudo preparar la declaración'),
        complete: () => this.working.set(false),
      });
  }

  /** Equivalencia obligación DIAN → tipo de borrador de declaración. */
  declarationTypeFor(obligationType: string): string | null {
    const map: Record<string, string> = {
      vat_return: 'vat',
      inc_return: 'inc',
      withholding_return: 'withholding',
      reteiva_return: 'reteiva',
      reteica_return: 'reteica',
      ica_return: 'ica',
      // C2 (Parte C): la exógena se prepara solo en Contabilidad › Retenciones y declaraciones.
      income_tax_precierre: 'income_tax_precierre',
    };
    return map[obligationType] ?? null;
  }

  clearFocusedObligation(): void {
    this.focusedObligationId.set(null);
  }

  declarationLabel(type: string): string {
    const labels: Record<string, string> = {
      vat: 'IVA',
      withholding: 'Retención en la fuente',
      reteiva: 'Retención de IVA',
      reteica: 'Retención de ICA',
      ica: 'ICA',
      inc: 'INC',
      exogenous: 'Reporte anual a la DIAN (exógena)',
      income_tax_precierre: 'Pre-cierre de renta',
    };
    return labels[type] || this.humanize(type);
  }

  evidenceLabel(type: string): string {
    const labels: Record<string, string> = {
      manual_support: 'Soporte manual',
      declaration_pdf: 'PDF de la declaración',
      declaration_excel: 'Excel de la declaración',
      exogenous_txt: 'Archivo de exógena',
      payment_receipt: 'Comprobante de pago',
      bank_receipt: 'Comprobante bancario',
      approval_record: 'Registro de aprobación',
      dian_response: 'Respuesta de la DIAN',
      xml_signed: 'XML firmado',
      xml_response: 'Respuesta XML',
      zip_request: 'Paquete enviado',
      pdf: 'PDF',
      qr: 'Código QR',
      certificate: 'Certificado',
      test_set: 'Set de pruebas',
      resolution: 'Resolución',
    };
    return labels[type] || this.humanize(type);
  }

  eventLabel(type: string): string {
    const labels: Record<string, string> = {
      'fiscal.close.approved': 'Cierre aprobado',
      'fiscal.close.check_overridden': 'Validación del cierre aprobada manualmente',
      'fiscal.close.checks_run': 'Validaciones del cierre ejecutadas',
      'fiscal.close.closed': 'Cierre completado',
      'fiscal.close.created': 'Cierre creado',
      'fiscal.close.evidence_attached': 'Evidencia adjunta al cierre',
      'fiscal.close.reopened': 'Cierre reabierto',
      'fiscal.declaration.accepted': 'Declaración aceptada',
      'fiscal.declaration.approved': 'Declaración aprobada',
      'fiscal.declaration.evidence_attached': 'Evidencia adjunta a la declaración',
      'fiscal.declaration.recalculated': 'Declaración recalculada',
      'fiscal.declaration.rejected': 'Declaración rechazada',
      'fiscal.declaration.submitted': 'Declaración presentada',
      'fiscal.declaration.voided': 'Declaración anulada',
      'fiscal.evidence.attached': 'Evidencia adjuntada',
      'fiscal.obligation.evidence_attached': 'Evidencia adjunta a la obligación',
      'fiscal.obligation.generated': 'Obligaciones generadas',
      'fiscal.obligation.overdue': 'Obligación vencida',
      'fiscal.obligation.refreshed': 'Obligaciones actualizadas',
      'fiscal.obligation.status_changed': 'Estado de la obligación cambiado',
      fiscal_obligation_created: 'Obligación creada',
      pos_sale_without_fiscal_document: 'Venta POS sin documento fiscal',
    };
    return labels[type] || this.humanize(type.replace(/^fiscal\./, ''));
  }

  resourceLabel(type: string): string {
    const labels: Record<string, string> = {
      fiscal_obligation: 'Obligación',
      tax_declaration_draft: 'Declaración',
      fiscal_close_session: 'Cierre',
      fiscal_close_check: 'Check de cierre',
      fiscal_evidence: 'Evidencia',
    };
    return labels[type] || type;
  }

  actorLabel(item: FiscalOperationEvent): string {
    const actor = item.actor_user;
    if (!actor) return 'Sistema';
    const fullName = [actor.first_name, actor.last_name]
      .filter(Boolean)
      .join(' ');
    return fullName || actor.email || 'Usuario';
  }

  historyEntityLabel(item: FiscalOperationEvent): string {
    const entity = item.accounting_entity;
    const name = entity?.legal_name || entity?.name || entity?.tax_id;
    if (name && item.store?.name) return `${name} · ${item.store.name}`;
    return name || item.store?.name || 'Entidad fiscal';
  }

  uncoveredReason(item: FiscalOperationEvent): string {
    const reason = item.metadata?.['error'];
    return typeof reason === 'string' && reason.trim()
      ? reason
      : 'No se pudo crear el documento fiscal';
  }

  onUncoveredPageChange(page: number): void {
    this.uncoveredPage.set(page);
    this.loadUncoveredSales();
  }

  statusTransitionLabel(item: FiscalOperationEvent): string {
    const prev = item.previous_status
      ? this.statusLabel(item.previous_status)
      : '';
    const next = item.new_status ? this.statusLabel(item.new_status) : '';
    if (prev && next) return `${prev} → ${next}`;
    return next || prev || '-';
  }

  statusLabel(status: string): string {
    const labels: Record<string, string> = {
      pending: 'Pendiente',
      in_progress: 'En progreso',
      blocked: 'Bloqueada',
      ready: 'Lista',
      approved: 'Aprobada',
      submitted: 'Presentada',
      accepted: 'Aceptada',
      rejected: 'Rechazada',
      paid: 'Pagada',
      overdue: 'Vencida',
      draft: 'Borrador',
      calculating: 'Calculando',
      needs_review: 'Revisión',
      closed: 'Cerrado',
      checking: 'Validando',
      passed: 'OK',
      failed: 'Falla',
      warning: 'Alerta',
      active: 'Activa',
      voided: 'Anulada',
      cancelled: 'Cancelada',
      not_applicable: 'No aplica',
      manually_overridden: 'Aprobado manualmente',
      archived: 'Archivada',
      open: 'Abierto',
    };
    return labels[status] || this.humanize(status);
  }

  /** Theme hex per status group → soft-pill badge (table + item-list colorFn). */
  statusColor(status: string): string {
    const s = status.toLowerCase();
    if (
      ['accepted', 'approved', 'paid', 'passed', 'active', 'ready'].includes(s)
    ) {
      return '#16a34a';
    }
    if (['rejected', 'overdue', 'failed', 'blocked'].includes(s)) {
      return '#dc2626';
    }
    if (['warning', 'needs_review', 'submitted', 'checking'].includes(s)) {
      return '#d97706';
    }
    return '#6b7280';
  }

  /** BadgeVariant per status group → for `<app-badge>` in close/rules tabs. */
  statusVariant(status: string): BadgeVariant {
    const s = status.toLowerCase();
    if (
      ['accepted', 'approved', 'paid', 'passed', 'active', 'ready'].includes(s)
    ) {
      return 'success';
    }
    if (['rejected', 'overdue', 'failed', 'blocked'].includes(s)) {
      return 'error';
    }
    if (['warning', 'needs_review', 'submitted', 'checking'].includes(s)) {
      return 'warning';
    }
    return 'neutral';
  }

  private loadTab(tab: FiscalTab): void {
    if (tab === 'dashboard') return;
    if (tab === 'obligations') this.loadObligations();
    if (tab === 'declarations') this.loadDeclarations();
    if (tab === 'close') this.loadCloseSessions();
    if (tab === 'audit') {
      // Unified audit view: preload both sections so the internal
      // Evidencias ↔ Historial toggle is instant.
      this.loadEvidence();
      this.loadHistory();
      if (this.fiscalScope === 'store') this.loadUncoveredSales();
    }
    if (tab === 'evidence') this.loadEvidence();
    if (tab === 'history') this.loadHistory();
    // El tab 'rules' carga sus propios datos en <app-fiscal-rules-tab>.
  }

  private loadOverview(): void {
    this.loading.set(true);
    this.errorMessage.set(null);
    this.errorAction.set(null);
    this.errorMissing.set([]);
    this.service
      .getOverview(this.apiScope())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.overview.set(response.data),
        error: (err) => this.handleError('No se pudo cargar el resumen fiscal', err),
        complete: () => this.loading.set(false),
      });
  }

  private loadObligations(): void {
    this.service
      .listObligations(this.apiScope(), { limit: 50, ...this.storeParam() })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.obligations.set(response.data || []),
        error: (err) => this.handleError('No se pudieron cargar las obligaciones', err),
      });
  }

  private loadDeclarations(): void {
    this.service
      .listDeclarations(this.apiScope(), { limit: 50, ...this.storeParam() })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.declarations.set(response.data || []),
        error: (err) =>
          this.handleError('No se pudieron cargar las declaraciones', err),
      });
  }

  private loadCloseSessions(): void {
    this.service
      .listCloseSessions(this.apiScope(), this.storeParam())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.closeSessions.set(response.data || []),
        error: (err) => this.handleError('No se pudieron cargar los cierres', err),
      });
  }

  private loadEvidence(): void {
    this.service
      .listEvidence(this.apiScope(), this.storeParam())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.evidence.set(response.data || []),
        error: (err) => this.handleError('No se pudieron cargar las evidencias', err),
      });
  }

  private loadHistory(): void {
    this.service
      .listHistory(this.apiScope(), { limit: 50, ...this.storeParam() })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.history.set(response.data || []),
        error: (err) => this.handleError('No se pudo cargar el historial fiscal', err),
      });
  }

  private loadUncoveredSales(): void {
    const page = this.uncoveredPage();
    this.uncoveredLoading.set(true);
    this.service
      .listHistory('store', {
        event_type: POS_UNCOVERED_SALE_EVENT_TYPE,
        page,
        limit: this.uncoveredLimit,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (this.uncoveredPage() !== page) return;
          this.uncoveredSales.set(response.data || []);
          this.uncoveredTotal.set(response.meta.total);
          this.uncoveredLoading.set(false);
        },
        error: (err) => {
          if (this.uncoveredPage() !== page) return;
          this.uncoveredLoading.set(false);
          this.handleError('No se pudieron cargar las ventas sin documento fiscal', err);
        },
      });
  }

  private manualEvidencePayload(sourceType: string, sourceId: number) {
    return {
      evidence_type: 'manual_support',
      source_type: sourceType,
      source_id: sourceId,
      metadata: {
        captured_at: new Date().toISOString(),
        capture_mode: 'manual',
      },
    };
  }

  /**
   * Error de carga. Con el error original (`err`) se muestra el mensaje real
   * del código con su acción; sin él, el texto fijo de la pantalla.
   */
  private handleError(message: string, err?: unknown): void {
    this.showError(err, message);
    this.loading.set(false);
    this.working.set(false);
  }

  /**
   * Manejo de error de una operacion fiscal disparada por el usuario. Si el
   * error es traducible a requisitos fiscales, abre el modal compartido (con
   * CTA a la config correcta) y suprime el toast crudo; si no, cae al toast +
   * banner con el mensaje real del servidor (FQ2 · O-04), y solo si no hay
   * ninguno usa el texto fijo de la acción.
   */
  private presentOrHandle(err: unknown, message: string): void {
    this.loading.set(false);
    this.working.set(false);
    if (this.fiscalReq.presentFiscalError(err)) {
      return;
    }
    this.showError(err, message);
  }

  /**
   * FQ2 (RQ2.9) · Mensaje real del código (catálogo o servidor en español) con
   * su acción sugerida y su lista «qué falta»; el texto fijo solo si el error
   * no trae nada presentable. En 5xx el toast muestra el número de soporte.
   */
  private showError(err: unknown, fallback: string): void {
    const view = toApiErrorView(err, fallback);
    const action = view.suggestedAction;
    this.errorMessage.set(view.message);
    this.errorAction.set(action);
    this.errorMissing.set(view.missing);
    if (parseApiError(err).errorCode === 'FISCAL_STORE_REQUIRED_001') {
      // The message already explains it: take the person to the selector.
      this.focusStoreSelector();
    }
    this.toast.error(view.message, {
      action: action
        ? { label: action.label, onClick: () => void this.router.navigateByUrl(action.route) }
        : undefined,
      requestId: view.requestId ?? undefined,
    });
  }

  private apiScope(): FiscalApiScope {
    const routeScope = this.route.pathFromRoot
      .map((route) => route.snapshot.data['fiscalApiScope'])
      .find(
        (value) =>
          value === 'store' ||
          value === 'organization' ||
          value === 'platform',
      );
    return (routeScope as FiscalApiScope | undefined) ?? 'store';
  }

  private currentPeriod(): { period_year: number; period_month: number } {
    const now = new Date();
    return {
      period_year: now.getFullYear(),
      period_month: now.getMonth() + 1,
    };
  }
}
