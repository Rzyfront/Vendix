import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { map } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { toApiErrorView } from '../../../../../../core/utils/api-error-view';
import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  IconComponent,
} from '../../../../../../shared/components/index';
import { BadgeComponent } from '../../../../../../shared/components/badge/badge.component';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';
import { DianNumberingRangePanelComponent } from '../../../../../../shared/components/dian';
import { FiscalEstablishmentDocumentsComponent } from '../../../../../../shared/components/dian/fiscal-establishment/fiscal-establishment-documents.component';
import {
  FISCAL_AXIS_LABELS,
  addressLine,
  fiscalStatusView,
} from '../../../../../../shared/components/dian/fiscal-establishment/fiscal-establishment.util';
import {
  DianConfigApiService,
  type FiscalDocumentAxis,
  type FiscalEstablishmentsResponse,
  type NumberedAxis,
} from '../../../../../../shared/services/dian';
import { OrgSupportDocumentSetupComponent } from '../dian-config/org-support-document-setup.component';

/**
 * QUI-1451 · Como dueño de varias tiendas con un solo NIT, veo en un lugar cómo
 * van factura, documento soporte y nómina, y qué le falta a cada tienda.
 */
@Component({
  selector: 'app-org-establishments',
  standalone: true,
  imports: [
    AlertBannerComponent,
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    DianNumberingRangePanelComponent,
    EmptyStateComponent,
    FiscalEstablishmentDocumentsComponent,
    IconComponent,
    OrgSupportDocumentSetupComponent,
    RouterLink,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex w-full flex-col gap-4 p-2 md:p-4">
      @if (error(); as message) {
        <app-empty-state
          mode="error"
          title="No pudimos cargar los establecimientos"
          [description]="message"
          (retry)="load()"
        />
      } @else if (!data()) {
        <p class="py-10 text-center text-sm text-text-secondary" role="status">
          Cargando establecimientos…
        </p>
      } @else if (data()?.fiscal_scope !== 'ORGANIZATION') {
        <app-empty-state
          title="Cada tienda factura con su propio NIT"
          description="La facturación se configura dentro de cada tienda."
          icon="store"
          [showActionButton]="false"
        />
      } @else {
        @if (showOffer() && highlighted(); as store) {
          <app-alert-banner
            variant="info"
            icon="store"
            [heading]="'Agrega «' + store.store_name + '» como establecimiento'"
          >
            Asígnale su numeración aquí abajo o tráela de la DIAN.
          </app-alert-banner>
        }

        <section class="flex flex-col gap-3" aria-labelledby="org-documents-title">
          <div>
            <h2 id="org-documents-title" class="text-base font-semibold text-text-primary">
              Documentos de la organización
            </h2>
            <p class="text-sm text-text-secondary">
              El certificado de firma se sube una sola vez y sirve para los tres.
            </p>
          </div>
          <div class="grid grid-cols-1 gap-3 md:grid-cols-3">
            @for (document of documents(); track document.axis) {
              <app-card [responsive]="true" [fullHeight]="true">
                <div
                  class="flex h-full flex-col gap-2"
                  [attr.data-testid]="'org-document-' + document.axis"
                >
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <h3 class="text-sm font-semibold text-text-primary">{{ document.label }}</h3>
                    <app-badge [variant]="document.view.variant" size="xs">
                      {{ document.view.label }}
                    </app-badge>
                  </div>
                  <p class="flex-1 text-sm text-text-secondary">{{ document.view.next }}</p>
                  @if (canWrite()) {
                    @if (document.axis === 'support_document') {
                      <app-org-support-document-setup
                        [label]="document.action"
                        [iconOnlyMobile]="false"
                        (closed)="load()"
                      />
                    } @else {
                      <app-button
                        size="sm"
                        variant="outline"
                        customClasses="min-h-11"
                        [ariaLabel]="document.action + ' ' + document.label"
                        (clicked)="open(document.axis)"
                      >
                        {{ document.action }}
                      </app-button>
                    }
                  }
                </div>
              </app-card>
            }
          </div>
        </section>

        @if (canWrite() && importable().length) {
          <app-card [responsive]="true">
            <section class="flex flex-col gap-3" aria-labelledby="org-import-title">
              <div>
                <h2 id="org-import-title" class="text-base font-semibold text-text-primary">
                  Traer numeraciones de la DIAN
                </h2>
                <p class="text-sm text-text-secondary">
                  Consúltalas una vez y elige a qué tienda va cada una. Cada
                  numeración es de una sola tienda.
                </p>
              </div>
              <div class="flex flex-wrap gap-2">
                @for (option of importable(); track option.axis) {
                  <app-button
                    size="sm"
                    customClasses="min-h-11"
                    [variant]="importing() === option.axis ? 'primary' : 'outline'"
                    [disabled]="applyingNumbering()"
                    (clicked)="toggleImport(option.axis)"
                  >
                    {{ option.label }}
                  </app-button>
                }
              </div>
              <!-- Un panel por documento: al cambiar no quedan filas del anterior -->
              @for (configId of importConfigIds(); track configId) {
                <app-dian-numbering-range-panel
                  [configId]="configId"
                  (changed)="load()"
                />
              }
            </section>
          </app-card>
        }

        <section class="flex flex-col gap-3" aria-labelledby="org-stores-title">
          <div>
            <h2 id="org-stores-title" class="text-base font-semibold text-text-primary">
              Establecimientos
            </h2>
            <p class="text-sm text-text-secondary">{{ summary() }}</p>
          </div>
          @if (establishments().length) {
            <div class="grid grid-cols-1 gap-3 lg:grid-cols-2">
              @for (store of establishments(); track store.store_id) {
                <app-card [responsive]="true" [fullHeight]="true">
                  <div class="flex flex-col gap-3" data-testid="establishment">
                    <div class="flex items-start gap-2">
                      <app-icon name="store" [size]="16" class="mt-0.5 shrink-0 text-primary" />
                      <div class="min-w-0">
                        <h3 class="text-sm font-semibold text-text-primary break-words">
                          {{ store.store_name }}
                        </h3>
                        <p class="text-sm text-text-secondary break-words">{{ address(store) }}</p>
                        @if (canWrite() && !store.address) {
                          <a
                            routerLink="/admin/stores"
                            class="inline-flex min-h-11 items-center text-sm font-medium text-primary underline"
                            data-testid="fix-address"
                            >Corregir en Tiendas</a
                          >
                        }
                      </div>
                    </div>
                    <app-fiscal-establishment-documents
                      [documents]="store.documents"
                      [organization]="data()!.documents"
                      [assignTo]="canWrite() ? store.store_id : null"
                    />
                  </div>
                </app-card>
              }
            </div>
          } @else {
            <app-empty-state
              title="Aún no tienes tiendas"
              description="Cuando crees una, aparecerá aquí para asignarle su numeración."
              icon="store"
              size="sm"
              [showActionButton]="false"
            />
          }
        </section>
      }
    </div>
  `,
})
export class OrgEstablishmentsComponent {
  private readonly api = inject(DianConfigApiService);
  private readonly auth = inject(AuthFacade);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);

  readonly data = signal<FiscalEstablishmentsResponse | null>(null);
  readonly error = signal<string | null>(null);
  readonly importing = signal<NumberedAxis | null>(null);
  readonly address = addressLine;

  readonly canWrite = computed(() =>
    this.auth.hasPermission('organization:invoicing:dian:write'),
  );

  /** Tienda recién creada, si se llega desde «Agregar establecimiento». */
  private readonly highlightedId = toSignal(
    this.route.queryParamMap.pipe(
      map((params) => Number(params.get('establishment_store_id')) || null),
    ),
    { initialValue: null as number | null },
  );
  readonly highlighted = computed(
    () =>
      this.data()?.establishments.find(
        (store) => store.store_id === this.highlightedId(),
      ) ?? null,
  );
  /** El aviso se va solo en cuanto la tienda ya tiene su numeración de factura. */
  readonly showOffer = computed(
    () =>
      this.highlighted()?.documents.some(
        (document) =>
          document.axis === 'invoicing' && document.state !== 'ready',
      ) ?? false,
  );

  readonly documents = computed(() =>
    (this.data()?.documents ?? []).map((document) => ({
      ...document,
      label: FISCAL_AXIS_LABELS[document.axis],
      view: fiscalStatusView(document),
      action:
        document.status === 'enabled'
          ? 'Ver'
          : document.next_step === 'start'
            ? 'Activar'
            : 'Continuar',
    })),
  );

  /** La nómina no usa numeración de la DIAN. */
  readonly importable = computed(() =>
    this.documents().flatMap((document) =>
      document.axis !== 'payroll' && document.config_id !== null
        ? [
            {
              axis: document.axis,
              label: document.label,
              config_id: document.config_id,
            },
          ]
        : [],
    ),
  );
  readonly importConfigId = computed(
    () =>
      this.importable().find((option) => option.axis === this.importing())
        ?.config_id ?? null,
  );

  readonly importConfigIds = computed(() => {
    const id = this.importConfigId();
    return id === null ? [] : [id];
  });
  private readonly rangePanel = viewChild(DianNumberingRangePanelComponent);
  /** Mientras se guardan numeraciones no se cambia de documento. */
  readonly applyingNumbering = computed(
    () => this.rangePanel()?.applying() ?? false,
  );

  /** La recién creada primero; el resto, en el orden que llega (por nombre). */
  readonly establishments = computed(() => {
    const list = this.data()?.establishments ?? [];
    const first = this.highlighted();
    return first ? [first, ...list.filter((store) => store !== first)] : list;
  });

  readonly summary = computed(() => {
    const list = this.establishments();
    const ready = list.filter((store) =>
      store.documents.some(
        (document) => document.axis === 'invoicing' && document.can_issue,
      ),
    ).length;
    return `${ready} de ${list.length} ${list.length === 1 ? 'tienda ya puede' : 'tiendas ya pueden'} facturar.`;
  });

  constructor() {
    this.load();
  }

  load(): void {
    this.error.set(null);
    this.api
      .getEstablishments()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.data.set(response.data ?? null),
        error: (error: unknown) =>
          this.error.set(
            toApiErrorView(error, 'Inténtalo de nuevo en un momento.').message,
          ),
      });
  }

  open(axis: FiscalDocumentAxis): void {
    void this.router.navigate([
      axis === 'payroll'
        ? '/admin/invoicing/dian-config/payroll'
        : '/admin/invoicing/activation',
    ]);
  }

  toggleImport(axis: NumberedAxis): void {
    this.importing.set(this.importing() === axis ? null : axis);
  }
}
