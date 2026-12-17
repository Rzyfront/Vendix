import { Injectable, signal } from '@angular/core';
import { Observable, of, throwError } from 'rxjs';
import { catchError, map, tap } from 'rxjs/operators';
import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import { toObservable } from '@angular/core/rxjs-interop';
import { environment } from '../../../../../../environments/environment';
import {
  PosCustomer,
  CreatePosCustomerRequest,
  SearchCustomersRequest,
  PaginatedCustomersResponse,
  CustomerValidationError,
} from '../models/customer.model';

/** Result of a store-scoped lookup by id (`GET /store/customers/:id`). */
export type PosCustomerLookup =
  | { status: 'found'; customer: PosCustomer }
  | { status: 'not_found' }
  | { status: 'error' };

// Re-export types for component usage
export type {
  PosCustomer,
  CreatePosCustomerRequest,
  SearchCustomersRequest,
  PaginatedCustomersResponse,
  CustomerValidationError,
} from '../models/customer.model';

@Injectable({
  providedIn: 'root',
})
export class PosCustomerService {
  readonly customers = signal<PosCustomer[]>([]);
  readonly loading = signal<boolean>(false);
  readonly selectedCustomer = signal<PosCustomer | null>(null);

  private readonly apiUrl = `${environment.apiUrl}/store/customers`;
  private readonly registerUrl = `${environment.apiUrl}/store/customers`;

  constructor(private http: HttpClient) {
    // Initialize with mock data for development if needed
    // this.initializeMockData();
  }

  // Observable getters
  get customers$(): Observable<PosCustomer[]> {
    return toObservable(this.customers);
  }

  get loading$(): Observable<boolean> {
    return toObservable(this.loading);
  }

  get selectedCustomer$(): Observable<PosCustomer | null> {
    return toObservable(this.selectedCustomer);
  }

  /**
   * Quick customer creation for POS flow
   */
  createQuickCustomer(
    request: CreatePosCustomerRequest,
  ): Observable<PosCustomer> {
    this.loading.set(true);

    // Validate required fields
    const validationErrors = this.validateCustomerRequest(request);
    if (validationErrors.length > 0) {
      this.loading.set(false);
      return throwError(
        () => new Error(validationErrors.map((e) => e.message).join(', ')),
      );
    }

    // Call API to create customer
    return this.http.post<PosCustomer>(this.registerUrl, request).pipe(
      map((response: any) => this.mapApiCustomerToPosCustomer(response)),
      tap((customer) => {
        const currentCustomers = this.customers();
        this.customers.set([customer, ...currentCustomers]);
        this.selectCustomer(customer);
        this.loading.set(false);
      }),
      catchError((error) => {
        this.loading.set(false);
        return throwError(() => error);
      }),
    );
  }

  /**
   * QUI-723 — POS finalize-sale "resolver cliente" in a single step.
   *
   * Backend `POST /store/customers/resolve` returns either an existing customer
   * (matched by email OR exact (document_type, document_number)) with optional
   * partial-update of empty fields, OR a freshly-created customer. The response
   * is wrapped via `ResponseService.success` so we unwrap `data` first.
   *
   * Errors propagate through `catchError` so the caller can surface a toast
   * and keep the wizard in the Cliente sub-step without advancing.
   */
  resolveCustomer(
    request: CreatePosCustomerRequest,
  ): Observable<{
    customer: PosCustomer;
    was_created: boolean;
    was_updated: boolean;
    matched_by: 'email' | 'document' | 'name' | null;
    document_conflict: boolean;
  }> {
    this.loading.set(true);

    return this.http.post<any>(`${this.apiUrl}/resolve`, request).pipe(
      map((response) => {
        // ResponseService wraps the payload as `{ success, data, message }`.
        const payload = response?.data ?? response;
        return {
          customer: this.mapApiCustomerToPosCustomer(payload.customer),
          was_created: !!payload.was_created,
          was_updated: !!payload.was_updated,
          matched_by: (payload.matched_by ?? null) as
            | 'email'
            | 'document'
            | 'name'
            | null,
          // El documento digitado no coincide con la ficha encontrada por email.
          document_conflict: !!payload.document_conflict,
        };
      }),
      tap(({ customer }) => {
        // Mirror `createQuickCustomer`: prepend to the local list + auto-select.
        const currentCustomers = this.customers();
        if (!currentCustomers.some((c) => c.id === customer.id)) {
          this.customers.set([customer, ...currentCustomers]);
        }
        this.selectCustomer(customer);
        this.loading.set(false);
      }),
      catchError((error) => {
        this.loading.set(false);
        return throwError(() => error);
      }),
    );
  }

