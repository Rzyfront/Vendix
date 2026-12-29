import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { DialogService, SelectorComponent, ToastService } from '../../../../../shared/components/index';
import { STORE_TIMEZONE } from '../../../../../shared/services/store-timezone.token';
import { VendixPrintApiService } from '../../../../../shared/services/vendix-print/vendix-print-api.service';
import { VendixPrintLiveService } from '../../../../../shared/services/vendix-print/vendix-print-live.service';
import {
  PrintAgent,
  PrintJob,
  PrintRoute,
  PrintRouteScopes,
} from '../../../../../shared/services/vendix-print/vendix-print.models';
import { VendixPrintPage } from './vendix-print.page';

const agent = (over: Partial<PrintAgent> = {}): PrintAgent => ({
  id: 1,
  name: 'PC caja',
  app_version: '0.1.0',
  os_version: null,
  last_seen_at: '2026-12-01T15:00:00.000Z',
  created_at: '2026-12-01T15:00:00.000Z',
  is_online: true,
  printers: [
    {
      id: 7,
      agent_id: 1,
      name: 'Cocina',
      printer_key: 'EPSON TM-T20',
      connection: 'windows',
      paper_width_mm: 80,
      dpi: null,
      is_active: true,
      is_available: true,
      status_message: null,
    },
  ],
  ...over,
});
const route = (over: Partial<PrintRoute>): PrintRoute => ({
  id: 1,
  format_type: 'pos_sale_ticket',
  kds_id: null,
  cash_register_id: null,
  kds_name: null,
  cash_register_name: null,
  printer_id: 7,
  copies: null,
  ...over,
});


