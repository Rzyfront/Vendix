import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideMockActions } from '@ngrx/effects/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { Action } from '@ngrx/store';
import { Observable, lastValueFrom, of, throwError } from 'rxjs';
import { toArray } from 'rxjs/operators';

import { CustomerAcquisitionEffects } from './customer-acquisition.effects';
import * as AcquisitionActions from './customer-acquisition.actions';
import {
  selectDateRange,
  selectGranularity,
} from './customer-acquisition.selectors';
import { AnalyticsService } from '../../../services/analytics.service';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';

/**
 * QUI-627 — la dona «Canales de Adquisición» y las tarjetas salen del endpoint
 * real `GET /store/analytics/customers/channels`, nunca de datos de ejemplo.
 */
describe('CustomerAcquisitionEffects.loadChannels$ (QUI-627)', () => {
  let actions$: Observable<Action>;
  let effects: CustomerAcquisitionEffects;
  let getCustomersChannels: jasmine.Spy;

  const DATE_RANGE = {
    start_date: '2026-07-01',
    end_date: '2026-07-31',
    preset: 'thisMonth' as const,
  };

  const NOTE =
    'Canal de la primera compra (aproximación): no hay campo de origen del cliente';

  const PAYLOAD = {
    summary: {
      total_customers: 120,
      total_new_customers: 7,
      total_orders: 8,
      total_revenue: 400000,
      balances: { total_customers: 120 },
      flows: {
        new_customers: 7,
        previous_new_customers: 4,
        new_customers_growth: 75,
        acquired_customers: 4,
        linked_without_purchase: 4,
        orders: 8,
        revenue: 400000,
      },
      dominant_channel: 'ecommerce',
    },
    channels: [
      {
        channel: 'ecommerce',
        customers: 3,
        orders: 5,
        revenue: 300000,
        customers_percentage: 37.5,
        orders_percentage: 62.5,
        revenue_percentage: 75,
        percentage: 37.5,
      },
      {
        channel: 'pos',
        customers: 1,
        orders: 3,
        revenue: 100000,
        customers_percentage: 12.5,
        orders_percentage: 37.5,
        revenue_percentage: 25,
        percentage: 12.5,
      },
      {
        channel: 'no_purchase',
        customers: 4,
        orders: 0,
        revenue: 0,
        customers_percentage: 50,
        orders_percentage: 0,
        revenue_percentage: 0,
        percentage: 50,
      },
    ],
    acquisition_basis: {
      method: 'first_completed_sale',
      approximation: true,
      note: NOTE,
    },
  };

  // Flujo frío con una sola acción: el efecto completa y se recogen todas sus salidas.
  const run = (): Promise<Action[]> =>
    lastValueFrom(effects.loadChannels$.pipe(toArray()));

  beforeEach(() => {
    actions$ = of(AcquisitionActions.loadAcquisitionChannels());
    getCustomersChannels = jasmine.createSpy('getCustomersChannels');

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        CustomerAcquisitionEffects,
        provideMockActions(() => actions$),
        provideMockStore({
          selectors: [
            { selector: selectDateRange, value: DATE_RANGE },
            { selector: selectGranularity, value: 'day' },
          ],
        }),
        { provide: AnalyticsService, useValue: { getCustomersChannels } },
        { provide: ToastService, useValue: { error: jasmine.createSpy('error') } },
      ],
    });
    effects = TestBed.inject(CustomerAcquisitionEffects);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('llama al endpoint real con el rango y mapea canales, resumen y nota de aproximación', async () => {
    getCustomersChannels.and.returnValue(of({ success: true, data: PAYLOAD }));

    const emitted = await run();

    expect(getCustomersChannels).toHaveBeenCalledOnceWith({
      date_range: DATE_RANGE,
    });
    expect(emitted.length).toBe(1);
    const action = emitted[0] as unknown as Record<string, any>;
    expect(action['type']).toBe(AcquisitionActions.loadAcquisitionChannelsSuccess.type);

    const channels = action['channels'] as Array<Record<string, unknown>>;
    expect(channels.map((c) => c['channel'])).toEqual([
      'ecommerce',
      'pos',
      'no_purchase',
    ]);
    expect(channels.map((c) => c['label'])).toEqual([
      'Tienda online',
      'POS',
      'Sin compra',
    ]);
    expect(channels[0]).toEqual(
      jasmine.objectContaining({
        customers: 3,
        customers_percentage: 37.5,
        orders: 5,
        orders_percentage: 62.5,
        revenue: 300000,
        revenue_percentage: 75,
      }),
    );
    // Ni rastro de los canales de ejemplo que pintaba el mock.
    expect(JSON.stringify(action)).not.toContain('Organic Search');
    expect(JSON.stringify(action)).not.toContain('Paid Ads');

    expect(action['summary']).toEqual({
      newCustomers: 7,
      totalCustomersAtClose: 120,
      newCustomersGrowth: 75,
      acquiredCustomers: 4,
      linkedWithoutPurchase: 4,
      dominantChannel: 'ecommerce',
      dominantChannelLabel: 'Tienda online',
    });
    expect(action['note']).toBe(NOTE);
  });

  it('crecimiento sin base llega como null (la tarjeta dice «sin base de comparación»)', async () => {
    getCustomersChannels.and.returnValue(
      of({
        success: true,
        data: {
          ...PAYLOAD,
          summary: {
            ...PAYLOAD.summary,
            dominant_channel: null,
            flows: { ...PAYLOAD.summary.flows, new_customers_growth: null },
          },
        },
      }),
    );

    const action = (await run())[0] as unknown as Record<string, any>;

    expect(action['summary']['newCustomersGrowth']).toBeNull();
    expect(action['summary']['dominantChannel']).toBeNull();
    expect(action['summary']['dominantChannelLabel']).toBeNull();
  });

  it('si el endpoint falla emite la acción de error, nunca canales inventados', async () => {
    getCustomersChannels.and.returnValue(
      throwError(() => ({ error: { message: 'Sin conexión' } })),
    );

    const emitted = await run();

    expect(emitted.length).toBe(1);
    const action = emitted[0] as unknown as Record<string, any>;
    expect(action['type']).toBe(AcquisitionActions.loadAcquisitionChannelsFailure.type);
    expect(action['error']).toBe('Sin conexión');
  });
});
