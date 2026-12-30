import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { defer, of, throwError } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { DocumentPrintService } from '../../../../../../shared/services/print/document-print.service';
import { PrintUnansweredError } from '../../../../../../shared/services/vendix-print/direct-print.service';
import {
  KITCHEN_CORRECTION_UNANSWERED,
  KITCHEN_PRINT_UNANSWERED,
  KitchenTicketPrintService,
  kitchenManualPrintMarkFailed,
} from './kitchen-ticket-print.service';
import { KitchenPrintLiveService } from '../../../../../../shared/services/kitchen-print/kitchen-print-live.service';
import { KitchenTicketsService } from './kitchen-tickets.service';

/** QUI-1301 — impresión de comandas por modo de cocina. */
describe('KitchenTicketPrintService', () => {
  const settings = signal<Record<string, unknown> | null>(null);
  let printViaGateway: jasmine.Spy;
  let claimFirePrint: jasmine.Spy;
  let markManualPrint: jasmine.Spy;
  let follow: jasmine.Spy;
  let toast: { error: jasmine.Spy; warning: jasmine.Spy };

  const ok = { documents: 1, pages: 1, copies: 1, format: 'kitchen_ticket' };
  /** Deja correr la cola de impresión (promesas encadenadas). */
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  const restaurant = (r: Record<string, unknown>) => settings.set({ restaurant: r });

  function service(): KitchenTicketPrintService {
    return TestBed.inject(KitchenTicketPrintService);
  }

  beforeEach(() => {
    settings.set(null);
    printViaGateway = jasmine.createSpy('printViaGateway').and.resolveTo(ok);
    claimFirePrint = jasmine.createSpy('claimFirePrint');
    markManualPrint = jasmine.createSpy('markManualPrint').and.returnValue(of([]));
    toast = { error: jasmine.createSpy('error'), warning: jasmine.createSpy('warning') };
    follow = jasmine.createSpy('follow').and.resolveTo();
    TestBed.configureTestingModule({
      providers: [
        { provide: KitchenPrintLiveService, useValue: { follow } },
        provideZonelessChangeDetection(),
        { provide: StoreSettingsFacade, useValue: { settings } },
        { provide: DocumentPrintService, useValue: { printViaGateway } },
        { provide: KitchenTicketsService, useValue: { claimFirePrint, markManualPrint } },
        { provide: ToastService, useValue: toast },
      ],
    });
  });

  describe('modos', () => {
    it('ausente o basura es virtual: sin botón de imprimir', () => {
      restaurant({ kitchen_mode: 'PHYSICAL' });
      const s = service();
      expect(s.kitchenMode()).toBe('virtual');
      expect(s.canPrintTickets()).toBeFalse();
    });

    it('híbrido: tablero (no es físico) y con «Imprimir comanda»', () => {
      restaurant({ kitchen_mode: 'hybrid' });
      const s = service();
      expect(s.isPhysicalKitchen()).toBeFalse();
      expect(s.isHybridKitchen()).toBeTrue();
      expect(s.canPrintTickets()).toBeTrue();
      expect(s.hybridPrintTrigger()).toBe('manual');
    });
  });

  describe('QUI-1484 — «Enviar a cocina al pedir»', () => {
    const on = { kitchen_mode: 'physical', kitchen_auto_fire: { enabled: true } };

    it('si el servidor se quedó la comanda, este equipo no abre impresión', async () => {
      restaurant(on);
      claimFirePrint.and.returnValue(of([]));
      service().printAfterFire([10, 11]);
      await flush();
      expect(claimFirePrint).toHaveBeenCalledOnceWith([10, 11]);
      expect(printViaGateway).not.toHaveBeenCalled();
    });

    it('lo que el servidor no tomó sale aquí en una sola hoja', async () => {
      restaurant(on);
      claimFirePrint.and.returnValue(of([10, 11]));
      service().printAfterFire([10, 11]);
      await flush();
      expect(printViaGateway).toHaveBeenCalledTimes(1);
    });

    it('le sigue la pista a la comanda solo con la opción encendida', () => {
      restaurant({ kitchen_mode: 'physical' });
      service().followOrder(5);
      expect(follow).not.toHaveBeenCalled();
      restaurant(on);
      service().followOrder(5);
      expect(follow).toHaveBeenCalledOnceWith(5, []);
      // Tras un envío, solo la comanda de ese envío.
      claimFirePrint.and.returnValue(of([]));
      service().printAfterFire([10, 11, 10], undefined, 5);
      expect(follow).toHaveBeenCalledWith(5, [10, 11]);
    });
  });

  it('QUI-1518 — la comanda lista lo que no se prepara en física e híbrida; solo física imprime «lo nuevo»', () => {
    const s = service();
    const at = (kitchen_mode: string, paper_delivery_mode: string) => {
      restaurant({ kitchen_mode, paper_delivery_mode });
      return [s.listsUnprepared(), s.printsOnlyNew()];
    };
    expect(at('physical', 'all')).toEqual([true, true]);
    expect(at('hybrid', 'all')).toEqual([true, false]);
    expect(at('hybrid', 'selected')).toEqual([true, false]);
    expect(at('hybrid', 'off')).toEqual([false, false]);
    expect(at('virtual', 'all')).toEqual([false, false]);
  });

  describe('QUI-1507 — productos que no se preparan en la comanda física', () => {
    it('cada envío imprime solo lo nuevo', async () => {
      restaurant({ kitchen_mode: 'physical', paper_delivery_mode: 'selected' });
      claimFirePrint.and.returnValue(of([10]));
      service().printAfterFire([10]);
      await flush();
      expect(printViaGateway).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({ documentId: '10:round', trigger: 'automatic' }),
      );
    });

    it('«Imprimir comanda» sigue sacando la hoja completa', async () => {
      restaurant({ kitchen_mode: 'physical', paper_delivery_mode: 'all' });
      await service().printTickets([10, 11]);
      expect(printViaGateway).toHaveBeenCalledOnceWith(jasmine.objectContaining({ documentId: 10 }));
    });

    it('imprime la corrección de una bebida que solo va en papel', async () => {
      restaurant({ kitchen_mode: 'physical', paper_delivery_mode: 'selected' });
      service().printCorrection(['10:correction:-50:1:2']);
      await flush();
      expect(printViaGateway).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({ documentId: '10:correction:-50:1:2' }),
      );
    });
  });

  describe('físico sin cambios', () => {
    it('imprime una hoja por orden tras enviar', async () => {
      restaurant({ kitchen_mode: 'physical' });
      claimFirePrint.and.returnValue(of([10, 11]));
      service().printAfterFire([10, 11]);
      // Doble toque: la misma orden no sale dos veces.
      service().printAfterFire([10, 11]);
      await flush();
      expect(claimFirePrint).toHaveBeenCalledOnceWith([10, 11]);
      expect(printViaGateway).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({ formatType: 'kitchen_ticket', documentId: 10, trigger: 'automatic' }),
      );
    });

    it('QUI-1484: con ajustes viejos no imprime la comanda que ya se quedó el servidor', async () => {
      restaurant({ kitchen_mode: 'physical' });
      claimFirePrint.and.returnValue(of([]));
      service().printAfterFire([10, 11]);
      await flush();
      expect(printViaGateway).not.toHaveBeenCalled();
    });

    it('si la pregunta falla, la comanda sale igual y sin aviso', async () => {
      restaurant({ kitchen_mode: 'physical' });
      claimFirePrint.and.returnValue(throwError(() => new Error('403')));
      spyOn(console, 'error');
      service().printAfterFire([10, 11]);
      await flush();
      expect(printViaGateway).toHaveBeenCalledTimes(1);
      expect(toast.warning).not.toHaveBeenCalled();
    });
  });

  describe('híbrido al enviar a cocina', () => {
    beforeEach(() =>
      restaurant({ kitchen_mode: 'hybrid', hybrid_printing: { print_trigger: 'on_fire' } }),
    );

    it('imprime solo las comandas que el backend asigna (estaciones que imprimen)', async () => {
      claimFirePrint.and.returnValue(of([10]));
      service().printAfterFire([10, 11, 10]);
      await flush();
      expect(claimFirePrint).toHaveBeenCalledOnceWith([10, 11]);
      expect(printViaGateway).toHaveBeenCalledTimes(1);
      expect(printViaGateway.calls.argsFor(0)[0]).toEqual(
        jasmine.objectContaining({ documentId: 10, trigger: 'automatic' }),
      );
    });

    it('si el reclamo falla no imprime y solo avisa (el envío ya ocurrió)', async () => {
      claimFirePrint.and.returnValue(throwError(() => new Error('500')));
      spyOn(console, 'error');
      service().printAfterFire([10]);
      await flush();
      expect(printViaGateway).not.toHaveBeenCalled();
      expect(toast.warning).toHaveBeenCalledTimes(1);
    });

    it('si la impresora falla, un solo aviso aunque fallen varias comandas', async () => {
      claimFirePrint.and.returnValue(of([10, 11]));
      printViaGateway.and.resolveTo(null);
      service().printAfterFire([10, 11]);
      await flush();
      expect(printViaGateway).toHaveBeenCalledTimes(2);
      expect(toast.warning).toHaveBeenCalledTimes(1);
      expect(toast.error).not.toHaveBeenCalled();
    });
  });

  describe('híbrido sin «Al enviar a cocina»', () => {
    for (const print_trigger of ['manual', 'on_preparation']) {
      it(`${print_trigger}: enviar a cocina no imprime ni pregunta`, async () => {
        restaurant({ kitchen_mode: 'hybrid', hybrid_printing: { print_trigger } });
        service().printAfterFire([10]);
        await flush();
        expect(claimFirePrint).not.toHaveBeenCalled();
        expect(printViaGateway).not.toHaveBeenCalled();
      });
    }
  });

  describe('QUI-1333 — comanda de corrección tras cancelar unidades', () => {
    it('físico: imprime la hoja de corrección de la orden aunque se acabe de imprimir al enviar', async () => {
      restaurant({ kitchen_mode: 'physical' });
      claimFirePrint.and.returnValue(of([10]));
      service().printAfterFire([10]);
      await flush();
      service().printCorrection(['10:correction:101:1']);
      await flush();
      expect(printViaGateway).toHaveBeenCalledTimes(2);
      expect(printViaGateway.calls.argsFor(1)[0]).toEqual(
        jasmine.objectContaining({ formatType: 'kitchen_ticket', documentId: '10:correction:101:1', title: 'Comanda #10', trigger: 'explicit' }),
      );
    });

    it('híbrido: imprime las comandas que devuelve el backend, sin reclamar', async () => {
      restaurant({ kitchen_mode: 'hybrid', hybrid_printing: { print_trigger: 'on_fire' } });
      service().printCorrection(['20:correction:201:2']);
      await flush();
      expect(claimFirePrint).not.toHaveBeenCalled();
      expect(printViaGateway).toHaveBeenCalledOnceWith(jasmine.objectContaining({ documentId: '20:correction:201:2' }));
    });

    it('virtual o sin comandas: no imprime nada', async () => {
      restaurant({ kitchen_mode: 'virtual' });
      service().printCorrection(['30:correction:301:1']);
      restaurant({ kitchen_mode: 'physical' });
      service().printCorrection(undefined);
      service().printCorrection([]);
      await flush();
      expect(printViaGateway).not.toHaveBeenCalled();
    });

    it('ignora ids que no son de corrección (sin plato ni unidades) y no repite el mismo', async () => {
      restaurant({ kitchen_mode: 'physical' });
      service().printCorrection(['50:correction', '51', null, '52:correction:5:1', '52:correction:5:1']);
      await flush();
      expect(printViaGateway).toHaveBeenCalledOnceWith(jasmine.objectContaining({ documentId: '52:correction:5:1' }));
    });

    it('si la impresora falla, avisa sin relanzar', async () => {
      restaurant({ kitchen_mode: 'physical' });
      printViaGateway.and.resolveTo(null);
      service().printCorrection(['40:correction:401:1']);
      await flush();
      expect(toast.warning).toHaveBeenCalledOnceWith(jasmine.stringContaining('No se pudo imprimir la corrección para cocina'));
    });

    it('MINOR-3: sale como impresión explícita (no depende de la autoimpresión del formato) y acepta el id con «antes»', async () => {
      restaurant({ kitchen_mode: 'hybrid' });
      service().printCorrection(['60:correction:601:2:5']);
      await flush();
      expect(printViaGateway).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({ documentId: '60:correction:601:2:5', trigger: 'explicit', quiet: true }),
      );
      expect(toast.warning).not.toHaveBeenCalled();
    });

    it('MINOR-3: si aun así no sale ninguna hoja (documents 0), avisa al cajero', async () => {
      restaurant({ kitchen_mode: 'physical' });
      printViaGateway.and.resolveTo({ ...ok, documents: 0 });
      service().printCorrection(['70:correction:701:1:3']);
      await flush();
      expect(toast.warning).toHaveBeenCalledOnceWith(jasmine.stringContaining('No se pudo imprimir la corrección para cocina'));
    });
  });

  it('QUI-1512 — imprime la corrección de una nota y, si falla, pide avisar el cambio', async () => {
    restaurant({ kitchen_mode: 'physical' });
    service().printCorrection(['10:correction:details:7']);
    await flush();
    expect(printViaGateway).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ documentId: '10:correction:details:7', trigger: 'explicit' }),
    );
    printViaGateway.and.resolveTo(null);
    service().printCorrection(['10:correction:details:8']);
    await flush();
    expect(toast.warning).toHaveBeenCalledOnceWith(jasmine.stringContaining('Avísale a cocina el cambio'));
  });

  it('virtual: enviar a cocina es un no-op', async () => {
    restaurant({ kitchen_mode: 'virtual', hybrid_printing: { print_trigger: 'on_fire' } });
    service().printAfterFire([10]);
    await flush();
    expect(claimFirePrint).not.toHaveBeenCalled();
    expect(printViaGateway).not.toHaveBeenCalled();
  });

  it('al pasar a preparación: imprime y, si la impresora falla, avisa sin relanzar', async () => {
    restaurant({ kitchen_mode: 'hybrid', hybrid_printing: { print_trigger: 'on_preparation' } });
    printViaGateway.and.rejectWith(new Error('printer offline'));
    spyOn(console, 'error');
    service().printOnPreparation(40);
    await flush();
    expect(printViaGateway).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ documentId: 40, trigger: 'automatic' }),
    );
    expect(toast.warning).toHaveBeenCalledOnceWith(jasmine.stringContaining('#40'));
  });

  it('si nadie contestó, pide mirar la impresora en vez de decir que no salió', async () => {
    restaurant({ kitchen_mode: 'physical' });
    printViaGateway.and.rejectWith(new PrintUnansweredError());
    spyOn(console, 'error');
    await service().printTickets([10]);
    expect(toast.error).toHaveBeenCalledOnceWith(KITCHEN_PRINT_UNANSWERED);
    service().printOnPreparation(40);
    service().printCorrection(['10:correction:101:1']);
    await flush();
    expect(toast.warning.calls.allArgs()).toEqual([
      [KITCHEN_PRINT_UNANSWERED],
      [KITCHEN_CORRECTION_UNANSWERED],
    ]);
  });

  it('cerrar la pregunta de dónde imprimir no es una falla', async () => {
    restaurant({ kitchen_mode: 'physical' });
    printViaGateway.and.resolveTo({ ...ok, documents: 0, announced: true });
    await service().printTickets([10]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('manual en híbrido: una comanda por estación, sin reclamo', async () => {
    restaurant({ kitchen_mode: 'hybrid' });
    service().printTickets([10, 11]);
    await flush();
    expect(claimFirePrint).not.toHaveBeenCalled();
    expect(printViaGateway.calls.allArgs().map(([a]) => [a.documentId, a.trigger])).toEqual([
      [10, 'explicit'],
      [11, 'explicit'],
    ]);
    // QUI-1358: con tope, una petición colgada no retiene la cola ni el botón.
    expect(printViaGateway.calls.argsFor(0)[0].timeoutMs).toBe(
      KitchenTicketPrintService.PRINT_REQUEST_TIMEOUT_MS,
    );
  });

  describe('MINOR-4 — marca de impresión manual', () => {
    it('híbrida: cada comanda impresa a mano queda marcada en el backend', async () => {
      restaurant({ kitchen_mode: 'hybrid' });
      service().printTickets([10, 11]);
      await flush();
      expect(markManualPrint.calls.allArgs()).toEqual([[[10]], [[11]]]);
    });

    it('híbrida: si la hoja no sale, no se marca', async () => {
      restaurant({ kitchen_mode: 'hybrid' });
      printViaGateway.and.resolveTo(null);
      service().printTickets([10]);
      await flush();
      expect(markManualPrint).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledTimes(1);
    });

    it('física: no marca (la corrección sale siempre)', async () => {
      restaurant({ kitchen_mode: 'physical' });
      service().printTickets([10]);
      await flush();
      expect(markManualPrint).not.toHaveBeenCalled();
    });

    describe('r4 MINOR-3 — la marca falla', () => {
      const delay = KitchenTicketPrintService.MANUAL_MARK_RETRY_DELAY_MS;
      beforeEach(() => jasmine.clock().install());
      afterEach(() => jasmine.clock().uninstall());

      it('reintenta y, si al segundo intento queda, no avisa', async () => {
        restaurant({ kitchen_mode: 'hybrid' });
        let calls = 0;
        markManualPrint.and.returnValue(
          defer(() => (++calls === 1 ? throwError(() => new Error('red')) : of([10]))),
        );
        service().printTickets([10]);
        await flush();
        jasmine.clock().tick(delay);
        expect(calls).toBe(2);
        expect(toast.warning).not.toHaveBeenCalled();
      });

      it('agotados los reintentos, avisa con un toast visible (sin bloquear ni marcar error de impresión)', async () => {
        restaurant({ kitchen_mode: 'hybrid' });
        let calls = 0;
        markManualPrint.and.returnValue(
          defer(() => {
            calls++;
            return throwError(() => new Error('500'));
          }),
        );
        spyOn(console, 'error');
        service().printTickets([10]);
        await flush();
        expect(toast.warning).not.toHaveBeenCalled();
        jasmine.clock().tick(delay);
        jasmine.clock().tick(delay);
        expect(calls).toBe(1 + KitchenTicketPrintService.MANUAL_MARK_RETRIES);
        expect(toast.warning).toHaveBeenCalledOnceWith(kitchenManualPrintMarkFailed(10));
        expect(toast.warning.calls.mostRecent().args[0]).toContain('#10');
        expect(toast.error).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalled();
      });
    });
  });

  it('QUI-1358 — printTickets avisa cuándo terminan todas las hojas, también si la impresora falla', async () => {
    restaurant({ kitchen_mode: 'hybrid' });
    let release!: (v: unknown) => void;
    printViaGateway.and.returnValues(Promise.resolve(ok), new Promise((r) => (release = r)));
    let done = false;
    const printing = service().printTickets([10, 11]).then(() => (done = true));
    await flush();
    expect(done).toBeFalse();
    release(null);
    await printing;
    expect(done).toBeTrue();
    expect(toast.error).toHaveBeenCalledOnceWith('No se pudo imprimir la comanda');
  });
});
