import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import type { SaveWaTemplate } from '../../../customers/crm/whatsapp-templates/whatsapp-templates.interface';
import { WhatsappTemplatesService } from '../../../customers/crm/whatsapp-templates/whatsapp-templates.service';

/**
 * QUI-1199 (H20 · D109) · «Aplicar» de Vex guarda el borrador con
 * `?version_source=vex`; un guardado normal no manda nada extra.
 */
describe('WhatsappTemplatesService · origin of a save (QUI-1199 D109)', () => {
  let service: WhatsappTemplatesService;
  let http: HttpTestingController;
  const payload = { design: {}, variable_bindings: {} } as unknown as SaveWaTemplate;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(WhatsappTemplatesService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('a manual save sends no version_source', async () => {
    const pending = firstValueFrom(service.update(7, payload));
    const req = http.expectOne((r) => r.method === 'PATCH' && r.url.endsWith('/whatsapp-templates/7'));
    expect(req.request.params.has('version_source')).toBeFalse();
    req.flush({ success: true, data: { id: 7 } });
    await pending;
  });

  it('the save of an applied Vex proposal sends version_source=vex', async () => {
    const pending = firstValueFrom(service.update(7, payload, { versionSource: 'vex' }));
    const req = http.expectOne((r) => r.method === 'PATCH' && r.url.endsWith('/whatsapp-templates/7'));
    expect(req.request.params.get('version_source')).toBe('vex');
    req.flush({ success: true, data: { id: 7 } });
    await pending;
  });
});
