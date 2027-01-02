import { computed, CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { SelectorComponent } from '../../../../../../../shared/components';
import type { CreateCustomerRequest, Customer } from '../../../models/customer.model';
import { CustomerModalComponent } from '../../../components/customer-modal/customer-modal.component';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerProfileSidebarComponent } from './profile-sidebar.component';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { StoreUserLookupService } from '../../../../../../../shared/services/store-user-lookup.service';
import { of } from 'rxjs';
import { provideRouter } from '@angular/router';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { ImportHistoryApi } from '../../../../settings/imports/services/history.api';

const CUSTOMER: Customer = {
  id: 7,
  email: 'ana@example.com',
  first_name: 'Ana',
  last_name: 'Pérez',
  phone: '3001112233',
  person_type: 'NATURAL',
  document_type: 'CC',
  document_number: '123',
  created_at: '2024-03-05T00:00:00.000Z',
  addresses: [{ id: 1, label: 'Casa', address_line1: 'Calle 1', city: 'Bogotá', is_primary: true }],
};

function createStoreMock() {
  const customer = signal<Customer | null>(CUSTOMER);
  return {
    customerId: signal<number | null>(7),
    customer,
    customerLoading: signal(false),
    customerSaving: signal(false),
    saving: signal(false),
    segmentSaving: signal(false),
    profile: signal<unknown>({
      source: null,
      ad_origin: null,
      owner: null,
      consents: {
        whatsapp: 'unknown',
        sms: 'unknown',
        email: 'opted_in',
        ai_ads: 'unknown',
        updated_at: null,
        source: 'pos',
      },
    }),
    memberships: signal<unknown>({ segments: [] }),
    segmentCatalog: signal([]),
    canUpdate: signal(true),
    canAssign: signal(false),
    canManageSegments: signal(false),
    displayName: computed(() => 'Ana Pérez'),
    ownerName: computed(() => ''),
    updateCustomer: jasmine.createSpy('updateCustomer').and.resolveTo(true),
    setConsent: jasmine.createSpy('setConsent').and.resolveTo(),
    consentHistory: jasmine.createSpy('consentHistory').and.resolveTo([
      {
        id: 1,
        consent: 'whatsapp',
        previous_value: 'unknown',
        new_value: 'opted_out',
        source: 'whatsapp_keyword',
        note: null,
        created_at: '2026-12-01T15:00:00.000Z',
        actor: null,
      },
    ]),
    setOwner: jasmine.createSpy('setOwner'),
    patch: jasmine.createSpy('patch').and.resolveTo(),
    addToSegment: jasmine.createSpy('addToSegment').and.resolveTo(true),
    removeFromSegment: jasmine.createSpy('removeFromSegment'),
    createSegment: jasmine.createSpy('createSegment').and.resolveTo(true),
    loadCustomer: jasmine.createSpy('loadCustomer').and.resolveTo(),
  };
}

