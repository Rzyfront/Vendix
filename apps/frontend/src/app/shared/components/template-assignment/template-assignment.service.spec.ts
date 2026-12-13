import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import { TemplateAssignmentService, TemplateOption } from './template-assignment.service';

describe('TemplateAssignmentService · WhatsApp source (QUI-1132)', () => {
  let service: TemplateAssignmentService;
  let http: HttpTestingController;

  const rows = [
    { id: 1, name: 'promo', language: 'es', status: 'APPROVED', category: 'MARKETING', send_blocker: null, campaign_blocker: null },
    { id: 2, name: 'pedido', language: 'es', status: 'APPROVED', category: 'UTILITY', send_blocker: null, campaign_blocker: null },
    { id: 3, name: 'cupon', language: 'es', status: 'APPROVED', category: 'MARKETING', send_blocker: null, campaign_blocker: 'Usa datos de la orden' },
    { id: 5, name: 'apagada', language: 'es', status: 'APPROVED', category: 'MARKETING', is_active: false, send_blocker: null, campaign_blocker: null },
    { id: 4, name: 'sin_archivo', language: 'es', status: 'APPROVED', category: 'MARKETING', send_blocker: 'Falta el archivo', campaign_blocker: null },
  ];

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(TemplateAssignmentService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  async function list(scope?: 'campaign' | 'order_event'): Promise<TemplateOption[]> {
    const pending = firstValueFrom(service.source('whatsapp')!.list(scope));
    const req = http.expectOne((r) => r.url.endsWith('/store/customers/crm/whatsapp-templates'));
    expect(req.request.params.get('status')).toBe('APPROVED');
    req.flush({ success: true, data: rows });
    return pending;
  }

  it('registers email and WhatsApp in the same shared component', () => {
    expect(service.source('email')?.toggleLabel).toBe('Enviar este correo');
    expect(service.source('whatsapp')?.toggleLabel).toBe('Enviar este WhatsApp');
    expect(service.source('whatsapp')?.manageRoute).toBe('/admin/settings/templates/whatsapp');
  });

  it('QUI-1199: both channels manage their templates in Configuración → Plantillas', () => {
    expect(service.source('email')?.manageRoute).toBe('/admin/settings/templates/email');
    expect(service.source('whatsapp')?.manageRoute).toBe('/admin/settings/templates/whatsapp');
  });

  it('offers every approved template Vendix can send in a business flow', async () => {
    expect(await list('order_event')).toEqual([
      { id: 1, name: 'promo (es)' },
      { id: 2, name: 'pedido (es)' },
      { id: 3, name: 'cupon (es)' },
    ]);
  });

  it('QUI-1199 (H3): never offers a template switched off in Plantillas, in a flow or a campaign', async () => {
    expect((await list('order_event')).map((o) => o.id)).not.toContain(5);
    expect((await list('campaign')).map((o) => o.id)).not.toContain(5);
  });

  it('a campaign only offers marketing templates it can fill', async () => {
    expect(await list('campaign')).toEqual([{ id: 1, name: 'promo (es)' }]);
  });
});
