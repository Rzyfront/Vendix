import { computed, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { SelectorComponent } from '../../../../../../../shared/components';
import type { CreateCustomerRequest, Customer } from '../../../models/customer.model';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerProfileSidebarComponent } from './profile-sidebar.component';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';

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
  let timezone: ReturnType<typeof signal<string>>;

  async function settle() {
    fixture.detectChanges();
    await fixture.whenStable();
  }

  beforeEach(async () => {
    store = createStoreMock();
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

  it('renders the groups in order', () => {
    expect(headers().map((h) => h.textContent?.trim())).toEqual([
      'Contacto',
      'Datos fiscales y facturación',
      'Direcciones',
      'Preferencias y permisos de contacto',
      'Segmentos',
      'Responsable',
      'Origen del cliente',
      'Ficha de datos',
    ]);
    expect(el.textContent).toContain('ana@example.com');
  });

  it('edits the contact inline and sends only the changed fields', async () => {
    (el.querySelector('[aria-label="Editar contacto"]') as HTMLButtonElement).click();
    await settle();

    const component = fixture.componentInstance as unknown as {
      firstName: { set(v: string): void };
      phone: { set(v: string): void };
    };
    component.firstName.set('Ana María');
    component.phone.set('3009998877');
    await settle();

    button('Guardar').click();
    await settle();
    // The save resolves asynchronously; render again once it closes the form.
    await settle();

    expect(store.updateCustomer).toHaveBeenCalledOnceWith({ first_name: 'Ana María', phone: '3009998877' });
    expect(el.querySelector('[aria-label="Editar contacto"]')).not.toBeNull();
  });

  it('keeps the form open when the save fails', async () => {
    store.updateCustomer.and.resolveTo(false);
    (el.querySelector('[aria-label="Editar contacto"]') as HTMLButtonElement).click();
    await settle();
    (fixture.componentInstance as unknown as { phone: { set(v: string): void } }).phone.set('300');
    await settle();
    button('Guardar').click();
    await settle();
    expect(button('Guardar')).toBeDefined();
  });

  it('does not offer the contact pencil without update permission', async () => {
    store.canUpdate.set(false);
    await settle();
    expect(el.querySelector('[aria-label="Editar contacto"]')).toBeNull();
  });

  it('changes a consent through the store', async () => {
    const selectors = fixture.debugElement.queryAll(By.directive(SelectorComponent));
    selectors[0].triggerEventHandler('valueChange', 'opted_in');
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
      const adsSelector = fixture.debugElement
        .queryAll(By.directive(SelectorComponent))
        .find((selector) => selector.componentInstance.label() === 'Publicidad inteligente')!;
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

  it('startContactEdit expands the Contacto group when it starts collapsed (H9)', async () => {
    const collapsed = TestBed.createComponent(CustomerProfileSidebarComponent);
    collapsed.componentRef.setInput('collapsedByDefault', true);
    collapsed.detectChanges();
    await collapsed.whenStable();
    const root = collapsed.nativeElement as HTMLElement;
    const contact = () => root.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    expect(contact().getAttribute('aria-expanded')).toBe('false');
    (root.querySelector('[aria-label="Editar contacto"]') as HTMLButtonElement).click();
    collapsed.detectChanges();
    await collapsed.whenStable();
    collapsed.detectChanges();
    expect(contact().getAttribute('aria-expanded')).toBe('true');
  });

  it('does not save an empty name or a short phone (H9)', async () => {
    (el.querySelector('[aria-label="Editar contacto"]') as HTMLButtonElement).click();
    await settle();
    const component = fixture.componentInstance as unknown as {
      firstName: { set(v: string): void };
      phone: { set(v: string): void };
      saveContact(): Promise<void>;
    };
    component.firstName.set('  ');
    await settle();
    await component.saveContact();
    expect(store.updateCustomer).not.toHaveBeenCalled();
    component.firstName.set('Ana María');
    component.phone.set('300');
    await settle();
    await component.saveContact();
    expect(store.updateCustomer).not.toHaveBeenCalled();
  });

  describe('r2 H5 · a rejected change goes back to the stored value', () => {
    const flushAll = async () => {
      await new Promise<void>((resolve) => setTimeout(resolve));
      await settle();
    };
    const selectorValue = (index: number) =>
      fixture.debugElement.queryAll(By.directive(SelectorComponent))[index].componentInstance.value();

    it('consent: the selector shows the stored consent again when the patch fails', async () => {
      // The store keeps the profile as it was (rejected change).
      const selectors = fixture.debugElement.queryAll(By.directive(SelectorComponent));
      selectors[0].triggerEventHandler('valueChange', 'opted_out');
      await flushAll();
      expect(store.setConsent).toHaveBeenCalledOnceWith('whatsapp', 'opted_out');
      expect(selectorValue(0)).toBe('unknown');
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
      fixture.debugElement.queryAll(By.directive(SelectorComponent))[0].triggerEventHandler('valueChange', 'opted_out');
      await flushAll();
      expect(selectorValue(0)).toBe('opted_out');
    });

    it('source: the selector goes back to «Sin origen» when the patch fails', async () => {
      const source = fixture.debugElement
        .queryAll(By.directive(SelectorComponent))
        .find((selector) => selector.componentInstance.label() === 'Origen')!;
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
    type ContactForm = {
      legalName: { set(v: string): void };
      phone: { set(v: string): void };
      saveContact(): Promise<void>;
    };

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

    it('H16 · legal person edits the business name instead of first and last name', async () => {
      store.customer.set({ ...CUSTOMER, person_type: 'JURIDICA', legal_name: 'Acme SAS', first_name: '', last_name: '' });
      await settle();
      expect(el.textContent).toContain('Razón social');
      (el.querySelector('[aria-label="Editar contacto"]') as HTMLButtonElement).click();
      await settle();
      const labels = Array.from(el.querySelectorAll('label')).map((label) => label.textContent?.trim() ?? '');
      expect(labels.some((label) => label.startsWith('Razón social'))).toBeTrue();
      expect(labels.some((label) => label.startsWith('Apellido'))).toBeFalse();

      const component = fixture.componentInstance as unknown as ContactForm;
      component.legalName.set('   ');
      await settle();
      await component.saveContact();
      expect(store.updateCustomer).not.toHaveBeenCalled();
      expect(el.textContent).toContain('La razón social es obligatoria');

      component.legalName.set('Acme Colombia SAS');
      await settle();
      await component.saveContact();
      expect(store.updateCustomer).toHaveBeenCalledOnceWith({ legal_name: 'Acme Colombia SAS' });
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

    it('H17 · rejects a phone with letters using the backend pattern', async () => {
      (el.querySelector('[aria-label="Editar contacto"]') as HTMLButtonElement).click();
      await settle();
      const component = fixture.componentInstance as unknown as ContactForm;
      component.phone.set('12a4567');
      await settle();
      await component.saveContact();
      expect(store.updateCustomer).not.toHaveBeenCalled();
      expect(el.textContent).toContain('El teléfono solo puede contener números y los símbolos + # * ( ) -');

      component.phone.set('+57 (300) 123-4567');
      await settle();
      await component.saveContact();
      expect(store.updateCustomer).toHaveBeenCalledOnceWith({ phone: '+57 (300) 123-4567' });
    });

    it('H17 · pencil buttons have a 44 px touch target on mobile', () => {
      const pencil = el.querySelector('[aria-label="Editar contacto"]') as HTMLButtonElement;
      expect(pencil.classList).toContain('min-h-11');
      expect(pencil.classList).toContain('min-w-11');
    });
  });
});
