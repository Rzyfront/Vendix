import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { of } from 'rxjs';
import { SlotGridComponent } from './slot-grid.component';

/**
 * QUI-1090 F3-2 — in free booking the backend marks slots `unlimited` and sends a nominal
 * `total_available` that never drops: the grid must not paint it as remaining spots.
 */
describe('SlotGridComponent.cuposLabel (QUI-1090 F3-2)', () => {
  const label = (freeBooking: boolean, total_available: number, unlimited?: boolean): string =>
    SlotGridComponent.prototype.cuposLabel.call({ freeBooking: () => freeBooking } as any, {
      date: '2030-01-15',
      start_time: '09:00',
      end_time: '10:00',
      available_providers: [],
      total_available,
      unlimited,
    } as any);

  it('reserva libre: nunca pinta cupos restantes, aunque llegue el valor nominal', () => {
    expect(label(true, 999, true)).toBe('Disponible');
    expect(label(true, 0)).toBe('No disponible');
  });

  it('con profesional: sigue pintando los cupos reales (sin cambios)', () => {
    expect(label(false, 2)).toBe('2 cupos');
    expect(label(false, 1)).toBe('1 cupo');
    expect(label(false, 0)).toBe('Reservado');
  });
});

/**
 * QUI-1155 pulido — the grid asks the slots of the chosen variant and says the end day of a
 * slot that crosses midnight («termina … 3:00 a. m.»), in a. m./p. m.
 */
describe('SlotGridComponent — variante y día de fin (QUI-1155 pulido)', () => {
  const render = (productVariantId: number | null) => {
    const get = jasmine.createSpy('get').and.returnValue(
      of({
        data: [
          { date: '2030-01-19', start_time: '07:00', end_time: '19:00', available_providers: [], total_available: 1 },
          { date: '2030-01-19', start_time: '15:00', end_time: '03:00', end_date: '2030-01-20', available_providers: [], total_available: 1 },
        ],
      }),
    );
    TestBed.configureTestingModule({
      imports: [SlotGridComponent],
      providers: [{ provide: HttpClient, useValue: { get } }],
    });
    const fixture = TestBed.createComponent(SlotGridComponent);
    fixture.componentRef.setInput('productId', 1155);
    fixture.componentRef.setInput('providerId', 3);
    fixture.componentRef.setInput('productVariantId', productVariantId);
    fixture.componentRef.setInput('date', '2030-01-19');
    return { fixture, get };
  };

  it('envía la variante y dice el día de fin solo en la entrada que cruza la medianoche', async () => {
    const { fixture, get } = render(41);
    await Promise.resolve();
    fixture.detectChanges();

    const params = get.calls.mostRecent().args[1].params;
    expect(params.get('product_variant_id')).toBe('41');
    expect(params.get('provider_id')).toBe('3');

    const host: HTMLElement = fixture.nativeElement;
    const times = Array.from(host.querySelectorAll('.slot__time')).map((e) => e.textContent?.trim());
    expect(times).toEqual(['7:00 a. m. - 7:00 p. m.', '3:00 p. m. - 3:00 a. m.']);
    const endsOn = Array.from(host.querySelectorAll('[data-testid="slot-ends-on"]')).map((e) => e.textContent?.trim());
    expect(endsOn).toHaveSize(1);
    expect(endsOn[0]).toMatch(/^termina (mañana|el dom) 3:00 a\. m\.$/);
  });

  it('no regresión: sin variante no envía product_variant_id', async () => {
    const { get } = render(null);
    await Promise.resolve();
    expect(get.calls.mostRecent().args[1].params.has('product_variant_id')).toBeFalse();
  });
});
