import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { CrmTagsManagerModalComponent } from '../../../crm/shared/crm-tags-manager-modal.component';
import { CustomerModalComponent } from '../../../components/customer-modal/customer-modal.component';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerProfileActionsComponent } from './profile-actions-bar.component';
import { CustomerProfileHeaderComponent } from './profile-header.component';

type HeaderState = {
  documentLine: () => string;
  availableTagOptions: () => { value: number; label: string }[];
  stageSelectOptions: () => { value: number; label: string }[];
  stageModel: () => number;
  onStageChange(value: string | number | null): Promise<void>;
  onTagPick(value: string | number | null): Promise<void>;
  createTag(): Promise<void>;
  newTag: { set(v: string): void; (): string };
  onTagsChanged(catalog: unknown[]): void;
  onManagerOpenChange(open: boolean): void;
  editOpen: () => boolean;
  saveEdit(payload: unknown): Promise<void>;
};

type Profile = {
  stage: { id: number; name: string } | null;
  tags: { id: number; name: string }[];
  source?: string | null;
  ad_origin?: { ad_id: number; source_id: string; headline: string | null; campaign_name: string | null } | null;
  rfm?: {
    segment: string | null;
    description: string | null;
    scores: { r: number; f: number; m: number } | null;
    period_days: number;
  };
};

/**
 * QUI-1219 S1, QUI-1250 S1/S4 · Header rendered: identity, stage, «Editar»,
 * CRM error and the indicator strip.
 */
