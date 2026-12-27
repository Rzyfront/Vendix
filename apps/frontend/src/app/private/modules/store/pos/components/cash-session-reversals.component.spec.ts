import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { DocumentPrintService } from '../../../../../shared/services/print';
import { PrintUnansweredError } from '../../../../../shared/services/vendix-print/direct-print.service';
import { CashSessionReportPrintService } from '../services/cash-session-report-print.service';
import {
  CASH_SESSION_OPEN_PARAM,
  CashSessionReturn,
} from '../services/cash-session-return.service';
import {
  CashCloseReversals,
  CashSessionCloseReport,
  PosCashRegisterService,
  SessionReversalGroup,
} from '../services/pos-cash-register.service';
import { CashSessionReversalsComponent } from './cash-session-reversals.component';

const TOTALS: CashCloseReversals = {
  cancellations: { count: 21, total: 90000, tax: 4200 },
  refunds: { count: 1, total: 10000, tax: 1597 },
  money: { cash_out: 10000, other_out: 0, never_entered: 80000, unrecorded_cash: 0, to_return: 0, cash_due: 0 },
  in_both: 1,
  unassigned: 0,
  unexplained: { count: 1, total: 25000 },
  show_detail: true,
  rows: [
    {
      kind: 'cancellation', order_id: 8, order_number: 'POS-0008', at: '2026-12-10T17:40:00.000Z',
      total: 25000, reason: null, unexplained: 1,
    },
    {
      kind: 'refund', order_id: 9, order_number: 'POS-0009', at: '2026-12-10T18:00:00.000Z',
      total: 10000, reason: '<b>Frío</b>', unexplained: 0,
    },
  ],
  more: 6,
};

const NONE = { count: 0, total: 0, tax: 0 };
const NOTHING: CashCloseReversals = {
  ...TOTALS, cancellations: NONE, refunds: NONE, in_both: 0, unexplained: NONE, rows: [], more: 0,
  money: { cash_out: 0, other_out: 0, never_entered: 0, unrecorded_cash: 0, to_return: 0, cash_due: 0 },
};

const order = (partial: Partial<SessionReversalGroup> = {}): SessionReversalGroup => ({
  key: 'cancelled:8', kind: 'cancellation', order_id: 8, order_number: 'POS-0008',
  at: '2026-12-10T17:40:00.000Z', customer_name: 'Marta', table_name: 'Mesa 4', amount: 25000,
  tax: 0, reasons: [], people: ['Ana'], collector_name: 'Luis', refund_methods: ['Efectivo'],
  unexplained: 1,
  items: [
    {
      key: 'item:1', name: 'Hamburguesa', quantity: 1, amount: 25000, tax: 0,
      state_label: 'Se entregó', station: 'Cocina', delivered_at: '2026-12-10T17:10:00.000Z',
      outcome_label: 'Se perdió', unexplained: true, explanation: null,
    },
  ],
  ...partial,
});

