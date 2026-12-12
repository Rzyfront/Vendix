import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { of, throwError } from 'rxjs';
import { PosSessionOpenModalComponent } from './pos-session-open-modal.component';
import { PosCashRegisterService } from '../services/pos-cash-register.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';

describe('PosSessionOpenModalComponent — por qué no hay cajas para abrir', () => {
  const FORBIDDEN =
    'Tu rol no tiene permiso para ver las cajas registradoras. Pídele al administrador que te lo asigne.';
  const EMPTY = 'No hay cajas registradoras disponibles. Crea una desde Configuración.';

  const create = (getCashRegisters: () => unknown) => {
    const toast = jasmine.createSpyObj<ToastService>('ToastService', ['error', 'success']);
    TestBed.configureTestingModule({
      imports: [PosSessionOpenModalComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: PosCashRegisterService,
          useValue: { getCashRegisters: jasmine.createSpy().and.callFake(getCashRegisters) },
        },
        { provide: ToastService, useValue: toast },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => Promise.resolve(),
            format: (v: number) => String(v),
            currencyDecimals: () => 0,
            currencyFormatStyle: () => 'comma_dot',
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(PosSessionOpenModalComponent);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    fixture.detectChanges();
    const text = (): string =>
      ((fixture.nativeElement as HTMLElement).textContent ?? '').replace(/\s+/g, ' ');
    return { fixture, toast, text };
  };

  it('403 (sin store:cash_registers:read): aviso honesto de permiso, sin «Crea una desde Configuración» ni toast', () => {
    const { fixture, toast, text } = create(() =>
      throwError(() => new HttpErrorResponse({ status: 403 })),
    );

    expect(fixture.componentInstance.loadError()).toBe('forbidden');
    expect(text()).toContain(FORBIDDEN);
    expect(text()).not.toContain('Crea una desde Configuración');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('otro error: avisa que no se pudieron cargar, no que no existan', () => {
    const { fixture, toast, text } = create(() =>
      throwError(() => new HttpErrorResponse({ status: 500 })),
    );

    expect(fixture.componentInstance.loadError()).toBe('failed');
    expect(text()).toContain('No se pudieron cargar las cajas registradoras');
    expect(text()).not.toContain('Crea una desde Configuración');
    expect(toast.error).toHaveBeenCalledWith('Error al cargar las cajas registradoras');
  });

  it('200 sin cajas activas: sigue invitando a crear una desde Configuración', () => {
    const { fixture, text } = create(() => of([{ id: 1, name: 'C1', code: 'C1', is_active: false }]));

    expect(fixture.componentInstance.loadError()).toBeNull();
    expect(text()).toContain(EMPTY);
    expect(text()).not.toContain(FORBIDDEN);
  });
});
