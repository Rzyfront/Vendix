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
  const statusRows: AccountMappingRow[] = [
    { mapping_key: 'invoice.validated.revenue', account_code: '413505', account_id: 2, description: 'Ventas', source: 'default', origin: 'system', account_status: 'ok' },
    { mapping_key: 'invoice.validated.accounts_receivable', account_code: '130505', account_id: 1, description: 'Clientes', source: 'organization', origin: 'user', account_status: 'ok' },
    { mapping_key: 'payroll.approved.health_payable', account_code: '237005', account_id: 3, description: 'EPS', source: 'default', origin: 'system', account_status: 'equivalent', effective_account_code: '237006', effective_account_name: 'Aportes a EPS' },
    { mapping_key: 'payroll.approved.salaries_payable', account_code: '510568', account_id: 4, description: 'ARP', source: 'default', origin: 'system', account_status: 'meaning_mismatch', reason_text: 'en tu plan, 510568 es «Aportes ARP»: no corresponde a este concepto' },
  ];
  const keys = [
    { key: 'invoice.validated.revenue', label: 'Factura validada · Ingresos', description: 'Ingresos' },
    { key: 'invoice.validated.accounts_receivable', label: 'Factura validada · Cuentas por cobrar', description: 'Cuentas por cobrar' },
    { key: 'payroll.approved.salaries_payable', label: 'Nómina aprobada · Salarios por pagar', description: 'Salarios por pagar' },
  ];

  function setup(storeId?: string, data: AccountMappingRow[] = rows) {
    sessionStorage.removeItem('vendix:accounting-finder:mappings:organization');
    const getMappings = jasmine.createSpy('getAccountMappings').and.returnValue(of({ success: true, data }));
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
    expect(text).toContain('cuenta de agrupación');
    expect(text).toContain('van a la cuenta transitoria Partidas por Clasificar de tu plan');
    // r3 H10: the missing system code goes to the suspense account: invalid (red).
    expect(text).toContain('La cuenta no existe en el plan de cuentas');
    expect(text).not.toContain('Sin cuenta en el plan de cuentas');
    expect(text).toContain('2 con cuenta inválida');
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
    expect(c.shownCount()).toBe(2);
    c.criteria.set({ search: 'salarios' });
    expect(c.groups().map((g) => g.key)).toEqual(['payroll']);
  });

  it('muestra el estado de cada fila con los textos del motor', async () => {
    const { fixture } = setup(undefined, statusRows);
    await fixture.whenStable();
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Cuenta del sistema');
    expect(text).toContain('Elegida por ti');
    expect(text).toContain('Usamos 237006 «Aportes a EPS», equivalente a la cuenta del sistema');
    expect(text).toContain('En tu plan, 510568 es «Aportes ARP»: no corresponde a este concepto. Mientras no tenga una cuenta válida, los asientos de este concepto van a la cuenta transitoria Partidas por Clasificar de tu plan.');
    expect(text).not.toContain('Mientras no elijas una');
    expect(text).not.toContain('Elige una subcuenta');
  });

  it('en solo lectura explica dónde se corrige y enlaza al asistente fiscal', async () => {
    const { fixture } = setup(undefined, statusRows);
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('paso «Mapeos contables»');
    const link = el.querySelector('a[href="/admin/fiscal/wizard"]');
    expect(link).not.toBeNull();
  });

  it('sin filas con problema no muestra el aviso de dónde corregir', async () => {
    const ok = statusRows.filter((r) => r.account_status === 'ok');
    const { fixture } = setup(undefined, ok);
    await fixture.whenStable();
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('a[href="/admin/fiscal/wizard"]')).toBeNull();
  });

  it('H2: una fila que sigue a otra llave muestra la nota de solo lectura', async () => {
    const followRows: AccountMappingRow[] = [
      { mapping_key: 'invoice.validated.accounts_receivable', account_code: '130505', account_id: 1, description: 'Clientes', source: 'default', account_status: 'ok' },
      {
        mapping_key: 'payment.received.accounts_receivable', account_code: '130505', account_id: 1, description: 'Clientes', source: 'default', account_status: 'ok',
        follows_key: 'invoice.validated.accounts_receivable', follows_label: 'Factura validada · Cuentas por cobrar',
      },
    ];
    const { fixture } = setup(undefined, followRows);
    await fixture.whenStable();
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Usa la misma cuenta que «Factura validada · Cuentas por cobrar»; cámbiala allí.');
    expect(text.match(/Usa la misma cuenta/g)?.length).toBe(1);
  });

  it('con tienda elegida envía store_id', () => {
    expect(setup('7').getMappings).toHaveBeenCalledWith({ store_id: '7' });
  });

  it('r14 H7/H12: shows the plan name on a red row and does not count followers of the canonical key', async () => {
    const data: AccountMappingRow[] = [
      { mapping_key: 'invoice.validated.accounts_receivable', account_code: '237025', account_id: 1, description: 'Nombre Vendix', plan_account_name: 'Embargos', source: 'default', account_status: 'meaning_mismatch' },
      { mapping_key: 'invoice.validated.revenue', account_code: '237025', account_id: 1, description: 'Nombre Vendix', plan_account_name: 'Embargos', source: 'default', account_status: 'meaning_mismatch', follows_key: 'invoice.validated.accounts_receivable', follows_label: 'Factura validada · Cuentas por cobrar' },
    ];
    const { fixture } = setup(undefined, data);
    await fixture.whenStable();
    fixture.detectChanges();
    const c = fixture.componentInstance;
    expect(c.invalidCount()).toBe(1);
    expect(c.groups().reduce((n, g) => n + g.problems, 0)).toBe(1);
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Embargos');
    expect(text).not.toContain('Nombre Vendix');
  });
});