const providers = [
  provideZonelessChangeDetection(),
  provideRouter([]),
  { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
  {
    provide: CurrencyFormatService,
    useValue: {
      format: (n: number) => `$ ${n}`,
      loadCurrency: () => Promise.resolve(null),
      currencyDecimals: () => 0,
      currencyFormatStyle: () => 'standard',
    },
  },
];

/** QUI-1378 — «Canceladas y devueltas» en el cierre de caja. */
describe('CashSessionReversalsComponent (QUI-1378)', () => {
  let fixture: ComponentFixture<CashSessionReversalsComponent>;
  let api: jasmine.SpyObj<PosCashRegisterService>;
  let toast: jasmine.SpyObj<ToastService>;
  const host = () => fixture.nativeElement as HTMLElement;
  const text = () => (host().textContent ?? '').replace(/\s+/g, ' ');
  const byId = (id: string) => host().querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const button = (label: string) =>
    Array.from(host().querySelectorAll('button')).find((b) => b.textContent!.trim() === label)!;
  const click = async (element: HTMLElement) => {
    element.click();
    await fixture.whenStable();
  };

  async function open(
    permissions = ['store:orders:order_flow:cancel_delivered', 'store:analytics:read'],
  ) {
    api = jasmine.createSpyObj<PosCashRegisterService>('PosCashRegisterService', [
      'getSessionReversals', 'explainReversal',
    ]);
    api.getSessionReversals.and.callFake((_id, { page, limit }) =>
      of({ data: [order({ key: `cancelled:${page}` })], total: 2, page, limit, truncated: false }),
    );
    api.explainReversal.and.returnValue(of(undefined));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    await TestBed.configureTestingModule({
      imports: [CashSessionReversalsComponent],
      providers: [
        ...providers,
        { provide: PosCashRegisterService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: AuthFacade, useValue: { userPermissions: signal(permissions), userRoles: signal([]) } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(CashSessionReversalsComponent);
    fixture.componentRef.setInput('sessionId', 7);
    fixture.componentRef.setInput('totals', TOTALS);
    fixture.componentRef.setInput('returnUrl', '/admin/pos?cash_session=7&cash_session_open=cancellation');
    await fixture.whenStable();
  }

  afterEach(() => fixture?.destroy());

  it('muestra cantidad y valor, y no pide el listado hasta desplegarlo', async () => {
    await open();
    expect(text()).toContain('Canceladas (21)$ 90000');
    expect(text()).toContain('Devueltas (1)$ 10000');
    expect(text()).toContain('Cancelado sin cobrar (nunca entró)$ 80000');
    expect(text()).toContain('1 orden está en los dos grupos: no la sumes dos veces');
    expect(api.getSessionReversals).not.toHaveBeenCalled();
    await click(byId('reversals-toggle-cancellation')!);
    expect(api.getSessionReversals).toHaveBeenCalledOnceWith(
      7, { kind: 'cancellation', page: 1, limit: 20, unexplained: false },
    );
    for (const part of [
      'POS-0008', 'Mesa 4', 'Marta', 'Sin motivo', 'Canceló: Ana', 'Cobró: Luis', 'Medio: Efectivo',
      '1 × Hamburguesa', 'Se entregó · Cocina · Entregado 10/12/2026 12:10 · Se perdió', 'Sin explicación',
    ]) {
      expect(text()).toContain(part);
    }
  });

  it('sin canceladas ni devueltas dice 0, sin flecha ni listado que abrir', async () => {
    await open();
    fixture.componentRef.setInput('totals', NOTHING);
    fixture.componentRef.setInput('open', ['cancellation']);
    await fixture.whenStable();
    expect(text()).toContain('Canceladas (0)$ 0');
    expect(text()).toContain('Devueltas (0)$ 0');
    for (const kind of ['cancellation', 'refund']) {
      const toggle = byId(`reversals-toggle-${kind}`) as HTMLButtonElement;
      expect(toggle.disabled).toBeTrue();
      expect(getComputedStyle(toggle.querySelector('.crv-chevron')!).visibility).toBe('hidden');
      expect(toggle.hasAttribute('aria-controls')).toBeFalse();
    }
    expect(host().querySelector('.crv-list, .crv-money')).toBeNull();
  });

  it('con solo canceladas, «Devueltas» sale en 0; si no se puede asegurar, no sale', async () => {
    await open();
    fixture.componentRef.setInput('totals', { ...TOTALS, refunds: NONE });
    await fixture.whenStable();
    expect(text()).toContain('Canceladas (21)$ 90000');
    expect(text()).toContain('Devueltas (0)$ 0');
    fixture.componentRef.setInput('totals', { ...TOTALS, refunds: NONE, uncertain: ['refund'] });
    await fixture.whenStable();
    expect(text()).not.toContain('Devueltas (');
    expect(byId('reversals-uncertain-refund')!.textContent).toContain('No se pudo confirmar si hubo devueltas');
    fixture.componentRef.setInput('totals', { ...NOTHING, uncertain: ['cancellation', 'refund'], refunds_elsewhere: 1 });
    await fixture.whenStable();
    expect(text()).toContain('Canceladas y devueltas');
    expect(byId('reversals-uncertain-cancellation')!.textContent).toContain('No se pudo confirmar si hubo canceladas');
    expect(byId('reversals-uncertain-refund')!.textContent).toContain('El reembolso que cuenta este cierre salió de otra caja');
  });

  it('avisa las canceladas del turno sin caja identificada', async () => {
    await open();
    expect(byId('reversals-unassigned')).toBeNull();
    fixture.componentRef.setInput('totals', { ...TOTALS, unassigned: 1 });
    await fixture.whenStable();
    expect(byId('reversals-unassigned')!.textContent).toContain('1 cancelación o devolución de este turno');
  });

  it('la orden se abre con el regreso a esta sesión, y cierra la ventana', async () => {
    await open();
    await click(byId('reversals-toggle-cancellation')!);
    const link = host().querySelector<HTMLAnchorElement>('.crv-order-link')!;
    expect(decodeURIComponent(link.getAttribute('href')!)).toBe(
      '/admin/orders/8?return_to=/admin/pos?cash_session=7&cash_session_open=cancellation',
    );
  });

  it('«Ver más» agrega la página siguiente sin repetir', async () => {
    await open();
    await click(byId('reversals-toggle-cancellation')!);
    fixture.componentInstance.load('cancellation', 2);
    await fixture.whenStable();
    expect(host().querySelectorAll('.crv-order').length).toBe(2);
    expect(byId('reversals-more-cancellation')).toBeNull();
  });

  it('el aviso filtra lo entregado sin explicación', async () => {
    await open();
    expect(byId('reversals-unexplained')!.textContent!.replace(/\s+/g, ' ')).toContain('1 entregado sin explicación');
    await click(byId('reversals-unexplained')!);
    expect(api.getSessionReversals.calls.mostRecent().args[1]).toEqual(
      jasmine.objectContaining({ kind: 'cancellation', unexplained: true }),
    );
    expect(byId('reversals-toggle-refund')).toBeNull();
  });

  it('aclarar guarda la respuesta, avisa al cierre y dice que no mueve inventario', async () => {
    await open();
    const explained = jasmine.createSpy('explained');
    fixture.componentInstance.explained.subscribe(explained);
    await click(byId('reversals-toggle-cancellation')!);
    await click(button('Aclarar'));
    expect(text()).toContain('No mueve el inventario');
    const component = fixture.componentInstance;
    expect(component.canSave()).toBeFalse();
    component.outcome.set('other');
    expect(component.canSave()).toBeFalse(); // «Otra explicación» exige escribirla
    component.note.set('Se lo llevó el cliente');
    expect(component.canSave()).toBeTrue();
    component.saveExplanation();
    await fixture.whenStable();
    expect(api.explainReversal).toHaveBeenCalledOnceWith(
      7, 'item:1', { outcome: 'other', note: 'Se lo llevó el cliente' },
    );
    expect(explained).toHaveBeenCalledTimes(1);
    expect(host().querySelector('.crv-form')).toBeNull();
  });

  it('la aclaración no tapa lo que se registró al cancelar', async () => {
    await open();
    const [item] = order().items;
    const explanation = { label: 'Volvió a inventario', note: 'Sin abrir', by: 'Ana', at: '2026-12-10T22:00:00.000Z' };
    api.getSessionReversals.and.returnValue(
      of({
        data: [order({ items: [{ ...item, unexplained: false, explanation }] })],
        total: 1, page: 1, limit: 20, truncated: false,
      }),
    );
    await click(byId('reversals-toggle-cancellation')!);
    expect(text()).toContain('· Se perdió');
    expect(text()).toMatch(/Aclaró Ana, .*: Volvió a inventario\. Sin abrir/);
  });

  it('si no se guarda, lo dice y conserva lo escrito', async () => {
    await open();
    await click(byId('reversals-toggle-cancellation')!);
    await click(button('Aclarar'));
    api.explainReversal.and.returnValue(throwError(() => new Error('x')));
    const component = fixture.componentInstance;
    component.outcome.set('lost');
    component.saveExplanation();
    await fixture.whenStable();
    expect(toast.error).toHaveBeenCalled();
    expect(component.editing()).toBe('item:1');
  });

  it('si otra persona lo aclaró primero, recarga el listado y deja de estar pendiente', async () => {
    await open();
    await click(byId('reversals-toggle-cancellation')!);
    await click(button('Aclarar'));
    api.getSessionReversals.calls.reset();
    api.explainReversal.and.returnValue(
      throwError(() => new HttpErrorResponse({
        status: 409,
        error: { error_code: 'CASH_SESSION_REVERSAL_EXPLAINED_001', message: 'Ya se aclaró qué se hizo con este producto.' },
      })),
    );
    const component = fixture.componentInstance;
    const explained = jasmine.createSpy('explained');
    component.explained.subscribe(explained);
    component.outcome.set('lost');
    component.saveExplanation();
    await fixture.whenStable();
    expect(toast.error).toHaveBeenCalledOnceWith('Ya se aclaró qué se hizo con este producto.');
    expect(component.editing()).toBeNull();
    expect(api.getSessionReversals).toHaveBeenCalledTimes(1);
    expect(explained).toHaveBeenCalledTimes(1);
  });

  it('un abono en efectivo devuelto sin salida de caja se dice aparte', async () => {
    await open();
    expect(text()).not.toContain('sin salida de caja registrada');
    fixture.componentRef.setInput('totals', { ...TOTALS, money: { ...TOTALS.money, unrecorded_cash: 40000 } });
    await fixture.whenStable();
    expect(text()).toContain('Efectivo devuelto sin salida de caja registrada');
  });

  it('dice aparte lo que falta devolver y el efectivo que no ha salido de caja', async () => {
    await open();
    expect(text()).not.toContain('Pendiente por devolver');
    const money = { ...TOTALS.money, to_return: 100000, cash_due: 50000 };
    fixture.componentRef.setInput('totals', { ...TOTALS, money });
    await fixture.whenStable();
    expect(text()).toContain('Pendiente por devolver');
    expect(text()).toContain('Efectivo por salir de caja');
  });

  it('los cargos de la orden no llevan cantidad ni estado de entrega', async () => {
    await open();
    const charges = {
      ...order().items[0], key: 'order:8', name: 'Envío, propina y descuentos', quantity: 0,
      state_label: null, station: null, delivered_at: null, outcome_label: null, unexplained: false,
    };
    api.getSessionReversals.and.returnValue(
      of({ data: [order({ items: [charges] })], total: 1, page: 1, limit: 20, truncated: false }),
    );
    await click(byId('reversals-toggle-cancellation')!);
    expect(text()).toContain('Envío, propina y descuentos');
    expect(text()).not.toContain('0 ×');
    expect(text()).not.toContain('Sin registro de entrega');
  });

  it('sin permisos no se ofrece aclarar ni el reporte', async () => {
    await open([]);
    await click(byId('reversals-toggle-cancellation')!);
    expect(text()).toContain('Sin explicación');
    expect(button('Aclarar')).toBeUndefined();
    expect(byId('reversals-report-link')).toBeNull();
  });

  it('el reporte se abre filtrado por esta sesión', async () => {
    await open();
    expect(byId('reversals-report-link')!.getAttribute('href')).toBe(
      '/admin/analytics/financial/reversals?cash_session_id=7',
    );
  });
});

describe('CashSessionReturn (QUI-1378)', () => {
  let service: CashSessionReturn;
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection(), provideRouter([])] });
    service = TestBed.inject(CashSessionReturn);
  });

  it('la dirección de regreso lleva la sesión y lo desplegado', () => {
    const params = TestBed.inject(Router).parseUrl(service.url(7, ['cancellation', 'refund'])).queryParams;
    expect(params).toEqual({ cash_session: '7', [CASH_SESSION_OPEN_PARAM]: 'cancellation,refund' });
  });

  it('lo desplegado vuelve una sola vez y solo a su sesión; la basura se ignora', () => {
    service.remember(7, 'refund,<script>');
    expect(service.take(7)).toEqual(['refund']);
    expect(service.take(7)).toEqual([]);
    service.remember(7, 'refund');
    expect(service.take(8)).toEqual([]);
  });
});

