import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import { TemplateVariablesService } from './template-variables.service';
import type { TemplateVariableCatalog } from './template-variables.model';

const URL = `${environment.apiUrl}/store/templates/variables`;
const CATALOG: TemplateVariableCatalog = { channel: 'print', format_type: 'pos_sale_ticket', groups: [] };

describe('TemplateVariablesService (QUI-1199 P8)', () => {
  let service: TemplateVariablesService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    service = TestBed.inject(TemplateVariablesService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('downloads each catalog once and shares it between panels', async () => {
    const first = firstValueFrom(service.catalog({ channel: 'print', formatType: 'pos_sale_ticket' }));
    const request = http.expectOne(
      (req) => req.url === URL && req.params.get('channel') === 'print' && req.params.get('format_type') === 'pos_sale_ticket',
    );
    request.flush({ success: true, data: CATALOG });
    expect(await first).toEqual(CATALOG);

    expect(await firstValueFrom(service.catalog({ channel: 'print', formatType: 'pos_sale_ticket' }))).toEqual(CATALOG);
    http.expectNone(URL);
  });

  it('asks again after a failed download', async () => {
    const failed = firstValueFrom(service.catalog({ channel: 'email', scope: 'campaign' }));
    const first = http.expectOne((req) => req.url === URL && req.params.get('scope') === 'campaign');
    first.flush({ message: 'Error' }, { status: 500, statusText: 'Server Error' });
    await expectAsync(failed).toBeRejected();

    const retry = firstValueFrom(service.catalog({ channel: 'email', scope: 'campaign' }));
    http.expectOne((req) => req.url === URL).flush({ success: true, data: { channel: 'email', groups: [] } });
    expect((await retry).channel).toBe('email');
  });

  it('validates with the backend rule, sending the format as the API names it', async () => {
    const result = firstValueFrom(
      service.validate({ channel: 'print', formatType: 'pos_sale_ticket', texts: [{ field: 'custom_template', text: '{{x}}' }] }),
    );
    const request = http.expectOne(`${URL}/validate`);
    expect(request.request.method).toBe('POST');
    expect(request.request.body).toEqual({
      channel: 'print',
      format_type: 'pos_sale_ticket',
      texts: [{ field: 'custom_template', text: '{{x}}' }],
    });
    request.flush({ success: true, data: { valid: true, issues: [] } });
    expect(await result).toEqual({ valid: true, issues: [] });
  });

  it('H10 · sends the saved content as the baseline and returns legacy flags', async () => {
    const baseline = { texts: [{ field: 'custom_template', text: '{{viejo.x}}' }] };
    const result = firstValueFrom(
      service.validate({
        channel: 'print',
        formatType: 'pos_sale_ticket',
        texts: [{ field: 'custom_template', text: '{{viejo.x}}' }],
        baseline,
      }),
    );
    const request = http.expectOne(`${URL}/validate`);
    expect(request.request.body.baseline).toEqual(baseline);
    const issue = { key: 'viejo.x', field: 'custom_template', index: 0, line: 1, column: 1, message: 'm', legacy: true };
    request.flush({ success: true, data: { valid: true, issues: [issue] } });
    expect(await result).toEqual({ valid: true, issues: [issue] });
  });

  it('asks for the sample values of a customer and an order, naming the ids as the API does', async () => {
    const result = firstValueFrom(service.sample({ channel: 'whatsapp', customerId: 4, orderId: 9 }));
    const request = http.expectOne(`${URL}/sample`);
    expect(request.request.method).toBe('POST');
    expect(request.request.body).toEqual({ channel: 'whatsapp', customer_id: 4, order_id: 9 });
    request.flush({ success: true, data: { values: { 'customer.first_name': 'Ana' } } });
    expect(await result).toEqual({ values: { 'customer.first_name': 'Ana' } });

    const onlyOrder = firstValueFrom(service.sample({ channel: 'whatsapp', customerId: null, orderId: 9 }));
    const second = http.expectOne(`${URL}/sample`);
    expect(second.request.body).toEqual({ channel: 'whatsapp', order_id: 9 });
    second.flush({ success: true, data: { values: {} } });
    await onlyOrder;
  });
});
