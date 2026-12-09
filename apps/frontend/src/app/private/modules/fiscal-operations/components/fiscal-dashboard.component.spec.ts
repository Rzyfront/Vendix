import { DeferBlockState, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { NEVER, of, throwError } from 'rxjs';
import { Router, provideRouter } from '@angular/router';

import { FiscalDashboardComponent } from './fiscal-dashboard.component';
import { FiscalOperationsService } from '../services/fiscal-operations.service';
import { signal } from '@angular/core';
import { FiscalPendingService } from '../../../../core/services/fiscal-pending.service';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';

describe('FiscalDashboardComponent.checklistRoute', () => {
  const fiscalScope = signal<'STORE' | 'ORGANIZATION'>('ORGANIZATION');
  let router: Router;

  function create(scope: 'store' | 'organization' | 'platform') {
    const fixture = TestBed.createComponent(FiscalDashboardComponent);
    fixture.componentRef.setInput('scope', scope);
    return fixture.componentInstance;
  }

  const item = (link_hint: string) => ({
    key: 'k',
    label: 'l',
    complete: false,
    detail: '',
    link_hint,
  });

  beforeEach(() => {
    const serviceStub = new Proxy({}, { get: () => () => NEVER });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { fiscalScope } },
        { provide: FiscalOperationsService, useValue: serviceStub },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined },
        },
      ],
    });
    TestBed.overrideComponent(FiscalDashboardComponent, {
      set: { template: '', imports: [] },
    });
    fiscalScope.set('ORGANIZATION');
    router = TestBed.inject(Router);
  });

  afterEach(() => TestBed.resetTestingModule());

  for (const scope of ['store', 'organization'] as const) {
    it(`fiscal/dian apunta al asistente de activación en scope ${scope}`, () => {
      expect(create(scope).checklistRoute(item('fiscal/dian'))).toBe(
        '/admin/invoicing/activation',
      );
    });
  }

  it('organización con fiscal_scope STORE lleva la config DIAN a la vista por tienda', () => {
    fiscalScope.set('STORE');
    expect(create('organization').checklistRoute(item('fiscal/dian'))).toBe(
      '/admin/invoicing/dian-config',
    );
    expect(create('store').checklistRoute(item('fiscal/dian'))).toBe(
      '/admin/invoicing/activation',
    );
  });

  it('fiscal/dian conserva la ruta de plataforma en scope platform', () => {
    expect(create('platform').checklistRoute(item('fiscal/dian'))).toBe(
      '/super-admin/fiscal/invoicing/dian-config',
    );
  });

  it('goToChecklistItem navega con navigateByUrl a esa ruta', () => {
    const nav = spyOn(router, 'navigateByUrl').and.resolveTo(true);
    create('store').goToChecklistItem(item('fiscal/dian'));
    expect(nav).toHaveBeenCalledWith('/admin/invoicing/activation');
  });

  it('goToChecklistItem no navega si el hint no tiene destino', () => {
    const nav = spyOn(router, 'navigateByUrl').and.resolveTo(true);
    create('store').goToChecklistItem(item('desconocido'));
    expect(nav).not.toHaveBeenCalled();
  });
});

