import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { PriceTierCacheService } from './price-tier-cache.service';
import { PriceTiersService } from './price-tiers.service';

describe('PriceTierCacheService — una consulta fallida no se recuerda', () => {
  let cache: PriceTierCacheService;
  const api = {
    list: jasmine.createSpy('list'),
    getProductOverrides: jasmine.createSpy('getProductOverrides'),
  };
  const failed = throwError(() => 'Error del servidor');
  const row = { price_tier_id: 5, override_price: 30000 };

  const outcome = (read: ReturnType<PriceTierCacheService['readProductOverrides']>): unknown => {
    let result: unknown;
    read.subscribe({ next: (rows) => (result = rows), error: () => (result = 'falló') });
    return result;
  };

  beforeEach(() => {
    api.list.calls.reset();
    api.getProductOverrides.calls.reset();
    TestBed.configureTestingModule({
      providers: [{ provide: PriceTiersService, useValue: api }],
    });
    cache = TestBed.inject(PriceTierCacheService);
  });

  it('precios propios: distingue «falló» de «no tiene» y vuelve a preguntar', () => {
    api.getProductOverrides.and.returnValues(failed, failed, of([row]));
    expect(outcome(cache.readProductOverrides(8001))).toBe('falló');
    expect(outcome(cache.getProductOverrides(8001))).toEqual([]);
    expect(outcome(cache.readProductOverrides(8001))).toEqual([row]);
    expect(outcome(cache.getProductOverrides(8001))).toEqual([row]);
    expect(api.getProductOverrides).toHaveBeenCalledTimes(3);
  });

  it('listas activas: tras una falla vuelve a preguntar', () => {
    const tier = { id: 5, name: 'Six-pack' };
    api.list.and.returnValues(failed, of([tier]));
    const read = () => {
      let result: unknown;
      cache.getActiveTiers().subscribe((tiers) => (result = tiers));
      return result;
    };
    expect(read()).toEqual([]);
    expect(read()).toEqual([tier]);
    expect(read()).toEqual([tier]);
    expect(api.list).toHaveBeenCalledTimes(2);
  });
});
