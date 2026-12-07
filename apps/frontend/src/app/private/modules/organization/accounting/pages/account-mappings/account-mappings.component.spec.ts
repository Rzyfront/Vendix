import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { OrgAccountMappingsComponent } from './account-mappings.component';
import { AccountMappingRow, OrgAccountingService } from '../../services/org-accounting.service';

/**
 * Mapeos de organización: conceptos agrupados por flujo, buscador, filtros y
 * filas con cuenta inválida marcadas de entrada; nunca la clave interna.
 */
describe('OrgAccountMappingsComponent — buscador y cuentas inválidas', () => {
  const rows: AccountMappingRow[] = [
    { mapping_key: 'invoice.validated.revenue', account_code: '4135', account_id: 2, description: 'Comercio al por mayor', source: 'default', account_status: 'not_postable' },
    { mapping_key: 'invoice.validated.accounts_receivable', account_code: '130505', account_id: 1, description: 'Clientes', source: 'organization', account_status: 'ok' },
    { mapping_key: 'payroll.approved.salaries_payable', account_code: '2505', description: 'Salarios por pagar', source: 'default', account_status: 'missing' },
  ];
  const keys = [
    { key: 'invoice.validated.revenue', label: 'Factura validada · Ingresos', description: 'Ingresos' },
    { key: 'invoice.validated.accounts_receivable', label: 'Factura validada · Cuentas por cobrar', description: 'Cuentas por cobrar' },
    { key: 'payroll.approved.salaries_payable', label: 'Nómina aprobada · Salarios por pagar', description: 'Salarios por pagar' },
  ];

  function setup(storeId?: string) {
    sessionStorage.removeItem('vendix:accounting-finder:mappings:organization');
    const getMappings = jasmine.createSpy('getAccountMappings').and.returnValue(of({ success: true, data: rows }));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: OrgAccountingService,
          useValue: {
            getAccountMappings: getMappings,
            getAccountMappingKeys: () => of({ success: true, data: keys }),
          },
        },
        {
          provide: ActivatedRoute,
          useValue: { queryParamMap: of(convertToParamMap(storeId ? { store_id: storeId } : {})) },
        },
      ],
    });
    const fixture = TestBed.createComponent(OrgAccountMappingsComponent);
    fixture.detectChanges();
    return { fixture, getMappings };
  }

  afterEach(() => sessionStorage.removeItem('vendix:accounting-finder:mappings:organization'));

  it('agrupa por flujo, marca las inválidas y muestra conceptos legibles', async () => {
    const { fixture } = setup();
    await fixture.whenStable();
    fixture.detectChanges();
    const c = fixture.componentInstance;
    expect(c.groups().map((g) => [g.label, g.rows.length, g.problems])).toEqual([
      ['Facturación', 2, 1],
      ['Nómina', 1, 1],
    ]);
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Cuenta de agrupación: no acepta movimientos');
    expect(text).toContain('Sin cuenta en el plan de cuentas');
    expect(text).toContain('1 con cuenta inválida');
    expect(text).toContain('Factura validada');
    expect(text).not.toContain('invoice.validated');
  });

  it('el aviso de inválidas filtra con un toque y la búsqueda combina', async () => {
    const { fixture } = setup();
    await fixture.whenStable();
    fixture.detectChanges();
    const chip = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button')).find((b) =>
      b.textContent?.includes('con cuenta inválida'),
    ) as HTMLButtonElement;
    chip.click();
    fixture.detectChanges();
    const c = fixture.componentInstance;
    expect(c.criteria().state).toBe('invalid');
    expect(c.shownCount()).toBe(1);
    c.criteria.set({ search: 'salarios' });
    expect(c.groups().map((g) => g.key)).toEqual(['payroll']);
  });

  it('con tienda elegida envía store_id', () => {
    expect(setup('7').getMappings).toHaveBeenCalledWith({ store_id: '7' });
  });
});
