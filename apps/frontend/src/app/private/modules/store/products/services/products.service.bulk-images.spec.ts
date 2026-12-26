import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AiScanJobService } from '../../../../../core/services/ai-scan-job.service';
import { AnalyticsService } from '../../analytics/services/analytics.service';
import { ProductsService } from './products.service';

describe('ProductsService · partes de la carga de imágenes', () => {
  let service: ProductsService;
  let http: HttpTestingController;
  const isPart = (request: { url: string }) => request.url.endsWith('/bulk-images/upload-session');

  beforeEach(() => {
    jasmine.clock().install();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AiScanJobService, useValue: {} },
        { provide: AnalyticsService, useValue: {} },
      ],
    });
    service = TestBed.inject(ProductsService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    jasmine.clock().uninstall();
    http.verify();
  });

  it('si la parte sigue en curso, espera y la pide otra vez', () => {
    const next = jasmine.createSpy('next');
    service.uploadBulkImagesFromSession('s1', {}, { offset: 10, limit: 10 }).subscribe(next);
    http.expectOne(isPart).flush({ error_code: 'BULK_IMG_IN_PROGRESS' }, { status: 409, statusText: 'Conflict' });
    http.expectNone(isPart);

    jasmine.clock().tick(5_000);
    const again = http.expectOne(isPart);
    expect(again.request.body).toEqual(jasmine.objectContaining({ session_id: 's1', offset: 10, limit: 10 }));
    again.flush({ data: { successful: 10, next_offset: null } });
    expect(next).toHaveBeenCalledOnceWith({ successful: 10, next_offset: null });
  });

  it('cualquier otro error se avisa de inmediato', () => {
    const error = jasmine.createSpy('error');
    service.uploadBulkImagesFromSession('s1', {}, { offset: 0, limit: 10 }).subscribe({ error });
    http.expectOne(isPart).error(new ProgressEvent('error'));
    expect(error).toHaveBeenCalledTimes(1);
  });
});
