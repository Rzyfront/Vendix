import { TestBed } from '@angular/core/testing';
import { NEVER, of, throwError } from 'rxjs';

import { StreamTicketService } from '../../../core/services/stream-ticket.service';
import { ToastOptions, ToastService } from '../../components/toast/toast.service';
import { VendixPrintApiService } from './vendix-print-api.service';
import { VendixPrintLiveService } from './vendix-print-live.service';
import { PrintJob, PrintSummary } from './vendix-print.models';

const PRINTER = { id: 7, name: 'Cocina', paper_width_mm: 80, agent_name: 'PC caja', is_available: true, is_online: true };
const summary = (over: Partial<PrintSummary> = {}): PrintSummary => ({
  direct_formats: [],
  this_agent: null,
  needs_attention: 0,
  waiting_offline: 0,
  printers: [],
  ...over,
});

class FakeEventSource {
  static all: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }
  close(): void {
    this.closed = true;
  }
}

describe('VendixPrintLiveService', () => {
  const realEventSource = window.EventSource;
  let api: { baseUrl: string; summary: jasmine.Spy };
  let ticket: { streamUrl: jasmine.Spy; isAuthError: jasmine.Spy };
  let toast: jasmine.SpyObj<ToastService>;
  let live: VendixPrintLiveService;

  const settle = async () => {
    for (let i = 0; i < 15; i++) await Promise.resolve();
  };
  const last = () => FakeEventSource.all[FakeEventSource.all.length - 1];

  beforeEach(() => {
    jasmine.clock().install();
    FakeEventSource.all = [];
    window.EventSource = FakeEventSource as unknown as typeof EventSource;
    api = { baseUrl: '/print', summary: jasmine.createSpy().and.returnValue(of(summary())) };
    ticket = {
      streamUrl: jasmine
        .createSpy()
        .and.callFake((url: string) =>
          Promise.resolve(`${url}?stream_ticket=${ticket.streamUrl.calls.count()}`),
        ),
      isAuthError: jasmine.createSpy().and.returnValue(false),
    };
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['show', 'success', 'warning']);
    TestBed.configureTestingModule({
      providers: [
        { provide: VendixPrintApiService, useValue: api },
        { provide: StreamTicketService, useValue: ticket },
        { provide: ToastService, useValue: toast },
      ],
    });
    live = TestBed.inject(VendixPrintLiveService);
  });

  afterEach(() => {
    live.stop();
    window.EventSource = realEventSource;
    jasmine.clock().uninstall();
  });

  it('una tienda sin equipos hace una sola consulta y no abre conexión', async () => {
    live.start();
    await settle();
    jasmine.clock().tick(10 * 60_000);
    await settle();

    expect(api.summary).toHaveBeenCalledTimes(1);
    expect(FakeEventSource.all.length).toBe(0);
  });

  it('con impresoras se conecta con un pase nuevo cada vez', async () => {
    api.summary.and.returnValue(of(summary({ printers: [PRINTER] })));
    live.start();
    await settle();
    expect(last().url).toBe('/print/stream?stream_ticket=1');

    last().onerror?.();
    jasmine.clock().tick(1000);
    await settle();
    expect(FakeEventSource.all[0].closed).toBeTrue();
    expect(last().url).toBe('/print/stream?stream_ticket=2');
  });

  it('la pantalla abierta mantiene la conexión sin equipos y la suelta al salir', async () => {
    live.start();
    await settle();
    const release = live.watch();
    await settle();
    expect(FakeEventSource.all.length).toBe(1);
    release();
    expect(last().closed).toBeTrue();
  });

  it('avisa una falla nueva una sola vez y «Resolver» abre la lista', async () => {
    api.summary.and.returnValue(of(summary({ printers: [PRINTER], needs_attention: 1 })));
    live.start();
    await settle();
    // Lo que ya estaba pendiente al entrar lo dice la línea, no un aviso.
    expect(toast.show).not.toHaveBeenCalled();

    api.summary.and.returnValue(of(summary({ printers: [PRINTER], needs_attention: 2 })));
    for (let i = 0; i < 3; i++) {
      last().onmessage?.({ data: '{"type":"print_job.updated","data":{"id":1}}' });
    }
    jasmine.clock().tick(300);
    await settle();
    expect(api.summary).toHaveBeenCalledTimes(2);
    expect(toast.show).toHaveBeenCalledTimes(1);

    toast.show.calls.mostRecent().args[0].action?.onClick();
    expect(live.issuesOpen()).toBeTrue();
  });

  it('reconoce el equipo que acaba de usar un código', async () => {
    live.start();
    live.watch();
    await settle();
    last().onmessage?.({ data: '{"type":"print_agent.updated","data":{"id":3}}' });
    expect(live.linkedAgent()).toBeNull();
    last().onmessage?.({ data: '{"type":"print_agent.updated","data":{"id":3,"linked":true}}' });
    expect(live.linkedAgent()).toEqual({ id: 3 });
  });

  it('al enviar a un equipo desconectado lo dice en vez de darlo por enviado', async () => {
    const job = { id: 1, printer: { id: 7, name: 'Cocina', agent_id: 1 } } as PrintJob;
    api.summary.and.returnValue(of(summary({ printers: [PRINTER] })));
    live.start();
    await settle();
    await live.announceSent(job);
    expect(toast.success).toHaveBeenCalledOnceWith('Enviado a «PC caja».');

    api.summary.and.returnValue(
      of(summary({ printers: [{ ...PRINTER, is_online: false }], waiting_offline: 1 })),
    );
    await live.announceSent(job);
    expect(toast.success).toHaveBeenCalledTimes(1);
    // Un solo aviso, y nunca «no salió»: la hoja solo espera.
    expect(toast.warning).toHaveBeenCalledTimes(1);
    const options = toast.warning.calls.mostRecent().args[1] as ToastOptions;
    expect(options.title).toBe('Equipo desconectado');
    options.action?.onClick();
    expect(live.issuesOpen()).toBeTrue();
    expect(toast.show).not.toHaveBeenCalled();
    expect(live.issueCount()).toBe(1);
    expect(toast.warning.calls.mostRecent().args[0]).toContain('PC caja');
  });

  it('dice «Impreso» una vez, cuando salió la última hoja, aunque el aviso llegue antes', async () => {
    const jobs = [1, 2].map((id) => ({ id, printer: { id: 7 } }) as PrintJob);
    api.summary.and.returnValue(of(summary({ printers: [PRINTER] })));
    live.start();
    await settle();
    const printed = (id: number) =>
      last().onmessage?.({
        data: JSON.stringify({ type: 'print_job.updated', data: { id, status: 'printed', printer: { id: 7 } } }),
      });
    printed(1);
    await live.announceSent(jobs);
    expect(toast.success).toHaveBeenCalledTimes(1);
    printed(2);
    printed(2);
    expect(toast.success.calls.allArgs().map(([message]) => message)).toEqual([
      'Enviado a «PC caja».',
      'Impreso en «PC caja».',
    ]);
    // Lo que imprimió otra persona no se avisa aquí.
    printed(9);
    expect(toast.success).toHaveBeenCalledTimes(2);
  });

  it('sin avisos de más: calla si salió, y nombra una vez cada equipo desconectado', async () => {
    const jobs = [7, 8, 9].map((id) => ({ id, printer: { id } }) as PrintJob);
    api.summary.and.returnValue(of(summary({ printers: [PRINTER, { ...PRINTER, id: 8 }] })));
    live.start();
    await settle();
    expect(await live.announceSent(jobs, null)).toBeFalse();
    expect(toast.success).not.toHaveBeenCalled();

    api.summary.and.returnValue(
      of(
        summary({
          printers: [
            { ...PRINTER, is_online: false },
            { ...PRINTER, id: 8, is_online: false },
            { ...PRINTER, id: 9, agent_name: 'PC barra', is_online: false },
          ],
        }),
      ),
    );
    expect(await live.announceSent(jobs, null)).toBeTrue();
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.warning.calls.mostRecent().args[0]).toContain('«PC caja» y «PC barra» están');
  });

  it('una caja sin impresora se explica una vez, no en cada pre-cuenta', () => {
    live.announceMissingRegister();
    live.announceMissingRegister();
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.warning.calls.mostRecent().args[0]).toContain('qué equipo la imprime');
  });

  describe('qué sale directo', () => {
    const direct = summary({ printers: [PRINTER], direct_formats: ['kitchen_ticket'] });

    it('sin permiso o fuera del panel: no, y sin consultar', async () => {
      expect(await live.printsDirect('kitchen_ticket')).toBeFalse();
      expect(api.summary).not.toHaveBeenCalled();
    });

    it('solo los documentos con impresora', async () => {
      api.summary.and.returnValue(of(direct));
      live.start();
      expect(await live.printsDirect('kitchen_ticket')).toBeTrue();
      expect(await live.printsDirect('pos_sale_ticket')).toBeFalse();
    });

    it('recién abierta la pantalla espera un momento, nunca indefinidamente', async () => {
      api.summary.and.returnValue(NEVER);
      live.start();
      let answer: boolean | undefined;
      void live.printsDirect('kitchen_ticket').then((yes) => (answer = yes));
      await settle();
      expect(answer).toBeUndefined();
      jasmine.clock().tick(3_000);
      await settle();
      expect(answer).toBeFalse();
    });

    it('si la primera consulta falló, la repite antes de mandar al navegador', async () => {
      api.summary.and.returnValue(throwError(() => new Error('sin internet')));
      live.start();
      await settle();
      api.summary.and.returnValue(of(direct));
      expect(await live.printsDirect('kitchen_ticket')).toBeTrue();
    });

    it('una pantalla abierta desde antes de vincular se entera sin recargar', async () => {
      jasmine.clock().mockDate(new Date('2026-12-24T15:00:00Z'));
      live.start();
      await settle();
      expect(await live.printsDirect('kitchen_ticket')).toBeFalse();
      expect(api.summary).toHaveBeenCalledTimes(1);

      jasmine.clock().tick(6 * 60_000);
      api.summary.and.returnValue(of(direct));
      expect(await live.printsDirect('kitchen_ticket')).toBeFalse();
      await settle();
      expect(await live.printsDirect('kitchen_ticket')).toBeTrue();
      expect(api.summary).toHaveBeenCalledTimes(2);
    });
  });

  it('si el servidor no responde, el panel sigue igual', async () => {
    api.summary.and.returnValue(throwError(() => new Error('500')));
    live.start();
    await settle();
    expect(live.summary()).toBeNull();
    expect(live.issueCount()).toBe(0);
    expect(toast.show).not.toHaveBeenCalled();
  });
});