describe('CustomerProfileSidebarComponent', () => {
  let store: ReturnType<typeof createStoreMock>;
  let fixture: ComponentFixture<CustomerProfileSidebarComponent>;
  let el: HTMLElement;
  let origin: jasmine.Spy;
  let timezone: ReturnType<typeof signal<string>>;

  async function settle() {
    fixture.detectChanges();
    await fixture.whenStable();
  }

  beforeEach(async () => {
    store = createStoreMock();
    origin = jasmine.createSpy('origin').and.returnValue(of({ public_id: 'run-12', number: 12 }));
    timezone = signal('America/Bogota');
    await TestBed.configureTestingModule({
      imports: [CustomerProfileSidebarComponent],
      providers: [
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => Promise.resolve(null), format: (v: number) => String(v) },
        },
        provideZonelessChangeDetection(),
        { provide: CustomerProfileStore, useValue: store },
        { provide: StoreSettingsFacade, useValue: { timezone } },
        { provide: AuthFacade, useValue: { hasPermission: (name: string) => name === 'store:imports:read' } },
        { provide: ImportHistoryApi, useValue: { origin } },
        provideRouter([]),
        // The owner picker is rendered when the user can assign; it never hits the API here.
        { provide: StoreUserLookupService, useValue: { search: () => of([]), getById: () => of(null) } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(CustomerProfileSidebarComponent);
    el = fixture.nativeElement;
    await settle();
  });

  // Group headers only: the consent history toggle also carries aria-expanded.
  const headers = () =>
    Array.from(el.querySelectorAll<HTMLButtonElement>('button[aria-expanded]:not([data-testid="consent-history-toggle"])'));
  const button = (label: string) =>
    Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent?.trim() === label)!;

  const groupHeader = (title: string) => headers().find((h) => h.textContent?.trim() === title)!;
  const selectorByLabel = (label: string) =>
    fixture.debugElement
      .queryAll(By.directive(SelectorComponent))
      .find((selector) => selector.componentInstance.label() === label)!;

  it('says which import created the customer (e2-11)', () => {
    expect(origin).toHaveBeenCalledOnceWith('customers', 7);
    const badge = el.querySelector('[data-testid="import-created-badge"]')!;
    expect(badge.textContent!.trim()).toBe('Creado por la importación #12');
    expect(badge.getAttribute('href')).toBe('/admin/settings/imports/run-12');
  });

  it('renders the groups in order and has no «Contacto» group', () => {
    expect(headers().map((h) => h.textContent?.trim())).toEqual([
      'Datos fiscales y facturación',
      'Direcciones',
      'Responsable y origen',
      'Segmentos',
      'Preferencias y permisos de contacto',
      'Ficha de datos',
    ]);
    expect(el.querySelector('[aria-label="Editar contacto"]')).toBeNull();
    expect(headers().some((h) => h.textContent?.trim() === 'Contacto')).toBeFalse();
  });

  it('«Responsable y origen» holds the owner and the origin selector, without «Cliente desde»', () => {
    const group = Array.from(el.querySelectorAll('app-customer-profile-side-group')).find(
      (node) => node.getAttribute('title') === 'Responsable y origen',
    )!;
    expect(group.textContent).toContain('Sin asignar');
    expect(group.querySelector('app-selector')).not.toBeNull();
    expect(selectorByLabel('Origen').nativeElement.closest('app-customer-profile-side-group')).toBe(group);
    expect(el.textContent).not.toContain('Cliente desde');
    expect(headers().some((h) => h.textContent?.trim() === 'Origen del cliente')).toBeFalse();
  });

  it('«Responsable y origen» shows the owner selector when the user can assign', async () => {
    store.canAssign.set(true);
    await settle();
    const group = Array.from(el.querySelectorAll('app-customer-profile-side-group')).find(
      (node) => node.getAttribute('title') === 'Responsable y origen',
    )!;
    expect(group.querySelector('app-store-user-select')).not.toBeNull();
    expect(group.querySelector('app-selector')).not.toBeNull();
  });

  it('«Datos fiscales» has no «Documento» row but keeps the fiscal rows and the pencil', () => {
    const group = Array.from(el.querySelectorAll('app-customer-profile-side-group')).find(
      (node) => node.getAttribute('title') === 'Datos fiscales y facturación',
    )!;
    const labels = Array.from(group.querySelectorAll('dt')).map((dt) => dt.textContent?.trim());
    expect(labels).not.toContain('Documento');
    expect(labels).toContain('Régimen tributario');
    expect(labels).toContain('Código CIIU');
    expect(labels).toContain('Agente retenedor');
    expect(labels).toContain('Dirección de facturación');
    expect(group.querySelector('[aria-label="Editar datos fiscales"]')).not.toBeNull();
  });

  it('on desktop Datos fiscales, Direcciones and Responsable start open; Segmentos and Preferencias start collapsed', () => {
    const state = (title: string) => groupHeader(title).getAttribute('aria-expanded');
    expect(state('Datos fiscales y facturación')).toBe('true');
    expect(state('Direcciones')).toBe('true');
    expect(state('Responsable y origen')).toBe('true');
    expect(state('Segmentos')).toBe('false');
    expect(state('Preferencias y permisos de contacto')).toBe('false');
    expect(state('Ficha de datos')).toBe('false');
  });

  it('changes a consent through the store', async () => {
    selectorByLabel('WhatsApp').triggerEventHandler('valueChange', 'opted_in');
    expect(store.setConsent).toHaveBeenCalledOnceWith('whatsapp', 'opted_in');
  });

  describe('Permisos de comunicación', () => {
    it('shows the source of the last change and loads the history on demand', async () => {
      expect(el.textContent).toContain('Publicidad inteligente');
      expect(el.textContent).toContain('Último cambio: Punto de venta');
      expect(store.consentHistory).not.toHaveBeenCalled();
      el.querySelector<HTMLButtonElement>('[data-testid="consent-history-toggle"]')!.click();
      await settle();
      await settle();

      expect(store.consentHistory).toHaveBeenCalledTimes(1);
      const history = el.querySelector('[data-testid="consent-history"]')!.textContent ?? '';
      expect(history).toContain('WhatsApp');
      expect(history).toContain('No acepta');
      expect(history).toContain('Respondió una palabra de baja por WhatsApp');
      expect(history).toContain('El cliente');
    });

    it('changes the smart ads permission through the store', () => {
      const adsSelector = selectorByLabel('Publicidad inteligente');
      adsSelector.triggerEventHandler('valueChange', 'opted_out');
      expect(store.setConsent).toHaveBeenCalledOnceWith('ai_ads', 'opted_out');
    });

    it('closes the history when switching customer', async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="consent-history-toggle"]')!.click();
      await settle();
      store.customerId.set(8);
      await settle();
      expect(el.querySelector('[data-testid="consent-history"]')).toBeNull();
    });
  });

  it('collapses a group from its header', async () => {
    const header = headers()[0];
    expect(header.getAttribute('aria-expanded')).toBe('true');
    header.click();
    await settle();
    expect(header.getAttribute('aria-expanded')).toBe('false');
  });

  it('starts collapsed when collapsedByDefault is true', async () => {
    const collapsed = TestBed.createComponent(CustomerProfileSidebarComponent);
    collapsed.componentRef.setInput('collapsedByDefault', true);
    collapsed.detectChanges();
    await collapsed.whenStable();
    const opened = Array.from(
      (collapsed.nativeElement as HTMLElement).querySelectorAll('button[aria-expanded="true"]'),
    );
    expect(opened.length).toBe(0);
  });

  it('shows a spinner while the first load runs', async () => {
    store.customer.set(null);
    store.customerLoading.set(true);
    await settle();
    expect(el.querySelector('app-spinner')).not.toBeNull();
    expect(headers().length).toBe(0);
  });

  describe('r2 H5 · a rejected change goes back to the stored value', () => {
    const flushAll = async () => {
      await new Promise<void>((resolve) => setTimeout(resolve));
      await settle();
    };
    const selectorValue = (label: string) => selectorByLabel(label).componentInstance.value();

    it('consent: the selector shows the stored consent again when the patch fails', async () => {
      // The store keeps the profile as it was (rejected change).
      selectorByLabel('WhatsApp').triggerEventHandler('valueChange', 'opted_out');
      await flushAll();
      expect(store.setConsent).toHaveBeenCalledOnceWith('whatsapp', 'opted_out');
      expect(selectorValue('WhatsApp')).toBe('unknown');
    });

    it('consent: a saved change stays', async () => {
      store.setConsent.and.callFake(async () => {
        store.profile.set({
          source: null,
          ad_origin: null,
          owner: null,
          consents: { whatsapp: 'opted_out', sms: 'unknown', email: 'opted_in', updated_at: null },
        });
      });
      selectorByLabel('WhatsApp').triggerEventHandler('valueChange', 'opted_out');
      await flushAll();
      expect(selectorValue('WhatsApp')).toBe('opted_out');
    });

    it('source: the selector goes back to «Sin origen» when the patch fails', async () => {
      const source = selectorByLabel('Origen');
      source.triggerEventHandler('valueChange', 'referral');
      await flushAll();
      expect(store.patch).toHaveBeenCalledOnceWith({ source: 'referral' });
      expect(source.componentInstance.value()).toBe('');
    });

    it('owner: the shown owner goes back to the stored one when the change fails', async () => {
      store.setOwner.and.resolveTo();
      const component = fixture.componentInstance as unknown as {
        onOwner(id: number | null): Promise<void>;
        ownerModel(): number | null;
      };
      await component.onOwner(42);
      expect(store.setOwner).toHaveBeenCalledOnceWith(42);
      expect(component.ownerModel()).toBeNull();
    });
  });

  it('r2 H9 · switching customer forgets the segment picked and the open modals', async () => {
    const component = fixture.componentInstance as unknown as {
      segmentPick: { set(v: number | null): void; (): number | null };
      newSegment: { set(v: string): void; (): string };
      fiscalModalOpen: { set(v: boolean): void; (): boolean };
      locationsModalOpen: { set(v: boolean): void; (): boolean };
    };
    component.segmentPick.set(3);
    component.newSegment.set('VIP');
    component.fiscalModalOpen.set(true);
    component.locationsModalOpen.set(true);
    store.customerId.set(8);
    await settle();
    expect(component.segmentPick()).toBeNull();
    expect(component.newSegment()).toBe('');
    expect(component.fiscalModalOpen()).toBeFalse();
    expect(component.locationsModalOpen()).toBeFalse();
  });

  describe('r5 review', () => {
    it('H6 · shows the ad date in the store timezone', async () => {
      const at = '2026-12-01T20:00:00.000Z';
      timezone.set('Asia/Tokyo');
      store.profile.set({
        source: null,
        owner: null,
        consents: { whatsapp: 'unknown', sms: 'unknown', email: 'unknown', ai_ads: 'unknown', updated_at: null, source: null },
        ad_origin: { ad_id: 1, source_id: 'A1', headline: 'Promo', source_url: null, campaign_name: null, at },
      });
      await settle();
      const expected = new Intl.DateTimeFormat('es-CO', {
        timeZone: 'Asia/Tokyo',
        day: 'numeric',
        month: 'short',
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date(at));
      expect(el.textContent).toContain('Llegó por el anuncio Promo');
      expect(el.textContent).toContain(expected);
    });

    it('H8 · labels a raw RUT responsibility code such as 48', async () => {
      store.customer.set({ ...CUSTOMER, fiscal_responsibilities: ['48'] });
      await settle();
      const badge = el.querySelector('app-badge[title]');
      expect(badge?.getAttribute('title')).toBe('Responsable del impuesto sobre las ventas (IVA)');
    });

    it('H16 · saveFiscal closes the modal only when the save succeeds', async () => {
      const component = fixture.componentInstance as unknown as {
        fiscalModalOpen: { set(v: boolean): void; (): boolean };
        saveFiscal(payload: CreateCustomerRequest): Promise<void>;
      };
      const payload = { tax_regime: 'COMUN', fiscal_responsibilities: ['O-48'] } as CreateCustomerRequest;

      store.updateCustomer.and.resolveTo(false);
      component.fiscalModalOpen.set(true);
      await component.saveFiscal(payload);
      expect(store.updateCustomer).toHaveBeenCalledOnceWith(payload);
      expect(component.fiscalModalOpen()).toBeTrue();

      store.updateCustomer.and.resolveTo(true);
      await component.saveFiscal(payload);
      expect(component.fiscalModalOpen()).toBeFalse();
    });

    it('H16 · creates a segment with the trimmed name and clears the field', async () => {
      store.canManageSegments.set(true);
      await settle();
      const component = fixture.componentInstance as unknown as {
        newSegment: { set(v: string): void; (): string };
      };
      component.newSegment.set('  VIP  ');
      await settle();
      button('Crear y agregar').click();
      await settle();
      await settle();
      expect(store.createSegment).toHaveBeenCalledOnceWith('VIP');
      expect(component.newSegment()).toBe('');
    });

    it('H17 · pencil buttons have a 44 px touch target on mobile', () => {
      const pencil = el.querySelector('[aria-label="Editar datos fiscales"]') as HTMLButtonElement;
      expect(pencil.classList).toContain('min-h-11');
      expect(pencil.classList).toContain('min-w-11');
    });
  });
});

