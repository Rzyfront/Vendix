import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { AiRatesAdminService } from '../../services/ai-rates-admin.service';
import { AiRatesComponent } from './ai-rates.component';

describe('AiRatesComponent (QUI-1477)', () => {
  const rates = {
    image: 350_000,
    voice_minute: 320_000,
    dictation_minute: 6_400,
    classification: 1_600,
  };
  let api: jasmine.SpyObj<AiRatesAdminService>;
  let toast: jasmine.SpyObj<ToastService>;

  function create() {
    const fixture = TestBed.createComponent(AiRatesComponent);
    fixture.detectChanges();
    return fixture;
  }

  beforeEach(() => {
    api = jasmine.createSpyObj<AiRatesAdminService>('api', ['get', 'update']);
    api.get.and.returnValue(of({ rates, defaults: rates, updated_at: null }));
    api.update.and.callFake((next) => of({ rates: next, defaults: rates, updated_at: null }));
    toast = jasmine.createSpyObj<ToastService>('toast', ['success', 'error']);
    TestBed.configureTestingModule({
      imports: [AiRatesComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AiRatesAdminService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: CurrencyFormatService, useValue: {} },
      ],
    });
  });

  it('shows the equivalences and what they mean in messages', () => {
    const { componentInstance: page, nativeElement } = create();
    expect(page.form.value).toEqual(rates);
    expect(page.hints().image).toBe('Gasta unos 2 mensajes · valor inicial 350.000');
    expect(page.hints().voice_minute).toContain('1 mensaje y medio');
    expect((nativeElement as HTMLElement).textContent).toContain('lo ya gastado no cambia');
  });

  it('saves numbers even when the field gives text', () => {
    const page = create().componentInstance;
    page.form.controls.image.setValue('400000');
    page.save();
    expect(api.update).toHaveBeenCalledOnceWith({ ...rates, image: 400_000 });
    expect(toast.success).toHaveBeenCalled();
  });

  it('does not save an empty, negative or decimal value', () => {
    const page = create().componentInstance;
    for (const bad of [null, '-1', '10.5', 60_000_000]) {
      page.form.controls.image.setValue(bad);
      page.save();
    }
    expect(api.update).not.toHaveBeenCalled();
  });

  it('offers to retry when the equivalences could not be read', () => {
    api.get.and.returnValue(throwError(() => new Error('sin red')));
    const page = create().componentInstance;
    expect(page.error()).toBeTruthy();
    expect(page.loading()).toBe(false);
  });
});