/** Las filas de toda la tienda, que no dependen de áreas ni de cajas. */
const DOCUMENTOS = [
  'Tiquetes de despacho',
  'Remisiones',
  'Guías de ruta',
  'Cotizaciones',
  'Órdenes de compra',
  'Facturas electrónicas en carta',
  'Certificados de retención',
];
describe('VendixPrintPage', () => {
  let fixture: ComponentFixture<VendixPrintPage>;
  let api: jasmine.SpyObj<VendixPrintApiService>;
  let permissions: string[];
  let toast: jasmine.SpyObj<ToastService>;
  const linkedAgent = signal<{ id: number } | null>(null);
  const announceSent = jasmine.createSpy('announceSent').and.resolveTo();
  const release = jasmine.createSpy('release');

  /** Las consultas van en promesas que la estabilidad de Angular no espera. */
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve));
    }
    await fixture.whenStable();
  };
  const text = () => document.body.textContent ?? '';
  const button = (label: string) =>
    Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.trim().endsWith(label),
    );
  const open = async () => {
    fixture = TestBed.createComponent(VendixPrintPage);
    await settle();
  };
  const openRules = async (
    scopes: PrintRouteScopes,
    routes: PrintRoute[] = [],
    printers = agent().printers,
  ) => {
    api.agents.and.returnValue(of([agent({ printers })]));
    api.routeScopes.and.returnValue(of(scopes));
    api.routes.and.returnValue(of(routes));
    await open();
    button('Elegir impresoras')!.click();
    await settle();
  };
  const rows = () =>
    fixture.debugElement
      .queryAll(By.css('[data-testid^="rule-"]'))
      .map((row) => ({
        label: row.query(By.css('span')).nativeElement.textContent.trim() as string,
        selectors: row
          .queryAll(By.directive(SelectorComponent))
          .map((s) => s.componentInstance as SelectorComponent),
      }));
  const row = (label: string) => rows().find((r) => r.label === label)!;

  beforeEach(() => {
    linkedAgent.set(null);
    announceSent.calls.reset();
    release.calls.reset();
    permissions = ['read', 'manage', 'print'].map((p) => `store:vendix_print:${p}`);
    api = jasmine.createSpyObj<VendixPrintApiService>('api', [
      'agents',
      'routes',
      'routeScopes',
      'jobs',
      'createPairingCode',
      'printTest',
      'saveRoute',
      'removeRoute',
      'updatePrinter',
      'revokeAgent',
    ]);
    api.agents.and.returnValue(of([]));
    api.routes.and.returnValue(of([]));
    api.routeScopes.and.returnValue(of({ stations: [], cash_registers: [] }));
    api.jobs.and.returnValue(of([]));
    api.saveRoute.and.returnValue(of(route({})));
    api.removeRoute.and.returnValue(of({}));
    api.revokeAgent.and.returnValue(of({}));
    api.createPairingCode.and.callFake(() =>
      of({ code: 'ABCD-2345', expires_in_seconds: 600 }),
    );
    toast = jasmine.createSpyObj<ToastService>('toast', ['success', 'error']);
    TestBed.configureTestingModule({
      imports: [VendixPrintPage],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: VendixPrintApiService, useValue: api },
        {
          provide: AuthFacade,
          useValue: { hasPermission: (p: string) => permissions.includes(p) },
        },
        {
          provide: VendixPrintLiveService,
          useValue: {
            linkedAgent,
            announceSent,
            changes: signal(0),
            summary: signal(null),
            refresh: () => Promise.resolve(),
            watch: () => release,
          },
        },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(true) } },
        { provide: STORE_TIMEZONE, useValue: () => 'America/Bogota' },
      ],
    });
  });

  it('sin equipos explica los tres pasos y no ofrece una descarga que no existe', async () => {
    await open();
    expect(text()).toContain('Empieza en tres pasos');
    expect(button('Descarga disponible pronto')!.disabled).toBeTrue();
    expect(document.body.querySelector('[data-testid="download-link"]')).toBeNull();
    fixture.destroy();
    expect(release).toHaveBeenCalled();
  });

  it('vincular muestra el código y avisa cuando la app lo usa', async () => {
    await open();
    button('Vincular equipo')!.click();
    await settle();
    expect(document.body.querySelector('[data-testid="pairing-code"]')?.textContent).toContain(
      'ABCD-2345',
    );
    linkedAgent.set({ id: 9 });
    await settle();
    expect(document.body.querySelector('[data-testid="link-done"]')).not.toBeNull();
    button('Listo')!.click();
    await settle();
    expect(document.body.querySelector('app-link-agent-modal')).toBeNull();
  });

  it('un código vencido ofrece generar otro', async () => {
    api.createPairingCode.and.returnValue(
      of({ code: 'ABCD-2345', expires_in_seconds: 0 }),
    );
    await open();
    button('Vincular equipo')!.click();
    await settle();
    expect(text()).toContain('El código venció');
    button('Generar otro código')!.click();
    await settle();
    expect(api.createPairingCode).toHaveBeenCalledTimes(2);
  });

  it('el código cuenta su duración aunque la hora del equipo esté adelantada', async () => {
    spyOn(Date, 'now').and.returnValue(new Date('2099-01-01').getTime());
    await open();
    button('Vincular equipo')!.click();
    await settle();
    expect(text()).toContain('ABCD-2345');
    expect(text()).toContain('Vence en 10:00');
  });

  it('el código empieza en 10:00 aunque la página lleve rato abierta', async () => {
    // Con este reloj, (recibido + 600000) − recibido da un poco más de 600000.
    spyOn(performance, 'now').and.returnValue(500000.1);
    await open();
    button('Vincular equipo')!.click();
    await settle();
    expect(text()).toContain('Vence en 10:00');
  });

  it('si falla el guardado, el interruptor y el papel vuelven a lo guardado', async () => {
    api.agents.and.returnValue(of([agent()]));
    api.updatePrinter.and.returnValue(throwError(() => new Error('sin internet')));
    await open();
    const toggle = () =>
      document.body.querySelector<HTMLElement>('[data-testid="printer-7"] button[aria-pressed]')!;
    const paper = () =>
      document.body.querySelector<HTMLSelectElement>('[data-testid="printer-7"] select')!;
    expect(toggle().getAttribute('aria-pressed')).toBe('true');
    toggle().click();
    await settle();
    expect(api.updatePrinter).toHaveBeenCalledWith(7, { is_active: false });
    expect(toggle().getAttribute('aria-pressed')).toBe('true');

    const saved = paper().selectedOptions[0].textContent;
    paper().selectedIndex = Array.from(paper().options).findIndex((o) => o.textContent !== saved && !o.disabled);
    paper().dispatchEvent(new Event('change'));
    await settle();
    expect(api.updatePrinter).toHaveBeenCalledTimes(2);
    expect(paper().selectedOptions[0].textContent).toBe(saved);
    expect(toast.error).toHaveBeenCalledTimes(2);
  });

  it('la resolución empieza en automática, se elige y se puede devolver', async () => {
    api.agents.and.returnValue(of([agent()]));
    api.updatePrinter.and.returnValue(of({}));
    await open();
    const resolution = () =>
      fixture.debugElement
        .queryAll(By.directive(SelectorComponent))
        .map((s) => s.componentInstance as SelectorComponent)
        .find((s) => s.options().some((o) => o.value === 180))!;
    expect(resolution().value()).toBe(0);
    resolution().valueChange.emit(180);
    resolution().valueChange.emit(0);
    await settle();
    expect(api.updatePrinter.calls.allArgs()).toEqual([
      [7, { dpi: 180 }],
      [7, { dpi: null }],
    ]);
  });

  it('muestra el estado del equipo e imprime una prueba', async () => {
    api.agents.and.returnValue(of([agent({ is_online: false })]));
    const job = { id: 5 } as PrintJob;
    api.printTest.and.returnValue(of(job));
    await open();
    expect(text()).toContain('Desconectado');
    expect(text()).toContain('Última conexión');
    button('Imprimir prueba')!.click();
    await settle();
    expect(api.printTest).toHaveBeenCalledOnceWith(7);
    expect(announceSent).toHaveBeenCalledWith(job, jasmine.any(String));
  });

  it('desvincular pide confirmación y vuelve a leer los equipos', async () => {
    api.agents.and.returnValue(of([agent()]));
    await open();
    button('Desvincular')!.click();
    await settle();
    expect(api.revokeAgent).toHaveBeenCalledOnceWith(1);
    expect(api.agents).toHaveBeenCalledTimes(2);
  });

  it('quien solo puede ver no cambia nada', async () => {
    permissions = ['store:vendix_print:read'];
    api.agents.and.returnValue(of([agent()]));
    await open();
    for (const label of ['Vincular equipo', 'Desvincular', 'Imprimir prueba', 'Impresiones']) {
      expect(button(label)).withContext(label).toBeUndefined();
    }
    expect(api.jobs).not.toHaveBeenCalled();
  });

  it('una tienda de una caja y sin cocina ve una regla por documento', async () => {
    await openRules({ stations: [], cash_registers: [{ id: 3, name: 'Caja 1' }] });
    expect(rows().map((r) => r.label)).toEqual(['Todas las cajas', 'Todas las cajas', ...DOCUMENTOS]);
    expect(row('Todas las cajas').selectors.length).toBe(1);
  });

  it('asignar una caja guarda el ticket y la factura en la misma impresora', async () => {
    await openRules({
      stations: [],
      cash_registers: [
        { id: 3, name: 'Caja 1' },
        { id: 4, name: 'Caja 2' },
      ],
    });
    row('Caja 2').selectors[0].valueChange.emit(7);
    await settle();
    expect(api.saveRoute.calls.allArgs().map(([r]) => r)).toEqual([
      { format_type: 'pos_sale_ticket', printer_id: 7, cash_register_id: 4 },
      { format_type: 'pos_electronic_invoice', printer_id: 7, cash_register_id: 4 },
    ]);
    expect(api.routes).toHaveBeenCalledTimes(2);
  });

  it('un área se asigna con su comanda y sus copias', async () => {
    await openRules(
      {
        stations: [
          { id: 1, name: 'Parrilla' },
          { id: 2, name: 'Barra' },
        ],
        cash_registers: [],
      },
      [route({ id: 9, format_type: 'kitchen_ticket', kds_id: 2, kds_name: 'Barra' })],
    );
    expect(rows().map((r) => r.label)).toEqual([
      'Todas las áreas',
      'Parrilla',
      'Barra',
      'Todas las cajas',
      'Todas las cajas',
      ...DOCUMENTOS,
    ]);
    row('Barra').selectors[1].valueChange.emit(2);
    await settle();
    expect(api.saveRoute).toHaveBeenCalledOnceWith({
      format_type: 'kitchen_ticket',
      printer_id: 7,
      kds_id: 2,
      copies: 2,
    });
  });

  describe('documentos en hoja', () => {
    const papers = { dispatch_ticket: 'roll', dispatch_note: 'sheet', quotation: 'sheet', withholding_practiced: 'sheet' } as const;
    const laser = { ...agent().printers[0], id: 8, name: 'Láser', paper_width_mm: 216 };
    const offered = (label: string) =>
      row(label).selectors[0].options().map((o) => o.value);

    it('cada documento ofrece solo las impresoras de su papel', async () => {
      await openRules({ stations: [], cash_registers: [], papers }, [], [...agent().printers, laser]);
      expect(offered('Cotizaciones')).toEqual([0, 8]);
      expect(offered('Remisiones')).toEqual([0, 8]);
      expect(offered('Tiquetes de despacho')).toEqual([0, 7]);

      row('Remisiones').selectors[0].valueChange.emit(8);
      await settle();
      row('Certificados de retención').selectors[0].valueChange.emit(8);
      await settle();
      expect(api.saveRoute.calls.allArgs().map(([r]) => r)).toEqual([
        { format_type: 'dispatch_note', printer_id: 8 },
        { format_type: 'withholding_practiced', printer_id: 8 },
        { format_type: 'withholding_suffered', printer_id: 8 },
        { format_type: 'withholding_employee_certificate', printer_id: 8 },
      ]);
    });

    it('una regla que quedó en otro papel se ve y dice que sale desde el navegador', async () => {
      await openRules({ stations: [], cash_registers: [], papers }, [
        route({ format_type: 'dispatch_note', printer_id: 7 }),
      ]);
      expect(offered('Remisiones')).toEqual([0, 7]);
      expect(text()).toContain('Su plantilla es de hoja y esta impresora no: sale desde el navegador.');
    });

    it('«Hojas» se elige en una impresora de Windows, no en una de red, y no pide resolución', async () => {
      const network = { ...laser, id: 9, name: 'Red', connection: 'network' as const, paper_width_mm: 80 };
      api.agents.and.returnValue(of([agent({ printers: [...agent().printers, laser, network] })]));
      api.updatePrinter.and.returnValue(of({}));
      await open();
      const selectors = (id: number) =>
        fixture.debugElement
          .query(By.css(`[data-testid="printer-${id}"]`))
          .queryAll(By.directive(SelectorComponent))
          .map((s) => s.componentInstance as SelectorComponent);
      const papersOf = (id: number) => selectors(id)[0].options().map((o) => o.label);
      expect(papersOf(7)).toEqual(['80 mm', '58 mm', 'Hojas']);
      expect(papersOf(9)).toEqual(['80 mm', '58 mm']);
      expect(selectors(7).length).toBe(2);
      expect(selectors(8).length).toBe(1);
      selectors(7)[0].valueChange.emit(216);
      await settle();
      expect(api.updatePrinter).toHaveBeenCalledOnceWith(7, { paper_width_mm: 216 });
    });
  });

  it('las impresoras de un Android dicen cómo están conectadas y no ofrecen «Hojas»', async () => {
    const [base] = agent().printers;
    const bluetooth = { ...base, id: 21, printer_key: 'Bluetooth 66:22:3C:4D:5E:6F', connection: 'bluetooth' as const };
    const usb = { ...base, id: 22, printer_key: 'USB 0416:5011', connection: 'usb' as const };
    api.agents.and.returnValue(of([agent({ printers: [bluetooth, usb] })]));
    await open();
    const card = (id: number) => fixture.debugElement.query(By.css(`[data-testid="printer-${id}"]`));
    expect(card(21).nativeElement.textContent).toContain('Bluetooth · ');
    expect(card(22).nativeElement.textContent).toContain('Cable USB · ');
    for (const id of [21, 22]) {
      const paper = card(id).query(By.directive(SelectorComponent)).componentInstance as SelectorComponent;
      expect(paper.options().map((o) => o.label)).toEqual(['80 mm', '58 mm']);
    }
  });

  it('un área sin asignar dice «Sin impresora», aunque otra sí tenga', async () => {
    const stations = [{ id: 1, name: 'Parrilla' }, { id: 2, name: 'Barra' }];
    const none = (label: string) => row(label).selectors[0].options()[0].label;
    const barra = route({ id: 9, format_type: 'kitchen_ticket', kds_id: 2, kds_name: 'Barra' });
    await openRules({ stations, cash_registers: [] }, [barra]);
    for (const label of ['Todas las áreas', 'Parrilla', 'Barra']) {
      expect(none(label)).toBe('Sin impresora (cuadro del navegador)');
    }
  });

  it('con «Todas las áreas» asignada, el área sin la suya dice que usa esa', async () => {
    await openRules(
      { stations: [{ id: 1, name: 'Parrilla' }, { id: 2, name: 'Barra' }], cash_registers: [] },
      [route({ id: 9, format_type: 'kitchen_ticket' })],
    );
    expect(row('Parrilla').selectors[0].options()[0].label).toBe('La misma de todas las áreas');
  });

  it('un área apagada que aún recibe platos se puede asignar; sin impresora, usa la principal', async () => {
    await openRules(
      {
        stations: [
          { id: 1, name: 'Parrilla', is_active: true },
          { id: 2, name: 'Barra', is_active: false },
        ],
        cash_registers: [],
      },
    );
    const [printer] = row('Barra (inactiva)').selectors;
    expect(printer.options()[0].label).toBe('La del área principal, si tiene');
    printer.valueChange.emit(7);
    await settle();
    expect(api.saveRoute).toHaveBeenCalledOnceWith({
      format_type: 'kitchen_ticket',
      printer_id: 7,
      kds_id: 2,
    });
  });

  it('quitar la impresora borra las dos reglas y vuelve a como hoy', async () => {
    await openRules({ stations: [], cash_registers: [] }, [
      route({ id: 1 }),
      route({ id: 2, format_type: 'pos_electronic_invoice' }),
    ]);
    row('Todas las cajas').selectors[0].valueChange.emit(0);
    await settle();
    expect(api.removeRoute.calls.allArgs()).toEqual([[1], [2]]);
    expect(api.saveRoute).not.toHaveBeenCalled();
  });

  it('un guardado a medias se nota y no queda como bueno', async () => {
    await openRules({ stations: [], cash_registers: [] });
    api.saveRoute.and.returnValues(of(route({})), throwError(() => new Error('x')));
    api.routes.and.returnValue(of([route({})]));
    row('Todas las cajas').selectors[0].valueChange.emit(7);
    await settle();
    expect(toast.error).toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(text()).toContain('Quedó a medias');
  });

  it('una caja apagada con regla sigue a la vista para poder quitarla', async () => {
    await openRules({ stations: [], cash_registers: [] }, [
      route({ cash_register_id: 8, cash_register_name: 'Caja vieja' }),
      route({
        id: 2,
        format_type: 'pos_electronic_invoice',
        cash_register_id: 8,
        cash_register_name: 'Caja vieja',
      }),
    ]);
    expect(row('Caja vieja (inactiva)')).toBeDefined();
  });

  it('si no carga lo dice y permite reintentar', async () => {
    api.agents.and.returnValue(throwError(() => new Error('x')));
    await open();
    expect(text()).toContain('No se pudo cargar');
  });
});