describe('CustomerProfileHeaderComponent', () => {
  let fixture: ComponentFixture<CustomerProfileHeaderComponent>;

  async function setup(
    opts: {
      canUpdate?: boolean;
      canReadPipeline?: boolean;
      error?: string | null;
      pendingBalance?: number | null;
      nextBooking?: null | undefined;
      offersBookings?: boolean;
      profile?: Partial<Profile>;
      indicators?: Record<string, unknown>;
    } = {},
  ) {
    const customer = signal<Record<string, unknown> | null>({
      id: 5,
      first_name: 'Ana',
      state: 'active',
      document_type: 'NIT',
      document_number: '900123',
      verification_digit: '7',
    });
    const profile = signal<Profile | null>({
      stage: { id: 3, name: 'Contactado' },
      tags: [{ id: 1, name: 'VIP' }],
      ...opts.profile,
    });
    const store = {
      customerId: signal(5),
      customer,
      profile,
      customerLoading: signal(false),
      customerError: signal<string | null>(null),
      customerSaving: signal(false),
      displayName: signal('Ana'),
      initials: signal('A'),
      saving: signal(false),
      loading: signal(false),
      error: signal<string | null>(opts.error ?? null),
      canUpdate: signal(opts.canUpdate ?? true),
      canReadPipeline: signal(opts.canReadPipeline ?? true),
      canManageSegments: signal(false),
      offersBookings: signal(opts.offersBookings ?? true),
      stageOptions: signal([
        { value: 3, label: 'Contactado' },
        { value: 4, label: 'Ganado' },
      ]),
      indicators: signal({
        total_spend: 1000,
        last_order_date: null,
        last_order_total: null,
        total_orders: 2,
        average_ticket: 500,
        pending_balance: opts.pendingBalance === undefined ? 50 : opts.pendingBalance,
        next_booking: 'nextBooking' in opts ? opts.nextBooking : null,
        customer_since: null,
        last_contact_at: null,
        ...opts.indicators,
      }),
      tagCatalog: signal([
        { id: 1, name: 'VIP', group_name: null },
        { id: 2, name: 'Mayorista', group_name: 'Tipo' },
      ]),
      setStage: jasmine.createSpy('setStage').and.resolveTo(),
      reload: jasmine.createSpy('reload').and.resolveTo(),
      addTag: jasmine.createSpy('addTag').and.resolveTo(),
      removeTag: jasmine.createSpy('removeTag').and.resolveTo(),
      createTag: jasmine.createSpy('createTag').and.resolveTo(true),
      applyTagCatalog: jasmine.createSpy('applyTagCatalog'),
      afterTagsManaged: jasmine.createSpy('afterTagsManaged'),
      updateCustomer: jasmine.createSpy('updateCustomer').and.resolveTo(true),
    };
    await TestBed.configureTestingModule({
      imports: [CustomerProfileHeaderComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CustomerProfileStore, useValue: store },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (value: number) => String(value) },
        },
      ],
    })
      .overrideComponent(CustomerProfileHeaderComponent, {
        remove: {
          imports: [CrmTagsManagerModalComponent, CustomerModalComponent, CustomerProfileActionsComponent],
        },
        add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(CustomerProfileHeaderComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    return { store, state: fixture.componentInstance as unknown as HeaderState };
  }

  const host = () => fixture.nativeElement as HTMLElement;
  const q = (testId: string) => host().querySelector<HTMLElement>(`[data-testid="${testId}"]`);

  it('builds the document line with type, number and verification digit', async () => {
    await setup();
    expect(q('document')?.textContent).toContain('900123-7');
  });

  it('lists only tags the customer does not have, labeled group · name', async () => {
    const { state } = await setup();
    expect(state.availableTagOptions()).toEqual([{ value: 2, label: 'Tipo · Mayorista' }]);
  });

  describe('r1 H4 · follow-up stage', () => {
    it('offers «Sin etapa» first, so the stage can be cleared', async () => {
      const { store, state } = await setup();
      expect(state.stageSelectOptions()[0]).toEqual({ value: 0, label: 'Sin etapa' });
      await state.onStageChange('4');
      await state.onStageChange(0);
      expect(store.setStage.calls.allArgs()).toEqual([[4], [null]]);
    });

    it('goes back to the stored stage when the change is rejected', async () => {
      const { store, state } = await setup();
      // The store keeps the stored stage (3) after a failed patch.
      store.setStage.and.resolveTo();
      await state.onStageChange('4');
      expect(state.stageModel()).toBe(3);
    });

    it('without crm_pipeline:read shows the stage as text instead of an empty selector', async () => {
      await setup({ canReadPipeline: false });
      expect(host().querySelector('app-selector[label="Estado de seguimiento"]')).toBeNull();
      expect(q('stage-readonly')?.textContent).toContain('Contactado');
    });

    it('without customers:update the stage is read only', async () => {
      await setup({ canUpdate: false });
      expect(q('stage-readonly')).not.toBeNull();
    });
  });

  describe('r1 H10 · CRM error', () => {
    it('shows a one-line banner with «Reintentar» that reloads the CRM', async () => {
      const { store } = await setup({ error: 'Error de red' });
      const banner = q('crm-error');
      expect(banner?.textContent).toContain('No pudimos cargar el CRM del cliente');
      (banner?.querySelector('button') as HTMLButtonElement).click();
      expect(store.reload).toHaveBeenCalled();
    });

    it('shows no banner when the CRM loaded', async () => {
      await setup();
      expect(q('crm-error')).toBeNull();
    });
  });

  describe('r1 H8 · pending balance', () => {
    it('is shown when the API sends it', async () => {
      await setup({ pendingBalance: 50 });
      expect(q('pending-balance')).not.toBeNull();
    });

    it('is hidden without Cartera permission (null)', async () => {
      await setup({ pendingBalance: null });
      expect(q('pending-balance')).toBeNull();
      expect(q('indicators')?.textContent).not.toContain('Saldo pendiente');
    });
  });

  it('adds an existing tag and creates a new one, clearing the input', async () => {
    const { store, state } = await setup();
    await state.onTagPick('2');
    state.newTag.set('  Nuevo ');
    await state.createTag();
    expect(store.addTag).toHaveBeenCalledOnceWith(2);
    expect(store.createTag).toHaveBeenCalledOnceWith('Nuevo');
    expect(state.newTag()).toBe('');
  });

  it('applies the manager catalog and refreshes the profile once it closes after changes', async () => {
    const { store, state } = await setup();
    state.onManagerOpenChange(false);
    expect(store.afterTagsManaged).not.toHaveBeenCalled();
    state.onTagsChanged([]);
    state.onManagerOpenChange(false);
    expect(store.applyTagCatalog).toHaveBeenCalledOnceWith([]);
    expect(store.afterTagsManaged).toHaveBeenCalledTimes(1);
  });

  describe('r5 H11 · next booking', () => {
    it('says «Sin reservas» only when the API says there is none', async () => {
      await setup({ nextBooking: null });
      expect(q('next-booking')?.textContent?.trim()).toBe('Sin reservas');
    });

    it('shows «—» while it is unknown (loading or CRM failed)', async () => {
      await setup({ nextBooking: undefined });
      expect(q('next-booking')?.textContent?.trim()).toBe('—');
    });

    it('QUI-1250 · is not shown in a store that does not offer bookings', async () => {
      await setup({ offersBookings: false });
      expect(q('next-booking')).toBeNull();
      expect(q('indicators')?.textContent).not.toContain('Próxima reserva');
    });
  });

  describe('QUI-1250 S1 · identity', () => {
    it('F1/F2 · the avatar sits in a fixed 48 px circle, so it never squeezes the name', async () => {
      await setup();
      const circle = q('customer-avatar')!;
      expect(circle.classList).toContain('h-12');
      expect(circle.classList).toContain('w-12');
      expect(circle.classList).toContain('shrink-0');
      expect(circle.querySelector('app-user-avatar')).not.toBeNull();
      expect(q('customer-name')?.textContent?.trim()).toBe('Ana');
    });

    it('F4 · «Activo» is shown once, next to the name, with the person type', async () => {
      await setup();
      expect(q('customer-state')?.textContent?.trim()).toBe('Activo');
      expect(host().textContent?.match(/Activo/g)?.length).toBe(1);
      expect(q('person-type')?.textContent?.trim()).toBe('Persona natural');
    });

    it('shows the RFM segment as a badge that explains itself', async () => {
      await setup({
        profile: {
          rfm: {
            segment: 'Leales',
            description: 'Compran seguido.',
            scores: { r: 4, f: 5, m: 3 },
            period_days: 365,
          },
        },
      });
      const badge = q('rfm-segment')!;
      expect(badge.textContent?.trim()).toBe('Leales');
      // Reachable by keyboard and tap: a focusable trigger opens the tooltip.
      expect(badge.tagName).toBe('BUTTON');
      badge.focus();
      badge.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      fixture.detectChanges();
      await fixture.whenStable();
      const tooltip = document.getElementById(badge.getAttribute('aria-describedby') ?? '');
      expect(tooltip?.getAttribute('aria-hidden')).toBeNull();
      expect(tooltip?.textContent?.trim()).toBe(
        'Compran seguido. R 4 · F 5 · M 3 (de 5). Comparado con los clientes que compraron en los últimos 365 días.',
      );
    });

    it('shows no RFM badge while the customer has no segment', async () => {
      await setup({ profile: { rfm: { segment: null, description: null, scores: null, period_days: 365 } } });
      expect(q('rfm-segment')).toBeNull();
    });

    it('«Editar» opens the customer form and closes it only when the customer was saved', async () => {
      const { store, state } = await setup();
      q('edit-customer')!.querySelector('button')!.click();
      expect(state.editOpen()).toBeTrue();
      store.updateCustomer.and.resolveTo(false);
      await state.saveEdit({ first_name: 'Ana' });
      expect(state.editOpen()).toBeTrue();
      store.updateCustomer.and.resolveTo(true);
      await state.saveEdit({ first_name: 'Ana' });
      expect(store.updateCustomer).toHaveBeenCalledWith({ first_name: 'Ana' });
      expect(state.editOpen()).toBeFalse();
    });

    it('wires the form so the address is saved after the customer (QUI-1267)', async () => {
      const { store } = await setup();
      q('edit-customer')!.querySelector('button')!.click();
      fixture.detectChanges();
      const modal = fixture.debugElement.query(By.css('app-customer-modal'));
      expect(modal.nativeElement.deferAddressSave).toBeTrue();
      expect(modal.nativeElement.nameOnlyRequired).toBeTrue();

      const edit = { existingAddressId: 91, dto: { municipality_code: '05001' } };
      modal.triggerEventHandler('addressEdit', edit);
      modal.triggerEventHandler('save', { first_name: 'Ana' });
      await fixture.whenStable();
      expect(store.updateCustomer).toHaveBeenCalledOnceWith({ first_name: 'Ana' }, edit);
    });

    it('«Agregar teléfono / correo» of the contact chips opens the same form', async () => {
      const { state } = await setup();
      host().querySelector('app-customer-profile-actions')!.dispatchEvent(new Event('editRequested'));
      expect(state.editOpen()).toBeTrue();
    });

    it('without customers:update there is no «Editar»', async () => {
      await setup({ canUpdate: false });
      expect(q('edit-customer')).toBeNull();
    });
  });

  describe('QUI-1250 S4 · indicator strip', () => {
    it('shows average ticket, customer since, last contact and origin when they have data', async () => {
      await setup({
        profile: { source: 'whatsapp' },
        indicators: {
          average_ticket: 27000,
          customer_since: '2026-01-15T15:00:00Z',
          last_contact_at: '2026-12-01T15:00:00Z',
        },
      });
      expect(q('average-ticket')?.textContent).toContain('27000');
      expect(q('customer-since')?.textContent?.trim()).toBe('15/01/2026');
      // 15:00 UTC read in the store timezone (America/Bogota, UTC-5), never in the browser's.
      const expectedLastContact = new Intl.DateTimeFormat('es-CO', {
        timeZone: 'America/Bogota',
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date('2026-12-01T15:00:00Z'));
      expect(q('last-contact')?.textContent?.trim()).toBe(expectedLastContact);
      expect(q('last-contact')?.textContent).toContain('10:00');
      expect(q('origin')?.textContent?.trim()).toBe('WhatsApp');
    });

    it('hides what has no data instead of leaving an empty slot', async () => {
      await setup({ indicators: { average_ticket: null, customer_since: null, last_contact_at: null } });
      expect(q('average-ticket')).toBeNull();
      expect(q('customer-since')).toBeNull();
      expect(q('last-contact')).toBeNull();
      expect(q('origin')).toBeNull();
      expect(q('last-order')?.textContent?.trim()).toBe('—');
    });

    it('names the ad as the origin when the CRM has no source', async () => {
      await setup({
        profile: {
          source: null,
          ad_origin: { ad_id: 1, source_id: '77', headline: 'Promo verano', campaign_name: 'Diciembre' },
        },
      });
      expect(q('origin')?.textContent?.trim()).toBe('Promo verano');
      expect(q('origin')?.getAttribute('title')).toBe('Anuncio Promo verano · Campaña: Diciembre');
    });

    it('S5 · the strip comes right after the contact chips on a phone (order-3) and never wraps a value', async () => {
      await setup();
      const strip = q('indicators')!;
      expect(strip.classList).toContain('order-3');
      expect(strip.classList).toContain('overflow-x-auto');
      strip.querySelectorAll('dd').forEach((dd) => expect(dd.className).toContain('whitespace-nowrap'));
    });
  });
});
