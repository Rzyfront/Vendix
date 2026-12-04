import { TestBed, ComponentFixture } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { of, throwError } from 'rxjs';

import { FiscalOperationsComponent } from './fiscal-operations.component';
import { FiscalOperationsService } from './services/fiscal-operations.service';
import { CurrencyFormatService } from '../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { ERROR_MESSAGES } from '../../../core/utils/error-messages';

/**
 * FQ2 (RQ2.9 · O-04) — generar obligaciones: el mensaje real del servidor con
 * su acción, nunca el texto fijo «No se pudieron generar las obligaciones».
 */
describe('FiscalOperationsComponent — errores de operación (FQ2 · O-04)', () => {
  let fixture: ComponentFixture<FiscalOperationsComponent>;
  let service: jasmine.SpyObj<FiscalOperationsService>;
  let toast: ToastService;

  const emptyList = of({ success: true, data: [], meta: { total: 0 } });

  function setup() {
    service = jasmine.createSpyObj<FiscalOperationsService>('FiscalOperationsService', [
      'getOverview',
      'listObligations',
      'listDeclarations',
      'listCloseSessions',
      'listEvidence',
      'listHistory',
      'generateObligations',
    ]);
    service.getOverview.and.returnValue(of({ success: true, data: {} }) as never);
    service.listObligations.and.returnValue(emptyList as never);
    service.listDeclarations.and.returnValue(emptyList as never);
    service.listCloseSessions.and.returnValue(emptyList as never);
    service.listEvidence.and.returnValue(emptyList as never);
    service.listHistory.and.returnValue(emptyList as never);

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: FiscalOperationsService, useValue: service },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: unknown) => String(v) },
        },
        {
          provide: ActivatedRoute,
          useValue: {
            data: of({ tab: 'obligations' }),
            queryParamMap: of(convertToParamMap({})),
            pathFromRoot: [{ snapshot: { data: { fiscalApiScope: 'store' } } }],
          },
        },
      ],
    });
    toast = TestBed.inject(ToastService);
    fixture = TestBed.createComponent(FiscalOperationsComponent);
    fixture.detectChanges();
  }

  function banner(): HTMLElement | null {
    return (fixture.nativeElement as HTMLElement).querySelector('app-alert-banner');
  }

  it('un 409 con código muestra el texto del código y su acción en el banner', async () => {
    setup();
    service.generateObligations.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 409,
            error: {
              statusCode: 409,
              error_code: 'TAX_MANAGED_BY_ORGANIZATION_001',
              message: 'Conflict',
              details: {
                suggested_action: { label: 'Ir a la organización', route: '/admin/taxes' },
              },
            },
          }),
      ),
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = banner();
    expect(el).not.toBeNull();
    expect(el!.textContent).toContain(ERROR_MESSAGES['TAX_MANAGED_BY_ORGANIZATION_001']);
    expect(el!.textContent).not.toContain('No se pudieron generar las obligaciones');
    const link = el!.querySelector('a') as HTMLAnchorElement;
    expect(link.textContent).toContain('Ir a la organización');
    expect(toast.toasts()[0].description).toContain(
      ERROR_MESSAGES['TAX_MANAGED_BY_ORGANIZATION_001'],
    );
  });

  it('un error sin nada presentable conserva el texto fijo de la acción', async () => {
    setup();
    service.generateObligations.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 400, error: { message: 'Bad Request' } })),
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(banner()!.textContent).toContain('No se pudieron generar las obligaciones');
  });

  it('un 500 muestra el número de soporte en el toast, que no se cierra solo', async () => {
    setup();
    service.generateObligations.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 500,
            error: { statusCode: 500, error_code: 'SYS_INTERNAL_001', request_id: 'req-42' },
          }),
      ),
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    fixture.detectChanges();
    await fixture.whenStable();

    const shown = toast.toasts()[0];
    expect(shown.description).toContain('req-42');
    expect(shown.duration).toBe(0);
  });

  it('una carga fallida muestra el mensaje real y nunca «Sin datos»', async () => {
    setup();
    service.listObligations.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 409,
            error: { statusCode: 409, error_code: 'SYS_IN_USE_001' },
          }),
      ),
    );
    fixture.componentInstance.reloadCurrentTab();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(banner()!.textContent).toContain(ERROR_MESSAGES['SYS_IN_USE_001']);
  });
});
