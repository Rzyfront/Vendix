import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { VendixAccountBlockComponent } from '../../../../platform-crm/vendix-account-block.component';
import type { CrmEmailListItem } from '../../../crm/inbox/crm-inbox.interface';
import { CrmPerson, CustomerCrmProfile } from '../../../crm/shared/crm.interface';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerProfileSummaryComponent } from './profile-summary.component';

const CARLA: CrmPerson = { id: 5, first_name: 'Carla', last_name: 'Ruiz' };

const profile = (): CustomerCrmProfile =>
  ({
    customer: CARLA,
    owner: null,
    source: null,
    stage: null,
    last_contact_at: null,
    consents: { whatsapp: 'unknown', sms: 'unknown', email: 'unknown', updated_at: null },
    tags: [],
    open_tasks: 3,
    overdue_tasks: 1,
    open_opportunities: { count: 2, amount: '500' },
    rfm: {
      period_days: 365,
      recency_days: 4,
      frequency: 6,
      monetary: '900',
      last_purchase_at: null,
      scores: { r: 5, f: 4, m: 4 },
      segment: 'Campeones',
      description: 'Compran seguido y gastan bien.',
    },
  }) as unknown as CustomerCrmProfile;

const email = (overrides: Partial<CrmEmailListItem> = {}): CrmEmailListItem => ({
  id: 40,
  conversation_id: 9,
  to_address: 'carla@correo.com',
  customer: CARLA,
  subject: 'Pedido creado',
  status: 'delivered',
  status_reason_code: null,
  status_reason: null,
  origin: 'notification',
  origin_key: 'order_created',
  origin_name: null,
  template_key: 'order_created',
  is_automatic: true,
  sent_by: null,
  attachments_count: 0,
  created_at: '2026-12-08T15:00:00.000Z',
  sent_at: '2026-12-08T15:00:01.000Z',
  delivered_at: '2026-12-08T15:00:05.000Z',
  read_at: null,
  failed_at: null,
  bounced_at: null,
  ...overrides,
});

