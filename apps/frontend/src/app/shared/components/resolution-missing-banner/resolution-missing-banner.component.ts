import { Component, computed, inject } from '@angular/core';
import { RouterModule } from '@angular/router';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { catchError, map, of, switchMap } from 'rxjs';

import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { DianConfigApiService } from '../../services/dian/dian-config-api.service';
import type { ResolutionsInUseResponse } from '../dian/resolutions-in-use.util';
import { IconComponent } from '../icon/icon.component';
import { DismissibleBannerComponent } from '../dismissible-banner/dismissible-banner.component';
import { DAY_MS } from '../dismissible-banner/banner-dismiss.service';

export const RESOLUTION_MISSING_BANNER_ID = 'resolution-missing';

export const RESOLUTION_MISSING_TITLE =
  'Tu tienda no tiene una resolución de facturación vigente';
export const RESOLUTION_MISSING_DETAIL_ORGANIZATION =
  'Sin una resolución asignada y vigente no podrás emitir facturas electrónicas. ' +
  'Pide a la organización que registre o renueve la resolución y la asigne a esta tienda (Facturación → Resoluciones).';
export const RESOLUTION_MISSING_DETAIL_STORE =
  'Sin una resolución vigente no podrás emitir facturas electrónicas. Registra la nueva resolución de la DIAN antes de vender.';

/**
 * QUI-1141 · Warns a store, before it tries to invoice, that it has no valid
 * sales-invoice resolution: the old one expired or ran out (its DIAN range is
 * used up, reported as `exhausted` by `resolutions/in-use`) and the new one
 * was not registered (store scope) or not assigned to this store (organization
 * scope, including stores that never invoiced).
 *
 * Only for stores with electronic invoicing ACTIVE and a user that can write
 * invoicing (register resolutions); it reads the same `resolutions/in-use` selection the numbering
 * generator uses. It can be snoozed for a day, never silenced forever.
 */
@Component({
  selector: 'app-resolution-missing-banner',
  standalone: true,
  imports: [RouterModule, IconComponent, DismissibleBannerComponent],
  template: `
    @if (visible()) {
      <app-dismissible-banner
        [bannerId]="bannerId"
        icon="alert-triangle"
        closeLabel="Ocultar aviso de resolución"
        [version]="dismissVersion()"
        [title]="title"
        [detail]="detail()"
        tone="warning"
        role="alert"
        [allowForever]="false"
        [snooze]="snoozeMs"
      >
        @if (!isOrgScope()) {
          <a class="resolution-banner__cta" routerLink="/admin/invoicing/resolutions">
            Registrar resolución
            <app-icon name="chevron-right" [size]="14" />
          </a>
        }
      </app-dismissible-banner>
    }
  `,
  styles: [
    `
      .resolution-banner__cta {
        display: inline-flex;
        align-items: center;
        gap: 0.35rem;
        min-height: 2.5rem;
        color: var(--color-primary);
        font-weight: 600;
        font-size: 0.85rem;
        text-decoration: none;
        white-space: nowrap;
      }

      .resolution-banner__cta:focus-visible {
        outline: 2px solid var(--color-primary);
        outline-offset: 2px;
      }
    `,
  ],
})
export class ResolutionMissingBannerComponent {
  private readonly authFacade = inject(AuthFacade);
  private readonly dianApi = inject(DianConfigApiService);

  readonly bannerId = RESOLUTION_MISSING_BANNER_ID;
  readonly title = RESOLUTION_MISSING_TITLE;
  readonly snoozeMs = DAY_MS;

  readonly isOrgScope = computed(() => this.authFacade.fiscalScope() === 'ORGANIZATION');

  readonly detail = computed(() =>
    this.isOrgScope() ? RESOLUTION_MISSING_DETAIL_ORGANIZATION : RESOLUTION_MISSING_DETAIL_STORE,
  );

  /** Store to check, or `null` when the notice does not apply. */
  private readonly storeToCheck = computed<number | null>(() => {
    if (this.authFacade.selectedAppType() !== 'STORE_ADMIN') return null;
    if (this.authFacade.fiscalStatus()?.invoicing?.state !== 'ACTIVE') return null;
    // Solo quien puede registrar la resolución (`invoicing:write`): el cajero
    // lee la config DIAN para facturar, pero no gestiona resoluciones.
    if (!this.authFacade.userPermissions().includes('invoicing:write')) return null;
    const storeId = Number(this.authFacade.userStore()?.id);
    return Number.isInteger(storeId) && storeId > 0 ? storeId : null;
  });

  private readonly inUse = toSignal(
    toObservable(this.storeToCheck).pipe(
      switchMap((storeId) =>
        storeId === null
          ? of(null)
          : this.dianApi.getResolutionsInUse().pipe(
              map((res) => (res?.data ?? null) as ResolutionsInUseResponse | null),
              // The notice never gets in the way: an error just hides it.
              catchError(() => of(null)),
            ),
      ),
    ),
    { initialValue: null },
  );

  readonly visible = computed(() => {
    if (this.storeToCheck() === null) return false;
    const item = this.inUse()?.items?.find((i) => i.document_type === 'sales_invoice');
    if (!item) return false;
    if (item.source === 'none') return true;
    // Selected but used up: the generator stops dead on a DIAN range.
    return item.source === 'resolution' && !item.is_internal_series && item.exhausted === true;
  });

  /** Per store: dismissing it in one store does not hide it in another. */
  readonly dismissVersion = computed(() => `store:${this.storeToCheck() ?? ''}`);
}
