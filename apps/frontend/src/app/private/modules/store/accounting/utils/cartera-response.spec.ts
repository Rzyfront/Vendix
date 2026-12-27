import { Type, provideZonelessChangeDetection } from '@angular/core';
import { DeferBlockBehavior, DeferBlockState, TestBed } from '@angular/core/testing';
import { HttpResponse, provideHttpClient, withInterceptors } from '@angular/common/http';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { firstValueFrom, of } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { DialogService, ToastService } from '../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { OrgAgingComponent } from '../../../organization/accounting/pages/aging/aging.component';
import { OrgCarteraDashboardComponent } from '../../../organization/accounting/pages/cartera-dashboard/cartera-dashboard.component';
import { OrgPayablesComponent } from '../../../organization/accounting/pages/payables/payables.component';
import { OrgReceivablesComponent } from '../../../organization/accounting/pages/receivables/receivables.component';
import { AgingReportComponent } from '../components/aging-report/aging-report.component';
import { CarteraDashboardComponent } from '../components/cartera-dashboard/cartera-dashboard.component';
import { PayableDetailModalComponent } from '../components/payables/payable-detail-modal.component';
import { PayablesComponent } from '../components/payables/payables.component';
import { ReceivablesComponent } from '../components/receivables/receivables.component';
import { AccountPayable, ApPaymentSchedule } from '../interfaces/cartera.interface';
import { CarteraService } from '../services/cartera.service';
import { carteraServerResponse } from './cartera-response.fixture';
import { installmentDue } from './cartera-response.util';

/**
 * Como dueño en Cartera, quiero leer cuánto me deben, cuánto debo, en qué rango
 * de días y a quién, para cobrar y pagar sin revisar otra pantalla.
 *
 * La pantalla real se pinta con la respuesta tal como la envía el servidor.
 */
const SCREENS = [
  { place: 'tienda', dashboard: CarteraDashboardComponent, aging: AgingReportComponent, receivables: ReceivablesComponent, payables: PayablesComponent },
  { place: 'organización', dashboard: OrgCarteraDashboardComponent, aging: OrgAgingComponent, receivables: OrgReceivablesComponent, payables: OrgPayablesComponent },
];

function configure(): void {
  const params = convertToParamMap({ store_id: '1' });
  TestBed.configureTestingModule({
    deferBlockBehavior: DeferBlockBehavior.Manual,
    providers: [
      provideZonelessChangeDetection(),
      provideHttpClient(
        withInterceptors([(req) => of(new HttpResponse({ status: 200, body: carteraServerResponse(req.url) }))]),
      ),
      { provide: CurrencyFormatService, useValue: { format: (v: unknown) => `$${Number(v) || 0}` } },
      { provide: AuthFacade, useValue: { hasPermission: () => false } },
      { provide: DialogService, useValue: {} },
      { provide: ToastService, useValue: {} },
      { provide: ActivatedRoute, useValue: { queryParamMap: of(params), snapshot: { queryParamMap: params } } },
    ],
  });
}

async function render(component: Type<unknown>): Promise<HTMLElement> {
  configure();
  const fixture = TestBed.createComponent(component);
  await fixture.whenStable();
  fixture.detectChanges();
  if (fixture.nativeElement.querySelector('app-table')) {
    // El cuerpo de la tabla espera a entrar en pantalla (`@defer (on viewport)`);
    // va antes que las ventanas de detalle y de pago.
    const [body] = await fixture.getDeferBlocks();
    await body.render(DeferBlockState.Complete);
  }
  return fixture.nativeElement as HTMLElement;
}

/** Texto visible con un espacio entre elementos: Angular los pega al compilar. */
function text(el: Element | null | undefined): string {
  if (!el) return '';
  const parts: string[] = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) parts.push(walker.currentNode.textContent ?? '');
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}
const cards = (el: HTMLElement): string[] => Array.from(el.querySelectorAll('app-stats')).map(text);
/** Lo mismo en celular: tarjetas en vez de tabla. */
const mobile = (el: HTMLElement): string => text(el.querySelector('app-item-list'));
const rows = (el: HTMLElement): string[] => Array.from(el.querySelectorAll('tbody tr')).map(text);

function expectCards(el: HTMLElement, expected: Array<[string, string]>): void {
  const shown = cards(el);
  expect(shown.length).toBe(expected.length);
  expected.forEach(([title, amount], i) => {
    expect(shown[i]).toContain(title);
    expect(shown[i]).toMatch(new RegExp(`\\$${amount}(?!\\d)`));
  });
}

