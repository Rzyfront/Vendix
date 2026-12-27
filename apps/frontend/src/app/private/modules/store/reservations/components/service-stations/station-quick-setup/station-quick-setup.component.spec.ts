import { TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import type { ServiceStation } from '../service-stations.service';
import { DEFAULT_RENTAL_RULES } from '../station-rental-form/station-rental-form.component';
import { DEFAULT_STATION_RULES } from '../station-rules-form/station-rules-form.component';
import { StationQuickSetupComponent } from './station-quick-setup.component';
import { EMPTY_OFFER } from './station-quick-setup.util';

const billar = {
  id: 1,
  name: 'Billar 1',
  pricing_mode: 'time',
  rental_block_minutes: 60,
  rental_block_price: '20000',
  booking_service: { enabled: true, product_id: 100, name: 'Mesa de billar', duration_minutes: 60, online: true, group_stations: [] },
} as unknown as ServiceStation;

function setup() {
  TestBed.configureTestingModule({
    providers: [{ provide: CurrencyFormatService, useValue: { format: (value: number) => `$${value}` } }],
  });
  TestBed.overrideComponent(StationQuickSetupComponent, { set: { template: '', imports: [], styleUrls: [], styles: [] } });
  const fixture = TestBed.createComponent(StationQuickSetupComponent);
  fixture.componentRef.setInput('offer', { ...EMPTY_OFFER, enabled: true, name: 'Mi mesa' });
  fixture.componentRef.setInput('rental', { ...DEFAULT_RENTAL_RULES, rental_block_minutes: 60, rental_block_price: 25000 });
  fixture.componentRef.setInput('rules', DEFAULT_STATION_RULES);
  fixture.componentRef.setInput('stationId', 2);
  fixture.componentRef.setInput('stations', [billar, { id: 2, name: 'Billar 2', booking_service: null }]);
  return fixture.componentInstance;
}

describe('StationQuickSetupComponent (QUI-1413)', () => {
  it('an equal station brings its price, and the length cannot change it', () => {
    const setupForm = setup();
    setupForm.setEqual(1);
    expect(setupForm.joining()?.id).toBe(1);
    expect(setupForm.rental().rental_block_price).toBe(20000);
    setupForm.setDuration(180);
    expect(setupForm.rental().rental_block_minutes).toBe(60);
    expect(setupForm.preview().total).toBe(60000);
  });

  it('changing your mind brings back what you had written', () => {
    const setupForm = setup();
    setupForm.setEqual(1);
    setupForm.setEqual(0);
    expect(setupForm.joining()).toBeNull();
    expect(setupForm.rental().rental_block_price).toBe(25000);
    expect(setupForm.offer().name).toBe('Mi mesa');

    setupForm.setEqual(1);
    setupForm.setArrival(false);
    expect(setupForm.offer()).toEqual(jasmine.objectContaining({ enabled: false, joinStationId: null }));
    expect(setupForm.rental().rental_block_price).toBe(25000);
  });
});
