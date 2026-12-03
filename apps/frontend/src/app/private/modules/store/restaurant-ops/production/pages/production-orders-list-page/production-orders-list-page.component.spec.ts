import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { DialogService, ToastService } from '../../../../../../../shared/components/index';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { ProductionOrdersService, ProductionSseService } from '../../services';
import { ProductionOrdersListPageComponent } from './production-orders-list-page.component';

describe('ProductionOrdersListPageComponent — dates in the store timezone (QUI-1041)', () => {
  let page: ProductionOrdersListPageComponent;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        { provide: ProductionOrdersService, useValue: {} },
        { provide: ProductionSseService, useValue: {} },
        { provide: ToastService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
      ],
    });
    page = TestBed.runInInjectionContext(() => new ProductionOrdersListPageComponent());
  });

  const column = (key: string) => {
    const col = page.tableColumns.find((c) => c.key === key);
    if (!col?.transform) throw new Error(`missing column ${key}`);
    return col.transform;
  };

  it('«Creada» shows the store day of an order created at night (17/11 23:01 Bogotá, not the UTC 18/11)', () => {
    expect(column('created_at')('2026-11-18T04:01:00Z', {})).toBe('17/11/2026');
  });

  it('«Producida» uses the store day too', () => {
    expect(column('produced_at')('2026-11-18T04:59:00Z', {})).toBe('17/11/2026');
    expect(column('produced_at')(null, {})).toBe('—');
  });

  it('the mobile card «Creada» uses the store day', () => {
    const field = page.cardConfig.detailKeys?.find((f) => f.key === 'created_at');
    expect(field?.transform?.('2026-11-18T04:01:00Z')).toBe('17/11/2026');
  });

  it('keeps an afternoon order on its own day', () => {
    expect(column('created_at')('2026-11-17T18:00:00Z', {})).toBe('17/11/2026');
  });
});
