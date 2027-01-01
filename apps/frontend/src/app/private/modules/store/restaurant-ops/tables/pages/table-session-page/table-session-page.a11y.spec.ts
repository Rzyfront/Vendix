import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { CommonModule, CurrencyPipe, registerLocaleData } from '@angular/common';
import localeEsCO from '@angular/common/locales/es-CO';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { of } from 'rxjs';
import { TableSessionPageComponent } from './table-session-page.component';
import { TablesService } from '../../services/tables.service';
import { AdminTablesSseService } from '../../services/admin-tables-sse.service';
import { KitchenTicketsService, KdsSseService } from '../../../kds/services';
import { KitchenTicketPrintService } from '../../../kds/services/kitchen-ticket-print.service';
import { TableItemGroupsComponent } from '../../components/table-item-groups/table-item-groups.component';
import { TableItemLineComponent } from '../../components/table-item-line/table-item-line.component';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { PosTicketService } from '../../../../pos/services/pos-ticket.service';
import { SaleTicketAutoPrintService } from '../../../../pos/services/sale-ticket-auto-print.service';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { ButtonComponent, DialogService, DropdownComponent, IconComponent, StickyHeaderComponent, ToastService } from '../../../../../../../shared/components';
import type { PaymentPendingView, TableSession, TableSessionOrderItem } from '../../interfaces';
import { PanelDatePipe } from '../../../../../../../shared/pipes/panel-date.pipe';
import { DEFAULT_READING_PREFERENCES, panelReading } from '../../../../../../../shared/utils/panel-reading.util';

/**
 * QUI-1053 — los botones de solo icono de la sesión de mesa deben tener nombre
 * accesible en el `<button>` interno de `app-button`. Un `aria-label` puesto
 * en el host cae en el envoltorio y el lector de pantalla anuncia "botón" a
 * secas: pasaba con la papelera deshabilitada de los ítems entregados y con
 * "Más acciones" de la barra móvil.
 *
 * Se renderiza la plantilla real con `app-button` e `app-icon` reales; el
 * resto de hijos queda como elementos sin comportamiento (NO_ERRORS_SCHEMA),
 * que basta para medir los botones de la página.
 */