describe('FiscalDashboardComponent — prioridad: configuración y próximas obligaciones', () => {
  const checklist = {
    completion_pct: 50,
    items: [
      { key: 'dian', label: 'Facturación DIAN', complete: false, detail: 'Falta el certificado', link_hint: 'fiscal/dian' },
      { key: 'puc', label: 'Plan de cuentas', complete: true, detail: 'PUC listo', link_hint: 'accounting/chart-of-accounts' },
    ],
  };
  const overview = {
    stats: {
      upcoming: 1, overdue: 0, declarations_ready: 0, blocked: 0,
      rejected_documents: 0, open_close_sessions: 0, estimated_amount: 0, final_amount: 0,
    },
    next_obligations: [],
  };
  let service: Record<string, jasmine.Spy>;

  beforeEach(() => {
    service = {
      getConfigChecklist: jasmine.createSpy().and.returnValue(of({ data: checklist })),
      getOverview: jasmine.createSpy().and.returnValue(of({ data: overview })),
    };
    TestBed.configureTestingModule({
      imports: [FiscalDashboardComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AuthFacade, useValue: { fiscalScope: signal('STORE') } },
        { provide: FiscalOperationsService, useValue: service },
        {
          provide: FiscalPendingService,
          useValue: { items: signal([]), setFromChecklist: () => undefined },
        },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => String(v) },
        },
      ],
    });
  });

  afterEach(() => TestBed.resetTestingModule());

  async function render(scope: 'store' | 'platform' = 'store') {
    const fixture = TestBed.createComponent(FiscalDashboardComponent);
    fixture.componentRef.setInput('scope', scope);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('no muestra «Flujo del período» ni pide el flujo del período', async () => {
    const el = await render();
    expect(el.textContent).not.toContain('Flujo del período');
    expect(el.textContent).not.toContain('aquí converge todo');
    expect(Object.keys(service)).not.toContain('getFlowState');
    expect(service['getConfigChecklist']).toHaveBeenCalledWith('store');
    expect(service['getOverview']).toHaveBeenCalledWith('store');
  });

  it('lo primero es la configuración fiscal (con el detalle de lo que falta) y las próximas obligaciones, antes de los indicadores', async () => {
    const el = await render();
    const setup = el.querySelector('[data-testid="fiscal-setup-section"]')!;
    const obligations = el.querySelector('[data-testid="fiscal-next-obligations"]')!;
    const stats = el.querySelector('.stats-container')!;
    expect(setup).not.toBeNull();
    expect(obligations).not.toBeNull();
    // Same top row (shared grid), both before the stats.
    expect(setup.parentElement).toBe(obligations.parentElement);
    expect(setup.compareDocumentPosition(stats) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(obligations.compareDocumentPosition(stats) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const missing = el.querySelector('[data-testid="fiscal-setup-missing"]')!.textContent!;
    expect(missing).toContain('Facturación DIAN');
    expect(missing).toContain('Falta el certificado');
    expect(missing).not.toContain('Plan de cuentas');
    expect(el.querySelector('[data-testid="fiscal-setup-done"]')!.textContent).toContain('Plan de cuentas');
    expect(el.querySelector('[data-testid="fiscal-setup-summary"]')!.textContent!.trim()).toBe(
      '1 de 2 piezas listas · falta 1.',
    );
  });

  it('con todo configurado dice que está completa', async () => {
    checklist.items[0].complete = true;
    try {
      const el = await render();
      expect(el.querySelector('[data-testid="fiscal-setup-missing"]')).toBeNull();
      expect(el.querySelector('[data-testid="fiscal-setup-complete"]')!.textContent).toContain(
        'Tu configuración fiscal está completa.',
      );
    } finally {
      checklist.items[0].complete = false;
    }
  });

  it('«Próximas obligaciones» cabe a media pantalla: 3 columnas con periodo y entidad apilados bajo el tipo', async () => {
    service['getOverview'].and.returnValue(
      of({
        data: {
          ...overview,
          next_obligations: [
            {
              id: 1,
              type: 'vat_return',
              period_year: 2026,
              period_month: 11,
              due_date: '2026-12-15',
              status: 'pending',
              accounting_entity: { business_name: 'Tienda Centro' },
              store: { name: 'Sede Norte' },
            },
          ],
        },
      }),
    );
    const fixture = TestBed.createComponent(FiscalDashboardComponent);
    fixture.componentRef.setInput('scope', 'store');
    fixture.detectChanges();
    await fixture.whenStable();
    // The table body is `@defer (on viewport)`: render it as the browser would.
    for (const block of await fixture.getDeferBlocks()) {
      await block.render(DeferBlockState.Complete);
    }
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const table = el.querySelector('[data-testid="fiscal-next-obligations"] app-table')!;
    const headers = Array.from(table.querySelectorAll('th')).map((th) => th.textContent!.trim());
    expect(headers).toEqual(['Obligación', 'Vence', 'Estado']);
    const cell = table.querySelector('[data-testid="obligation-cell"]')!;
    expect(cell.querySelector('[data-testid="obligation-type"]')!.textContent!.trim()).toBe('IVA');
    expect(cell.querySelector('[data-testid="obligation-meta"]')!.textContent!.replace(/\s+/g, ' ').trim()).toBe(
      '2026-11 · Tienda Centro · Sede Norte',
    );
  });
  it('en un celular de 320 px el título y el contador de «Próximas obligaciones» no se parten', async () => {
    service['getOverview'].and.returnValue(
      of({ data: { ...overview, stats: { ...overview.stats, upcoming: 12, overdue: 3 } } }),
    );
    const fixture = TestBed.createComponent(FiscalDashboardComponent);
    const host = fixture.nativeElement as HTMLElement;
    host.style.display = 'block';
    host.style.width = '320px';
    document.body.appendChild(host);
    try {
      fixture.componentRef.setInput('scope', 'store');
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const card = host.querySelector('[data-testid="fiscal-next-obligations"]') as HTMLElement;
      const oneLine = (el: HTMLElement) =>
        el.getBoundingClientRect().height <= parseFloat(getComputedStyle(el).lineHeight) + 1;
      const title = card.querySelector('h2') as HTMLElement;
      const count = card.querySelector('[data-testid="obligations-count"]') as HTMLElement;
      expect(count.textContent!.replace(/\s+/g, ' ').trim()).toBe('12 por vencer · 3 vencidas');
      expect(oneLine(title)).withContext('title on one line').toBe(true);
      expect(oneLine(count)).withContext('counter on one line').toBe(true);
      // The heading stays left-aligned like the other card headers.
      const row = title.parentElement!;
      const icon = row.querySelector('app-icon') as HTMLElement;
      expect(icon.getBoundingClientRect().left - row.getBoundingClientRect().left)
        .withContext('icon at the row start')
        .toBe(parseFloat(getComputedStyle(row).paddingLeft));
      expect(row.scrollWidth).withContext('nothing overflows the row').toBeLessThanOrEqual(row.clientWidth);
    } finally {
      host.remove();
    }
  });

  it('«Próximas obligaciones» no se desborda a media pantalla con nombres largos: periodo y entidad envuelven', async () => {
    service['getOverview'].and.returnValue(
      of({
        data: {
          ...overview,
          next_obligations: [
            {
              id: 1,
              type: 'vat_return',
              period_year: 2026,
              period_month: 11,
              due_date: '2026-12-15',
              status: 'pending',
              accounting_entity: { business_name: 'Tech Solutions Internacional de Colombia S.A.S.' },
              store: { name: 'Tienda Principal del Centro Comercial Andino' },
            },
          ],
        },
      }),
    );
    const fixture = TestBed.createComponent(FiscalDashboardComponent);
    const host = fixture.nativeElement as HTMLElement;
    // Half-width card at lg: about 360 px of usable width.
    host.style.display = 'block';
    host.style.width = '360px';
    document.body.appendChild(host);
    try {
      fixture.componentRef.setInput('scope', 'store');
      fixture.detectChanges();
      await fixture.whenStable();
      for (const block of await fixture.getDeferBlocks()) {
        await block.render(DeferBlockState.Complete);
      }
      fixture.detectChanges();
      const card = host.querySelector('[data-testid="fiscal-next-obligations"]') as HTMLElement;
      const table = card.querySelector('table') as HTMLElement;
      expect(table).withContext('table rendered').not.toBeNull();
      // The test browser is narrower than md: show the desktop table as the
      // responsive view does from md up, then measure it.
      for (let node: HTMLElement | null = table; node && node !== card; node = node.parentElement) {
        if (getComputedStyle(node).display === 'none') node.style.display = 'block';
      }
      expect(table.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
      const meta = card.querySelector('[data-testid="obligation-meta"]') as HTMLElement;
      // Nothing is cut: the full period and entity are readable.
      expect(meta.scrollWidth).toBeLessThanOrEqual(meta.clientWidth);
      expect(meta.textContent!.replace(/\s+/g, ' ').trim()).toBe(
        '2026-11 · Tech Solutions Internacional de Colombia S.A.S. · Tienda Principal del Centro Comercial Andino',
      );
    } finally {
      host.remove();
    }
  });

  it('mientras carga la configuración, el lector de pantalla oye «Cargando»', async () => {
    service['getConfigChecklist'].and.returnValue(NEVER);
    const el = await render();
    const setup = el.querySelector('[data-testid="fiscal-setup-section"]')!;
    const status = setup.querySelector('[role="status"]');
    expect(status).not.toBeNull();
    expect(status!.closest('[aria-hidden="true"]')).toBeNull();
    expect(status!.textContent).toContain('Cargando');
  });

  it('si el resumen fiscal falla, las estadísticas y «Riesgo operativo» muestran «—», nunca un 0', async () => {
    service['getOverview'].and.returnValue(throwError(() => new Error('500')));
    const el = await render();
    const stats = el.querySelector('.stats-container')!.textContent!;
    const risk = el.querySelector('[data-testid="fiscal-operational-risk"]')!;
    expect(stats).not.toMatch(/(^|\s)\$?0(\s|$)/);
    expect(stats.match(/—/g)?.length).toBe(4);
    const riskValues = Array.from(risk.querySelectorAll('strong')).map((n) => n.textContent!.trim());
    expect(riskValues).toEqual(['—', '—', '—']);
    // The only error message, with its retry, stays in «Próximas obligaciones».
    expect(el.querySelector('[data-testid="obligations-count"]')).toBeNull();
    expect(el.querySelector('[data-testid="fiscal-next-obligations"]')!.textContent).toContain('Reintentar');
  });

  it('mientras carga el resumen, «Riesgo operativo» muestra un esqueleto y no ceros', async () => {
    service['getOverview'].and.returnValue(NEVER);
    const el = await render();
    const risk = el.querySelector('[data-testid="fiscal-operational-risk"]')!;
    expect(risk.querySelectorAll('strong').length).toBe(0);
    expect(risk.querySelector('[data-testid="fiscal-operational-risk-loading"]')).not.toBeNull();
    expect(risk.querySelector('[role="status"]')!.textContent).toContain('Cargando');
  });

  it('el porcentaje y «Cierres abiertos» se leen en el color de texto principal; el tono va en la barra', async () => {
    const el = await render();
    const pct = el.querySelector('[data-testid="fiscal-setup-pct"]')!;
    expect(pct.classList).toContain('text-text-primary');
    for (const tone of ['text-warning', 'text-error', 'text-success']) {
      expect(pct.classList).not.toContain(tone);
    }
    const bar = el.querySelector('[data-testid="fiscal-setup-bar"]')!;
    expect(bar.classList).toContain('bg-error'); // 50 % → tono de error en la barra
    // Riesgo operativo keeps its color in the dark text shades (AA on white).
    const risk = el.querySelector('[data-testid="fiscal-operational-risk"]')!;
    expect(risk.querySelector('.text-warning, .text-error')).toBeNull();
    expect(risk.querySelectorAll('strong.text-error-700, strong.text-warning-700').length).toBe(2);
  });

  it('un pendiente sin destino (plataforma) no es un botón; uno con destino sí', async () => {
    const original = checklist.items[1];
    checklist.items[1] = { key: 'iva', label: 'Impuestos', complete: false, detail: 'Sin tarifas', link_hint: 'taxes' };
    try {
      const el = await render('platform');
      const rows = Array.from(el.querySelectorAll('[data-testid="fiscal-setup-missing"] li'));
      expect(rows.length).toBe(2);
      expect(rows[0].querySelector('button')!.textContent).toContain('Facturación DIAN');
      expect(rows[1].querySelector('button')).toBeNull();
      expect(rows[1].textContent).toContain('Impuestos');
      expect(rows[1].textContent).not.toContain('Configurar');
    } finally {
      checklist.items[1] = original;
    }
  });
});
