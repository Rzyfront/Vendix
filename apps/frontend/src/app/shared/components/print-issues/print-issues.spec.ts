import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { STORE_TIMEZONE } from '../../services/store-timezone.token';
import { DocumentPrintService } from '../../services/print/document-print.service';
import {
  KitchenPrintIssue,
  KitchenPrintLiveService,
} from '../../services/kitchen-print/kitchen-print-live.service';
import { VendixPrintApiService } from '../../services/vendix-print/vendix-print-api.service';
import { VendixPrintLiveService } from '../../services/vendix-print/vendix-print-live.service';
import { PrintJob, PrintSummary } from '../../services/vendix-print/vendix-print.models';
import { DialogService } from '../dialog/dialog.service';
import { ToastOptions, ToastService } from '../toast/toast.service';
import { PrintIssuesNoticeComponent } from './print-issues-notice.component';

const printer = (id: number, name: string, is_online = true, paper_width_mm = 80) => ({
  id,
  name,
  paper_width_mm,
  agent_name: `PC ${id}`,
  is_available: true,
  is_online,
});
const job = (over: Partial<PrintJob>): PrintJob => ({
  id: 1,
  format_type: 'kitchen_ticket',
  title: 'Comanda Mesa 4',
  copies: 1,
  status: 'failed',
  error_code: 'printer_error',
  error_message: 'La impresora no tiene papel.',
  created_at: '2026-12-01T15:00:00.000Z',
  printed_at: null,
  printer: { id: 7, name: 'Cocina', agent_id: 1, paper_width_mm: 80 },
  ...over,
});