describe('CustomerProfileSummaryComponent', () => {
  let fixture: ComponentFixture<CustomerProfileSummaryComponent>;
  let store: ReturnType<typeof buildStore>;

  function buildStore() {
    return {
      customerId: signal<number | null>(5),
      profile: signal<CustomerCrmProfile | null>(profile()),
      canReadInbox: signal(true),
      canAssign: signal(true),
      canSeeVendixAccount: signal(false),
      emails: signal<CrmEmailListItem[]>([]),
      emailsTotal: signal(0),
      emailsLoading: signal(false),
      emailsError: signal<string | null>(null),
      loadEmails: jasmine.createSpy('loadEmails'),
    };
  }

  const host = () => fixture.nativeElement as HTMLElement;
  const section = () =>
    Array.from(host().querySelectorAll('app-customer-profile-side-group')).find(
      (node) => node.getAttribute('title') === 'Correos enviados',
    ) as HTMLElement | undefined;
  const links = () => Array.from(section()!.querySelectorAll('a')) as HTMLAnchorElement[];

  async function render(collapsedByDefault = false): Promise<void> {
    await TestBed.configureTestingModule({
      imports: [CustomerProfileSummaryComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: CustomerProfileStore, useValue: store },
        { provide: StoreSettingsFacade, useValue: { timezone: () => timezone } },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (value: number) => String(value) },
        },
      ],
    })
      .overrideComponent(CustomerProfileSummaryComponent, {
        remove: { imports: [VendixAccountBlockComponent] },
        add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(CustomerProfileSummaryComponent);
    fixture.componentRef.setInput('collapsedByDefault', collapsedByDefault);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  let timezone = 'America/Bogota';

  beforeEach(() => {
    store = buildStore();
    timezone = 'America/Bogota';
  });

  describe('Resumen CRM y RFM', () => {
    it('shows open tasks with the overdue ones, open opportunities and the RFM segment', async () => {
      await render();

      const content = host().textContent ?? '';
      expect(content).toContain('Resumen CRM');
      expect(content).toContain('1 vencida');
      expect(content).toContain('2 · 500');
      expect(content).toContain('Campeones');
      expect(content).toContain('R 5 · F 4 · M 4 (de 5)');
    });

    it('explains when there is no RFM segment yet', async () => {
      store.profile.set({
        ...profile(),
        rfm: { ...profile().rfm, segment: null },
      });
      await render();

      expect(host().textContent).toContain('Sin compras finalizadas en los últimos 365 días');
    });
  });

  describe('Correos enviados (QUI-1198)', () => {
    it('lists the latest emails, each linked to that email in the Bandeja', async () => {
      store.emails.set([
        email(),
        email({
          id: 41,
          subject: null,
          status: 'bounced',
          status_reason: 'La dirección de correo no existe.',
          is_automatic: false,
          origin: 'direct',
          attachments_count: 2,
        }),
      ]);
      store.emailsTotal.set(12);
      await render();

      const body = section()!.textContent ?? '';
      expect(body).toContain('Pedido creado');
      expect(body).toContain('Entregado');
      expect(body).toContain('Automático');
      expect(body).toContain('Notificación');
      expect(body).toContain('Sin asunto');
      expect(body).toContain('Rebotado');
      expect(body).toContain('La dirección de correo no existe.');
      expect(links()[0].getAttribute('href')).toBe('/admin/customers/inbox?c=9&m=40');
      const all = links().find((link) => link.textContent?.includes('Ver todos'))!;
      expect(all.textContent).toContain('Ver todos (12) en Correos enviados');
      expect(all.getAttribute('href')).toBe('/admin/customers/inbox/emails?customer=5');
    });

    it('r4 H8: shows the date in the store time zone', async () => {
      store.emails.set([email()]);
      store.emailsTotal.set(1);
      await render();

      // 15:00:01 UTC is 10:00 in Bogotá.
      expect(section()!.textContent).toContain('08/12/2026 10:00');
    });

    it('r4 H4: while loading the first answer it shows the spinner, not the empty state', async () => {
      store.emailsLoading.set(true);
      await render();

      expect(section()!.querySelector('[role="status"]')).not.toBeNull();
      expect(section()!.textContent).not.toContain('Aún no le has enviado correos.');
    });

    it('r6 H12: no «Ver todos» when the profile already lists every email', async () => {
      store.emails.set([email(), email({ id: 41 })]);
      store.emailsTotal.set(2);
      await render();

      expect(links()).toHaveSize(2);
      expect(links().some((link) => link.textContent?.includes('Ver todos'))).toBeFalse();
    });

    it('shows the empty state without a «Ver todos» link when the customer has no emails', async () => {
      await render();

      expect(section()!.textContent).toContain('Aún no le has enviado correos.');
      expect(links().some((link) => link.textContent?.includes('Ver todos'))).toBeFalse();
    });

    it('r9 H8: an advisor without «assign» is told they only see emails of conversations assigned to them', async () => {
      store.canAssign.set(false);
      await render();

      expect(section()!.textContent).toContain('Solo ves los correos de conversaciones asignadas a ti.');
      expect(section()!.querySelector('[data-testid="customer-emails-empty"]')?.textContent).toContain(
        'No hay correos en conversaciones asignadas a ti.',
      );
      expect(section()!.textContent).not.toContain('Aún no le has enviado correos.');
    });

    it('shows the error with a retry that asks the store to load the emails again', async () => {
      store.emailsError.set('boom');
      await render();

      expect(section()!.querySelector('[role="alert"]')).not.toBeNull();
      const retry = Array.from(section()!.querySelectorAll('app-button')).find((button) =>
        button.textContent?.includes('Reintentar'),
      )!;
      retry.querySelector('button')!.click();

      expect(store.loadEmails).toHaveBeenCalledTimes(1);
    });

    it('without access to the Bandeja there is no section', async () => {
      store.canReadInbox.set(false);
      await render();

      expect(section()).toBeUndefined();
    });
  });

  describe('r5', () => {
    it('H7 · on a phone every summary group starts folded and opens on tap', async () => {
      await render(true);
      const groups = Array.from(host().querySelectorAll('app-customer-profile-side-group'));
      expect(groups.length).toBeGreaterThanOrEqual(3);
      for (const group of groups) {
        expect(group.querySelector('button')!.getAttribute('aria-expanded')).toBe('false');
      }
      groups[0].querySelector('button')!.click();
      fixture.detectChanges();
      await fixture.whenStable();
      expect(groups[0].querySelector('button')!.getAttribute('aria-expanded')).toBe('true');
    });

    it('H7 · on desktop the groups start open', async () => {
      await render(false);
      const groups = Array.from(host().querySelectorAll('app-customer-profile-side-group'));
      for (const group of groups) {
        expect(group.querySelector('button')!.getAttribute('aria-expanded')).toBe('true');
      }
    });

    it('H6 · the last contact is shown in the store time zone', async () => {
      timezone = 'Asia/Tokyo';
      const last = '2026-11-02T20:30:00Z';
      store.profile.set({ ...store.profile()!, last_contact_at: last });
      await render();
      const expected = new Intl.DateTimeFormat('es-CO', {
        timeZone: 'Asia/Tokyo',
        day: 'numeric',
        month: 'short',
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date(last));
      expect(host().querySelector('[data-testid="summary-crm"]')!.textContent).toContain(expected);
    });
  });
});