for (const { place, dashboard, aging, receivables, payables } of SCREENS) {
  describe(`Cartera de la ${place}: lo que envía el servidor`, () => {
    it('las tarjetas del inicio muestran los montos por cobrar y por pagar', async () => {
      const el = await render(dashboard);
      expectCards(el, [
        ['Pendiente', '100000'], ['Vencido', '45000'], ['Próximo a Vencer', '30000'], ['Cobrado', '7000'],
        ['Pendiente', '119000'], ['Vencido', '21000'], ['Próximo a Vencer', '12000'], ['Pagado', '8000'],
      ]);
    });

    it('el inicio muestra los rangos y a quién se le paga pronto, con lo que falta', async () => {
      const shown = text(await render(dashboard));
      expect(shown).toMatch(/31 a 60 días \$45000 1/);
      expect(shown).toContain('Total $145000');
      expect(shown).toContain('Total $140000');
      expect(shown).toMatch(/PW-Proveedor PO-20261225-188 · Vence: 28\/12\/2026 \$12000/);
    });

    it('«Vencimientos» pone cada saldo en su rango, con nombre o un texto claro', async () => {
      const found = rows(await render(aging));
      expect(found[0]).toMatch(/^Ana Ruiz \$100000 \$0 \$0 \$0 \$0 \$0 \$100000/);
      expect(found[1]).toMatch(/^Sin cliente registrado \$0 \$0 \$45000 \$0 \$0 \$0 \$45000/);
    });

    it('la lista por cobrar dice el cliente y los días vencidos de hoy', async () => {
      const el = await render(receivables);
      const found = rows(el);
      expect(found[0]).toContain('Ana Ruiz');
      expect(found[1]).toContain('Sin cliente registrado');
      expect(found[1]).toContain('45 días');
      expect(mobile(el)).toContain('Ana Ruiz');
      expect(mobile(el)).toContain('Sin cliente registrado');
      expect(cards(el)[0]).toContain('$100000');
    });

    it('la lista por pagar dice el proveedor, la orden y las tarjetas reales', async () => {
      const el = await render(payables);
      expect(rows(el)[0]).toContain('PO-20261225-188');
      expect(rows(el)[0]).toContain('PW-Proveedor');
      expect(mobile(el)).toContain('PO-20261225-188');
      expect(mobile(el)).toContain('PW-Proveedor');
      expectCards(el, [
        ['Total Pendiente', '119000'], ['Vencido', '21000'], ['Programado', '64000'], ['Pagado', '8000'],
      ]);
    });
  });
}

describe('Cartera: tarjetas, rangos y detalle', () => {
  it('pendiente más vencido es el total de «Vencimientos», y los rangos suman lo mismo', async () => {
    configure();
    const service = TestBed.inject(CarteraService);
    for (const [cardsOf, agingOf] of [
      [service.getArDashboard(), service.getArAging()],
      [service.getApDashboard(), service.getApAging()],
    ] as const) {
      const { data: card } = await firstValueFrom(cardsOf);
      const { data: report } = await firstValueFrom(agingOf);
      expect(card.total_pending + card.total_overdue).toBe(report.totals.grand_total);
      expect(report.buckets.reduce((sum, b) => sum + b.total, 0)).toBe(report.totals.grand_total);
      expect(report.breakdown.reduce((sum, r) => sum + r.total, 0)).toBe(report.totals.grand_total);
    }
  });

  /** Si falta un monto distinto al programado, la cuota lo dice; las demás no. */
  function expectInstallments(el: HTMLElement): void {
    const shown = text(el);
    expect(shown).toMatch(/\$52000 Programado: 26\/12\/2026 (Al día|Vencida) Programado/);
    expect(shown).toContain('$90000 Programado: 28/12/2026 · Abonado: $3000 · Por pagar: $12000');
    expect(shown).toContain('$70000 Programado: 30/12/2026 · Por pagar: $0');
    expect(shown.match(/Por pagar:/g)?.length).toBe(2);
  }

  it('una cuota está al día hasta el final de su fecha; pagada o cancelada no dice nada', () => {
    const due = (change: Partial<ApPaymentSchedule>, today: string) =>
      installmentDue(
        { id: 1, accounts_payable_id: 1, scheduled_date: '2026-12-26T00:00:00.000Z', amount: 300000, status: 'scheduled', ...change },
        today,
      );
    expect(due({}, '2026-12-25')).toBe('current');
    expect(due({}, '2026-12-26')).toBe('current');
    expect(due({}, '2026-12-27')).toBe('overdue');
    expect(due({ paid_amount: '100000' }, '2026-12-27')).toBe('overdue');
    expect(due({ pending_amount: 0 }, '2026-12-27')).toBeNull();
    expect(due({ status: 'processed' }, '2026-12-27')).toBeNull();
    expect(due({ status: 'cancelled' }, '2026-12-27')).toBeNull();
  });

  it('el detalle de la tienda dice lo que falta de cada cuota', async () => {
    configure();
    const fixture = TestBed.createComponent(PayableDetailModalComponent);
    fixture.componentRef.setInput('payable', { id: 165 });
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
    expectInstallments(fixture.nativeElement);
  });

  it('el detalle de la organización dice lo mismo', async () => {
    configure();
    const fixture = TestBed.createComponent(OrgPayablesComponent);
    await fixture.whenStable();
    await fixture.componentInstance.openDetailModal({ id: 165 } as AccountPayable);
    await fixture.whenStable();
    for (const block of await fixture.getDeferBlocks()) await block.render(DeferBlockState.Complete);
    const dialogs = Array.from<HTMLElement>(fixture.nativeElement.querySelectorAll('app-modal'));
    expectInstallments(dialogs.find((d) => text(d).includes('Programación de Pagos'))!);
  });

  it('el detalle por pagar trae el número de la orden y la fecha del último pago', async () => {
    configure();
    const { data } = await firstValueFrom(TestBed.inject(CarteraService).getPayable(165));
    expect(data.document_number).toBe('PO-20261225-188');
    expect(data.last_payment_date).toBe('2026-12-24T00:00:00.000Z');
  });
});
