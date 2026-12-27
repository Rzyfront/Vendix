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
  unrecognized_city: null,
  documents: [
    {
      axis: 'invoicing',
      document_type: 'sales_invoice',
      state: ready ? 'ready' : 'missing',
      can_issue: ready,
      blocked_reason: null,
      fix_resolution_id: null,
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

  it('si no reconoce la ciudad dice cuál es y qué hacer', () => {
    const { text } = create({
      response: {
        ...RESPONSE,
        establishments: [{ ...store(12, 'Tienda Sur', false), unrecognized_city: 'Medelin' }],
      },
    });
    expect(text()).toContain('No reconocemos la ciudad «Medelin»');
    expect(text()).not.toContain('Dirección incompleta');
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
    expect(norte.querySelector('[data-testid="fix-address"]')).toBeNull();
    expect(sur.querySelector('[data-testid="fix-address"]')?.getAttribute('href')).toBe('/admin/stores');
    const link = sur.querySelector('a[href*="resolutions"]')?.getAttribute('href') ?? '';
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

  it('al cambiar de documento abre un panel nuevo, sin filas del anterior', () => {
    const { fixture, host } = create();
    const cmp = fixture.componentInstance;
    const panel = () => host.querySelector('app-dian-numbering-range-panel');
    cmp.toggleImport('invoicing');
    fixture.detectChanges();
    const first = panel();
    expect(first).not.toBeNull();
    cmp.toggleImport('support_document');
    fixture.detectChanges();
    expect(panel()).not.toBeNull();
    expect(panel()).not.toBe(first);
  });

  it('con la numeración lista pero sin plan no cuenta la tienda y dice el motivo', () => {
    const blocked = store(11, 'Tienda Norte', true);
    blocked.documents[0] = {
      ...blocked.documents[0],
      can_issue: false,
      blocked_reason: 'Tu plan Básico no tiene facturación electrónica.',
    };
    const { text } = create({ response: { ...RESPONSE, establishments: [blocked] } });
    expect(text()).toContain('0 de 1 tienda ya puede facturar.');
    expect(text()).toContain('No puede emitir');
    expect(text()).toContain('Tu plan Básico no tiene facturación electrónica.');
  });

  it('una numeración que ya existe se edita, no se crea otra', () => {
    const link = (state: 'unassigned' | 'invalid_key') => {
      const target = store(12, 'Tienda Sur', false);
      target.documents[0] = { ...target.documents[0], state, fix_resolution_id: 8 };
      const { host } = create({ response: { ...RESPONSE, establishments: [target] } });
      const href =
        host
          .querySelector('[data-testid="establishment"] a[href*="/admin/invoicing/resolutions"]')
          ?.getAttribute('href') ?? '';
      TestBed.resetTestingModule();
      return href;
    };
    expect(link('unassigned')).toContain('edit=8&establishment_store_id=12');
    expect(link('unassigned')).not.toContain('create=');
    expect(link('invalid_key')).toMatch(/edit=8$/);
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

  it('a la tienda sin dirección solo la corrige quien tiene permiso de cambio', () => {
    const response = { ...RESPONSE, establishments: [store(12, 'Tienda Sur', false)] };
    const fix = (write: boolean) => {
      const { host, text } = create({ response, write });
      const href = host.querySelector('[data-testid="fix-address"]')?.getAttribute('href') ?? null;
      expect(text()).toContain('Dirección incompleta');
      TestBed.resetTestingModule();
      return href;
    };
    expect(fix(true)).toBe('/admin/stores');
    expect(fix(false)).toBeNull();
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
