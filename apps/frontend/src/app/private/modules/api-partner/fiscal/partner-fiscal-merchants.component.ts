import { HttpClient } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';

import { environment } from '../../../../../environments/environment';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { CardComponent } from '../../../../shared/components/card/card.component';
import { EmptyStateComponent } from '../../../../shared/components/empty-state/empty-state.component';
import { IconComponent } from '../../../../shared/components/icon/icon.component';
import { InputsearchComponent } from '../../../../shared/components/inputsearch/inputsearch.component';
import { StickyHeaderComponent } from '../../../../shared/components/sticky-header/sticky-header.component';

export interface PartnerFiscalMerchantRow {
  readonly id: number;
  readonly name: string;
  readonly legal_name: string | null;
  readonly nit: string | null;
  readonly dv: string | null;
}

interface MerchantsResponse {
  readonly data?: readonly PartnerFiscalMerchantRow[];
  readonly meta?: { readonly total?: number };
}

/**
 * «Configurar DIAN» of the partner app (C2b): the merchants of the partner's
 * organization, each one opening the shared DIAN console of super admin,
 * scoped by the backend to this organization.
 */
@Component({
  selector: 'app-partner-fiscal-merchants',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    RouterLink,
    StickyHeaderComponent,
    CardComponent,
    EmptyStateComponent,
    IconComponent,
    InputsearchComponent,
  ],
  template: `
    <div class="w-full">
      <app-sticky-header
        title="Configurar DIAN"
        subtitle="Facturación electrónica, documento soporte, nómina y documento equivalente de tus comercios"
        icon="shield-check"
      />

      <div class="space-y-3 p-2 md:p-4">
        <app-inputsearch
          placeholder="Buscar comercio por nombre o NIT"
          ariaLabel="Buscar comercio"
          (searchChange)="onSearch($event)"
        />

        <app-card>
          @if (error(); as message) {
            <p class="text-sm text-error" data-testid="partner-fiscal-error">
              {{ message }}
            </p>
          } @else if (loading()) {
            <p class="text-sm text-text-secondary">Cargando comercios…</p>
          } @else if (merchants().length === 0) {
            <app-empty-state
              icon="store"
              title="Sin comercios"
              description="Cuando agregues comercios a tu cuenta de aliado podrás configurar su facturación electrónica aquí."
              [showActionButton]="false"
            />
          } @else {
            <ul class="divide-y divide-border" data-testid="partner-fiscal-merchants">
              @for (merchant of merchants(); track merchant.id) {
                <li>
                  <a
                    [routerLink]="[merchant.id]"
                    class="flex items-center justify-between gap-3 py-3 hover:bg-surface-secondary"
                  >
                    <div class="min-w-0">
                      <p class="truncate font-medium text-text-primary">
                        {{ merchant.name }}
                      </p>
                      <p class="truncate text-sm text-text-secondary">
                        {{ merchant.legal_name || merchant.name }}
                        @if (merchant.nit) {
                          · NIT {{ merchant.nit }}@if (merchant.dv) {-{{ merchant.dv }}}
                        }
                      </p>
                    </div>
                    <span class="flex shrink-0 items-center gap-1 text-sm font-medium text-primary">
                      Configurar DIAN
                      <app-icon name="chevron-right" [size]="16" />
                    </span>
                  </a>
                </li>
              }
            </ul>
          }
        </app-card>
      </div>
    </div>
  `,
})
export class PartnerFiscalMerchantsComponent {
  private readonly http = inject(HttpClient);
  private readonly destroyRef = inject(DestroyRef);

  readonly merchants = signal<readonly PartnerFiscalMerchantRow[]>([]);
  readonly loading = signal(true);
  readonly error = signal<string | null>(null);

  private requestToken = 0;

  constructor() {
    this.load('');
  }

  onSearch(term: string): void {
    this.load(term.trim());
  }

  private load(q: string): void {
    const token = ++this.requestToken;
    this.loading.set(true);
    this.error.set(null);

    const params: Record<string, string> = { page: '1', limit: '100' };
    if (q) params['q'] = q;

    this.http
      .get<MerchantsResponse>(
        `${environment.apiUrl}/organization/api-partner/merchants`,
        { params },
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (token !== this.requestToken) return;
          this.merchants.set(response?.data ?? []);
          this.loading.set(false);
        },
        error: (err: unknown) => {
          if (token !== this.requestToken) return;
          this.merchants.set([]);
          this.error.set(parseApiError(err).userMessage);
          this.loading.set(false);
        },
      });
  }
}