describe('Tiquete local del cierre: canceladas y devueltas (QUI-1378)', () => {
  const zeros = { count: 0, total: 0 };
  const report = (reversals?: CashCloseReversals) =>
    ({
      session: {
        id: 7, status: 'closed', register: null, opened_by: null, closed_by: null,
        opened_at: '2026-12-10T13:00:00.000Z', closed_at: '2026-12-10T23:00:00.000Z', closing_notes: null,
      },
      currency: { code: 'COP', symbol: '$' },
      cash: {
        opening: 0, cash_sales: 0, cash_in: zeros, cash_out: zeros, cash_refunds: zeros,
        expected: 0, declared: 0, difference: 0,
      },
      payment_methods: [],
      sales: {
        orders_count: 0, payments_count: 0, subtotal: 0, discounts: 0, product_taxes: 0,
        shipping_taxes: 0, taxes: 0, shipping: 0, tips: 0, grand_total: 0, average_ticket: 0,
      },
      refunds: { ...zeros, by_method: [], payment_cancellations: zeros },
      returns: {
        refunds_count: 0, refunds_total: 0, refunds_tax: 0,
        payments_cancelled_count: 0, payments_cancelled_total: 0,
      },
      net: { net_sales: 0, net_taxes: 0 },
      pending_collection: zeros,
      discounts: { orders_with_discount: 0, total: 0, promotions: [], coupons: [], other: zeros },
      generated_at: '2026-12-10T23:00:00.000Z',
      ...(reversals ? { reversals } : {}),
    }) as unknown as CashSessionCloseReport;
  let service: CashSessionReportPrintService;
  let documentPrint: { print: jasmine.Spy; printViaGateway: jasmine.Spy };

  beforeEach(() => {
    documentPrint = {
      print: jasmine.createSpy('print').and.resolveTo(),
      printViaGateway: jasmine.createSpy('printViaGateway'),
    };
    TestBed.configureTestingModule({
      providers: [
        ...providers,
        { provide: DocumentPrintService, useValue: documentPrint },
        { provide: AuthFacade, useValue: { user: () => null } },
      ],
    });
    service = TestBed.inject(CashSessionReportPrintService);
  });

  it('si nadie contestó no imprime el cierre por otro lado: saldría dos veces', async () => {
    documentPrint.printViaGateway.and.rejectWith(new PrintUnansweredError());
    await expectAsync(service.print(report(TOTALS))).toBeRejectedWithError(PrintUnansweredError);
    expect(documentPrint.print).not.toHaveBeenCalled();
  });

  it('trae totales, impuesto, listado corto, «y N más» y lo que falta explicar', () => {
    const body = service.buildBody(report(TOTALS));
    for (const part of [
      'Canceladas y devueltas', 'Canceladas (21)', '$ 90000', '$ 4200', '(!) #POS-0008',
      'Sin motivo · Sin explicación', '&lt;b&gt;Frío&lt;/b&gt;', 'y 6 más', '1 orden está en los dos grupos',
      'Cancelado sin cobrar (nunca entró)', '(!) 1 entregado sin explicación',
    ]) {
      expect(body).toContain(part);
    }
  });

  it('dice aparte lo que falta devolver y el efectivo que no ha salido de caja', () => {
    const body = service.buildBody(
      report({ ...TOTALS, money: { ...TOTALS.money, to_return: 100000, cash_due: 50000 } }),
    );
    for (const part of ['Pendiente por devolver', '$ 100000', 'Efectivo por salir de caja', '$ 50000']) expect(body).toContain(part);
    expect(service.buildBody(report(TOTALS))).not.toContain('Pendiente por devolver');
  });

  it('solo totales, si la tienda lo eligió', () => {
    const body = service.buildBody(report({ ...TOTALS, show_detail: false }));
    expect(body).toContain('Canceladas (21)');
    expect(body).not.toContain('POS-0008');
    expect(body).not.toContain('y 6 más');
  });

  it('sin nada cancelado ni devuelto dice 0, sin impuesto ni tablas vacías', () => {
    const body = service.buildBody(report(NOTHING));
    const section = body.split('Canceladas y devueltas')[1].split('Descuentos')[0];
    expect(section).toMatch(/Canceladas \(0\)<\/td><td[^>]*>\$ 0<.*Devueltas \(0\)<\/td><td[^>]*>\$ 0</);
    expect(section).not.toContain('Impuesto');
    expect(body).not.toContain('<table></table>');
  });

  it('con solo devueltas, «Canceladas» sale en 0', () => {
    const body = service.buildBody(report({ ...TOTALS, cancellations: NONE }));
    expect(body).toContain('Canceladas (0)');
    expect(body).toContain('Devueltas (1)');
  });

  it('un cierre viejo sin datos no inventa un 0', () => {
    expect(service.buildBody(report())).not.toContain('Canceladas y devueltas');
    const doubt = service.buildBody(report({ ...TOTALS, refunds: NONE, uncertain: ['refund'] }));
    expect(doubt).not.toContain('Devueltas (');
    expect(doubt).toContain('No se pudo confirmar si hubo devueltas');
    const elsewhere = service.buildBody(report({ ...TOTALS, refunds: NONE, uncertain: ['refund'], refunds_elsewhere: 2 }));
    expect(elsewhere).toContain('Los 2 reembolsos que cuenta este cierre salieron de otra caja o de otro turno');
  });

  it('dice si no se pudieron cargar y si alguna no tiene caja', () => {
    expect(service.buildBody({ ...report(), reversals_failed: true })).toContain(
      'No se pudieron cargar las canceladas y devueltas',
    );
    expect(service.buildBody(report({ ...TOTALS, unassigned: 1 }))).toContain(
      '1 cancelación o devolución de este turno no tiene caja identificada',
    );
  });
});