describe('TableSessionPageComponent accesibilidad (QUI-1053)', () => {
  let fixture: ComponentFixture<TableSessionPageComponent>;
  let settings: ReturnType<typeof signal<unknown>>;
  const permissions = signal<string[]>([]);
  let printsTickets = false;

  const item = (id: number, delivered: boolean): TableSessionOrderItem => ({
    id,
    product_id: id,
    product_variant_id: null,
    variant_label: null,
    product_name: `Plato ${id}`,
    quantity: 1,
    unit_price: '10000',
    total_price: '10000',
    inventory_consumed_at_fire: true,
    is_takeaway: false,
    delivered_at: delivered ? '2026-09-23T12:05:00Z' : null,
    delivered_by_user_id: delivered ? 4 : null,
    cancelled_at: null,
    cancellation_reason: null,
    cancellation_type: null,
    item_type: 'prepared',
    kitchen_ticket_items: [
      { id: id + 100, status: delivered ? 'delivered' : 'ready', kitchen_ticket_id: 50 },
    ],
  });

  const session = (items: TableSessionOrderItem[]): TableSession => ({
    id: 7,
    store_id: 1,
    table_id: 2,
    order_id: 30,
    opened_by: 4,
    opened_at: '2026-09-23T12:00:00Z',
    closed_at: null,
    guest_count: 2,
    table: { id: 2, name: 'Mesa 2', zone: null, status: 'occupied' },
    order: {
      id: 30,
      state: 'pending',
      grand_total: '20000',
      subtotal_amount: '20000',
      tax_amount: '0',
      discount_amount: '0',
      order_items: items,
    },
  });

  beforeEach(async () => {
    settings = signal<unknown>(null);
    permissions.set(['store:payments:validate']);
    printsTickets = false;
    const api = jasmine.createSpyObj('TablesService', ['getFinancialSplit', 'getFloorMap']);
    api.getFinancialSplit.and.returnValue(of(null));
    api.getFloorMap.and.returnValue(of([]));
    Object.defineProperty(api, 'floorTables', { value: signal([]) });

    await TestBed.configureTestingModule({
      imports: [TableSessionPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: () => Promise.resolve() } },
        { provide: PosTicketService, useValue: jasmine.createSpyObj('PosTicketService', ['printOrderTicket']) },
        { provide: KitchenTicketPrintService, useValue: { isPhysicalKitchen: () => false, isHybridKitchen: () => false, canPrintTickets: () => printsTickets } },
        { provide: TablesService, useValue: api },
        { provide: KitchenTicketsService, useValue: jasmine.createSpyObj('KitchenTicketsService', ['markDelivered']) },
        { provide: KdsSseService, useValue: { tickets: signal([]), connect: () => {}, refreshSnapshot: () => Promise.resolve([]) } },
        { provide: AdminTablesSseService, useValue: { lastEvent: signal(null), connect: () => {}, disconnect: () => {}, currentSeq: () => 0, accountChangeSeq: () => 0 } },
        { provide: StoreSettingsFacade, useValue: { settings } },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: (v: number) => `$${Math.round(v)}` } },
        { provide: AuthFacade, useValue: { isHospitality: () => false, userPermissions: () => permissions(), userRoles: () => [], printsVatBreakdown: () => false } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']) },
        { provide: DialogService, useValue: jasmine.createSpyObj('DialogService', ['confirm', 'prompt']) },
        { provide: ActivatedRoute, useValue: { snapshot: { paramMap: { get: () => '7' } } } },
        { provide: Router, useValue: jasmine.createSpyObj('Router', ['navigate']) },
      ],
    })
      .overrideComponent(TableSessionPageComponent, {
        set: {
          imports: [CommonModule, CurrencyPipe, PanelDatePipe, ButtonComponent, DropdownComponent, IconComponent, StickyHeaderComponent, TableItemGroupsComponent, TableItemLineComponent],
          schemas: [NO_ERRORS_SCHEMA],
        },
      })
      .compileComponents();

    // Sin ngOnInit: la sesión se inyecta directa, sin cargas ni SSE. Va en el
    // prototipo porque Angular registra el hook al compilar, no por instancia.
    spyOn(TableSessionPageComponent.prototype, 'ngOnInit');
    fixture = TestBed.createComponent(TableSessionPageComponent);
  });

  const render = async (items: TableSessionOrderItem[]) => {
    fixture.componentInstance.session.set(session(items));
    fixture.detectChanges();
    await fixture.whenStable();
    // «Entregados» y «Cancelados» empiezan plegados.
    const closed = fixture.nativeElement.querySelectorAll('.group__toggle[aria-expanded="false"]');
    closed.forEach((toggle: HTMLButtonElement) => toggle.click());
    fixture.detectChanges();
    await fixture.whenStable();
  };

  const trashes = (): HTMLButtonElement[] =>
    Array.from(fixture.nativeElement.querySelectorAll('button.line__icon--remove'));

  const buttons = (selector: string): HTMLButtonElement[] =>
    Array.from(fixture.nativeElement.querySelectorAll(`${selector} button`));

  const accessibleName = (btn: HTMLButtonElement): string =>
    (btn.getAttribute('aria-label') ?? btn.textContent ?? '').trim();

  it('la papelera deshabilitada de un ítem entregado nombra al plato y el motivo en el <button>', async () => {
    await render([item(1, true)]);

    const [trash] = trashes();
    expect(trash).toBeDefined();
    expect(trash.disabled).toBeTrue();
    expect(trash.getAttribute('aria-label')).toBe(
      'Eliminar Plato 1: Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden',
    );
  });

  it('QUI-1210: la papelera de un plato ya enviado a cocina queda deshabilitada y nombra el motivo', async () => {
    await render([item(2, false)]);

    const [trash] = trashes();
    expect(trash.disabled).toBeTrue();
    expect(trash.getAttribute('aria-label')).toBe(
      'Eliminar Plato 2: Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden',
    );
  });

  it('la papelera de un ítem pendiente sigue nombrando al plato', async () => {
    await render([{ ...item(2, false), inventory_consumed_at_fire: false, kitchen_ticket_items: [] }]);

    const [trash] = trashes();
    expect(trash).toBeDefined();
    expect(trash.getAttribute('aria-label')).toBe('Eliminar Plato 2 de la cuenta');
  });

  it('"Más acciones" de la barra móvil tiene nombre en el <button>', async () => {
    await render([item(1, true)]);

    const [more] = buttons('app-button.session-cta__more');
    expect(more).toBeDefined();
    expect(more.getAttribute('aria-label')).toBe('Más acciones');
    expect(more.getAttribute('title')).toBe('Más acciones');
  });

  // QUI-1324 — el botón de la cuenta de la mesa dice «Agregar producto».
  it('el botón para sumar a la cuenta dice «Agregar producto», no «Agregar items»', async () => {
    await render([item(1, true)]);

    const [add] = buttons('app-button.items-card-add');
    expect(add).toBeDefined();
    expect(accessibleName(add)).toBe('Agregar producto');
    expect(fixture.nativeElement.textContent).not.toContain('Agregar items');
  });

  it('QUI-1346: con cocina híbrida los tres botones del encabezado caben a cualquier ancho', async () => {
    printsTickets = true;
    await render([item(1, false)]);
    const host = fixture.nativeElement as HTMLElement;
    host.style.display = 'block';
    const header = host.querySelector('.items-card-header') as HTMLElement;
    for (const width of [320, 390, 420, 560, 736, 1280]) {
      header.style.width = `${width}px`;
      const edge = header.getBoundingClientRect();
      const inside = buttons('.items-card-header app-button').map((btn) => btn.getBoundingClientRect());
      expect(inside.length).toBe(3);
      for (const box of inside) {
        expect(box.right).withContext(`${width}px`).toBeLessThanOrEqual(edge.right + 0.5);
        expect(box.left).withContext(`${width}px`).toBeGreaterThanOrEqual(edge.left - 0.5);
      }
    }
  });

  it('QUI-1343: pagada, «Cobrar» de la barra móvil queda deshabilitado con el motivo visible; con saldo se habilita', async () => {
    settings.set({ restaurant: { enable_table_checkout: true } });
    const base = session([item(1, true)]);
    const show = async (balance_due: number) => {
      fixture.componentInstance.session.set({
        ...base, paid_at: '2026-12-22T14:00:00Z',
        order: { ...base.order!, has_settled_payment: true, balance_due },
      });
      fixture.detectChanges();
      await fixture.whenStable();
      return {
        pay: buttons('app-button.session-cta__primary')[0],
        text: fixture.nativeElement.textContent as string,
        note: fixture.nativeElement.querySelector('.session-cta__note')?.textContent,
      };
    };

    const paid = await show(0);
    expect(paid.pay.disabled).toBeTrue();
    expect(paid.note).toBe('La cuenta ya está pagada');
    expect(paid.text).toContain('Pagada');
    expect(paid.text).not.toContain('Falta por cobrar');

    const owing = await show(5000);
    expect(owing.pay.disabled).toBeFalse();
    expect(owing.note).toBeUndefined();
    expect(owing.text).toContain('Falta por cobrar');
    expect(owing.text).toContain('Pago pendiente');

    // QUI-1356: el resumen con saldo, descuento y aviso no pasa de 195 px, con cuatro casillas iguales.
    fixture.componentInstance.pendingPayments.set([{ id: 1, amount: '4000' } as PaymentPendingView]);
    fixture.componentInstance.session.update((s) => ({
      ...s!, order: { ...s!.order!, grand_total: 12345678, discount_amount: 1234567, balance_due: 11345678 },
    }));
    const host = fixture.nativeElement as HTMLElement;
    for (const width of [360, 390, 768, 1280, 1440]) {
      host.style.display = 'block';
      host.style.width = `${width}px`;
      fixture.detectChanges();
      await fixture.whenStable();
      const summary = host.querySelector('.account-summary') as HTMLElement;
      expect(summary.offsetHeight).withContext(`${width}px`).toBeLessThanOrEqual(193); // 195 con el borde de la tarjeta
      const wide = host.querySelector('.tile--wide') as HTMLElement;
      const list = host.querySelector('.account-summary__tiles') as HTMLElement;
      expect(wide.offsetWidth).withContext(`cliente ${width}px`).toBe(list.offsetWidth);
      const tiles = Array.from(host.querySelectorAll<HTMLElement>('.tile:not(.tile--wide)'), (tile) => tile.offsetWidth);
      expect(tiles.length).toBe(2);
      expect(Math.max(...tiles) - Math.min(...tiles)).withContext(`${width}px`).toBeLessThanOrEqual(1);
      expect(summary.scrollWidth).withContext(`${width}px`).toBeLessThanOrEqual(summary.clientWidth);
    }
  });

  it('QUI-1344: un solo botón «Enviar todos a cocina (n)», sin casillas ni textos de selección', async () => {
    const pending = (id: number) => ({ ...item(id, false), inventory_consumed_at_fire: false, kitchen_ticket_items: [] });
    await render([pending(1), pending(2), item(3, true)]);

    const [all] = buttons('app-button.fire-all');
    expect(accessibleName(all)).toBe('Enviar todos a cocina (2)');
    expect(fixture.nativeElement.querySelector('app-toggle')).toBeNull();
    expect(fixture.nativeElement.textContent).not.toMatch(/seleccionad|Enviar varios/i);

    await render([item(3, true)]);
    expect(buttons('app-button.fire-all').length).toBe(0);
  });

  it('QUI-1356: el botón «Nota» tiene nombre, se marca si hay nota y en mesa cerrada solo sale con nota', async () => {
    const show = async (informal_notes: string | null, closed_at: string | null) => {
      fixture.componentInstance.session.set({ ...session([]), informal_notes, closed_at });
      fixture.detectChanges();
      await fixture.whenStable();
      return fixture.nativeElement.querySelector('.note-button') as HTMLButtonElement | null;
    };

    const empty = await show(null, null);
    expect(empty?.getAttribute('aria-label')).toBe('Agregar nota a la mesa');
    expect(empty?.textContent?.trim()).toBe('Nota');
    expect(empty?.classList).not.toContain('has-note');
    const marked = await show('Torta', null);
    expect(marked?.getAttribute('aria-label')).toBe('Ver o editar la nota de la mesa');
    expect(marked?.classList).toContain('has-note');
    expect((await show('Torta', '2026-12-22T10:00:00Z'))?.getAttribute('aria-label')).toBe('Ver la nota de la mesa');
    expect(await show(null, '2026-12-22T10:00:00Z')).toBeNull();
  });

  it('QUI-1347: el aviso de pagos por confirmar abre su ventana y esta se cierra al no quedar ninguno', async () => {
    const page = fixture.componentInstance;
    const notice = () => fixture.nativeElement.querySelector('.pending-payments-notice') as HTMLButtonElement | null;
    const settle = async () => { fixture.detectChanges(); await fixture.whenStable(); };
    await render([item(1, true)]);
    expect(notice()).toBeNull();

    page.pendingPayments.set([{ id: 1, amount: '45000' } as PaymentPendingView]);
    await settle();
    expect(notice()?.textContent?.replace(/\s+/g, ' ').trim()).toBe('1 pago por confirmar');
    notice()?.click();
    expect(page.isPendingPaymentsOpen()).toBeTrue();

    page.pendingPayments.set([]);
    await settle();
    expect(page.isPendingPaymentsOpen()).toBeFalse();
  });

  it('QUI-1351: el mesero ve el pago y su comprobante con «Lo confirma caja»; quien maneja caja ve «Confirmar»', async () => {
    const page = fixture.componentInstance;
    const row = () => fixture.nativeElement.querySelector('.pending-payment-row') as HTMLElement;
    const settle = async () => { fixture.detectChanges(); await fixture.whenStable(); };
    await render([item(1, true)]);
    page.pendingPayments.set([{ id: 1, order_id: 30, amount: '20000', state: 'pending' } as PaymentPendingView]);
    await settle();
    expect(row().textContent).toContain('Confirmar');

    permissions.set(['store:table_sessions:update', 'store:orders:update']);
    await settle();
    expect(row().textContent).toContain('Lo confirma caja');
    expect(row().querySelector('app-button')).toBeNull();
    expect(row().querySelector('app-payment-receipt-control')).not.toBeNull();
  });

  it('QUI-1488: la transferencia que ya espera al banco dice «Por verificar en Pagos» y no se confirma otra vez', async () => {
    const page = fixture.componentInstance;
    await render([item(1, true)]);
    const payment = { id: 1, order_id: 30, amount: '20000', state: 'pending', awaiting_bank: true } as PaymentPendingView;
    page.pendingPayments.set([payment]);
    fixture.detectChanges();
    await fixture.whenStable();
    const row = fixture.nativeElement.querySelector('.pending-payment-row') as HTMLElement;
    expect(row.textContent).toContain('Por verificar en Pagos');
    expect(row.textContent).not.toContain('Confirmar');
    expect(row.querySelector('app-payment-receipt-control')).not.toBeNull();
    const notice = () => fixture.nativeElement.querySelector('.pending-payments-notice').textContent.replace(/\s+/g, ' ').trim();
    expect(notice()).toBe('1 pago por verificar');

    page.pendingPayments.set([payment, { ...payment, id: 2, awaiting_bank: false }]);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(notice()).toBe('2 pagos por confirmar');
  });

  it('QUI-1351: con el pago ya confirmado queda dónde subir su comprobante, también con la mesa cerrada', async () => {
    const page = fixture.componentInstance;
    await render([item(1, true)]);
    page.session.update((s) => ({ ...s!, closed_at: '2026-12-22T10:00:00Z' }));
    page.receivedPayments.set([{ id: 1, order_id: 30, amount: '20000', state: 'succeeded' } as PaymentPendingView]);
    fixture.detectChanges();
    await fixture.whenStable();
    const notice = fixture.nativeElement.querySelector('.pending-payments-notice') as HTMLButtonElement;
    expect(notice.textContent?.replace(/\s+/g, ' ').trim()).toBe('1 pago recibido');
    const received = fixture.nativeElement.querySelector('[data-testid="received-payments"]') as HTMLElement;
    expect(received.querySelector('app-payment-receipt-control')).not.toBeNull();
    expect(received.textContent).not.toContain('Confirmar');
  });

  it('ningún botón de app-button queda sin nombre con ítems entregados y pendientes', async () => {
    await render([item(1, true), item(2, true), item(3, false)]);

    const all: HTMLButtonElement[] = Array.from(fixture.nativeElement.querySelectorAll('button'));
    expect(all.length).toBeGreaterThan(0);
    const sinNombre = all.filter((btn) => accessibleName(btn) === '').map((btn) => btn.outerHTML.slice(0, 160));
    expect(sinNombre).toEqual([]);
  });

  it('M7: la fecha de un pago sale como en Colombia, y respeta a quien lee la hora de 24', async () => {
    registerLocaleData(localeEsCO, 'es-CO');
    const page = fixture.componentInstance;
    await render([item(1, true)]);
    const created_at = new Date(2026, 11, 25, 12, 14).toISOString();
    const payment = { id: 1, order_id: 30, amount: '20000', state: 'pending', created_at } as PaymentPendingView;
    page.pendingPayments.set([payment]);
    page.receivedPayments.set([{ ...payment, id: 2, state: 'succeeded' } as PaymentPendingView]);
    const times = async () => {
      fixture.detectChanges();
      await fixture.whenStable();
      return Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('.pending-payment-meta .time'),
        (el) => el.textContent!.replace(/\s+/g, ' ').trim(),
      );
    };
    expect(await times()).toEqual(['25/12/26, 12:14 p. m.', '25/12/26, 12:14 p. m.']);
    try {
      panelReading.set({ ...DEFAULT_READING_PREFERENCES, time_format: '24h' });
      fixture.componentInstance.pendingPayments.set([{ ...payment }]);
      expect((await times())[0]).toBe('25/12/26, 12:14');
    } finally {
      panelReading.set(DEFAULT_READING_PREFERENCES);
    }
  });

  describe('M6: el menú «Opciones» se ve entero', () => {
    let frame: HTMLIFrameElement | null = null;
    afterEach(() => {
      frame?.remove();
      frame = null;
    });

    /** Copia la página a una pantalla del tamaño pedido, dentro del panel con su barra de arriba. */
    const show = async (width: number, height: number): Promise<Document> => {
      frame?.remove();
      frame = document.createElement('iframe');
      frame.style.cssText = `position:fixed;left:0;top:0;width:${width}px;height:${height}px;border:0`;
      document.body.appendChild(frame);
      const doc = frame.contentDocument!;
      doc.open();
      doc.write(
        '<!doctype html><html data-ui-scale><head></head><body style="margin:0">' +
          '<div style="height:100vh;display:flex;flex-direction:column"><div style="height:64px;flex:none"></div>' +
          '<main style="flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding:0 16px"></main></div></body></html>',
      );
      doc.close();
      const loads: Promise<unknown>[] = [];
      document.querySelectorAll('style, link[rel="stylesheet"]').forEach((node) => {
        // Las hojas de otras páginas que arrastra el paquete de pruebas no llegan a esta pantalla.
        if (node instanceof HTMLLinkElement && !/\/styles[^/]*\.css/.test(node.href)) return;
        const clone = node.cloneNode(true) as HTMLElement;
        if (node instanceof HTMLLinkElement) {
          (clone as HTMLLinkElement).href = node.href;
          loads.push(new Promise((done) => (clone.onload = clone.onerror = done)));
        }
        doc.head.appendChild(clone);
      });
      doc.querySelector('main')!.appendChild(doc.importNode(fixture.nativeElement as HTMLElement, true));
      await Promise.all(loads);
      await new Promise((done) => setTimeout(done, 50));
      return doc;
    };

    /** Opciones que quedan recortadas aunque se mueva la lista del menú, con el recorte que las tapa. */
    const unreachable = (doc: Document): string[] => {
      const view = doc.defaultView!;
      const list = doc.querySelector<HTMLElement>('.header-more-list');
      return Array.from(doc.querySelectorAll<HTMLElement>('.header-more-item')).flatMap((option) => {
        if (list) list.scrollTop += option.getBoundingClientRect().top - list.getBoundingClientRect().top;
        const box = option.getBoundingClientRect();
        const cut: string[] = [];
        if (box.height < 1 || box.top < -1 || box.left < -1 || box.bottom > view.innerHeight + 1 || box.right > view.innerWidth + 1) {
          cut.push('pantalla');
        }
        const hit = doc.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        if (!hit || !option.contains(hit)) cut.push(`tapada por ${hit?.className ?? 'nada'}`);
        for (let el = option.parentElement; el && el !== doc.body; el = el.parentElement) {
          const style = view.getComputedStyle(el);
          const clip = el.getBoundingClientRect();
          if (style.overflowY !== 'visible' && (box.top < clip.top - 1 || box.bottom > clip.bottom + 1)) cut.push(`alto ${el.className}`);
          if (style.overflowX !== 'visible' && (box.left < clip.left - 1 || box.right > clip.right + 1)) cut.push(`ancho ${el.className}`);
        }
        return cut.length ? [`${option.textContent!.trim()}: ${cut.join(', ')} [${Math.round(box.top)}-${Math.round(box.bottom)}]`] : [];
      });
    };

    for (const [name, count] of [['corta', 1], ['larga', 14]] as const) {
      it(`con una cuenta ${name}, en computador, tableta y celular`, async () => {
        settings.set({ restaurant: { enable_table_checkout: true } });
        await render(Array.from({ length: count }, (_, i) => item(i + 1, true)));
        (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('.header-more-menu app-dropdown button')!.click();
        fixture.detectChanges();
        await fixture.whenStable();
        for (const [width, height] of [[1440, 900], [1280, 640], [1024, 768], [768, 1024], [390, 844], [360, 640]]) {
          const doc = await show(width, height);
          const at = `${width}x${height}`;
          expect(doc.querySelectorAll('.header-more-item').length).withContext(at).toBeGreaterThan(4);
          expect(unreachable(doc)).withContext(at).toEqual([]);
          const main = doc.querySelector('main')!;
          expect(main.scrollWidth).withContext(at).toBeLessThanOrEqual(main.clientWidth);
        }
      });
    }
  });
});
