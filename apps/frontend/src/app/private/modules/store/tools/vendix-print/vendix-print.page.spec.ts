import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { DialogService, SelectorComponent, ToastService } from '../../../../../shared/components/index';
import { StoreUserLookupService } from '../../../../../shared/services/store-user-lookup.service';
import { STORE_TIMEZONE } from '../../../../../shared/services/store-timezone.token';
import { VendixPrintApiService } from '../../../../../shared/services/vendix-print/vendix-print-api.service';
import { VendixPrintLiveService } from '../../../../../shared/services/vendix-print/vendix-print-live.service';
import {
  PrintAgent,
  PrintJob,
  PrintOverviewRow,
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
  kind: 'app',
  is_this: false,
  prints_all: false,
  is_backup: false,
  roll_printer_id: null,
  sheet_printer_id: null,
  only_cash_register_ids: [],
  only_kds_ids: [],
  only_user_ids: [],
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
  copy_printer_ids: [],
  copies: null,
  ...over,
});

const PLACE = {
  printer_id: 7,
  printer_name: 'Cocina',
  agent_id: 1,
  agent_name: 'PC caja',
  is_ready: true,
  only_some_people: false,
};
const outcome = (over: Partial<PrintOverviewRow>): PrintOverviewRow => ({
  format_type: 'quotation',
  kds_id: null,
  cash_register_id: null,
  scope_name: null,
  source: 'all',
  places: [PLACE],
  backup: null,
  issue: null,
  ...over,
});
/** El otro equipo de la tienda, con su impresora. */
const BODEGA = agent({
  id: 2,
  name: 'PC bodega',
  printers: [{ ...agent().printers[0], id: 20, agent_id: 2, name: 'Bodega' }],
});