describe('CustomerProfileSidebarComponent — conexión con el modal (QUI-1267)', () => {
  it('difiere la dirección y la entrega al store junto con el cliente', async () => {
    const store = createStoreMock();
    await TestBed.configureTestingModule({
      imports: [CustomerProfileSidebarComponent],
      providers: [
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => Promise.resolve(null), format: (v: number) => String(v) },
        },
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { hasPermission: () => false } },
        { provide: ImportHistoryApi, useValue: {} },
        { provide: CustomerProfileStore, useValue: store },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
        { provide: StoreUserLookupService, useValue: { search: () => of([]), getById: () => of(null) } },
      ],
    })
      .overrideComponent(CustomerProfileSidebarComponent, {
        remove: { imports: [CustomerModalComponent] },
        add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();
    const fixture = TestBed.createComponent(CustomerProfileSidebarComponent);
    fixture.detectChanges();
    (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLButtonElement>('[aria-label="Editar datos fiscales"]')!
      .click();
    fixture.detectChanges();
    const modal = fixture.debugElement.query(By.css('app-customer-modal'));
    expect(modal.nativeElement.deferAddressSave).toBeTrue();
    expect(modal.nativeElement.nameOnlyRequired).toBeTrue();

    const edit = { existingAddressId: 1, dto: { municipality_code: '11001' } };
    modal.triggerEventHandler('addressEdit', edit);
    modal.triggerEventHandler('save', { first_name: 'Ana' });
    await fixture.whenStable();
    expect(store.updateCustomer).toHaveBeenCalledOnceWith({ first_name: 'Ana' }, edit);
  });
});
