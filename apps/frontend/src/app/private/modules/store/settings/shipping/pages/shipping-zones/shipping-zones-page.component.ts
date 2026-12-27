import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import { catchError, map, of } from 'rxjs';

import { StickyHeaderComponent } from '../../../../../../../shared/components/index';
import { ShippingZonesManagerComponent } from '../../components/shipping-zones-manager/shipping-zones-manager.component';
import { StoreShippingMethod } from '../../interfaces/shipping-methods.interface';
import { ShippingMethodsService } from '../../services/shipping-methods.service';

/** «Gestionar zonas»: todas las zonas con las tarifas de todos los métodos. */
@Component({
  selector: 'app-shipping-zones-page',
  standalone: true,
  imports: [ShippingZonesManagerComponent, StickyHeaderComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-sticky-header
      title="Zonas de envío"
      subtitle="A dónde envías y cuánto cobras"
      icon="map-pin"
      variant="glass"
      [showBackButton]="true"
      [backRoute]="back_route()"
    />
    <div class="mx-4 my-4 md:mx-0">
      <app-shipping-zones-manager [methods]="methods()" />
    </div>
  `,
})
export class ShippingZonesPageComponent {
  private readonly route = inject(ActivatedRoute);

  readonly methods = toSignal(
    inject(ShippingMethodsService)
      .getStoreShippingMethods()
      .pipe(catchError(() => of([] as StoreShippingMethod[]))),
    { initialValue: [] as StoreShippingMethod[] },
  );

  private readonly from_method = toSignal(
    this.route.queryParamMap.pipe(map((params) => Number(params.get('metodo')) || null)),
    { initialValue: null },
  );

  /** Se vuelve a donde se abrió: el método o la lista. */
  readonly back_route = computed(() => {
    const id = this.from_method();
    return ['/admin/settings/shipping', ...(id ? [String(id)] : [])];
  });
}