  /**
   * Search customers by query (email, name, phone, document)
   */
  searchCustomers(
    request: SearchCustomersRequest = {},
  ): Observable<PaginatedCustomersResponse> {
    this.loading.set(true);

    const { query = '', limit = 20, page = 1 } = request;
    let params = new HttpParams()
      .set('limit', limit.toString())
      .set('page', page.toString())
      .set('role', 'customer');

    if (query.trim()) {
      params = params.set('search', query.trim());
    }

    return this.http.get<any>(this.apiUrl, { params }).pipe(
      map((response) => {
        // Handle both wrapped response (response.data with meta) and direct response
        const customers = response.data || [];
        const meta = response.meta || {};

        return {
          data: customers.map((c: any) => this.mapApiCustomerToPosCustomer(c)),
          total: meta.total || response.total || 0,
          page: meta.page || response.page || page,
          limit: meta.limit || response.limit || limit,
          totalPages: meta.totalPages || response.totalPages || 0,
        };
      }),
      tap(() => this.loading.set(false)),
      catchError((error) => {
        this.loading.set(false);
        return throwError(() => error);
      }),
    );
  }

  /**
   * Top customers by order volume (store-scoped). Backing endpoint
   * `GET /store/customers/top?limit=` returns `{ success, data: (PosCustomer &
   * { order_count })[] }` ordered by `order_count` desc. Reuses the same
   * response mapping as {@link searchCustomers} (`order_count` is ignored by the
   * mapper — the selector only needs the customer shape). Errors resolve to an
   * empty list so the suggestions block degrades gracefully.
   */
  topCustomers(limit = 5): Observable<PosCustomer[]> {
    const params = new HttpParams().set('limit', limit.toString());

    return this.http.get<any>(`${this.apiUrl}/top`, { params }).pipe(
      map((response) => {
        const customers = response?.data || [];
        return customers.map((c: any) => this.mapApiCustomerToPosCustomer(c));
      }),
      catchError(() => of([])),
    );
  }

  /**
   * Select a customer for the current POS transaction
   */
  selectCustomer(customer: PosCustomer | null): void {
    this.selectedCustomer.set(customer);
  }

  /**
   * Create a new customer
   */
  createCustomer(request: CreatePosCustomerRequest): Observable<PosCustomer> {
    this.loading.set(true);

    return this.http.post<PosCustomer>(this.registerUrl, request).pipe(
      map((response: any) => this.mapApiCustomerToPosCustomer(response)),
      tap((customer) => {
        // Add to local customers list
        const currentCustomers = this.customers();
        this.customers.set([...currentCustomers, customer]);
        this.loading.set(false);
      }),
      catchError((error) => {
        this.loading.set(false);
        return throwError(() => error);
      }),
    );
  }

  /**
   * Get customer by ID
   */
  getCustomerById(id: number): Observable<PosCustomer | null> {
    const customer = this.customers().find((c) => c.id === id);
    return of(customer || null);
  }

  fetchCustomerById(id: number): Observable<PosCustomer | null> {
    return this.http.get<any>(`${this.apiUrl}/${id}`).pipe(
      map((response) => {
        const data = response?.data ?? response;
        if (!data) return null;
        return this.mapApiCustomerToPosCustomer(data);
      }),
      catchError(() => of(null)),
    );
  }

  /**
   * Like `fetchCustomerById`, but tells a customer missing from this store
   * (404) apart from any other failure (network, 5xx), so callers can retry.
   */
  lookupCustomerById(id: number): Observable<PosCustomerLookup> {
    return this.http.get<any>(`${this.apiUrl}/${id}`).pipe(
      map((response): PosCustomerLookup => {
        const data = response?.data ?? response;
        return data
          ? { status: 'found', customer: this.mapApiCustomerToPosCustomer(data) }
          : { status: 'not_found' };
      }),
      catchError((err: unknown) =>
        of<PosCustomerLookup>(
          err instanceof HttpErrorResponse && err.status === 404
            ? { status: 'not_found' }
            : { status: 'error' },
        ),
      ),
    );
  }

  /**
   * Tarifa preferencial activa del cliente en esta tienda (`null` si no tiene
   * o si la consulta falla: sin dato no se pregunta nada).
   */
  getCustomerPriceTier(
    id: number,
  ): Observable<{ id: number; name: string } | null> {
    return this.http.get<any>(`${this.apiUrl}/${id}/price-tier`).pipe(
      map((response) => {
        const tier = (response?.data ?? response)?.price_tier;
        return tier?.id ? { id: Number(tier.id), name: String(tier.name) } : null;
      }),
      catchError(() => of(null)),
    );
  }

