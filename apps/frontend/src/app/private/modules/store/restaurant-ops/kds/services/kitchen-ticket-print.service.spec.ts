import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { DocumentPrintService } from '../../../../../../shared/services/print/document-print.service';
import { KitchenTicketPrintService } from './kitchen-ticket-print.service';
import { KitchenTicketsService } from './kitchen-tickets.service';

/** QUI-1301 — impresión de comandas por modo de cocina. */
describe('KitchenTicketPrintService', () => {
  const settings = signal<Record<string, unknown> | null>(null);
  let printViaGateway: jasmine.Spy;
  let claimFirePrint: jasmine.Spy;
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
    toast = { error: jasmine.createSpy('error'), warning: jasmine.createSpy('warning') };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreSettingsFacade, useValue: { settings } },
        { provide: DocumentPrintService, useValue: { printViaGateway } },
        { provide: KitchenTicketsService, useValue: { claimFirePrint } },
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

  describe('físico sin cambios', () => {
    it('imprime una hoja por orden tras enviar, sin preguntar al backend', async () => {
      restaurant({ kitchen_mode: 'physical' });
      service().printAfterFire([10, 11]);
      await flush();
      expect(claimFirePrint).not.toHaveBeenCalled();
      expect(printViaGateway).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({ formatType: 'kitchen_ticket', documentId: 10, trigger: 'automatic' }),
      );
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
      service().printAfterFire([10]);
      service().printCorrection(['10:correction:101:1']);
      await flush();
      expect(printViaGateway).toHaveBeenCalledTimes(2);
      expect(printViaGateway.calls.argsFor(1)[0]).toEqual(
        jasmine.objectContaining({ formatType: 'kitchen_ticket', documentId: '10:correction:101:1', title: 'Comanda #10', trigger: 'automatic' }),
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
      expect(toast.warning).toHaveBeenCalledOnceWith(jasmine.stringContaining('comanda de corrección'));
    });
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

  it('manual en híbrido: una comanda por estación, sin reclamo', async () => {
    restaurant({ kitchen_mode: 'hybrid' });
    service().printTickets([10, 11]);
    await flush();
    expect(claimFirePrint).not.toHaveBeenCalled();
    expect(printViaGateway.calls.allArgs().map(([a]) => [a.documentId, a.trigger])).toEqual([
      [10, 'explicit'],
      [11, 'explicit'],
    ]);
  });
});
