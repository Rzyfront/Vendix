import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { BulkUploadLogService } from '../../../bulk-uploads/services/bulk-upload-log.service';
import { ProductsService } from '../../services/products.service';
import { BulkImageUploadModalComponent } from './bulk-image-upload-modal.component';

const TOTAL = 45;
const part = (offset: number, limit: number) => {
  const size = Math.min(limit, TOTAL - offset);
  return {
    success: true, total_skus_processed: size, successful: size, failed: 0, skipped: 0,
    results: Array.from({ length: size }, (_, i) => ({ sku: `S${offset + i}`, status: 'success', message: '', images_uploaded: 1 })),
    total_skus: TOTAL, next_offset: offset + size < TOTAL ? offset + size : null,
  };
};

describe('BulkImageUploadModalComponent · carga por partes', () => {
  let upload: jasmine.Spy;
  let analyze: jasmine.Spy;
  let cancel: jasmine.Spy;
  let component: BulkImageUploadModalComponent;

  beforeEach(async () => {
    upload = jasmine.createSpy('upload').and.callFake(
      (_id: string, _info: unknown, page: { offset: number; limit: number }) => of(part(page.offset, page.limit)),
    );
    cancel = jasmine.createSpy('cancel').and.returnValue(of(null));
    const analysis = { session_id: 's1', with_errors: 0, ready: TOTAL, skus: [], file_hash: 'h' };
    analyze = jasmine.createSpy('analyze').and.returnValue(of(analysis));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ProductsService, useValue: { analyzeBulkImages: analyze, uploadBulkImagesFromSession: upload, cancelBulkImagesSession: cancel } },
        { provide: BulkUploadLogService, useValue: { confirmDuplicate: async () => true } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']) },
      ],
    });
    component = TestBed.createComponent(BulkImageUploadModalComponent).componentInstance;
    component.selectedFile.set(new File(['x'], 'fotos.zip'));
    await component.analyzeFile();
  });

  it('recorre todas las partes y suma los resultados', async () => {
    await component.proceedWithUpload();
    expect(upload.calls.allArgs().map((args) => args[2].offset)).toEqual([0, 10, 20, 30, 40]);
    const total = component.uploadResults();
    expect(total?.successful).toBe(TOTAL);
    expect(new Set(total?.results.map((r) => r.sku)).size).toBe(TOTAL);
    expect(component.isUploading()).toBeFalse();
  });

  it('si una parte falla, continúa desde ahí sin repetir', async () => {
    let failed = false;
    upload.and.callFake((_id: string, _info: unknown, page: { offset: number; limit: number }) => {
      if (page.offset === 20 && !failed) {
        failed = true;
        return throwError(() => 'Sin conexión');
      }
      return of(part(page.offset, page.limit));
    });
    await component.proceedWithUpload();
    expect(component.uploadError()).toBe('Sin conexión');
    expect(component.uploadResults()?.successful).toBe(20);

    await component.uploadParts();
    expect(component.uploadError()).toBeNull();
    expect(component.uploadResults()?.successful).toBe(TOTAL);
  });

  describe('al cerrar la ventana', () => {
    it('borra del servidor el ZIP que no se cargó, una sola vez', () => {
      component.onCancel();
      component.onCancel();
      expect(cancel.calls.allArgs()).toEqual([['s1']]);
    });

    it('borra el ZIP de una carga que falló a la mitad', async () => {
      upload.and.returnValue(throwError(() => 'Sin conexión'));
      await component.proceedWithUpload();
      component.onCancel();
      expect(cancel).toHaveBeenCalledOnceWith('s1');
    });

    it('no toca una carga terminada ni una en curso', async () => {
      await component.proceedWithUpload();
      component.onCancel();
      expect(cancel).not.toHaveBeenCalled();

      component.selectedFile.set(new File(['x'], 'fotos.zip'));
      await component.analyzeFile();
      const pending = new Subject<ReturnType<typeof part>>();
      upload.and.returnValue(pending);
      const running = component.proceedWithUpload();
      await Promise.resolve();
      await Promise.resolve();
      expect(component.isUploading()).toBeTrue();
      component.onCancel();
      expect(cancel).not.toHaveBeenCalled();
      pending.next({ ...part(40, 10), next_offset: null });
      pending.complete();
      await running;
    });

    it('si el análisis llega después de cerrar, borra ese ZIP y no cambia la pantalla', async () => {
      const late = new Subject<{ session_id: string }>();
      analyze.and.returnValue(late);
      component.selectedFile.set(new File(['x'], 'otras.zip'));
      await component.analyzeFile();
      component.onCancel();
      cancel.calls.reset();
      late.next({ session_id: 's2' });
      expect(cancel).toHaveBeenCalledOnceWith('s2');
      expect(component.analysisResult()).toBeNull();
    });
  });
});