  /**
   * QUI-1085 — persist a customer edit made from the POS
   * (`PATCH /store/customers/:id`). The local list and the selected customer
   * are refreshed from the server answer only; on error nothing local changes
   * and the error propagates so the modal stays open with a toast.
   */
  updateCustomer(
    id: number,
    updates: Partial<CreatePosCustomerRequest>,
    previous?: PosCustomer | null,
  ): Observable<PosCustomer> {
    return this.patchCustomer(`${this.apiUrl}/${id}`, id, updates, previous);
  }

  /**
   * QUI-1255 — «Editar» del cliente desde el checkout del POS
   * (`PATCH /store/customers/:id/quick-edit`). Misma escritura y mismo
   * refresco local que {@link updateCustomer}; el servidor además rechaza el
   * «Consumidor final» compartido (409 `CUST_GENERIC_READONLY_001`).
   */
  quickEditCustomer(
    id: number,
    updates: Partial<CreatePosCustomerRequest>,
    previous?: PosCustomer | null,
  ): Observable<PosCustomer> {
    return this.patchCustomer(
      `${this.apiUrl}/${id}/quick-edit`,
      id,
      updates,
      previous,
    );
  }

  private patchCustomer(
    url: string,
    id: number,
    updates: Partial<CreatePosCustomerRequest>,
    previous?: PosCustomer | null,
  ): Observable<PosCustomer> {
    this.loading.set(true);

    return this.http.patch<any>(url, updates).pipe(
      map((response) => {
        const raw = response?.data ?? response;
        const fresh = this.mapApiCustomerToPosCustomer(raw);
        // Frontend-only fields (chosen establishment, queue link) are not
        // part of the customer record: keep them from the local copy (the
        // selected customer, the list, or the record the edit started from).
        const local =
          (this.selectedCustomer()?.id === id
            ? this.selectedCustomer()
            : this.customers().find((c) => c.id === id)) ??
          (previous?.id === id ? previous : null);
        // The PATCH answer does not include addresses: keep the saved ones
        // so the checkout shipping step still offers them.
        const addresses = Array.isArray(raw?.addresses)
          ? fresh.addresses
          : ((previous?.id === id ? previous.addresses : undefined) ??
            local?.addresses ??
            fresh.addresses);
        return local
          ? {
              ...fresh,
              addresses,
              preferred_address_id: local.preferred_address_id,
              queueEntryId: local.queueEntryId,
              fromQueue: local.fromQueue,
            }
          : fresh;
      }),
      tap((updated) => {
        const current = this.customers();
        if (current.some((c) => c.id === id)) {
          this.customers.set(current.map((c) => (c.id === id ? updated : c)));
        }
        if (this.selectedCustomer()?.id === id) {
          this.selectedCustomer.set(updated);
        }
        this.loading.set(false);
      }),
      catchError((error) => {
        this.loading.set(false);
        return throwError(() => error);
      }),
    );
  }

  /**
   * Clear selected customer
   */
  clearSelectedCustomer(): void {
    this.selectedCustomer.set(null);
  }

  /**
   * Get current selected customer value
   */
  getSelectedCustomerValue(): PosCustomer | null {
    return this.selectedCustomer();
  }

  /**
   * Validate customer creation request
   */
  private validateCustomerRequest(
    request: CreatePosCustomerRequest,
  ): CustomerValidationError[] {
    const errors: CustomerValidationError[] = [];

    if (!request.email?.trim()) {
      errors.push({ field: 'email', message: 'Email es requerido' });
    } else if (!this.isValidEmail(request.email)) {
      errors.push({ field: 'email', message: 'Email no es válido' });
    }

    if (!request.first_name?.trim()) {
      errors.push({ field: 'firstName', message: 'Nombre es requerido' });
    }

    if (!request.last_name?.trim()) {
      errors.push({ field: 'lastName', message: 'Apellido es requerido' });
    }

    // Document fields are optional for quick POS customer creation
    // Only validate if at least one is provided
    if ((request.document_type && !request.document_number?.trim()) ||
        (!request.document_type?.trim() && request.document_number)) {
      errors.push({
        field: 'document',
        message: 'Si ingresas documento, debes completar tipo y número',
      });
    }

    // Check for duplicate email
    const existingCustomer = this.customers().find(
      (c) => c.email.toLowerCase() === request.email.toLowerCase(),
    );
    if (existingCustomer) {
      errors.push({
        field: 'email',
        message: 'Ya existe un cliente con este email',
      });
    }

    return errors;
  }

  /**
   * Email validation helper
   */
  private isValidEmail(email: string): boolean {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
  }

