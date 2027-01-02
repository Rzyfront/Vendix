import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Observable, of, throwError } from 'rxjs';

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
  let changes: ReturnType<typeof signal<number>>;
  let liveRefresh: jasmine.Spy<() => Promise<void>>;
  let api: jasmine.SpyObj<VendixPrintApiService>;
  let toast: jasmine.SpyObj<ToastService>;
  let announceSent: jasmine.Spy;
  let issues: ReturnType<typeof signal<KitchenPrintIssue[]>>;
  let kitchenStatus: ReturnType<typeof signal<{ device: null } | null>>;
  let kitchen: jasmine.SpyObj<Pick<KitchenPrintLiveService, 'retry' | 'printHere' | 'confirmPrinted' | 'discard' | 'refresh'>>;
  let confirmChoice: jasmine.Spy;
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
    changes = signal(0);
    liveRefresh = jasmine.createSpy('liveRefresh').and.callFake(async () => {
      changes.update((n) => n + 1);
    });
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
    toast = jasmine.createSpyObj<ToastService>('toast', ['error', 'success']);
    announceSent = jasmine.createSpy().and.resolveTo();
    issues = signal<KitchenPrintIssue[]>([]);
    kitchenStatus = signal<{ device: null } | null>({ device: null });
    kitchen = jasmine.createSpyObj('kitchen', ['retry', 'printHere', 'confirmPrinted', 'discard', 'refresh']);
    kitchen.discard.and.callFake(async (id) => issues.update((all) => all.filter((i) => i.id !== id)));
    kitchen.refresh.and.resolveTo();
    confirmChoice = jasmine.createSpy('confirmChoice').and.resolveTo('confirm');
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
            changes,
            issueCount: () =>
              (summary()?.needs_attention ?? 0) + (summary()?.waiting_offline ?? 0),
            isOffline: (id: number) =>
              summary()?.printers.find((p) => p.id === id)?.is_online === false,
            refresh: liveRefresh,
            announceSent,
          },
        },
        { provide: KitchenPrintLiveService, useValue: { ...kitchen, issues, status: kitchenStatus } },
        { provide: DocumentPrintService, useValue: { printGatewayHtml } },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(true), confirmChoice } },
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

  describe('«Descartar todo»', () => {
    const comanda = (id: number): KitchenPrintIssue => ({
      id, order_id: id, order_number: `ORD${id}`, kind: 'comanda', status: 'failed',
      error_code: null, error_message: null, created_at: '2026-12-01T15:00:00.000Z',
    });
    const discardButton = () =>
      page().querySelector<HTMLButtonElement>('[data-testid="discard-all-prints"] button');
    /** Dos comandas y dos impresiones; el servidor recuerda lo que se descarta. */
    const showFour = async () => {
      let jobs = [job({ id: 1 }), job({ id: 2, title: 'Recibo' })];
      issues.set([comanda(9), comanda(10)]);
      await show(jobs);
      api.jobs.and.callFake(() => of(jobs));
      api.cancel.and.callFake((id) => {
        jobs = jobs.filter((j) => j.id !== id);
        return of(null);
      });
    };
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 100 && !done(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await settle();
    };
    const nothingDiscarded = () => {
      expect(api.cancel).not.toHaveBeenCalled();
      expect(kitchen.discard).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
    };

    it('sin nada por descartar no aparece', async () => {
      await show([]);
      expect(discardButton()).toBeNull();
    });

    it('si se cancela o se cierra la primera confirmación, no descarta nada', async () => {
      await showFour();
      expect(discardButton()!.textContent).toContain('Descartar todo (4)');
      for (const [i, choice] of ['cancel', 'dismiss'].entries()) {
        confirmChoice.and.resolveTo(choice);
        discardButton()!.click();
        await settle();
        expect(confirmChoice).toHaveBeenCalledTimes(i + 1);
      }
      expect(confirmChoice.calls.mostRecent().args[0].message).toContain('2 comandas y 2 impresiones');
      nothingDiscarded();
    });

    it('si se cancela la segunda, tampoco', async () => {
      await showFour();
      confirmChoice.and.returnValues(Promise.resolve('confirm'), Promise.resolve('cancel'));
      discardButton()!.click();
      await until(() => confirmChoice.calls.count() === 2);
      expect(confirmChoice.calls.mostRecent().args[0]).toEqual(
        jasmine.objectContaining({ confirmText: 'Sí, descartar todo', confirmVariant: 'danger' }),
      );
      nothingDiscarded();
      expect(discardButton()!.disabled).toBeFalse();
    });

    it('con las dos confirmaciones descarta todas una sola vez, aunque se toque dos veces', async () => {
      await showFour();
      discardButton()!.click();
      discardButton()!.click();
      await until(() => toast.success.calls.any());
      expect(confirmChoice).toHaveBeenCalledTimes(2);
      expect(kitchen.discard.calls.allArgs()).toEqual([[9], [10]]);
      expect(api.cancel.calls.allArgs()).toEqual([[1], [2]]);
      expect(toast.success.calls.mostRecent().args[0]).toBe('Se descartaron 4.');
      expect(discardButton()).toBeNull();
      expect(page().textContent).toContain('Todo salió');
    });

    it('mientras descarta queda bloqueado, con la lista', async () => {
      await showFour();
      let finish!: () => void;
      kitchen.discard.and.returnValue(new Promise<void>((resolve) => (finish = resolve)));
      issues.set([comanda(9)]);
      await settle();
      discardButton()!.click();
      await until(() => kitchen.discard.calls.any());
      expect(discardButton()!.disabled).toBeTrue();
      expect(page().querySelector('app-print-jobs-list')!.closest('[inert]')).not.toBeNull();
      finish();
      await until(() => toast.success.calls.any());
      expect(page().querySelector('[inert]')).toBeNull();
    });

    it('si una falla sigue con las demás y dice cuántas quedaron', async () => {
      await showFour();
      kitchen.discard.withArgs(9).and.rejectWith(new Error('sin red'));
      discardButton()!.click();
      await until(() => toast.error.calls.any());
      expect(api.cancel).toHaveBeenCalledTimes(2);
      expect(toast.error.calls.mostRecent().args[0]).toBe(
        'Se descartaron 3. 1 quedó sin descartar. Vuelve a intentar.',
      );
      expect(discardButton()!.textContent).toContain('Descartar todo (1)');
    });

    it('la que salió mientras tanto no cuenta como descartada ni como pendiente', async () => {
      await showFour();
      kitchen.discard.withArgs(9).and.callFake(async () => {
        issues.update((all) => all.filter((i) => i.id !== 9));
        throw new HttpErrorResponse({ status: 409 });
      });
      discardButton()!.click();
      await until(() => toast.success.calls.any());
      expect(toast.error).not.toHaveBeenCalled();
      expect(toast.success.calls.mostRecent().args[0]).toBe(
        'Se descartaron 3. 1 ya no estaba pendiente.',
      );
    });

    it('espera la lista actualizada sin carrera con live.refresh() cuando una impresión devuelve 409', async () => {
      await showFour();
      let serverJobs = [job({ id: 1 }), job({ id: 2, title: 'Recibo' })];
      api.cancel.and.callFake((id) => {
        serverJobs = serverJobs.filter((j) => j.id !== id);
        return id === 1
          ? throwError(() => new HttpErrorResponse({ status: 409 }))
          : of(null);
      });
      api.jobs.calls.reset();
      api.jobs.and.callFake(
        () =>
          new Observable<PrintJob[]>((observer) => {
            // Supera un cuadro de animación para que el effect() de live.changes() corra antes.
            const timer = setTimeout(() => {
              observer.next([...serverJobs]);
              observer.complete();
            }, 40);
            return () => clearTimeout(timer);
          }),
      );
      discardButton()!.click();
      await until(() => toast.success.calls.any() || toast.error.calls.any());
      expect(toast.error).not.toHaveBeenCalled();
      expect(toast.success.calls.mostRecent().args[0]).toBe(
        'Se descartaron 3. 1 ya no estaba pendiente.',
      );
      expect(api.jobs).toHaveBeenCalledTimes(1);
      expect(discardButton()).toBeNull();
      expect(page().textContent).toContain('Todo salió');
    });

    it('si no hay comandas ni cocina activa, no consulta kitchen.refresh()', async () => {
      kitchenStatus.set(null);
      let serverJobs = [job({ id: 1 })];
      await show(serverJobs);
      api.jobs.and.callFake(() => of(serverJobs));
      api.cancel.and.callFake((id) => {
        serverJobs = serverJobs.filter((j) => j.id !== id);
        return of(null);
      });
      discardButton()!.click();
      await until(() => toast.success.calls.any());
      expect(kitchen.refresh).not.toHaveBeenCalled();
      expect(toast.success.calls.mostRecent().args[0]).toBe('Se descartó 1.');
    });

    it('si se cierra el modal durante la pausa entre confirmaciones, no abre la segunda', async () => {
      await showFour();
      let resolveFirst!: (choice: 'confirm' | 'cancel' | 'dismiss') => void;
      confirmChoice.and.callFake(
        () =>
          new Promise<'confirm' | 'cancel' | 'dismiss'>((resolve) => {
            resolveFirst = resolve;
          }),
      );
      discardButton()!.click();
      await settle();
      // Mientras pide confirmación el botón también queda deshabilitado.
      expect(discardButton()!.disabled).toBeTrue();
      resolveFirst('confirm');
      await new Promise((resolve) => setTimeout(resolve, 20));
      issuesOpen.set(false);
      await new Promise((resolve) => setTimeout(resolve, 460));
      await settle();
      expect(confirmChoice).toHaveBeenCalledTimes(1);
      nothingDiscarded();
      issuesOpen.set(true);
      await settle();
      expect(discardButton()!.disabled).toBeFalse();
    });

    it('una impresión en cola cuyo equipo volvió en línea no cuenta como pendiente', async () => {
      const pendingJob = job({ id: 1, status: 'pending', title: 'Espera' });
      await show([pendingJob], {
        printers: [printer(7, 'Cocina', false), printer(8, 'Barra')],
      });
      api.cancel.and.returnValue(throwError(() => new HttpErrorResponse({ status: 409 })));
      // El equipo vuelve en línea al refrescar: fetched() aún la trae pending, pero jobs() ya la oculta.
      liveRefresh.and.callFake(async () => {
        summary.set({
          direct_formats: [],
          this_agent: null,
          needs_attention: 0,
          waiting_offline: 0,
          printers: [printer(7, 'Cocina', true), printer(8, 'Barra')],
        });
        changes.update((n) => n + 1);
      });
      api.jobs.and.callFake(() => of([pendingJob]));
      discardButton()!.click();
      await until(() => toast.success.calls.any() || toast.error.calls.any());
      expect(toast.error).not.toHaveBeenCalled();
      expect(toast.success.calls.mostRecent().args[0]).toBe('1 ya no estaba pendiente.');
      expect(discardButton()).toBeNull();
      expect(page().textContent).toContain('Todo salió');
    });
  });
});
