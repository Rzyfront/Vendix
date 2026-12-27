import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ToastService } from '../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { FiscalOperationsService } from '../services/fiscal-operations.service';
import { StoreRntCardComponent } from './store-rnt-card.component';

/** QUI-1441 — el RNT en la información legal de la tienda. */
describe('StoreRntCardComponent', () => {
  let saveSpy: jasmine.Spy;
  let fixture: ComponentFixture<StoreRntCardComponent>;

  async function mount(rnt_number: string, is_tourism: boolean): Promise<void> {
    saveSpy = jasmine
      .createSpy('save')
      .and.callFake((value: string) => of({ success: true, data: { rnt_number: value } }));
    TestBed.configureTestingModule({
      imports: [StoreRntCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: FiscalOperationsService,
          useValue: {
            getStoreRnt: () => of({ success: true, data: { rnt_number, is_tourism } }),
            saveStoreRnt: saveSpy,
          },
        },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined } },
      ],
    });
    fixture = TestBed.createComponent(StoreRntCardComponent);
    await fixture.whenStable();
  }

  const has = (id: string) => !!(fixture.nativeElement as HTMLElement).querySelector(`[data-testid="${id}"]`);

  it('un hotel ve el campo de una, aunque no tenga RNT', async () => {
    await mount('', true);
    expect(has('store-rnt-card')).toBeTrue();
  });

  it('otra tienda solo ve «Agregar RNT», y al tocarlo aparece el campo', async () => {
    await mount('', false);
    expect(has('store-rnt-card')).toBeFalse();
    expect(has('store-rnt-add')).toBeTrue();
    fixture.componentInstance.opened.set(true);
    await fixture.whenStable();
    expect(has('store-rnt-card')).toBeTrue();
  });

  it('muestra el RNT que ya registró Hotelería y guarda el nuevo sin espacios', async () => {
    await mount('12345', false);
    const card = fixture.componentInstance;
    expect(card.control.value).toBe('12345');
    expect(card.dirty()).toBeFalse();

    card.control.setValue(' 67890 ');
    expect(card.dirty()).toBeTrue();
    card.save();
    expect(saveSpy).toHaveBeenCalledOnceWith('67890');
    expect(card.control.value).toBe('67890');
    expect(card.dirty()).toBeFalse();
  });
});