  /**
   * Create customer object from request
   */
  private createCustomerFromRequest(
    request: CreatePosCustomerRequest,
  ): PosCustomer {
    const firstName = request.first_name.trim();
    const lastName = request.last_name?.trim() || '';
    const name = `${firstName} ${lastName}`.trim();

    return {
      id: this.generateCustomerId(),
      email: request.email.trim().toLowerCase(),
      first_name: firstName,
      last_name: lastName,
      name: name,
      phone: request.phone,
      document_type: request.document_type,
      document_number: request.document_number?.trim(),
      created_at: new Date(),
      updated_at: new Date(),
    };
  }

  /**
   * Generate unique customer ID
   */
  private generateCustomerId(): number {
    return Date.now();
  }

  /**
   * Lookup customer by document number in the current store (QUI-1265)
   */
  lookupByDocument(documentNumber: string, documentType?: string): Observable<PosCustomer | null> {
    let params = new HttpParams().set('document_number', documentNumber);
    if (documentType) {
      params = params.set('document_type', documentType);
    }

    return this.http.get<any>(`${this.apiUrl}/lookup`, { params }).pipe(
      map((response) => {
        const data = response?.data;
        if (!data) return null;
        return this.mapApiCustomerToPosCustomer(data.customer);
      }),
      catchError(() => of(null)),
    );
  }

  /**
   * Map API customer response to PosCustomer
   */
  private mapApiCustomerToPosCustomer(apiCustomer: any): PosCustomer {
    const firstName = apiCustomer.first_name || '';
    const lastName = apiCustomer.last_name || '';
    const name = `${firstName} ${lastName}`.trim();

    return {
      id: apiCustomer.id,
      email: apiCustomer.email,
      first_name: apiCustomer.first_name,
      last_name: apiCustomer.last_name,
      name:
        apiCustomer.name?.trim() ||
        name ||
        apiCustomer.legal_name?.trim() ||
        apiCustomer.business_name?.trim() ||
        apiCustomer.email ||
        'Cliente',
      phone: apiCustomer.phone,
      document_type: apiCustomer.document_type,
      document_number: apiCustomer.document_number,
      legal_name: apiCustomer.legal_name ?? null,
      person_type: apiCustomer.person_type ?? null,
      // QUI-1085 — the edit form reads these back; without them a save would
      // send the regime empty and the withholding flag as false.
      tax_regime: apiCustomer.tax_regime ?? null,
      is_withholding_agent: apiCustomer.is_withholding_agent,
      contact_consent: apiCustomer.contact_consent,
      smart_ads_consent: apiCustomer.smart_ads_consent,
      addresses: (apiCustomer.addresses || []).map((addr: any) => ({
        id: addr.id,
        address_line1: addr.address_line1,
        address_line2: addr.address_line2,
        city: addr.city,
        state_province: addr.state_province,
        postal_code: addr.postal_code,
        country_code: addr.country_code,
        phone_number: addr.phone_number,
        // E2E D1 — the saved point travels with the address: without it the
        // shipping step believed the address had no coordinates, re-geocoded
        // it and overwrote the point the store had confirmed on the map.
        latitude: addr.latitude ?? null,
        longitude: addr.longitude ?? null,
        type: addr.type,
        is_primary: addr.is_primary,
        // Branch name ("Sede Norte"): the address selector shows it in bold.
        label: addr.label ?? null,
      })),
      // QUI-1255 — fiscal address (`type='billing'`), only sent by
      // `GET /store/customers/:id`; the checkout quick edit prefills it.
      billing_address: apiCustomer.billing_address
        ? {
            id: apiCustomer.billing_address.id,
            address_line1: apiCustomer.billing_address.address_line1,
            address_line2: apiCustomer.billing_address.address_line2 ?? undefined,
            city: apiCustomer.billing_address.city,
            state_province: apiCustomer.billing_address.state_province ?? undefined,
            postal_code: apiCustomer.billing_address.postal_code ?? undefined,
            country_code: apiCustomer.billing_address.country_code,
            municipality_code: apiCustomer.billing_address.municipality_code ?? null,
            type: 'billing',
            is_primary: !!apiCustomer.billing_address.is_primary,
          }
        : undefined,
      created_at: new Date(apiCustomer.created_at),
      updated_at: new Date(apiCustomer.updated_at),
    };
  }

  /**
   * Initialize mock data for development (commented out)
   */
  // private initializeMockData(): void {
  //   const mockCustomers: PosCustomer[] = [
  //     // ... mock data
  //   ];
  //   this.customers.set(mockCustomers);
  // }
}
