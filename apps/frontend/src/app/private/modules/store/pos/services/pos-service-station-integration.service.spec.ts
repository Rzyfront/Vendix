import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import type { CartItem } from '../models/cart.model';
import { PosServiceStationIntegrationService } from './pos-service-station-integration.service';

/** QUI-1357 — el motivo del precio cambiado llega a la cuenta de la estación. */
describe('PosServiceStationIntegrationService.mapCartToLines — motivo del precio', () => {
  const line = (extra: Record<string, unknown>): CartItem =>
    ({
      id: 'l1',
      product: { id: '7', name: 'Lavado' },
      quantity: 1,
      unitPrice: 25000,
      finalPrice: 25000,
      ...extra,
    }) as unknown as CartItem;

  const map = (item: CartItem) => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), { provide: AuthFacade, useValue: {} }],
    });
    return TestBed.inject(PosServiceStationIntegrationService).mapCartToLines([item]).lines;
  };

  it('envía el precio editado con su motivo completo', () => {
    const reason = 'x'.repeat(500);
    expect(map(line({ isPriceOverridden: true, priceOverrideReason: ` ${reason} ` }))).toEqual([
      { product_id: 7, quantity: 1, unit_price: 25000, price_override_reason: reason },
    ]);
  });

  it('sin precio editado no envía ni precio ni motivo', () => {
    expect(map(line({ priceOverrideReason: 'Viejo' }))).toEqual([{ product_id: 7, quantity: 1 }]);
  });
});
