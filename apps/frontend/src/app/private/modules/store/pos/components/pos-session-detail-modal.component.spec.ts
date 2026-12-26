import { registerLocaleData } from '@angular/common';
import localeEsCO from '@angular/common/locales/es-CO';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { Observable, Subject, of, throwError } from 'rxjs';
import {
  BLIND_CLOSE_OPEN_NOTICE,
  PosSessionDetailModalComponent,
  takeCashSessionReturnParam,
} from './pos-session-detail-modal.component';
import { PosCashRegisterService } from '../services/pos-cash-register.service';
import { CashSessionReportPrintService } from '../services/cash-session-report-print.service';
import { CashSessionReturn } from '../services/cash-session-return.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { NoticeRecipientsService } from '../../settings/general/services/notice-recipients.service';
import { StoreSettingsService } from '../../settings/general/services/store-settings.service';

registerLocaleData(localeEsCO, 'es-CO');

/**
 * QUI-1171 — «Cierre de caja ciego». En el POS (`applyBlindClose`) el cajero
 * no ve montos, reportes ni historial. En Cajas registradoras (sin la entrada)
 * el detalle sigue completo para quien tenga acceso al módulo.
 */
describe('PosSessionDetailModalComponent — Cierre de caja ciego (QUI-1171)', () => {
  const pos = signal<unknown>(null);
  let getMovements: jasmine.Spy;
  let getCloseReport: jasmine.Spy;
  let getSettings: jasmine.Spy;

  const movements = [
    { id: 1, type: 'sale', amount: 987654, created_at: '2026-12-06T10:00:00Z', payment_method: 'cash' },
  ];
  const blind = { cash_register: { enabled: true, blind_close: true } };

  const render = async (
    posSettings: unknown,
    opts: {
      status?: string;
      inPos?: boolean;
      settings$?: Observable<unknown>;
      report$?: Observable<unknown>;
      movements?: unknown[];
      reports?: boolean;
    } = {},
  ) => {
    pos.set(posSettings);
    getMovements = jasmine
      .createSpy('getMovements')
      .and.returnValue(of(opts.movements ?? movements));
    // Sin reporte: el componente muestra el estado vacío y el test no depende
    // del reporte consolidado.
    getCloseReport = jasmine
      .createSpy('getCloseReport')
      .and.returnValue(opts.report$ ?? of(null));
    getSettings = jasmine.createSpy('getSettings').and.returnValue(opts.settings$ ?? of({}));
    await TestBed.configureTestingModule({
      imports: [PosSessionDetailModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$ ${v}` },
        },
        { provide: PosCashRegisterService, useValue: { getMovements, getCloseReport, streamClosingSummary } },
        { provide: CashSessionReportPrintService, useValue: {} },
        { provide: ToastService, useValue: { error: () => undefined, success: () => undefined } },
        { provide: StoreSettingsService, useValue: { getSettings } },
        { provide: StoreSettingsFacade, useValue: { pos } },
        { provide: AuthFacade, useValue: { isOwner: () => false, hasPermission: () => opts.reports ?? false } },
        { provide: NoticeRecipientsService, useValue: { closeSends, resendClose } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(PosSessionDetailModalComponent);
    fixture.componentRef.setInput('session', {
      id: 7,
      status: opts.status ?? 'open',
      opening_amount: 10000,
      difference: -2500,
      // Sin zona: hora local del equipo que corre la prueba.
      opened_at: '2026-12-18T03:08:00',
      closed_at: '2026-12-18T15:45:00',
    });
    if (opts.inPos) fixture.componentRef.setInput('applyBlindClose', true);
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
    host = fixture.nativeElement as HTMLElement;
    return fixture;
  };

  const streamClosingSummary = jasmine.createSpy('streamClosingSummary');
  const closeSends = jasmine.createSpy('closeSends');
  const resendClose = jasmine.createSpy('resendClose');
  let host: HTMLElement;
  const pageText = () => host.textContent ?? '';

  it('POS con el flag activo: sin montos, historial, reporte ni «Imprimir»', async () => {
    const fixture = await render(blind, { inPos: true });
    expect(host.querySelector('[data-testid="blind-close-detail-notice"]')).not.toBeNull();
    expect(pageText()).not.toContain('Ventas');
    expect(pageText()).not.toContain('Reembolsos');
    expect(pageText()).not.toContain('Diferencia');
    expect(pageText()).not.toContain('987');
    expect(pageText()).not.toContain('Imprimir');
    expect(getMovements).not.toHaveBeenCalled();
    expect(getCloseReport).not.toHaveBeenCalled();
    expect(getSettings).toHaveBeenCalledWith({ forceRefresh: true });
    fixture.destroy();
  });

  for (const inPos of [false, true]) {
    it(`las fechas salen como en Colombia (${inPos ? 'Punto de Venta' : 'Finanzas'})`, async () => {
      const fixture = await render({}, { inPos, status: 'closed' });
      const text = pageText().replace(/\s/g, ' ');
      expect(text).toContain('18/12/2026, 3:08 a. m.');
      expect(text).toContain('18/12/2026, 3:45 p. m.');
      fixture.destroy();
    });
  }

  it('Cajas registradoras con el flag activo: el detalle sigue completo', async () => {
    const fixture = await render(blind, { status: 'closed' });
    expect(host.querySelector('[data-testid="blind-close-detail-notice"]')).toBeNull();
    expect(pageText()).toContain('Ventas');
    expect(pageText()).toContain('Diferencia');
    expect(pageText()).toContain('987');
    expect(pageText()).toContain('Imprimir');
    expect(getMovements).toHaveBeenCalled();
    expect(getCloseReport).toHaveBeenCalled();
    fixture.destroy();
  });

  describe('resumen con IA (QUI-1396)', () => {
    const openButton = () =>
      host.querySelector<HTMLButtonElement>('[data-testid="open-ai-summary"] button');

    beforeEach(() => {
      streamClosingSummary.calls.reset();
      streamClosingSummary.and.returnValue(
        of({ type: 'text', content: 'Turno sin novedad.' }, { type: 'done' }),
      );
    });

    it('una caja cerrada abre el resumen cuantas veces quiera la persona', async () => {
      const fixture = await render(null, { status: 'closed' });
      const saved = jasmine.createSpy('aiSummaryChange');
      fixture.componentInstance.aiSummaryChange.subscribe(saved);
      expect(streamClosingSummary).not.toHaveBeenCalled();
      expect(openButton()!.textContent).toContain('Generar resumen');

      openButton()!.click();
      await fixture.whenStable();
      expect(streamClosingSummary).toHaveBeenCalledOnceWith(7, { regenerate: false });
      expect(saved).toHaveBeenCalledOnceWith({ sessionId: 7, summary: 'Turno sin novedad.' });

      fixture.componentInstance.showAiSummary.set(false);
      await fixture.whenStable();
      expect(pageText()).toContain('Turno sin novedad.');
      expect(openButton()!.textContent).toContain('Abrir resumen');

      openButton()!.click();
      await fixture.whenStable();
      expect(streamClosingSummary).toHaveBeenCalledTimes(2);
      fixture.destroy();
    });

    it('no se ofrece con la caja abierta ni en el POS a ciegas', async () => {
      for (const [settings, opts] of [
        [null, { status: 'open' }],
        [blind, { status: 'closed', inPos: true }],
      ] as const) {
        const fixture = await render(settings, opts);
        expect(openButton()).toBeNull();
        fixture.destroy();
        TestBed.resetTestingModule();
      }
    });
  });

  describe('envíos del cierre (QUI-1379)', () => {
    const send = {
      id: 1, recipient_id: 2, name: 'Contadora', channel: 'email', address: 'c@fuera.co',
      state: 'failed', error: 'El correo no se pudo enviar.', manual: false, at: '2026-12-24T10:00:00Z',
    };
    const block = () => host.querySelector<HTMLElement>('[data-testid="close-sends"]');

    beforeEach(() => {
      closeSends.calls.reset();
      resendClose.calls.reset();
      closeSends.and.returnValue(of({ enabled: true, sends: [send] }));
      resendClose.and.returnValue(of({ enabled: true, sends: [{ ...send, state: 'sending', error: null }] }));
    });

    const buttons = (text: string) =>
      Array.from(block()!.querySelectorAll('button')).filter((b) => b.textContent?.trim() === text);

    it('muestra a quién le llegó y lo reenvía solo a esa persona', async () => {
      const fixture = await render(null, { status: 'closed', reports: true });
      expect(block()!.textContent).toContain('Contadora');
      expect(block()!.textContent).toContain('Falló');
      expect(block()!.textContent).toContain('El correo no se pudo enviar.');
      buttons('Reenviar')[0].click();
      await fixture.whenStable();
      expect(resendClose).toHaveBeenCalledOnceWith(7, 2);
      expect(block()!.textContent).toContain('En camino');
      expect(buttons('Reenviar').length).toBe(0);
      fixture.destroy();
    });

    it('«Reenviar» va en el último envío de cada persona que no esté en camino', async () => {
      closeSends.and.returnValue(of({
        enabled: true,
        sends: [
          { ...send, id: 4, recipient_id: 3, name: 'Socio', state: 'retrying' },
          { ...send, id: 3, state: 'sent', error: null },
          { ...send, id: 2, recipient_id: 3, name: 'Socio' },
          { ...send, id: 1 },
        ],
      }));
      const fixture = await render(null, { status: 'closed', reports: true });
      expect(buttons('Reenviar').map((b) => b.getAttribute('aria-label'))).toEqual(['Reenviar a Contadora']);
      buttons('Reenviar a todos')[0].click();
      await fixture.whenStable();
      expect(resendClose).toHaveBeenCalledOnceWith(7, undefined);
      fixture.destroy();
    });

    it('apagado y sin envíos no se ve nada', async () => {
      closeSends.and.returnValue(of({ enabled: false, sends: [] }));
      const fixture = await render(null, { status: 'closed', reports: true });
      expect(block()).toBeNull();
      fixture.destroy();
    });

    it('no se consulta sin el permiso, con la caja abierta ni en el POS a ciegas', async () => {
      for (const [settings, opts] of [
        [null, { status: 'closed', reports: false }],
        [null, { status: 'open', reports: true }],
        [blind, { status: 'closed', reports: true, inPos: true }],
      ] as const) {
        const fixture = await render(settings, opts);
        expect(block()).toBeNull();
        fixture.destroy();
        TestBed.resetTestingModule();
      }
      expect(closeSends).not.toHaveBeenCalled();
    });
  });

  it('POS con el flag apagado: el detalle se ve como hoy', async () => {
    const fixture = await render({ cash_register: { enabled: true } }, { inPos: true });
    expect(host.querySelector('[data-testid="blind-close-detail-notice"]')).toBeNull();
    expect(pageText()).toContain('Ventas');
    expect(pageText()).toContain('987');
    expect(getCloseReport).toHaveBeenCalled();
    fixture.destroy();
  });

  it('POS: no carga cifras mientras relee los ajustes de la tienda', async () => {
    const settings$ = new Subject<unknown>();
    const fixture = await render({ cash_register: { enabled: true } }, { inPos: true, settings$ });
    expect(pageText()).not.toContain('987');
    expect(getMovements).not.toHaveBeenCalled();
    expect(getCloseReport).not.toHaveBeenCalled();

    // Llega la relectura: el dueño activó el cierre ciego → sin cargar.
    pos.set(blind);
    settings$.next({});
    settings$.complete();
    await fixture.whenStable();
    expect(host.querySelector('[data-testid="blind-close-detail-notice"]')).not.toBeNull();
    expect(getMovements).not.toHaveBeenCalled();
    expect(getCloseReport).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('Cajas registradoras, caja abierta con el flag: aviso del 403 en vez de un reporte vacío', async () => {
    const denied = new HttpErrorResponse({
      status: 403,
      error: {
        success: false,
        error_code: 'CASH_SESSION_BLIND_CLOSE_001',
        message: 'El cierre de caja ciego está activo',
      },
    });
    const fixture = await render(blind, {
      status: 'open',
      report$: throwError(() => denied),
      movements: [
        { id: 2, type: 'cash_in', amount: 20000, created_at: '2026-12-06T11:00:00Z' },
      ],
    });
    const notice = host.querySelector('[data-testid="blind-open-notice"]');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain(BLIND_CLOSE_OPEN_NOTICE);
    expect(pageText()).not.toContain('No pudimos cargar el resumen');
    expect(pageText()).not.toContain('Reintentar');
    expect(pageText()).not.toContain('Ventas');
    expect(pageText()).not.toContain('Reembolsos');
    fixture.destroy();
  });

  it('Cajas registradoras, caja abierta: Ventas y Reembolsos no se pintan mientras carga el reporte', async () => {
    const pending = new Subject<unknown>();
    const fixture = await render(blind, {
      status: 'open',
      report$: pending.asObservable(),
      movements: [],
    });
    expect(pageText()).not.toContain('Ventas');
    expect(pageText()).not.toContain('Reembolsos');
    pending.next(null);
    pending.complete();
    await fixture.whenStable();
    expect(pageText()).toContain('Ventas');
    fixture.destroy();
  });

  it('Cajas registradoras, otro error del reporte: sigue el «Reintentar» de hoy', async () => {
    const fixture = await render(blind, {
      status: 'closed',
      report$: throwError(() => new HttpErrorResponse({ status: 500 })),
    });
    expect(host.querySelector('[data-testid="blind-open-notice"]')).toBeNull();
    expect(pageText()).toContain('No pudimos cargar el resumen');
    expect(pageText()).toContain('Ventas');
    fixture.destroy();
  });

  // Rafael 17-dic (QUI-1288): movimientos del detalle de la sesión.
  describe('movimientos ligados a una orden', () => {
    const movs = [
      {
        id: 1, type: 'sale', amount: 5000, created_at: '2026-12-17T10:00:00Z',
        payment_method: 'bank_transfer', order_id: 55,
        order: { id: 55, order_number: 'POS-2026-0576' },
      },
      { id: 2, type: 'refund', amount: 2000, created_at: '2026-12-17T11:00:00Z', order_id: 56 },
      { id: 3, type: 'cash_out', amount: 1000, created_at: '2026-12-17T12:00:00Z', payment_method: 'cash' },
    ];

    it('venta y reembolso con orden son enlaces de toda la fila; la salida sin orden no', async () => {
      const fixture = await render({}, { status: 'closed', movements: movs });
      const links = Array.from(
        host.querySelectorAll<HTMLAnchorElement>('[data-testid="session-movement-order-link"]'),
      );
      expect(links.length).toBe(2);
      // Enlace real: se enfoca con teclado y se abre con Enter.
      expect(links[0].tagName).toBe('A');
      expect(links[0].getAttribute('href')).toContain('/admin/orders/55');
      expect(decodeURIComponent(links[0].getAttribute('href')!)).toContain('cash_session=7');
      expect(links[0].getAttribute('aria-label')).toBe('Venta POS-2026-0576: ver la orden');
      expect(links[1].getAttribute('href')).toContain('/admin/orders/56');
      // La fila de la salida de efectivo no es enlace.
      const rows = Array.from(host.querySelectorAll('.sd-row'));
      expect(rows.length).toBe(3);
      expect(rows[2].tagName).toBe('DIV');
      fixture.destroy();
    });

    it('número de orden completo, sin raya, y método de pago en español', async () => {
      const fixture = await render({}, { status: 'closed', movements: movs });
      const title = host.querySelector('.sd-row-title')!.textContent!.replace(/\s+/g, ' ').trim();
      expect(title).toBe('Venta POS-2026-0576');
      expect(pageText()).toContain('Transferencia');
      expect(pageText()).not.toContain('bank_transfer');
      fixture.destroy();
    });

    it('abrir la orden cierra el modal', async () => {
      const fixture = await render({}, { status: 'closed', movements: movs });
      const emitted: boolean[] = [];
      fixture.componentInstance.isOpenChange.subscribe((v) => emitted.push(v));
      fixture.componentInstance.onOpenOrder();
      expect(emitted).toEqual([false]);
      fixture.destroy();
    });
  });
});

describe('takeCashSessionReturnParam (QUI-1288)', () => {
  const run = (value: string | null, opened?: string) => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              queryParamMap: convertToParamMap(
                value == null
                  ? {}
                  : { cash_session: value, ...(opened ? { cash_session_open: opened } : {}) },
              ),
            },
          },
        },
      ],
    });
    return TestBed.runInInjectionContext(() => takeCashSessionReturnParam());
  };

  it('devuelve la sesión a reabrir al volver de una orden', () => {
    expect(run('7')).toBe(7);
  });

  it('los listados que estaban desplegados vuelven desplegados (QUI-1378)', () => {
    expect(run('7', 'cancellation')).toBe(7);
    expect(TestBed.inject(CashSessionReturn).take(7)).toEqual(['cancellation']);
  });

  it('sin parámetro o con basura no reabre nada', () => {
    expect(run(null)).toBeNull();
    expect(run('abc')).toBeNull();
    expect(run('-3')).toBeNull();
    expect(TestBed.inject(Router)).toBeTruthy();
  });
});
