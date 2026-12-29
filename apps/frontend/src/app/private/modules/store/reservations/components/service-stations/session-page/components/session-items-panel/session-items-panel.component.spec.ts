import { provideZonelessChangeDetection, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../../../../shared/pipes/currency/currency.pipe';
import { KdsSseService, KitchenTicketsService } from '../../../../../../restaurant-ops/kds/services';
import { KitchenTicketPrintService } from '../../../../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { ServiceStationsService } from '../../../service-stations.service';
import { SessionItemsPanelComponent, StationServiceLine } from './session-items-panel.component';

/**
 * QUI-1192 — station lines follow the table: pending delivery until «Entregar»,
 * kitchen dishes go «Enviar a cocina» → KDS → ready → «Entregar».
 */
describe('SessionItemsPanelComponent — entrega y cocina como en mesa (QUI-1192)', () => {
  let fixture: ComponentFixture<SessionItemsPanelComponent>;
  let api: jasmine.SpyObj<Pick<ServiceStationsService, 'deliverItem'>>;
  let kitchen: jasmine.SpyObj<Pick<KitchenTicketsService, 'previewFire' | 'fireOrderItems'>>;
  let toast: jasmine.SpyObj<Pick<ToastService, 'success' | 'error' | 'warning'>>;
  let sse: { connect: jasmine.Spy; tickets: ReturnType<typeof signal<any[]>> };
  let physical: boolean;

  const line = (over: Partial<StationServiceLine> = {}): StationServiceLine => ({
    id: 7,
    product_id: 5,
    product_name: 'Gaseosa',
    quantity: 1,
    unit_price: 5000,
    total_price: 5000,
    final_unit_price: 5000,
    item_type: 'physical',
    products: { product_type: 'physical' },
    delivered_at: null,
    kitchen_ticket_items: [],
    ...over,
  });
  const dish = (over: Partial<StationServiceLine> = {}): StationServiceLine =>
    line({ id: 8, product_name: 'Hamburguesa', item_type: 'service', products: { product_type: 'prepared' }, skip_kds: false, fulfillment_destination: 'kds', ...over });
  const kdsRow = (status: string, dailyNumber = 12) => ({
    id: 40,
    status,
    kitchen_ticket_id: 4,
    kitchen_ticket: { id: 4, status, daily_number: dailyNumber, fired_at: new Date().toISOString() },
  }) as any;

  beforeEach(async () => {
    api = jasmine.createSpyObj('ServiceStationsService', ['deliverItem']);
    kitchen = jasmine.createSpyObj('KitchenTicketsService', ['previewFire', 'fireOrderItems']);
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']);
    sse = { connect: jasmine.createSpy('connect'), tickets: signal<any[]>([]) };
    physical = false;
    await TestBed.configureTestingModule({
      imports: [SessionItemsPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ServiceStationsService, useValue: api },
        { provide: KitchenTicketsService, useValue: kitchen },
        { provide: KdsSseService, useValue: sse },
        { provide: KitchenTicketPrintService, useValue: { isPhysicalKitchen: () => physical, printAfterFire: jasmine.createSpy('printAfterFire') } },
        { provide: ToastService, useValue: toast },
        { provide: CurrencyFormatService, useValue: { currencyCode: signal('COP'), format: (v: number) => String(v), loadCurrency: () => Promise.resolve() } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(SessionItemsPanelComponent);
  });

  afterEach(() => fixture.destroy());

  const render = (items: StationServiceLine[], opts: { kitchen?: boolean; active?: boolean; editable?: boolean } = {}) => {
    fixture.componentRef.setInput('sessionId', 30);
    fixture.componentRef.setInput('orderId', 200);
    fixture.componentRef.setInput('items', items);
    fixture.componentRef.setInput('kitchenEnabled', opts.kitchen ?? true);
    fixture.componentRef.setInput('serviceActive', opts.active ?? true);
    fixture.componentRef.setInput('editable', opts.editable ?? true);
    fixture.componentRef.setInput('timezone', 'America/Bogota');
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  };
  const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`);

  it('S1.1/S1.4: un producto sin cocina queda «Por entregar» con el botón «Entregar»', () => {
    const el = render([line()]);
    expect(q(el, 'session-item-7')?.querySelector('[data-phase]')?.getAttribute('data-phase')).toBe('to_deliver');
    expect(q(el, 'session-item-7')?.textContent).toContain('Por entregar');
    expect(q(el, 'deliver-7')).not.toBeNull();
    expect(q(el, 'fire-7')).toBeNull();
  });

  it('S1.2: «Entregar» llama al seam de la estación y entrega la atención actualizada al padre', () => {
    const updated = { id: 30, order: { id: 200 } };
    api.deliverItem.and.returnValue(of(updated));
    const emitted: unknown[] = [];
    fixture.componentInstance.sessionChanged.subscribe((value) => emitted.push(value));
    const el = render([line()]);
    (q(el, 'deliver-7') as HTMLElement).querySelector('button')!.click();
    expect(api.deliverItem).toHaveBeenCalledOnceWith(30, 7);
    expect(emitted).toEqual([updated]);
    expect(toast.success).toHaveBeenCalledWith('Gaseosa entregado.');
  });

  it('S1.2: un rechazo del backend se muestra y no cambia la atención', () => {
    // The real shape: the service returns Angular's raw HttpErrorResponse, never a technical toast.
    const backendMessage = 'El plato Hamburguesa todavía no está listo en cocina.';
    api.deliverItem.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 409,
            statusText: 'Conflict',
            url: 'https://vendix.com/api/store/service-sessions/1/items/7/deliver',
            error: { success: false, error_code: 'ORDER_ITEM_NOT_DELIVERABLE', message: backendMessage },
          }),
      ),
    );
    const emitted: unknown[] = [];
    fixture.componentInstance.sessionChanged.subscribe((value) => emitted.push(value));
    const el = render([line()]);
    (q(el, 'deliver-7') as HTMLElement).querySelector('button')!.click();
    const shown = toast.error.calls.mostRecent().args[0] as string;
    expect(shown).not.toContain('Http failure response');
    expect(shown).not.toContain('409');
    expect(shown).toBe(backendMessage);
    expect(emitted).toEqual([]);
    expect(fixture.componentInstance.deliveringItemId()).toBeNull();
  });

  it('S1.2: lo entregado muestra hora y quién, y ya no se puede quitar', () => {
    const el = render([line({ delivered_at: '2026-12-08T15:42:00Z', delivered_by_user: { id: 9, first_name: 'Ana', last_name: 'Pérez' }, remove_blocked_reason: 'Gaseosa ya se entregó al cliente; no se puede quitar de la cuenta.' })]);
    expect(q(el, 'item-delivered-by')?.textContent).toContain('10:42 · Ana Pérez');
    expect(q(el, 'deliver-7')).toBeNull();
    expect((q(el, 'remove-7') as HTMLElement).querySelector('button')!.disabled).toBeTrue();
  });

  it('S1.3: un plato de cocina pide «Enviar a cocina» (mismo modal y endpoint que la mesa)', () => {
    kitchen.previewFire.and.returnValue(of({ items: [] } as any));
    kitchen.fireOrderItems.and.returnValue(of({ kitchen_ticket_id: 4, kitchen_ticket_ids: [4] } as any));
    let refreshed = 0;
    fixture.componentInstance.refreshRequested.subscribe(() => refreshed++);
    const el = render([dish()]);
    expect(q(el, 'session-item-8')?.textContent).toContain('Sin enviar a cocina');
    expect(q(el, 'deliver-8')).toBeNull();
    (q(el, 'fire-8') as HTMLElement).querySelector('button')!.click();
    expect(kitchen.previewFire).toHaveBeenCalledOnceWith({ order_id: 200, order_item_ids: [8] });
    fixture.componentInstance.onKitchenConfirmed({ exclusions: [] } as any);
    expect(kitchen.fireOrderItems).toHaveBeenCalledOnceWith({ order_id: 200, order_item_ids: [8] });
    expect(refreshed).toBe(1);
    expect(sse.connect).toHaveBeenCalled();
  });

  it('S1.3: en preparación espera a cocina; listo habilita «Entregar»', () => {
    let el = render([dish({ kitchen_ticket_items: [kdsRow('in_preparation')] })]);
    expect(q(el, 'session-item-8')?.textContent).toContain('En preparación');
    expect(q(el, 'session-item-8')?.textContent).toContain('Comanda #12');
    expect(q(el, 'deliver-8')).toBeNull();
    expect(q(el, 'session-item-8')?.textContent).toContain('Esperando cocina');
    // The KDS marks it ready through the store-wide SSE stream.
    sse.tickets.set([{ order_id: 200, items: [{ order_item_id: 8, status: 'ready' }] }]);
    fixture.detectChanges();
    el = fixture.nativeElement;
    expect(q(el, 'session-item-8')?.textContent).toContain('Listo para entregar');
    expect(q(el, 'deliver-8')).not.toBeNull();
  });

  it('QUI-1366: una bebida que sale por la Barra no ofrece «Entregar» hasta que la marcan lista', () => {
    const row = kdsRow('pending');
    row.is_delivery_only = true;
    row.kitchen_ticket.kds = { name: 'Barra' };
    let el = render([line({ kitchen_ticket_items: [row] })]);
    expect(q(el, 'deliver-7')).toBeNull();
    expect(q(el, 'session-item-7')?.textContent).toContain('En Barra');
    expect(q(el, 'session-item-7')?.textContent).toContain('Esperando Barra');
    sse.tickets.set([{ order_id: 200, items: [{ order_item_id: 7, status: 'ready' }] }]);
    fixture.detectChanges();
    el = fixture.nativeElement;
    expect(q(el, 'deliver-7')).not.toBeNull();
  });

  it('con cocina física un plato enviado se entrega a mano desde pendiente', () => {
    physical = true;
    const el = render([dish({ kitchen_ticket_items: [kdsRow('pending')] })]);
    expect(q(el, 'deliver-8')).not.toBeNull();
  });

  it('D1: fuera de restaurante un plato preparado se entrega directo', () => {
    const el = render([dish()], { kitchen: false });
    expect(q(el, 'fire-8')).toBeNull();
    expect(q(el, 'deliver-8')).not.toBeNull();
  });

  it('D2: lo enviado a cocina no se puede quitar de la cuenta', () => {
    const removed: number[] = [];
    fixture.componentInstance.removeRequested.subscribe((id) => removed.push(id));
    const el = render([dish({ kitchen_ticket_items: [kdsRow('pending')], remove_blocked_reason: 'Hamburguesa ya se envió a cocina; no se puede quitar de la cuenta.' }), line({ id: 9, remove_blocked_reason: null })]);
    expect((q(el, 'remove-8') as HTMLElement).querySelector('button')!.disabled).toBeTrue();
    (q(el, 'remove-9') as HTMLElement).querySelector('button')!.click();
    expect(removed).toEqual([9]);
  });

  it('QUI-1210: una cuenta cobrada no ofrece papelera y avisa una sola vez', () => {
    const charged = 'Ya está cobrado: reembólsalo desde el detalle de la orden';
    const el = render([line({ id: 8, remove_blocked_reason: charged }), line({ id: 9, remove_blocked_reason: charged })]);
    expect(q(el, 'remove-8')).toBeNull();
    expect(q(el, 'remove-9')).toBeNull();
    const notices = el.querySelectorAll('[data-testid="charged-notice"]');
    expect(notices.length).toBe(1);
    expect(notices[0].textContent).toContain(charged);
  });

  it('QUI-1440: lo entregado con saldo por pagar se cancela con permiso; sin él, dice que lo hace un encargado', () => {
    const delivered = line({ id: 9, quantity: 3, delivered_at: '2026-12-26T15:00:00Z', remove_blocked_reason: 'Ya se entregó' });
    fixture.componentRef.setInput('account', { grand_total: 80000, delivered_cancel: 'available' });
    let el = render([delivered]);
    expect(q(el, 'cancel-delivered-9')!.querySelector('button')!.disabled).toBeTrue();
    expect(q(el, 'cancel-delivered-9')!.querySelector('button')!.getAttribute('aria-label')).toContain('lo cancela un encargado');

    fixture.componentRef.setInput('mayCancelDelivered', true);
    fixture.detectChanges();
    el = fixture.nativeElement;
    expect(q(el, 'cancel-delivered-9')!.querySelector('button')!.disabled).toBeFalse();
    fixture.componentInstance.requestCancelDelivered(delivered);
    expect(fixture.componentInstance.deliveredCancellation()).toEqual(
      jasmine.objectContaining({ orderId: 200, itemId: 9, maxUnits: 3, currentTotal: 80000, serverPreview: false }),
    );
    fixture.componentInstance.deliveredCancellation.set(null);
    // One unit: the window asks the server how the account ends up before confirming.
    fixture.componentInstance.requestCancelDelivered({ ...delivered, quantity: 1 });
    expect(fixture.componentInstance.deliveredCancellation()).toEqual(
      jasmine.objectContaining({ itemId: 9, maxUnits: 1, serverPreview: true }),
    );
    fixture.componentInstance.deliveredCancellation.set(null);

    fixture.componentRef.setInput('account', { grand_total: 80000, delivered_cancel: 'charged' });
    fixture.detectChanges();
    expect(q(el, 'cancel-delivered-9')).toBeNull();
  });

  it('la papelera muestra el motivo que da la API (p. ej. ya producida) y no quita la línea (revisiones r8-r10)', () => {
    const removed: number[] = [];
    fixture.componentInstance.removeRequested.subscribe((id) => removed.push(id));
    const el = render([line({ id: 9, produced: true, remove_blocked_reason: 'Torta ya se produjo; no se puede quitar de la cuenta.' })]);
    const button = (q(el, 'remove-9') as HTMLElement).querySelector('button')!;
    expect(button.disabled).toBeTrue();
    expect(button.getAttribute('aria-label')).toBe('Torta ya se produjo; no se puede quitar de la cuenta.');
    button.click();
    expect(removed).toEqual([]);
  });

  it('revisión r11: el servicio con el que se abrió la atención no aparece «Por entregar» ni cuenta en el resumen', () => {
    const el = render([line({ id: 3, product_name: 'Lavado', item_type: 'service', is_main_service: true }), line({ id: 9 })]);
    expect(q(el, 'deliver-3')).toBeNull();
    expect((q(el, 'session-item-3') as HTMLElement).querySelector('[data-phase]')).toBeNull();
    expect(q(el, 'deliver-9')).not.toBeNull();
    expect(q(el, 'summary-to-deliver')?.textContent).toContain('Por entregar 1');
  });

  it('S1.5: el resumen separa sin enviar, en cocina, por entregar y entregados; el tiempo de estación no cuenta', () => {
    const el = render([
      line({ id: 1 }),
      dish({ id: 2 }),
      dish({ id: 3, kitchen_ticket_items: [kdsRow('in_preparation')] }),
      line({ id: 4, delivered_at: '2026-12-08T15:00:00Z' }),
      line({ id: 5, product_name: 'Alquiler', service_line_kind: 'rental' }),
    ]);
    expect(q(el, 'summary-to-fire')?.textContent).toContain('Sin enviar 1');
    expect(q(el, 'summary-to-deliver')?.textContent).toContain('Por entregar 1');
    expect(q(el, 'summary-in-kitchen')?.textContent).toContain('En cocina 1');
    expect(q(el, 'summary-delivered')?.textContent).toContain('Entregados 1');
    expect(q(el, 'session-item-5')?.querySelector('[data-testid="item-service-state"]')).toBeNull();
    expect(q(el, 'deliver-5')).toBeNull();
  });

  it('sin platos por enviar no aparece el contador «Sin enviar»', () => {
    const el = render([line({ id: 1 })]);
    expect(q(el, 'summary-to-fire')).toBeNull();
  });

  it('una línea cancelada en cocina se ve como en la mesa: no se cobra, monto tachado y sin acciones', () => {
    const el = render([
      dish({ id: 9, cancelled_at: '2026-12-08T15:00:00Z', cancellation_reason: 'Sin insumos', kitchen_ticket_items: [kdsRow('cancelled')], remove_blocked_reason: 'Hamburguesa se canceló: no se cobra y queda como registro.' }),
    ]);
    const row = q(el, 'session-item-9') as HTMLElement;
    expect(row.querySelector('[data-phase]')?.getAttribute('data-phase')).toBe('cancelled');
    expect(q(el, 'item-not-charged')?.textContent).toContain('No se cobra · Sin insumos');
    expect(row.querySelector('.line-through')).not.toBeNull();
    expect(q(el, 'fire-9')).toBeNull();
    expect(q(el, 'deliver-9')).toBeNull();
    // Same column as every line (amounts stay aligned), disabled with its reason.
    expect(q(el, 'remove-9')?.querySelector('button')?.disabled).toBeTrue();
    expect(q(el, 'remove-9')?.querySelector('button')?.getAttribute('aria-label')).toBe('Hamburguesa se canceló: no se cobra y queda como registro.');
    expect(q(el, 'summary-to-deliver')?.textContent).toContain('Por entregar 0');
  });

  it('D9: un ítem entregado cancelado desde la orden se ve «Cancelado», no se cobra y sin acciones', () => {
    const el = render([
      line({ id: 9, delivered_at: '2026-12-08T15:00:00Z', cancelled_at: '2026-12-08T15:05:00Z', cancellation_reason: 'Cliente lo devolvió' }),
    ]);
    const badge = (q(el, 'session-item-9') as HTMLElement).querySelector('[data-phase]');
    expect(badge?.getAttribute('data-phase')).toBe('cancelled');
    expect(badge?.textContent?.trim()).toBe('Cancelado');
    expect(q(el, 'item-not-charged')?.textContent).toContain('No se cobra · Cliente lo devolvió');
    expect(q(el, 'deliver-9')).toBeNull();
  });

  it('D9: si el KDS informa que se canceló una línea viva de esta cuenta, pide recargar la atención (una vez)', () => {
    render([dish({ id: 8, kitchen_ticket_items: [kdsRow('pending')] })]);
    const refresh = jasmine.createSpy('refresh');
    fixture.componentInstance.refreshRequested.subscribe(refresh);
    sse.tickets.set([{ id: 4, order_id: 999, items: [{ order_item_id: 8, status: 'cancelled' }] }]);
    fixture.detectChanges();
    expect(refresh).not.toHaveBeenCalled();
    sse.tickets.set([{ id: 4, order_id: 200, items: [{ order_item_id: 8, status: 'in_preparation' }] }]);
    fixture.detectChanges();
    expect(refresh).not.toHaveBeenCalled();
    sse.tickets.set([{ id: 4, order_id: 200, items: [{ order_item_id: 8, status: 'cancelled' }] }]);
    fixture.detectChanges();
    expect(refresh).toHaveBeenCalledTimes(1);
    sse.tickets.set([{ id: 4, order_id: 200, items: [{ order_item_id: 8, status: 'cancelled' }] }]);
    fixture.detectChanges();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('una atención cerrada no ofrece enviar ni entregar', () => {
    const el = render([line(), dish()], { active: false, editable: false });
    expect(q(el, 'deliver-7')).toBeNull();
    expect(q(el, 'fire-8')).toBeNull();
    expect(q(el, 'remove-7')).toBeNull();
  });
});