describe('Avisos de falla de Vendix Print', () => {
  let fixture: ComponentFixture<PrintIssuesNoticeComponent>;
  let summary: ReturnType<typeof signal<PrintSummary | null>>;
  let issuesOpen: ReturnType<typeof signal<boolean>>;
  let api: jasmine.SpyObj<VendixPrintApiService>;
  let toast: jasmine.SpyObj<ToastService>;
  let announceSent: jasmine.Spy;
  let issues: ReturnType<typeof signal<KitchenPrintIssue[]>>;
  let kitchen: jasmine.SpyObj<Pick<KitchenPrintLiveService, 'retry' | 'printHere' | 'confirmPrinted' | 'discard' | 'refresh'>>;
  let printGatewayHtml: jasmine.Spy;

  /** Las consultas van en promesas que la estabilidad de Angular no espera. */
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve));
    }
    await fixture.whenStable();
  };
  const page = () => document.body;
  const button = (label: string) =>
    Array.from(page().querySelectorAll('button')).find((b) => b.textContent?.trim() === label);

  const show = async (jobs: PrintJob[], over: Partial<PrintSummary> = {}) => {
    api.jobs.and.returnValue(of(jobs));
    summary.set({
      direct_formats: [],
      this_agent: null,
      needs_attention: jobs.length,
      waiting_offline: 0,
      printers: [printer(7, 'Cocina'), printer(8, 'Barra')],
      ...over,
    });
    issuesOpen.set(true);
    await settle();
    // Las listas se bajan al abrir.
    const missing = () =>
      (jobs.length && !page().querySelector('app-print-jobs-list li')) ||
      (issues().length && !page().querySelector('app-kitchen-print-issues li'));
    for (let i = 0; i < 50 && missing(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await settle();
  };

  beforeEach(async () => {
    summary = signal<PrintSummary | null>(null);
    issuesOpen = signal(false);
    api = jasmine.createSpyObj<VendixPrintApiService>('api', [
      'jobs',
      'retry',
      'cancel',
      'confirmPrinted',
      'takeForBrowser',
    ]);
    api.takeForBrowser.and.returnValue(of({ html: '<html></html>', copies: 2 }));
    printGatewayHtml = jasmine.createSpy().and.resolveTo();
    api.retry.and.returnValue(of(job({ status: 'pending' })));
    api.cancel.and.returnValue(of(job({ status: 'cancelled' })));
    api.confirmPrinted.and.returnValue(of(job({ status: 'printed' })));
    toast = jasmine.createSpyObj<ToastService>('toast', ['error']);
    announceSent = jasmine.createSpy().and.resolveTo();
    issues = signal<KitchenPrintIssue[]>([]);
    kitchen = jasmine.createSpyObj('kitchen', ['retry', 'printHere', 'confirmPrinted', 'discard', 'refresh']);
    kitchen.retry.and.resolveTo();
    kitchen.printHere.and.resolveTo(true);
    TestBed.configureTestingModule({
      imports: [PrintIssuesNoticeComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: VendixPrintApiService, useValue: api },
        {
          provide: VendixPrintLiveService,
          useValue: {
            summary,
            issuesOpen,
            changes: signal(0),
            issueCount: () =>
              (summary()?.needs_attention ?? 0) + (summary()?.waiting_offline ?? 0),
            isOffline: (id: number) =>
              summary()?.printers.find((p) => p.id === id)?.is_online === false,
            refresh: () => Promise.resolve(),
            announceSent,
          },
        },
        { provide: KitchenPrintLiveService, useValue: { ...kitchen, issues, status: () => ({ device: null }) } },
        { provide: DocumentPrintService, useValue: { printGatewayHtml } },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(true) } },
        { provide: STORE_TIMEZONE, useValue: () => 'America/Bogota' },
      ],
    });
    fixture = TestBed.createComponent(PrintIssuesNoticeComponent);
    await settle();
  });

  it('sin nada por resolver no pinta nada ni consulta', () => {
    expect(page().querySelector('[data-testid="print-issues-notice"]')).toBeNull();
    expect(api.jobs).not.toHaveBeenCalled();
  });

  it('dice en una línea qué no salió y qué espera a un equipo desconectado', async () => {
    summary.set({ direct_formats: [], this_agent: null, needs_attention: 1, waiting_offline: 2, printers: [] });
    await settle();
    expect(page().querySelector('[data-testid="print-issues-notice"]')?.textContent).toContain(
      '1 impresión no salió · 2 impresiones esperan a un equipo desconectado',
    );
  });

  describe('comandas que salen solas (QUI-1484)', () => {
    const comanda = (over: Partial<KitchenPrintIssue> = {}): KitchenPrintIssue => ({
      id: 9, order_id: 5, order_number: 'ORD5', kind: 'comanda', status: 'waiting',
      error_code: null, error_message: null, created_at: '2026-12-01T15:00:00.000Z', ...over,
    });

    it('avisa en la misma línea y se puede reintentar o imprimir aquí', async () => {
      issues.set([comanda()]);
      await settle();
      expect(page().querySelector('[data-testid="print-issues-notice"]')?.textContent).toContain(
        '1 comanda sin imprimir',
      );
      await show([]);
      expect(page().textContent).toContain('Pedido #ORD5');
      expect(page().textContent).toContain('No hay una impresora ni un equipo marcado');
      expect(button('Sí salió')).toBeUndefined();
      button('Reintentar')!.click();
      await settle();
      expect(kitchen.retry).toHaveBeenCalledOnceWith(9);
      button('Imprimir en este equipo')!.click();
      await settle();
      expect(kitchen.printHere).toHaveBeenCalledOnceWith(9);
    });

    it('la que pudo salir pregunta antes de repetirla', async () => {
      issues.set([comanda({ status: 'failed', error_code: 'unconfirmed', error_message: 'No sabemos si salió.' })]);
      await show([]);
      expect(page().textContent).toContain('Por verificar');
      expect(button('Sí salió')).toBeDefined();
      expect(button('No salió, reintentar')).toBeDefined();
    });
  });

  it('muestra el motivo y reintenta en la misma impresora', async () => {
    await show([job({})]);
    expect(page().textContent).toContain('La impresora no tiene papel.');
    button('Reintentar')!.click();
    await settle();
    expect(api.retry).toHaveBeenCalledOnceWith(1, undefined);
    expect(announceSent).toHaveBeenCalled();
  });

  it('«Imprimir desde el navegador» la saca de la cola y la imprime aquí', async () => {
    await show([job({})]);
    button('Imprimir desde el navegador')!.click();
    await settle();
    expect(api.takeForBrowser).toHaveBeenCalledOnceWith(1, jasmine.any(String));
    expect(printGatewayHtml).toHaveBeenCalledOnceWith('<html></html>', 2, {
      sandbox: true,
      detectDialog: false,
    });
  });

  it('si ya empezó a salir por la impresora, el navegador no la imprime', async () => {
    await show([job({})]);
    api.takeForBrowser.and.returnValue(throwError(() => new HttpErrorResponse({ status: 409 })));
    button('Imprimir desde el navegador')!.click();
    await settle();
    expect(printGatewayHtml).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
  });

  it('si se pierde la respuesta, «Volver a intentar» pide la misma hoja', async () => {
    await show([job({})]);
    let calls = 0;
    printGatewayHtml.and.callFake(() =>
      ++calls === 1 ? Promise.reject(new Error('sin red')) : Promise.resolve(),
    );
    button('Imprimir desde el navegador')!.click();
    await settle();
    const [, options] = toast.error.calls.mostRecent().args as [string, ToastOptions];
    options.action!.onClick();
    options.action!.onClick();
    await settle();
    const [first, again] = api.takeForBrowser.calls.allArgs().map(([, requestId]) => requestId);
    expect(again).toBe(first);
    expect(printGatewayHtml).toHaveBeenCalledTimes(2);
  });

  it('una impresión sin confirmar pide mirar la impresora antes de repetir', async () => {
    await show([job({ status: 'needs_review', error_code: 'unconfirmed' })]);
    expect(button('Reintentar')).toBeUndefined();
    expect(button('No salió, reintentar')).toBeDefined();
    button('Sí salió')!.click();
    await settle();
    expect(api.confirmPrinted).toHaveBeenCalledOnceWith(1);
    expect(api.retry).not.toHaveBeenCalled();
  });

  it('lo que espera a un equipo desconectado se puede mandar a otra impresora; lo que va en camino no aparece', async () => {
    await show(
      [
        job({ id: 1, status: 'pending', title: 'Espera' }),
        job({
          id: 2,
          status: 'pending',
          title: 'En camino',
          printer: { id: 8, name: 'Barra', agent_id: 2, paper_width_mm: 80 },
        }),
      ],
      { printers: [printer(7, 'Cocina', false), printer(8, 'Barra')] },
    );
    expect(page().querySelector('[data-testid="print-job-1"]')).not.toBeNull();
    expect(page().querySelector('[data-testid="print-job-2"]')).toBeNull();
    expect(button('Reintentar')).toBeUndefined();
    expect(button('Usar otra impresora')).toBeDefined();
  });

  it('«Usar otra impresora» ofrece solo las del mismo papel', async () => {
    const sheet = { id: 9, name: 'Láser', agent_id: 1, paper_width_mm: 216 };
    await show(
      [
        job({ id: 1, title: 'Cotización COT-1', format_type: 'quotation', printer: sheet }),
        job({ id: 2, title: 'Comanda' }),
      ],
      { printers: [printer(7, 'Cocina'), printer(8, 'Barra'), printer(9, 'Láser', true, 216)] },
    );
    const row = (id: number) => page().querySelector(`[data-testid="print-job-${id}"]`)!;
    // La única de hojas es la suya: no hay otra.
    expect(row(1).textContent).toContain('Imprimir desde el navegador');
    expect(row(1).textContent).not.toContain('Usar otra impresora');
    expect(row(2).textContent).toContain('Usar otra impresora');
  });

  it('si su impresora cambió de papel, ofrece las del papel de la hoja y no «Reintentar»', async () => {
    await show([job({ format_type: 'quotation', paper: 'sheet', error_code: 'paper_changed' })], {
      printers: [printer(7, 'Cocina'), printer(8, 'Barra'), printer(9, 'Láser', true, 216)],
    });
    expect(button('Reintentar')).toBeUndefined();
    expect(button('Imprimir desde el navegador')).toBeDefined();
    button('Usar otra impresora')!.click();
    await settle();
    const options = page().querySelector('app-selector')!.textContent;
    expect(options).toContain('Láser');
    expect(options).not.toContain('Barra');
  });

  it('si el reintento falla lo dice y vuelve a pedir la lista', async () => {
    await show([job({})]);
    api.retry.and.returnValue(throwError(() => new Error('x')));
    button('Reintentar')!.click();
    await settle();
    expect(toast.error).toHaveBeenCalled();
    expect(api.jobs).toHaveBeenCalledTimes(2);
  });

  it('descarta solo lo que la persona confirma', async () => {
    await show([job({})]);
    button('Descartar')!.click();
    await settle();
    expect(api.cancel).toHaveBeenCalledOnceWith(1);
  });
});