describe('VendixPrintPage', () => {
  let fixture: ComponentFixture<VendixPrintPage>;
  let api: jasmine.SpyObj<VendixPrintApiService>;
  let permissions: string[];
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;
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
  const openChoices = async (
    scopes: PrintRouteScopes,
    routes: PrintRoute[] = [],
    agents = [agent()],
  ) => {
    api.agents.and.returnValue(of(agents));
    api.routeScopes.and.returnValue(of(scopes));
    api.routes.and.returnValue(of(routes));
    await open();
    pick('some');
    await settle();
  };
  const one = (testId: string) => document.body.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const pick = (mode: string, id = 1) => one(`mode-${id}-${mode}`)!.click();
  const chosen = (id = 1) =>
    ['all', 'some', 'none'].find((m) => one(`mode-${id}-${m}`)?.getAttribute('aria-checked') === 'true');
  const lines = () => fixture.debugElement.queryAll(By.css('[data-testid^="choice-"]'));
  const line = (key: string) => {
    const el = lines().find((l) => l.attributes['data-testid']?.startsWith(`choice-${key}-`))!;
    return {
      text: (el.nativeElement as HTMLElement).textContent ?? '',
      toggle: el.nativeElement.querySelector('button[aria-pressed]') as HTMLButtonElement,
      selectors: el
        .queryAll(By.directive(SelectorComponent))
        .map((s) => s.componentInstance as SelectorComponent),
    };
  };
  const NONE: PrintRouteScopes = { stations: [], cash_registers: [] };
  const conflict = (details: { other_all: boolean; other_rules: boolean }) =>
    throwError(
      () => new HttpErrorResponse({ status: 409, error: { error_code: 'VENDIX_PRINT_CONFLICT_001', details } }),
    );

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
      'releaseRoute',
      'overview',
      'setCoverage',
      'updateAgent',
      'registerBrowser',
      'updatePrinter',
      'revokeAgent',
    ]);
    api.agents.and.returnValue(of([]));
    api.routes.and.returnValue(of([]));
    api.routeScopes.and.returnValue(of({ stations: [], cash_registers: [] }));
    api.jobs.and.returnValue(of([]));
    api.saveRoute.and.returnValue(of(route({})));
    api.releaseRoute.and.returnValue(of({}));
    api.overview.and.returnValue(of([]));
    api.setCoverage.and.returnValue(of({}));
    api.updateAgent.and.returnValue(of({}));
    api.registerBrowser.and.returnValue(of({ id: 3 }));
    api.revokeAgent.and.returnValue(of({}));
    api.createPairingCode.and.callFake(() =>
      of({ code: 'ABCD-2345', expires_in_seconds: 600 }),
    );
    toast = jasmine.createSpyObj<ToastService>('toast', ['success', 'error']);
    dialog = jasmine.createSpyObj<DialogService>('dialog', ['confirm', 'confirmChoice', 'prompt']);
    dialog.confirm.and.resolveTo(true);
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
        { provide: DialogService, useValue: dialog },
        { provide: StoreUserLookupService, useValue: {} },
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
    expect(one('mode-1-all')!.hasAttribute('disabled')).toBeTrue();
    expect(api.jobs).not.toHaveBeenCalled();
  });

  describe('qué imprime cada equipo (QUI-1494)', () => {
    it('sin nada elegido solo administra; «Todo» se guarda con un toque', async () => {
      api.agents.and.returnValue(of([agent()]));
      await open();
      expect(chosen()).toBe('none');
      pick('all');
      await settle();
      expect(api.setCoverage).toHaveBeenCalledOnceWith(1, { mode: 'all' });
    });

    it('con reglas de antes aparece en «Solo lo que elija», con lo suyo encendido', async () => {
      api.agents.and.returnValue(of([agent()]));
      api.routes.and.returnValue(
        of([route({ id: 1 }), route({ id: 2, format_type: 'pos_electronic_invoice' })]),
      );
      await open();
      expect(chosen()).toBe('some');
      expect(line('pos_sale_ticket-all').toggle.getAttribute('aria-pressed')).toBe('true');
      expect(line('cash_session_close-all').toggle.getAttribute('aria-pressed')).toBe('false');
    });

    it('«Solo lo que elija» no guarda nada hasta elegir', async () => {
      await openChoices(NONE);
      expect(chosen()).toBe('some');
      expect(api.setCoverage).not.toHaveBeenCalled();
      line('pos_sale_ticket-all').toggle.click();
      await settle();
      expect(api.saveRoute.calls.allArgs().map(([r]) => r)).toEqual([
        { format_type: 'pos_sale_ticket', printer_id: 7 },
        { format_type: 'pos_electronic_invoice', printer_id: 7 },
      ]);
      expect(dialog.confirmChoice).not.toHaveBeenCalled();
    });

    it('una caja o un área se eligen por aparte', async () => {
      await openChoices({
        stations: [{ id: 1, name: 'Parrilla' }, { id: 2, name: 'Barra' }],
        cash_registers: [{ id: 3, name: 'Caja 1' }],
      });
      // Con una sola caja, «todas» ya lo dice.
      expect(one('scopes-pos_sale_ticket')).toBeNull();
      one('scopes-kitchen_ticket')!.click();
      await settle();
      line('kitchen_ticket-2').toggle.click();
      await settle();
      expect(api.saveRoute).toHaveBeenCalledOnceWith({
        format_type: 'kitchen_ticket',
        printer_id: 7,
        kds_id: 2,
      });
    });

    it('un área sin la suya dice que ya sale con todas', async () => {
      const stations = [{ id: 1, name: 'Parrilla' }, { id: 2, name: 'Barra' }];
      await openChoices({ ...NONE, stations }, [
        route({ format_type: 'kitchen_ticket' }),
        route({ id: 2, format_type: 'kitchen_ticket', kds_id: 2 }),
      ]);
      expect(line('kitchen_ticket-1').text).toContain('Ya sale aquí, con todas las áreas.');
      expect(line('kitchen_ticket-2').text).not.toContain('Ya sale aquí');
    });

    it('las copias se guardan en su regla', async () => {
      await openChoices(NONE, [route({ format_type: 'cash_session_close' })]);
      line('cash_session_close-all').selectors[0].valueChange.emit(2);
      await settle();
      expect(api.saveRoute).toHaveBeenCalledOnceWith({
        format_type: 'cash_session_close',
        printer_id: 7,
        copies: 2,
      });
    });

    it('apagar un documento suelta solo lo de este equipo', async () => {
      await openChoices(NONE, [
        route({ id: 1 }),
        route({ id: 2, format_type: 'pos_electronic_invoice' }),
      ]);
      line('pos_sale_ticket-all').toggle.click();
      await settle();
      expect(api.releaseRoute.calls.allArgs().map(([r]) => r)).toEqual([
        { format_type: 'pos_sale_ticket', printer_id: 7 },
        { format_type: 'pos_electronic_invoice', printer_id: 7 },
      ]);
      expect(api.saveRoute).not.toHaveBeenCalled();
    });

    const inBodega = () => [route({ format_type: 'cash_session_close', printer_id: 20 })];

    it('si otro equipo ya lo imprime pregunta, y cerrar la pregunta no cambia nada', async () => {
      await openChoices(NONE, inBodega(), [agent(), BODEGA]);
      const key = 'cash_session_close-all';
      expect(line(key).text).toContain('Hoy sale en «PC bodega».');

      dialog.confirmChoice.and.resolveTo('dismiss');
      line(key).toggle.click();
      await settle();
      expect(api.saveRoute).not.toHaveBeenCalled();
      expect(line(key).toggle.getAttribute('aria-pressed')).toBe('false');
    });

    for (const [answer, label, extra] of [
      ['confirm', 'solo aquí', {}],
      ['cancel', 'en los dos', { copy: true }],
    ] as const) {
      it(`si otro equipo ya lo imprime se puede elegir «${label}»`, async () => {
        await openChoices(NONE, inBodega(), [agent(), BODEGA]);
        dialog.confirmChoice.and.resolveTo(answer);
        line('cash_session_close-all').toggle.click();
        await settle();
        expect(api.saveRoute.calls.allArgs().map(([r]) => r)).toEqual([
          { format_type: 'cash_session_close', printer_id: 7, ...extra },
        ]);
      });
    }

    it('«en los dos» con el que imprime todo le deja a él su copia', async () => {
      await openChoices(NONE, [], [agent(), { ...BODEGA, prints_all: true }]);
      dialog.confirmChoice.and.resolveTo('cancel');
      line('cash_session_close-all').toggle.click();
      await settle();
      expect(api.saveRoute.calls.allArgs().map(([r]) => r)).toEqual([
        { format_type: 'cash_session_close', printer_id: 7, copy: true },
        { format_type: 'cash_session_close', printer_id: 20, copy: true },
      ]);
    });

    it('elegir un área que hoy saca el que imprime todo también pregunta', async () => {
      const stations = [{ id: 1, name: 'Parrilla' }, { id: 2, name: 'Barra' }];
      await openChoices({ ...NONE, stations }, [], [agent(), { ...BODEGA, prints_all: true, only_kds_ids: [2] }]);
      one('scopes-kitchen_ticket')!.click();
      await settle();
      // La Parrilla no le llega a la bodega: no hay a quién quitársela.
      expect(line('kitchen_ticket-1').text).not.toContain('Hoy sale');
      expect(line('kitchen_ticket-2').text).toContain('Hoy sale en «PC bodega», que imprime todo.');
      dialog.confirmChoice.and.resolveTo('cancel');
      line('kitchen_ticket-2').toggle.click();
      await settle();
      expect(api.saveRoute.calls.allArgs().map(([r]) => r)).toEqual([
        { format_type: 'kitchen_ticket', kds_id: 2, printer_id: 7, copy: true },
        { format_type: 'kitchen_ticket', kds_id: 2, printer_id: 20, copy: true },
      ]);
    });

    it('elegir un área que otro equipo saca con todas también pregunta, y puede salir en los dos', async () => {
      const stations = [{ id: 1, name: 'Parrilla' }, { id: 2, name: 'Barra' }];
      const all = route({ format_type: 'kitchen_ticket', printer_id: 20 });
      await openChoices({ ...NONE, stations }, [all], [agent(), BODEGA]);
      one('scopes-kitchen_ticket')!.click();
      await settle();
      expect(line('kitchen_ticket-2').text).toContain('Hoy sale en «PC bodega», con todas las áreas.');
      dialog.confirmChoice.and.resolveTo('cancel');
      line('kitchen_ticket-2').toggle.click();
      await settle();
      expect(dialog.confirmChoice.calls.mostRecent().args[0].message).toContain('«PC bodega»');
      expect(api.saveRoute.calls.allArgs().map(([r]) => r)).toEqual([
        { format_type: 'kitchen_ticket', kds_id: 2, printer_id: 7, copy: true },
        { format_type: 'kitchen_ticket', kds_id: 2, printer_id: 20, copy: true },
      ]);
    });

    it('con dos en «Todo» la pregunta nombra a los dos y ninguno deja de recibirlo', async () => {
      const office = agent({
        id: 3, name: 'PC oficina', prints_all: true,
        printers: [{ ...agent().printers[0], id: 30, agent_id: 3, name: 'Oficina' }],
      });
      await openChoices(NONE, [], [agent(), { ...BODEGA, prints_all: true }, office]);
      expect(line('cash_session_close-all').text).toContain('Hoy sale en «PC bodega» y «PC oficina», que imprimen todo.');
      dialog.confirmChoice.and.resolveTo('cancel');
      line('cash_session_close-all').toggle.click();
      await settle();
      const [question] = dialog.confirmChoice.calls.mostRecent().args;
      expect(question.message).toContain('«PC bodega» y «PC oficina»');
      expect(question.cancelText).toBe('En todos');
      expect(api.saveRoute.calls.allArgs().map(([r]) => r.printer_id)).toEqual([7, 20, 30]);
    });

    it('la pregunta dice que las hojas siguen en el equipo que sí las imprime', async () => {
      const laser = { ...BODEGA.printers[0], id: 21, name: 'Láser', paper_width_mm: 216 };
      const office = { ...BODEGA, printers: [...BODEGA.printers, laser] };
      api.agents.and.returnValue(of([agent(), office]));
      api.routeScopes.and.returnValue(of({ ...NONE, papers: { quotation: 'sheet' } } as PrintRouteScopes));
      api.routes.and.returnValue(of([route({ printer_id: 20 }), route({ id: 2, format_type: 'quotation', printer_id: 21 })]));
      api.setCoverage.and.returnValue(conflict({ other_all: false, other_rules: true }));
      dialog.confirmChoice.and.resolveTo('dismiss');
      await open();
      pick('all');
      await settle();
      expect(dialog.confirmChoice.calls.mostRecent().args[0].message).toContain('Las hojas carta siguen allá');
    });

    it('si dos quieren «Todo», pregunta quién manda y no cambia nada si cierra', async () => {
      api.agents.and.returnValue(of([agent(), { ...BODEGA, prints_all: true }]));
      api.setCoverage.and.returnValue(conflict({ other_all: true, other_rules: false }));
      dialog.confirmChoice.and.resolveTo('dismiss');
      await open();
      pick('all');
      await settle();
      expect(dialog.confirmChoice.calls.mostRecent().args[0].message).toContain('«PC bodega»');
      expect(api.setCoverage).toHaveBeenCalledTimes(1);
      expect(toast.error).not.toHaveBeenCalled();

      api.setCoverage.and.returnValues(conflict({ other_all: true, other_rules: false }), of({}));
      dialog.confirmChoice.and.resolveTo('confirm');
      pick('all');
      await settle();
      expect(api.setCoverage.calls.mostRecent().args).toEqual([1, { mode: 'all', other_all: 'replace' }]);
    });

    it('«Nada» con documentos elegidos pide confirmación', async () => {
      await openChoices(NONE, [route({})]);
      dialog.confirm.and.resolveTo(false);
      pick('none');
      await settle();
      expect(api.setCoverage).not.toHaveBeenCalled();
      dialog.confirm.and.resolveTo(true);
      pick('none');
      await settle();
      expect(api.setCoverage).toHaveBeenCalledOnceWith(1, { mode: 'none' });
    });

    it('cada documento ofrece solo las impresoras de su papel', async () => {
      const laser = { ...agent().printers[0], id: 8, name: 'Láser', paper_width_mm: 216 };
      const papers = { quotation: 'sheet', withholding_practiced: 'sheet' } as const;
      await openChoices({ ...NONE, papers }, [], [agent({ printers: [...agent().printers, laser] })]);
      line('quotation-all').toggle.click();
      await settle();
      line('withholding_practiced-all').toggle.click();
      await settle();
      expect(api.saveRoute.calls.allArgs().map(([r]) => r)).toEqual([
        { format_type: 'quotation', printer_id: 8 },
        { format_type: 'withholding_practiced', printer_id: 8 },
        { format_type: 'withholding_suffered', printer_id: 8 },
        { format_type: 'withholding_employee_certificate', printer_id: 8 },
      ]);
    });

    it('sin impresora de ese papel no se puede encender, y dice por qué', async () => {
      await openChoices({ ...NONE, papers: { quotation: 'sheet' } });
      expect(line('quotation-all').toggle.disabled).toBeTrue();
      expect(line('quotation-all').text).toContain('Este equipo no tiene impresora de hojas.');
    });

    it('una regla que quedó en otro papel dice que sale desde el navegador', async () => {
      await openChoices({ ...NONE, papers: { dispatch_note: 'sheet' } }, [
        route({ format_type: 'dispatch_note' }),
      ]);
      expect(line('dispatch_note-all').text).toContain('sale desde el navegador');
    });

    it('un guardado a medias se nota y no queda como bueno', async () => {
      await openChoices(NONE);
      api.saveRoute.and.returnValues(of(route({})), throwError(() => new Error('x')));
      api.routes.and.returnValue(of([route({})]));
      line('pos_sale_ticket-all').toggle.click();
      await settle();
      expect(toast.error).toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
      expect(line('pos_sale_ticket-all').text).toContain('Quedó a medias');
    });

    it('una caja apagada con regla sigue a la vista para poder quitarla', async () => {
      await openChoices(NONE, [route({ cash_register_id: 8, cash_register_name: 'Caja vieja' })]);
      expect(line('pos_sale_ticket-8').text).toContain('Caja vieja (inactiva)');
    });

    it('el respaldo se marca en el equipo; si falla, el interruptor vuelve', async () => {
      api.agents.and.returnValue(of([agent()]));
      api.updateAgent.and.returnValue(throwError(() => new Error('sin internet')));
      await open();
      const backup = () => one('backup-1')!.querySelector<HTMLButtonElement>('button')!;
      backup().click();
      await settle();
      expect(api.updateAgent).toHaveBeenCalledOnceWith(1, { is_backup: true });
      expect(backup().getAttribute('aria-pressed')).toBe('false');
    });

    it('este navegador también puede ser un equipo', async () => {
      dialog.prompt.and.resolveTo(' Tableta ');
      await open();
      button('Usar este equipo')!.click();
      await settle();
      expect(api.registerBrowser).toHaveBeenCalledOnceWith(jasmine.any(String), 'Tableta');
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

  describe('qué sale y dónde', () => {
    const openOverview = async (rows: PrintOverviewRow[]) => {
      api.agents.and.returnValue(of([agent()]));
      api.overview.and.returnValue(of(rows));
      await open();
      button('Ver qué sale y dónde')!.click();
      await settle();
    };

    it('avisa en una línea lo que nadie imprime, antes de que falle', async () => {
      api.agents.and.returnValue(of([agent()]));
      api.overview.and.returnValue(
        of([outcome({}), outcome({ format_type: 'purchase_order', source: 'browser', places: [], issue: 'nobody' })]),
      );
      await open();
      const banner = one('nobody-prints')!;
      expect(banner.textContent).toContain('Nadie imprime: Órdenes de compra');
      banner.click();
      await settle();
      expect(one('overview-purchase_order-all')!.textContent).toContain('Nadie lo imprime');
      expect(one('overview-quotation-all')!.textContent).toContain('PC caja · Cocina');
    });

    it('dice cuándo sale en dos partes, cuándo entra el respaldo y cuándo toca esperar', async () => {
      const off = { ...PLACE, is_ready: false };
      await openOverview([
        outcome({ places: [PLACE, { ...PLACE, printer_id: 20, agent_id: 2, agent_name: 'PC bodega' }] }),
        outcome({ format_type: 'dispatch_note', source: 'backup' }),
        outcome({ format_type: 'purchase_order', places: [off], issue: 'not_ready' }),
      ]);
      expect(one('overview-quotation-all')!.textContent).toContain('Sale en 2');
      expect(one('overview-dispatch_note-all')!.textContent).toContain('Respaldo');
      expect(one('overview-purchase_order-all')!.textContent).toContain('Sin respaldo');
    });

    it('si solo las comandas automáticas tienen por dónde salir, no dice «Listo»', async () => {
      api.routeScopes.and.returnValue(of({ ...NONE, stations: [{ id: 1, name: 'Parrilla' }] }));
      await openOverview([outcome({ format_type: 'kitchen_ticket', source: 'register', issue: 'auto_only' })]);
      const row = one('overview-kitchen_ticket-all')!.textContent;
      expect(row).toContain('Solo las automáticas');
      expect(row).toContain('Las que se impriman a mano, desde el navegador');
      expect(row).not.toContain('Listo');
    });

    it('la prueba sale con el nombre del documento en cada impresora', async () => {
      api.printTest.and.returnValue(of({ id: 5 } as PrintJob));
      await openOverview([outcome({})]);
      button('Probar')!.click();
      await settle();
      expect(api.printTest).toHaveBeenCalledOnceWith(7, 'Cotizaciones');
      expect(announceSent).toHaveBeenCalledTimes(1);
    });
  });

  it('«Hojas» se elige en una impresora de Windows, no en una de red, y no pide resolución', async () => {
    const laser = { ...agent().printers[0], id: 8, name: 'Láser', paper_width_mm: 216 };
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

  it('si no carga lo dice y permite reintentar', async () => {
    api.agents.and.returnValue(throwError(() => new Error('x')));
    await open();
    expect(text()).toContain('No se pudo cargar');
  });
});
