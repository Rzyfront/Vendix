import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { environment } from '../../../../../../../environments/environment';
import {
  InvoiceWithholdingCatalogService,
  WithholdingConceptOption,
} from './invoice-withholding-catalog.service';

describe('InvoiceWithholdingCatalogService (QUI-1208)', () => {
  const url = `${environment.apiUrl}/store/withholding-tax/concepts`;
  const own = { id: 5, code: 'RTE', name: 'Compras', rate: '0.025000', is_active: true };
  let service: InvoiceWithholdingCatalogService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(InvoiceWithholdingCatalogService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  const load = (official: unknown, onDate?: string): WithholdingConceptOption[] => {
    let options: WithholdingConceptOption[] = [];
    service.load(onDate).subscribe((result) => (options = result));
    const request = http.expectOne((req) => req.url === url);
    expect(request.request.params.get('on_date')).toBe(onDate ?? null);
    request.flush({ data: [{ ...own, official }] });
    return options;
  };

  it('propone la tarifa oficial de la fecha del documento, no la propia', () => {
    expect(load({ rate: 0.03 }, '2027-01-01')[0].ratePercent).toBe(3);
  });

  it('sin tabla oficial conserva la tarifa propia', () => {
    expect(load(null)[0].ratePercent).toBe(2.5);
  });

  it('vuelve a consultar cada vez: aceptar la tabla se ve en la siguiente factura', () => {
    expect(load(null, '2027-01-01')[0].ratePercent).toBe(2.5);
    expect(load({ rate: 0.03 }, '2027-01-01')[0].ratePercent).toBe(3);
  });
});
