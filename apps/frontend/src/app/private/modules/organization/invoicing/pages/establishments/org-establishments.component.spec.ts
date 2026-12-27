import { Component, input, output, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { DianNumberingRangePanelComponent } from '../../../../../../shared/components/dian';
import {
  DianConfigApiService,
  type FiscalEstablishment,
  type FiscalEstablishmentsResponse,
} from '../../../../../../shared/services/dian';
import { OrgSupportDocumentSetupComponent } from '../dian-config/org-support-document-setup.component';
import { OrgEstablishmentsComponent } from './org-establishments.component';

@Component({ selector: 'app-dian-numbering-range-panel', standalone: true, template: '' })
class RangePanelStub {
  readonly configId = input<number | null>(null);
  readonly changed = output<void>();
}
@Component({ selector: 'app-org-support-document-setup', standalone: true, template: '{{ label() }}' })
class SupportSetupStub {
  readonly label = input('');
  readonly iconOnlyMobile = input(true);
  readonly closed = output<void>();
}

const store = (
  store_id: number,
  store_name: string,
  ready: boolean,
): FiscalEstablishment => ({
  store_id,
  store_name,
  address: ready ? 'Calle 1 # 2-3, Yopal, Casanare' : null,
  documents: [
    {
      axis: 'invoicing',
      document_type: 'sales_invoice',
      state: ready ? 'ready' : 'missing',
      can_issue: ready,
      numbering: ready
        ? {
            prefix: 'NTE',
            resolution_number: '18760000099',
            range_from: 1,
            range_to: 1000,
            next_number: 41,
            valid_to: '2027-12-31T00:00:00.000Z',
            shared_with: ['Tienda Centro'],
          }
        : null,
    },
  ],
});

const RESPONSE: FiscalEstablishmentsResponse = {
  fiscal_scope: 'ORGANIZATION',
  documents: [
    { axis: 'invoicing', config_id: 5, status: 'enabled', next_step: null },
    { axis: 'support_document', config_id: 6, status: 'testing', next_step: 'go_live' },
    { axis: 'payroll', config_id: null, status: 'not_configured', next_step: 'start' },
  ],
  establishments: [store(11, 'Tienda Norte', true), store(12, 'Tienda Sur', false)],
};

describe('OrgEstablishmentsComponent (QUI-1451)', () => {
  function create(opts: {
    response?: FiscalEstablishmentsResponse;
    fails?: boolean;
    write?: boolean;
    query?: Record<string, string>;
  } = {}) {
    const getEstablishments = jasmine
      .createSpy('getEstablishments')
      .and.returnValue(
        opts.fails
          ? throwError(() => new Error('x'))
          : of({ data: opts.response ?? RESPONSE }),
      );
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: DianConfigApiService, useValue: { getEstablishments } },
        { provide: AuthFacade, useValue: { hasPermission: () => opts.write ?? true } },
        {
          provide: ActivatedRoute,
          useValue: { queryParamMap: of(convertToParamMap(opts.query ?? {})) },
        },
      ],
    });
    TestBed.overrideComponent(OrgEstablishmentsComponent, {
      remove: { imports: [DianNumberingRangePanelComponent, OrgSupportDocumentSetupComponent] },
      add: { imports: [RangePanelStub, SupportSetupStub] },
    });
    const fixture = TestBed.createComponent(OrgEstablishmentsComponent);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    const text = () => (host.textContent ?? '').replace(/\s+/g, ' ');
    return { fixture, host, text, getEstablishments };
  }

  it('muestra los tres documentos con su estado y el paso que sigue', () => {
    const { host } = create();
    const card = (axis: string) =>
      host.querySelector(`[data-testid="org-document-${axis}"]`)?.textContent ?? '';
    expect(card('invoicing')).toContain('Habilitado');
    expect(card('invoicing')).toContain('Todo listo para emitir.');
    expect(card('support_document')).toContain('En pruebas');
    expect(card('support_document')).toContain('Actívalo para emitir de verdad');
    expect(card('payroll')).toContain('Sin configurar');
    expect(card('payroll')).toContain('Empieza la activación.');
  });

  it('cada tienda dice si puede emitir, su numeración y qué le falta con su enlace', () => {
    const { host, text } = create();
    const [norte, sur] = Array.from(host.querySelectorAll('[data-testid="establishment"]'));
    expect(text()).toContain('1 de 2 tiendas ya pueden facturar.');
    expect(norte.textContent).toContain('Ya puede emitir');
    expect(norte.textContent).toContain('NTE · del 1 al');
    expect(norte.textContent).toContain('Compartida con Tienda Centro');
    expect(norte.querySelector('a')).toBeNull();
    expect(sur.textContent).toContain('Le falta su numeración.');
    expect(sur.textContent).toContain('Dirección incompleta');
    const link = sur.querySelector('a')?.getAttribute('href') ?? '';
    expect(link).toContain('/admin/invoicing/resolutions?');
    expect(link).toContain('create=sales_invoice');
    expect(link).toContain('establishment_store_id=12');
  });

  it('trae numeraciones solo de los documentos que ya tienen configuración', () => {
    const { fixture } = create();
    const cmp = fixture.componentInstance;
    expect(cmp.importable().map((o) => o.axis)).toEqual(['invoicing', 'support_document']);
    cmp.toggleImport('support_document');
    expect(cmp.importConfigId()).toBe(6);
    cmp.toggleImport('support_document');
    expect(cmp.importConfigId()).toBeNull();
  });

  it('la tienda recién creada sale de primera', () => {
    const { fixture, text } = create({ query: { establishment_store_id: '12' } });
    expect(fixture.componentInstance.establishments()[0].store_name).toBe('Tienda Sur');
    expect(text()).toContain('Agrega «Tienda Sur» como establecimiento');
  });

  it('sin permiso de cambio solo consulta', () => {
    const { host, text } = create({ write: false });
    expect(host.querySelector('[data-testid="establishment"] a')).toBeNull();
    expect(text()).not.toContain('Traer numeraciones de la DIAN');
  });

  it('con un NIT por tienda no muestra nada que administrar', () => {
    const { text } = create({
      response: { fiscal_scope: 'STORE', documents: [], establishments: [] },
    });
    expect(text()).toContain('Cada tienda factura con su propio NIT');
  });

  it('si la carga falla lo dice y permite reintentar', () => {
    const { fixture, text, getEstablishments } = create({ fails: true });
    expect(text()).toContain('No pudimos cargar los establecimientos');
    fixture.componentInstance.load();
    expect(getEstablishments).toHaveBeenCalledTimes(2);
  });

  it('factura y nómina llevan a su propio asistente', () => {
    const { fixture } = create();
    const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    fixture.componentInstance.open('invoicing');
    fixture.componentInstance.open('payroll');
    expect(navigate.calls.allArgs().map(([commands]) => commands)).toEqual([
      ['/admin/invoicing/activation'],
      ['/admin/invoicing/dian-config/payroll'],
    ]);
  });
});
