import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { ToastService } from '../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { EMBEDDED_FRAME } from '../../../../shared/components/sticky-header/embedded-frame.token';
import { SettingsDraftService } from '../../store/settings/center/settings-draft.service';
import { FiscalOperationsService } from '../services/fiscal-operations.service';
import { StoreRntCardComponent } from './store-rnt-card.component';

/** QUI-1441 — el RNT en la información legal de la tienda. */
describe('StoreRntCardComponent', () => {
  let saveSpy: jasmine.Spy;
  let fixture: ComponentFixture<StoreRntCardComponent>;

  async function mount(rnt_number: string, is_tourism: boolean, embedded = false): Promise<void> {
    saveSpy = jasmine
      .createSpy('save')
      .and.callFake((value: string) => of({ success: true, data: { rnt_number: value } }));
    TestBed.configureTestingModule({
      imports: [StoreRntCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: EMBEDDED_FRAME, useValue: embedded },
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
    expect(await card.save()).toBeTrue();
    expect(saveSpy).toHaveBeenCalledOnceWith('67890');
    expect(card.control.value).toBe('67890');
    expect(card.dirty()).toBeFalse();
  });

  it('avisa mientras el número está escrito y sin guardar', async () => {
    await mount('12345', false);
    expect(has('store-rnt-unsaved')).toBeFalse();
    fixture.componentInstance.control.setValue('67890');
    await fixture.whenStable();
    expect(has('store-rnt-unsaved')).toBeTrue();
    // En Datos fiscales no entra en la barra de Configuración.
    expect(TestBed.inject(SettingsDraftService).dirty()).toBeFalse();
  });

  it('en Configuración guarda y descarta la barra común, sin botón propio', async () => {
    await mount('12345', false, true);
    const card = fixture.componentInstance;
    const drafts = TestBed.inject(SettingsDraftService);
    expect(has('store-rnt-input')).toBeTrue();
    expect(has('store-rnt-save')).toBeFalse();
    expect(drafts.dirty()).toBeFalse();

    card.control.setValue('555');
    expect(drafts.dirty()).toBeTrue();
    drafts.discard();
    expect(card.control.value).toBe('12345');
    expect(saveSpy).not.toHaveBeenCalled();

    card.control.setValue('67890');
    expect(await drafts.save()).toBeTrue();
    expect(saveSpy).toHaveBeenCalledOnceWith('67890');
    expect(drafts.dirty()).toBeFalse();
  });

  it('si el servidor no lo guarda, el número sigue en pantalla y pendiente', async () => {
    await mount('12345', false, true);
    saveSpy.and.returnValue(throwError(() => new Error('sin conexión')));
    fixture.componentInstance.control.setValue('67890');
    const drafts = TestBed.inject(SettingsDraftService);
    expect(await drafts.save()).toBeFalse();
    expect(fixture.componentInstance.control.value).toBe('67890');
    expect(drafts.dirty()).toBeTrue();
  });
});
