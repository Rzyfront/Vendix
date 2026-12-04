import { TestBed, ComponentFixture } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideRouter, Router } from '@angular/router';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { of, throwError } from 'rxjs';

import { TaxesListPageComponent } from './taxes-list-page.component';
import { TaxesService } from '../../services';
import { TaxRequestError } from '../../services/tax-request-error';
import { toApiErrorView } from '../../../../../../core/utils/api-error-view';
import { ERROR_MESSAGES } from '../../../../../../core/utils/error-messages';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';

/**
 * FQ2 (RQ2.3) — el frontend de Impuestos lee el 4xx real por el canal `error`
 * y muestra el mensaje del código; la categoría sigue en la tabla.
 */
describe('TaxesListPageComponent — errores de impuestos (FQ2 · RQ2.3)', () => {
  let fixture: ComponentFixture<TaxesListPageComponent>;
  let service: jasmine.SpyObj<TaxesService>;
  let toast: ToastService;

  const tax = { id: 7, name: 'IVA 19 %', rate: 0.19, tax_type: 'iva', is_active: true } as never;
  const page = of({ success: true, data: [tax], meta: { total: 1, page: 1, limit: 10 } });

  function inUse409(): TaxRequestError {
    return new TaxRequestError(
      toApiErrorView(
        new HttpErrorResponse({
          status: 409,
          error: {
            statusCode: 409,
            error_code: 'TAX_CATEGORY_IN_USE_001',
            message: 'Este impuesto está en uso por productos.',
            details: { suggested_action: { label: 'Ver productos', route: '/admin/products' } },
          },
        }),
        'Error al archivar el impuesto',
      ),
    );
  }

  function setup(list: unknown) {
    service = jasmine.createSpyObj<TaxesService>('TaxesService', [
      'listPaginated',
      'remove',
      'restore',
      'seedDefault',
      'getStats',
    ]);
    service.listPaginated.and.returnValue(list as never);
    service.getStats.and.returnValue(
      of({ total: 25, active: 25, iva: 20, inc: 3, exempt: 2, inclusive: 9 }),
    );
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: TaxesService, useValue: service },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(true) } },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'), currencyFormatStyle: () => 'comma_dot',
            currencyDecimals: () => 0, loadCurrency: () => {}, format: (v: number) => `$${v}`,
          },
        },
      ],
    });
    toast = TestBed.inject(ToastService);
    fixture = TestBed.createComponent(TaxesListPageComponent);
    fixture.detectChanges();
  }

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  it('eliminar una categoría en uso (409) da un toast rojo con la acción y la categoría sigue', async () => {
    setup(page);
    service.remove.and.returnValue(throwError(() => inUse409()));
    const navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);

    fixture.componentInstance.confirmDelete(tax);
    await fixture.whenStable();
    fixture.detectChanges();

    const shown = toast.toasts()[0];
    expect(shown.variant).toBe('error');
    expect(shown.description).toContain('Este impuesto está en uso por productos.');
    expect(shown.action?.label).toBe('Ver productos');
    shown.action?.onClick();
    expect(navigate).toHaveBeenCalledWith('/admin/products');
    expect(toast.toasts().some((t) => t.variant === 'success')).toBeFalse();
    expect(fixture.componentInstance.taxes().length).toBe(1);
  });

  it('una carga fallida pinta el error con Reintentar, nunca «No tienes impuestos registrados»', async () => {
    setup(
      throwError(
        () =>
          new TaxRequestError(
            toApiErrorView(
              new HttpErrorResponse({ status: 500, error: { error_code: 'SYS_INTERNAL_001', request_id: 'req-3' } }),
              'Error al cargar los impuestos',
            ),
          ),
      ),
    );
    await fixture.whenStable();
    fixture.detectChanges();

    expect(text()).toContain(ERROR_MESSAGES['SYS_INTERNAL_001']);
    expect(text()).toContain('req-3');
    expect(text()).toContain('Reintentar');
    expect(text()).not.toContain('No tienes impuestos registrados');
  });

  it('una búsqueda sin resultados dice «No hay resultados» con Limpiar filtros', async () => {
    setup(of({ success: true, data: [], meta: { total: 0, page: 1, limit: 10 } }));
    fixture.componentInstance.searchTerm.set('xyz');
    fixture.detectChanges();

    expect(fixture.componentInstance.emptyMode()).toBe('filtered');
    expect(text()).toContain('Limpiar filtros');
  });

  it('los KPIs vienen del backend (todas las páginas), no de la página actual (FQ5 · RQ5.8)', async () => {
    setup(page);
    await fixture.whenStable();

    expect(service.getStats).toHaveBeenCalled();
    expect(fixture.componentInstance.taxes().length).toBe(1);
    expect(fixture.componentInstance.stats().total).toBe(25);
    expect(fixture.componentInstance.stats().inclusive).toBe(9);
  });

  it('«Ver archivados» lista las archivadas y «Restaurar» las devuelve (FQ5 · RQ5.8)', async () => {
    setup(page);
    await fixture.whenStable();
    expect(service.listPaginated.calls.mostRecent().args[0]?.status).toBe('active');

    fixture.componentInstance.onActionClick('toggle-archived');
    expect(service.listPaginated.calls.mostRecent().args[0]?.status).toBe('inactive');
    const actions = fixture.componentInstance.tableActions();
    expect(actions.map((a) => a.label)).toEqual(['Restaurar']);

    service.restore.and.returnValue(of(tax) as never);
    fixture.componentInstance.restoreTax(tax);
    expect(service.restore).toHaveBeenCalledWith(7);
    expect(toast.toasts().some((t) => t.variant === 'success')).toBeTrue();
  });
});
