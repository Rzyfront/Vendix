import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';

import {
  DianConfigApiService,
  type StoreEstablishmentResponse,
} from '../../../../../../shared/services/dian';
import { ManagedInvoicingComponent } from './managed-invoicing.component';

describe('ManagedInvoicingComponent (QUI-1451)', () => {
  const response = (ready: boolean, payroll: boolean): StoreEstablishmentResponse => ({
    managed_by_organization: true,
    documents: [
      { axis: 'invoicing', config_id: 5, status: 'enabled', next_step: null },
      payroll
        ? { axis: 'payroll', config_id: 7, status: 'enabled', next_step: null }
        : { axis: 'payroll', config_id: null, status: 'not_configured', next_step: 'start' },
    ],
    establishment: {
      store_id: 11,
      store_name: 'Tienda Norte',
      address: 'Calle 1 # 2-3, Yopal, Casanare',
      unrecognized_city: null,
      documents: [
        {
          axis: 'invoicing',
          document_type: 'sales_invoice',
          state: ready ? 'ready' : 'exhausted',
          can_issue: ready,
          blocked_reason: null,
          fix_resolution_id: null,
          numbering: null,
        },
      ],
    },
  });

  function render(ready: boolean, payroll = true): HTMLElement {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: DianConfigApiService,
          useValue: { getOwnEstablishment: () => of({ data: response(ready, payroll) }) },
        },
      ],
    });
    const fixture = TestBed.createComponent(ManagedInvoicingComponent);
    fixture.detectChanges();
    return fixture.nativeElement;
  }

  it('dice quién la administra, qué falta y a quién pedírselo, sin nada que editar', () => {
    const host = render(false);
    expect(host.textContent).toContain('Tu facturación la administra la organización');
    expect(host.textContent).toContain('Su numeración se acabó. Necesita una nueva.');
    expect(host.textContent).toContain('Pídele a quien administra la organización');
    expect(host.querySelectorAll('a, button, input').length).toBe(0);
  });

  it('con todo listo lo dice', () => {
    const host = render(true);
    expect(host.textContent).toContain('Ya puede emitir');
    expect(host.textContent).toContain('No te falta nada.');
  });

  it('sin nómina activada igual puede facturar, y lo dice por su nombre', () => {
    const help = render(true, false).querySelector(
      '[data-testid="managed-invoicing-help"]',
    )?.textContent;
    expect(help).toContain('Ya puedes facturar.');
    expect(help).toContain('Aún no puedes emitir: Nómina electrónica.');
    expect(help).not.toContain('Todavía no puedes facturar');
  });
});
