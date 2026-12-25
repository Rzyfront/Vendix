import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';

import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  ToastService,
} from '../../../../../../../shared/components/index';
import { AddressMapPickerComponent } from '../../../../../ecommerce/components/address-map-picker/address-map-picker.component';
import { GeocodingService } from '../../../../../ecommerce/services/geocoding.service';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsService } from '../../../general/services/store-settings.service';
import { StoreShippingMethod } from '../../interfaces/shipping-methods.interface';
import { ShippingMethodsService } from '../../services/shipping-methods.service';

export interface OriginPoint {
  lat: number;
  lng: number;
}

interface StoreAddress {
  address_line1?: string;
  city?: string;
  state_province?: string;
}

/** El backend serializa DECIMAL como texto: se lleva a número. */
export function methodOrigin(method: StoreShippingMethod | null): OriginPoint | null {
  if (method?.origin_latitude == null || method.origin_longitude == null) return null;
  return { lat: Number(method.origin_latitude), lng: Number(method.origin_longitude) };
}

/**
 * Punto de salida de un método (QUI-1373): se busca, se toma de la tienda o se
 * marca en el mapa, y se guarda por su cuenta. Con `activate_distance`, además
 * enciende el cobro por distancia en el mismo guardado.
 */
@Component({
  selector: 'app-shipping-origin',
  standalone: true,
  imports: [AddressMapPickerComponent, ButtonComponent, IconComponent, InputComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-3">
      <form class="flex items-end gap-2" (submit)="$event.preventDefault(); search()">
        <app-input
          class="min-w-0 flex-1"
          label="Dirección"
          placeholder="Calle 10 # 5-20, Medellín"
          (inputChange)="query.set($event)"
        />
        <app-button type="submit" variant="outline" [loading]="locating()" [disabled]="query().trim().length < 3">
          Buscar
        </app-button>
      </form>

      <div>
        <app-button size="sm" variant="ghost" [disabled]="locating()" (clicked)="useStoreAddress()">
          <app-icon slot="icon" name="store" [size]="14" />
          Usar la dirección de la tienda
        </app-button>
      </div>

      @if (notice()) {
        <p class="text-xs text-text-secondary" role="status">{{ notice() }}</p>
      }

      <app-address-map-picker hintPosition="none" [center]="point()" (located)="pick($event)" />

      <div class="flex items-center justify-between gap-3">
        <p class="text-xs text-text-secondary">
          {{ point() ? 'Mueve el marcador si hace falta' : 'Toca el mapa para marcar el punto' }}
        </p>
        <app-button [disabled]="!can_save()" [loading]="saving()" (clicked)="save()">
          {{ activate_distance() ? 'Guardar y activar' : 'Guardar punto' }}
        </app-button>
      </div>
    </div>
  `,
})
export class ShippingOriginComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly shipping = inject(ShippingMethodsService);
  private readonly geocoding = inject(GeocodingService);
  private readonly settings = inject(StoreSettingsService);
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);

  readonly method = input.required<StoreShippingMethod>();
  readonly activate_distance = input(false);
  readonly saved = output<StoreShippingMethod>();

  private readonly saved_point = computed(() => methodOrigin(this.method()), {
    equal: (a, b) => a?.lat === b?.lat && a?.lng === b?.lng,
  });
  /** Punto en pantalla; vuelve al guardado si el método se recarga con otro. */
  readonly point = linkedSignal<OriginPoint | null>(() => this.saved_point());
  readonly query = signal('');
  readonly notice = signal('');
  readonly locating = signal(false);
  readonly saving = signal(false);

  readonly can_save = computed(() => {
    const point = this.point();
    if (!point) return false;
    if (this.activate_distance()) return true;
    const saved = this.saved_point();
    return point.lat !== saved?.lat || point.lng !== saved?.lng;
  });

  pick(point: OriginPoint): void {
    this.point.set({ lat: point.lat, lng: point.lng });
    this.notice.set('');
  }

  async search(): Promise<void> {
    const query = this.query().trim();
    if (query.length >= 3) await this.locate(query);
  }

  async useStoreAddress(): Promise<void> {
    if (this.locating()) return;
    this.locating.set(true);
    try {
      const address = await this.storeAddress();
      const line = address?.address_line1?.trim();
      if (!address || !line) {
        this.notice.set('Tu tienda no tiene dirección guardada. Búscala o marca el mapa.');
        return;
      }
      await this.locate(line, {
        city: address.city || undefined,
        state: address.state_province || undefined,
      });
    } catch {
      this.notice.set('No pudimos leer la dirección de la tienda. Búscala o marca el mapa.');
    } finally {
      this.locating.set(false);
    }
  }

  /**
   * El supervisor puede cambiar envíos pero no leer la configuración general:
   * para él sirve la dirección que ya trajo su sesión.
   */
  private async storeAddress(): Promise<StoreAddress | undefined> {
    try {
      const response = await firstValueFrom(this.settings.getSettings());
      return response?.data?.services?.local_address;
    } catch (error) {
      const address: StoreAddress | undefined =
        this.auth.storeSettings()?.services?.local_address;
      if (!address?.address_line1) throw error;
      return address;
    }
  }

  private async locate(query: string, place?: { city?: string; state?: string }): Promise<void> {
    this.locating.set(true);
    this.notice.set('');
    try {
      const found = await firstValueFrom(this.geocoding.forward(query, place));
      if (found.lat == null || found.lng == null) {
        this.notice.set('No encontramos esa dirección. Marca el punto en el mapa.');
        return;
      }
      this.point.set({ lat: Number(found.lat), lng: Number(found.lng) });
      if (found.precision && found.precision !== 'exact') {
        this.notice.set('Ubicación aproximada: ajusta el marcador.');
      }
    } catch {
      this.notice.set('No pudimos buscar la dirección. Marca el punto en el mapa.');
    } finally {
      this.locating.set(false);
    }
  }

  save(): void {
    const point = this.point();
    if (!point || this.saving()) return;
    this.saving.set(true);
    this.shipping
      .updateStoreShippingMethod(this.method().id, {
        origin_latitude: point.lat,
        origin_longitude: point.lng,
        ...(this.activate_distance() ? { distance_pricing_enabled: true } : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (method) => {
          this.saving.set(false);
          this.toast.show({
            variant: 'success',
            description: this.activate_distance()
              ? 'Cobro por distancia activado'
              : 'Punto de salida guardado',
          });
          this.saved.emit(method);
        },
        error: (err: unknown) => {
          this.saving.set(false);
          const reason = err instanceof Error && err.message ? `: ${err.message}` : '';
          this.toast.show({
            variant: 'error',
            description: `No se pudo guardar el punto de salida${reason}`,
          });
        },
      });
  }
}
