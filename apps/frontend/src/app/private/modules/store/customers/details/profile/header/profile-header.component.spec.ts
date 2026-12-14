import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { CrmTagsManagerModalComponent } from '../../../crm/shared/crm-tags-manager-modal.component';
import { CustomerProfileStore } from '../customer-profile.store';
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
};

type Profile = {
  stage: { id: number; name: string } | null;
  tags: { id: number; name: string }[];
};

/** QUI-1219 S1 · Header rendered: identity, stage, CRM error and indicators. */
describe('CustomerProfileHeaderComponent', () => {
  let fixture: ComponentFixture<CustomerProfileHeaderComponent>;

  async function setup(
    opts: {
      canUpdate?: boolean;
      canReadPipeline?: boolean;
      error?: string | null;
      pendingBalance?: number | null;
      nextBooking?: null | undefined;
    } = {},
  ) {
    const customer = signal<Record<string, unknown> | null>({
      id: 5,
      first_name: 'Ana',
      document_type: 'NIT',
      document_number: '900123',
      verification_digit: '7',
    });
    const profile = signal<Profile | null>({
      stage: { id: 3, name: 'Contactado' },
      tags: [{ id: 1, name: 'VIP' }],
    });
    const store = {
      customer,
      profile,
      customerLoading: signal(false),
      customerError: signal<string | null>(null),
      displayName: signal('Ana'),
      initials: signal('A'),
      saving: signal(false),
      loading: signal(false),
      error: signal<string | null>(opts.error ?? null),
      canUpdate: signal(opts.canUpdate ?? true),
      canReadPipeline: signal(opts.canReadPipeline ?? true),
      canManageSegments: signal(false),
      stageOptions: signal([
        { value: 3, label: 'Contactado' },
        { value: 4, label: 'Ganado' },
      ]),
      indicators: signal({
        total_spend: 1000,
        last_order_date: null,
        last_order_total: null,
        total_orders: 2,
        pending_balance: opts.pendingBalance === undefined ? 50 : opts.pendingBalance,
        next_booking: 'nextBooking' in opts ? opts.nextBooking : null,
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
    };
    await TestBed.configureTestingModule({
      imports: [CustomerProfileHeaderComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CustomerProfileStore, useValue: store },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (value: number) => String(value) },
        },
      ],
    })
      .overrideComponent(CustomerProfileHeaderComponent, {
        remove: { imports: [CrmTagsManagerModalComponent] },
        add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(CustomerProfileHeaderComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    return { store, state: fixture.componentInstance as unknown as HeaderState };
  }

  const host = () => fixture.nativeElement as HTMLElement;
  const q = (testId: string) => host().querySelector(`[data-testid="${testId}"]`);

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
  });
});
