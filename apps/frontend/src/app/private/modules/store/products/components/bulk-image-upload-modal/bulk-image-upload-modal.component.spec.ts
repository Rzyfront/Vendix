import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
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
  let component: BulkImageUploadModalComponent;

  beforeEach(async () => {
    upload = jasmine.createSpy('upload').and.callFake(
      (_id: string, _info: unknown, page: { offset: number; limit: number }) => of(part(page.offset, page.limit)),
    );
    const analysis = { session_id: 's1', with_errors: 0, ready: TOTAL, skus: [], file_hash: 'h' };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ProductsService, useValue: { analyzeBulkImages: () => of(analysis), uploadBulkImagesFromSession: upload } },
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
});
