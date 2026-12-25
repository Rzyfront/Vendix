import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { Type } from '@angular/core';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { EMPTY, of } from 'rxjs';

import { StockAdjustmentsComponent } from './stock-adjustments.component';
import { AdjustmentCreateModalComponent } from './components/adjustment-create-modal.component';
import { AdjustmentDetailModalComponent } from './components/adjustment-detail-modal.component';
import { InventoryScannerModalComponent } from './components/inventory-scanner-modal.component';
import { InventoryService } from '../services';
import { InventoryScannerService } from '../services/inventory-scanner.service';
import { BatchCreateAdjustmentsRequest, InventoryAdjustment } from '../interfaces';
import { ProductCreatePageComponent } from '../../products/pages/product-create-page/product-create-page.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';

/**
 * I8 — crear un ajuste SIEMPRE cambia las existencias; lo único que puede
 * quedar pendiente es la aprobación. Ningún texto promete un borrador que no
 * mueve nada, y las peticiones siguen siendo las mismas.
 */
describe('Ajustes de stock — los textos dicen cuándo cambian las existencias (I8)', () => {
  const FALSE_PROMISE = /borrador|crear y aplicar|no podrán ser revertidos/i;
  const PENDING_TOAST = 'Existencias actualizadas. Solo falta la aprobación.';
  const APPROVED_TOAST = 'Existencias actualizadas y ajuste aprobado.';

  const dto: BatchCreateAdjustmentsRequest = {
    location_id: 2,
    items: [{ product_id: 1, type: 'count_variance', quantity_after: 100, reason_code: 'INV_COUNT' }],
  };
  const pending = {
    id: 5,
    product_id: 1,
    location_id: 2,
    adjustment_type: 'count_variance',
    quantity_before: 68,
    quantity_after: 100,
    quantity_change: 32,
    products: { name: 'Arroz', sku: 'A-1' },
    created_at: '2026-12-25T10:00:00Z',
  } as unknown as InventoryAdjustment;

  let inventory: jasmine.SpyObj<InventoryService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;

  beforeEach(() => {
    inventory = jasmine.createSpyObj<InventoryService>('InventoryService', [
      'batchCreateAdjustments',
      'batchCreateAndComplete',
      'approveAdjustment',
      'getAdjustments',
      'invalidateCache',
      'searchAdjustableProducts',
    ]);
    const done = of({ success: true, message: 'ok', data: [] }) as never;
    inventory.batchCreateAdjustments.and.returnValue(done);
    inventory.batchCreateAndComplete.and.returnValue(done);
    inventory.approveAdjustment.and.returnValue(done);
    inventory.getAdjustments.and.returnValue(EMPTY);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'info', 'warning']);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    dialog.confirm.and.resolveTo(true);

    TestBed.configureTestingModule({
      providers: [
        { provide: InventoryService, useValue: inventory },
        { provide: InventoryScannerService, useValue: { resumeScan: () => null } },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: HttpClient, useValue: { get: () => EMPTY } },
        { provide: ActivatedRoute, useValue: { queryParamMap: of(convertToParamMap({})) } },
      ],
    });
  });

  function render<T>(type: Type<T>, inputs: Record<string, unknown> = {}, prepare?: (c: T) => void) {
    const fixture = TestBed.createComponent(type);
    Object.entries({ isOpen: true, ...inputs }).forEach(([key, value]) =>
      fixture.componentRef.setInput(key, value),
    );
    fixture.detectChanges();
    if (prepare) {
      prepare(fixture.componentInstance);
      fixture.changeDetectorRef.markForCheck();
      fixture.detectChanges();
    }
    const host = fixture.nativeElement as HTMLElement;
    return {
      component: fixture.componentInstance,
      text: () => (host.textContent ?? '').replace(/\s+/g, ' '),
      button: (label: string) => {
        fixture.detectChanges();
        return Array.from(host.querySelectorAll('button')).find(
          (b) => b.textContent?.replace(/\s+/g, ' ').trim() === label,
        );
      },
    };
  }

  function reviewCount(modal: InventoryScannerModalComponent): void {
    modal.currentStep.set(2);
    modal.selectedLocationId.set(2);
    modal.editableItems.set([
      {
        description: 'Arroz',
        counted_quantity: 100,
        match_status: 'matched',
        selected_product_id: 1,
        selected_product_name: 'Arroz',
        stock_on_hand: 68,
        candidates: [],
      } as unknown as ReturnType<typeof modal.editableItems>[number],
    ]);
    modal.aiAck.set(true);
  }

  function openConfirmStep() {
    return render(AdjustmentCreateModalComponent, { locations: [{ value: 2, label: 'Bodega' }] }, (c) => {
      c.selectedLocation.set(2);
      c.adjustmentItems = [
        {
          product_id: 1,
          product_name: 'Arroz',
          stock_on_hand: 68,
          type: 'count_variance',
          quantity_after: 100,
          reason_code: 'INV_COUNT',
          description: '',
        },
      ];
      c.currentStep.set(3);
    });
  }

  it('Nuevo Ajuste: casilla y botones avisan que las existencias cambian, y envían lo mismo', () => {
    const view = openConfirmStep();
    const saved: BatchCreateAdjustmentsRequest[] = [];
    const completed: BatchCreateAdjustmentsRequest[] = [];
    view.component.save.subscribe((v) => saved.push(v));
    view.component.saveAndComplete.subscribe((v) => completed.push(v));

    expect(view.text()).toContain('Las existencias cambian de inmediato, marques o no esta casilla.');
    expect(view.text()).not.toMatch(FALSE_PROMISE);
    view.button('Cambiar existencias')!.click();
    expect(saved).toEqual([dto]);
    expect(completed).toEqual([]);

    view.component.confirmCreate.set(true);
    view.button('Cambiar existencias y aprobar')!.click();
    expect(view.text()).not.toMatch(FALSE_PROMISE);
    expect(completed).toEqual([dto]);
    expect(saved.length).toBe(1);
  });

  it('Reconteo: los botones y avisos no hablan de borrador y cada uno llama a su mismo servicio', () => {
    const view = render(InventoryScannerModalComponent, {}, reviewCount);
    expect(view.text()).not.toMatch(FALSE_PROMISE);
    const sent = { location_id: 2, items: [{ product_id: 1, type: 'count_variance', quantity_after: 100 }] };

    view.button('Cambiar existencias')!.click();
    expect(inventory.batchCreateAdjustments).toHaveBeenCalledOnceWith(sent as BatchCreateAdjustmentsRequest);
    expect(inventory.batchCreateAndComplete).not.toHaveBeenCalled();
    expect(toast.success.calls.mostRecent().args[0]).toBe(PENDING_TOAST);

    reviewCount(view.component);
    view.button('Cambiar existencias y aprobar')!.click();
    expect(inventory.batchCreateAndComplete).toHaveBeenCalledOnceWith(sent as BatchCreateAdjustmentsRequest);
    expect(toast.success.calls.mostRecent().args[0]).toBe('Existencias actualizadas y reconteo aprobado.');
  });

  it('Detalle: «Por aprobar» aclara que las existencias ya cambiaron; aprobado no lo repite', () => {
    const open = render(AdjustmentDetailModalComponent, { adjustment: pending });
    expect(open.text()).toContain('Por aprobar');
    expect(open.text()).toContain('Las existencias ya cambiaron. Solo falta la aprobación.');
    expect(open.text()).not.toContain('Pendiente');

    const approved = render(AdjustmentDetailModalComponent, {
      adjustment: { ...pending, approved_at: '2026-12-25T11:00:00Z' },
    });
    expect(approved.text()).toContain('Aprobado');
    expect(approved.text()).not.toContain('Solo falta la aprobación');
  });

  it('Avisos finales y confirmación de aprobar: mismos servicios, texto verdadero', async () => {
    TestBed.overrideComponent(StockAdjustmentsComponent, { set: { template: '', imports: [] } });
    const page = TestBed.createComponent(StockAdjustmentsComponent).componentInstance;

    page.onCreateDraft(dto);
    expect(inventory.batchCreateAdjustments).toHaveBeenCalledOnceWith(dto);
    expect(inventory.batchCreateAndComplete).not.toHaveBeenCalled();
    expect(toast.success.calls.mostRecent().args[0]).toBe(PENDING_TOAST);

    page.onCreateAndComplete(dto);
    expect(inventory.batchCreateAndComplete).toHaveBeenCalledOnceWith(dto);
    expect(toast.success.calls.mostRecent().args[0]).toBe(APPROVED_TOAST);

    await page.onApprove(pending);
    expect(dialog.confirm.calls.mostRecent().args[0].message).toContain(
      'Las existencias ya cambiaron; aprobar no las mueve.',
    );
    expect(inventory.approveAdjustment).toHaveBeenCalledOnceWith(5);
  });

  it('Ficha del producto: el ajuste rápido da los mismos avisos', () => {
    const page = Object.create(ProductCreatePageComponent.prototype) as ProductCreatePageComponent;
    Object.assign(page, { inventoryService: inventory, toastService: toast, productId: null });

    page.onAdjustmentSave(dto);
    expect(inventory.batchCreateAdjustments).toHaveBeenCalledOnceWith(dto);
    expect(toast.success.calls.mostRecent().args[0]).toBe(PENDING_TOAST);

    page.onAdjustmentSaveAndComplete(dto);
    expect(inventory.batchCreateAndComplete).toHaveBeenCalledOnceWith(dto);
    expect(toast.success.calls.mostRecent().args[0]).toBe(APPROVED_TOAST);
  });
});
