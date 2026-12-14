import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { PosCustomer, PosCustomerService } from './pos-customer.service';
import { environment } from '../../../../../../environments/environment';

// QUI-1085 — editing a customer from the POS must persist on the server.
describe('PosCustomerService.updateCustomer (QUI-1085)', () => {
  let service: PosCustomerService;
  let http: HttpTestingController;
  const url = `${environment.apiUrl}/store/customers/7`;

  const local: PosCustomer = {
    id: 7,
    email: 'ana@test.co',
    first_name: 'Ana',
    last_name: 'Pérez',
    name: 'Ana Pérez',
    phone: '3001111111',
    preferred_address_id: 55,
    created_at: new Date('2026-01-01'),
    updated_at: new Date('2026-01-01'),
  };

  const serverRow = {
    id: 7,
    email: 'ana@test.co',
    first_name: 'Ana María',
    last_name: 'Pérez',
    phone: '3002222222',
    document_type: 'CC',
    document_number: '1234567890',
    tax_regime: 'COMUN',
    person_type: 'NATURAL',
    is_withholding_agent: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-12-06T00:00:00Z',
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(PosCustomerService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('sends PATCH /store/customers/:id and refreshes the POS with the server answer', () => {
    service.customers.set([local]);
    service.selectCustomer(local);
    let result: PosCustomer | undefined;

    service
      .updateCustomer(7, { first_name: 'Ana María', phone: '3002222222' })
      .subscribe((c) => (result = c));

    const req = http.expectOne(url);
    expect(req.request.method).toBe('PATCH');
    expect(req.request.body).toEqual({
      first_name: 'Ana María',
      phone: '3002222222',
    });
    req.flush({ success: true, data: serverRow });

    expect(result?.name).toBe('Ana María Pérez');
    expect(result?.phone).toBe('3002222222');
    expect(result?.tax_regime).toBe('COMUN');
    expect(result?.is_withholding_agent).toBeTrue();
    // Frontend-only choice survives the refresh.
    expect(result?.preferred_address_id).toBe(55);
    expect(service.selectedCustomer()).toEqual(result!);
    expect(service.customers()[0]).toEqual(result!);
    expect(service.loading()).toBeFalse();
  });

  it('works for a customer that is not in the local list', () => {
    let result: PosCustomer | undefined;

    service.updateCustomer(7, { phone: '3002222222' }).subscribe((c) => (result = c));

    http.expectOne(url).flush(serverRow);

    expect(result?.id).toBe(7);
    expect(result?.phone).toBe('3002222222');
    expect(service.customers()).toEqual([]);
  });

  it('on a backend error leaves no fake local state and propagates the error', () => {
    service.customers.set([local]);
    service.selectCustomer(local);
    let error: unknown;

    service
      .updateCustomer(7, { phone: '3002222222' })
      .subscribe({ error: (e) => (error = e) });

    http
      .expectOne(url)
      .flush(
        { message: 'Ya existe un cliente con este documento en la organización' },
        { status: 409, statusText: 'Conflict' },
      );

    expect(error).toBeDefined();
    expect(service.selectedCustomer()).toBe(local);
    expect(service.customers()).toEqual([local]);
    expect(service.loading()).toBeFalse();
  });
  it('keeps the saved addresses: the PATCH answer does not include them', () => {
    const address = {
      id: 55,
      address_line1: 'Calle 1 # 2-3',
      city: 'Bogotá',
      is_primary: true,
    } as unknown as NonNullable<PosCustomer['addresses']>[number];
    const editing: PosCustomer = { ...local, addresses: [address] };
    let result: PosCustomer | undefined;

    // Not in the local list nor selected: the record the edit started from is used.
    service
      .updateCustomer(7, { phone: '3002222222' }, editing)
      .subscribe((c) => (result = c));

    http.expectOne(url).flush({ success: true, data: serverRow });

    expect(result?.addresses).toEqual([address]);
    expect(result?.preferred_address_id).toBe(55);
    expect(result?.phone).toBe('3002222222');
  });

  // E2E D1 — invariante: la dirección guardada conserva su punto (la API lo
  // manda como texto). Sin él, el envío por distancia re-geocodificaba y
  // sobrescribía las coordenadas confirmadas del cliente.
  it('keeps the saved coordinates of each address returned by the server', () => {
    let result: PosCustomer | undefined;
    service.updateCustomer(7, { phone: '3002222222' }).subscribe((c) => (result = c));

    http.expectOne(url).flush({
      success: true,
      data: {
        ...serverRow,
        addresses: [
          { id: 569, address_line1: 'Calle 2 # 7-15', city: 'Riohacha', country_code: 'CO',
            is_primary: true, type: 'shipping', latitude: '11.54419', longitude: '-72.90698' },
          { id: 570, address_line1: 'Calle 9', city: 'Riohacha', country_code: 'CO',
            is_primary: false, type: 'shipping' },
        ],
      },
    });

    expect(result?.addresses?.[0].latitude).toBe('11.54419');
    expect(result?.addresses?.[0].longitude).toBe('-72.90698');
    expect(result?.addresses?.[1].latitude).toBeNull();
    expect(result?.addresses?.[1].longitude).toBeNull();
  });
});

// QUI-1255 — «Editar» del cliente en el checkout del POS: ruta propia que el
// servidor protege (tienda del JWT, «Consumidor final» compartido en 409).
describe('PosCustomerService.quickEditCustomer (QUI-1255)', () => {
  let service: PosCustomerService;
  let http: HttpTestingController;

  const editing: PosCustomer = {
    id: 7,
    email: 'ana@test.co',
    first_name: 'Ana',
    last_name: 'Pérez',
    phone: '3001111111',
    preferred_address_id: 55,
    addresses: [
      { id: 55, address_line1: 'Calle 1 # 2-3', city: 'Bogotá', country_code: 'CO', type: 'shipping', is_primary: true },
    ],
    created_at: new Date('2026-01-01'),
    updated_at: new Date('2026-01-01'),
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(PosCustomerService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('envía PATCH /store/customers/:id/quick-edit y conserva direcciones y sede elegida', () => {
    let result: PosCustomer | undefined;

    service.quickEditCustomer(7, { phone: '3002222222' }, editing).subscribe((c) => (result = c));

    const req = http.expectOne(`${environment.apiUrl}/store/customers/7/quick-edit`);
    expect(req.request.method).toBe('PATCH');
    expect(req.request.body).toEqual({ phone: '3002222222' });
    req.flush({ success: true, data: { id: 7, first_name: 'Ana', last_name: 'Pérez', phone: '3002222222', updated_at: '2026-12-14T10:00:00Z' } });

    expect(result?.phone).toBe('3002222222');
    expect(result?.addresses).toEqual(editing.addresses);
    expect(result?.preferred_address_id).toBe(55);
    expect(service.loading()).toBeFalse();
  });

  it('un 409 del «Consumidor final» compartido se propaga sin tocar el estado local', () => {
    service.selectCustomer(editing);
    let error: { status?: number } | undefined;

    service.quickEditCustomer(7, { phone: '3002222222' }, editing).subscribe({ error: (e) => (error = e) });

    http.expectOne(`${environment.apiUrl}/store/customers/7/quick-edit`).flush(
      { error_code: 'CUST_GENERIC_READONLY_001', message: 'compartido' },
      { status: 409, statusText: 'Conflict' },
    );

    expect(error?.status).toBe(409);
    expect(service.selectedCustomer()).toBe(editing);
    expect(service.loading()).toBeFalse();
  });
});
