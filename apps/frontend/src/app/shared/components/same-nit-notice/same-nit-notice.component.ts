import { HttpClient, HttpParams } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  Injector,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { Observable, catchError, map, of, startWith, switchMap, timer } from 'rxjs';

import { environment } from '../../../../environments/environment';
import { EnvironmentSwitchService } from '../../../core/services/environment-switch.service';
import { AlertBannerComponent } from '../alert-banner/alert-banner.component';
import { ButtonComponent } from '../button/button.component';
import {
  FISCAL_SCOPE_ROUTE,
  SAME_NIT_GUIDE_PARAMS,
  type SameNitCheck,
  type SameNitContext,
} from './same-nit.model';

const CHECK_DELAY_MS = 500;
/** Con menos dígitos la persona todavía está escribiendo. */
const MIN_NIT_DIGITS = 6;

/**
 * QUI-1451 · Avisa que otra tienda de la organización ya usa el NIT, explica
 * por qué no se puede activar dos veces y ofrece los dos caminos. Es solo un
 * aviso: quien rechaza es el servidor (`FISCAL_NIT_DUPLICATE`), así que si la
 * consulta falla no se muestra nada.
 */
@Component({
  selector: 'app-same-nit-notice',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AlertBannerComponent, ButtonComponent],
  template: `
    @if (visible(); as check) {
      <app-alert-banner
        variant="warning"
        icon="store"
        [heading]="
          'Este NIT ya lo usa ' +
          (check.store_name ? 'la tienda ' + check.store_name : 'otra de tus tiendas')
        "
        data-testid="same-nit-notice"
      >
        <p>
          Ante la DIAN, un NIT es una sola empresa, y tus tiendas son sus
          establecimientos. Por eso se configura una sola vez, en la
          organización, y cada tienda recibe su propia numeración.
        </p>
        @if (!check.can_configure_organization) {
          <p class="mt-2" data-testid="same-nit-managers">
            Tu usuario no puede configurar la organización.
            @if (check.organization_managers.length) {
              Pídeselo a {{ check.organization_managers.join(', ') }}.
            } @else {
              Pídeselo al dueño de la cuenta.
            }
          </p>
        }
        @if (switchError()) {
          <p class="mt-2 font-semibold" data-testid="same-nit-switch-error">
            No pudimos abrir el panel de la organización. Entra desde tu menú de
            usuario y busca Configuración › Modo fiscal.
          </p>
        }
        <div bannerActions class="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          @if (check.can_configure_organization) {
            <app-button
              variant="primary"
              size="sm"
              customClasses="min-h-11"
              data-testid="same-nit-go-organization"
              [loading]="switching()"
              [disabled]="switching()"
              (clicked)="goToOrganization()"
            >
              Mis tiendas usan el mismo NIT
            </app-button>
          }
          <app-button
            variant="outline"
            size="sm"
            customClasses="min-h-11"
            data-testid="same-nit-correct"
            [disabled]="switching()"
            (clicked)="correct.emit()"
          >
            Esta tienda tiene otro NIT
          </app-button>
        </div>
      </app-alert-banner>
    }
  `,
})
export class SameNitNoticeComponent {
  // Perezoso: el formulario que lo monta se usa también sin cliente HTTP ni sesión.
  private readonly injector = inject(Injector);

  readonly nit = input<string | null | undefined>('');
  /** `null` = no revisar (solo lectura, o la identidad es de la organización). */
  readonly context = input<SameNitContext | null>(null);
  /**
   * Se va a CREAR una configuración DIAN. El servidor la rechaza aunque la
   * tienda ya tenga ese NIT en otra; editar la que ya lo tiene sí se permite.
   */
  readonly creating = input(false);

  /** «Esta tienda tiene otro NIT»: quien lo monta lleva al campo. */
  readonly correct = output<void>();

  readonly switching = signal(false);
  readonly switchError = signal(false);

  private readonly url = computed(() => {
    const context = this.context();
    const nit = (this.nit() ?? '').replace(/\D/g, '');
    if (!context || nit.length < MIN_NIT_DIGITS) return null;
    let params = new HttpParams().set('nit', nit);
    if (context.scope === 'organization' && context.storeId) {
      params = params.set('store_id', context.storeId);
    }
    return `${environment.apiUrl}/${context.scope}/settings/fiscal-data/nit-check?${params}`;
  });

  private readonly check = toSignal(
    toObservable(this.url).pipe(
      switchMap((url) =>
        // `startWith(null)`: al cambiar el NIT, el aviso del anterior desaparece.
        url
          ? timer(CHECK_DELAY_MS).pipe(
              switchMap(() => this.read(url)),
              startWith(null),
            )
          : of(null),
      ),
    ),
    { initialValue: null },
  );

  readonly visible = computed(() => {
    const check = this.check();
    if (!check?.in_use) return null;
    return check.configured_here && !this.creating() ? null : check;
  });

  private read(url: string): Observable<SameNitCheck | null> {
    // La tienda envuelve la respuesta en `data`; la organización la da plana.
    return this.injector
      .get(HttpClient)
      .get<SameNitCheck | { data: SameNitCheck }>(url)
      .pipe(
        map((response) => ('data' in response ? response.data : response)),
        catchError(() => of(null)),
      );
  }

  async goToOrganization(): Promise<void> {
    if (this.switching()) return;
    this.switchError.set(false);
    this.switching.set(true);
    try {
      const opened =
        this.context()?.scope === 'organization'
          ? await this.injector
              .get(Router)
              .navigate([FISCAL_SCOPE_ROUTE], { queryParams: SAME_NIT_GUIDE_PARAMS })
          : await this.injector
              .get(EnvironmentSwitchService)
              .performEnvironmentSwitch(
                'ORG_ADMIN',
                undefined,
                FISCAL_SCOPE_ROUTE,
                SAME_NIT_GUIDE_PARAMS,
              );
      if (!opened) this.switchError.set(true);
    } catch {
      this.switchError.set(true);
    } finally {
      this.switching.set(false);
    }
  }
}
