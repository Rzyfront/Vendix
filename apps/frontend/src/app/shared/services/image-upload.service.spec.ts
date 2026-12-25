import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { photoFile } from '../utils/testing-photo';
import { ImageUploadService } from './image-upload.service';

describe('ImageUploadService', () => {
  let service: ImageUploadService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(ImageUploadService);
    http = TestBed.inject(HttpTestingController);
  });

  async function sentFile(entity: string, file: File): Promise<File> {
    service.uploadFile(file, entity).subscribe();
    let request = http.match((r) => r.url.endsWith('/upload'))[0];
    for (let i = 0; !request && i < 200; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      request = http.match((r) => r.url.endsWith('/upload'))[0];
    }
    return (request.request.body as FormData).get('file') as File;
  }

  it('aligera fotos de productos y anuncios y logos antes de enviarlas', async () => {
    const photo = await photoFile(1200, 800);
    for (const entity of ['products', 'marketing_ads', 'store_logos']) {
      expect((await sentFile(entity, photo)).size).toBeLessThan(photo.size);
    }
  });

  it('correos, cuentas bancarias (QR) y comprobantes viajan intactos', async () => {
    const photo = await photoFile(1200, 800);
    for (const entity of ['email_templates', 'bank_account_logos', 'receipts']) {
      expect((await sentFile(entity, photo)).size).toBe(photo.size);
    }
  });
});
