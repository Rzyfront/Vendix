import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { TenantFacade } from '../../../../../../core/store/tenant/tenant.facade';
import { ToastService } from '../../../../../../shared/components';
import { DEFAULT_READING_PREFERENCES, panelReading } from '../../../../../../shared/utils/panel-reading.util';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { CrmEmailsService } from '../inbox/crm-emails.service';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CampaignEstimate, CampaignRecipient, CrmCampaignDetail } from '../shared/crm-segments.interface';
import { fromLocalInput, toLocalInput } from '../shared/crm.utils';
import { CampaignDetailModalComponent } from './campaign-detail-modal.component';

const campaign = (overrides: Partial<CrmCampaignDetail> = {}): CrmCampaignDetail => ({
  id: 30,
  name: 'Octubre',
  channel: 'email',
  segment_id: 4,
  template_name: null,
  template_language: null,
  template_variables: null,
  body: 'Plantilla Bienvenida',
  subject: 'Hola',
  status: 'sent',
  scheduled_at: null,
  started_at: '2026-12-01T10:00:00Z',
  finished_at: '2026-12-01T10:05:00Z',
  recipients_total: 10,
  recipients_sent: 8,
  recipients_failed: 2,
  estimated_cost: 0.01,
  created_at: '2026-12-01T09:00:00Z',
  updated_at: '2026-12-01T10:05:00Z',
  segment: { id: 4, name: 'VIP' },
  is_prepared: false,
  launched_from_id: null,
  launched_from: null,
  segment_ids: [4],
  segments: [{ id: 4, name: 'VIP' }],
  launches: [],
  email_template_id: 8,
  email_template_name: 'Bienvenida',
  metrics: {
    queued: 0,
    sent: 8,
    delivered: 6,
    read: 4,
    replied: 3,
    unread: 3,
    read_no_reply: 2,
    failed: 2,
    opted_out: 1,
    failed_by_reason: {},
  },
  ...overrides,
});

const recipient = (overrides: Partial<CampaignRecipient> = {}): CampaignRecipient => ({
  id: 1,
  status: 'read',
  error_code: null,
  sent_at: '2026-12-01T10:01:00Z',
  delivered_at: '2026-12-01T10:01:05Z',
  read_at: '2026-12-01T10:20:00Z',
  failed_at: null,
  cost_amount: null,
  conversation_id: 9,
  customer: { id: 3, first_name: 'Ana', last_name: 'Ruiz' },
  address: 'a***@correo.co',
  ...overrides,
});

describe('CampaignDetailModalComponent — email metrics (QUI-1131)', () => {
  let fixture: ComponentFixture<CampaignDetailModalComponent>;
  let api: jasmine.SpyObj<CrmSegmentsService>;
  let permissions: string[] | 'all';

  beforeEach(() => (permissions = 'all'));

  const open = async (detail: CrmCampaignDetail, rows: CampaignRecipient[] = []) => {
    api = jasmine.createSpyObj<CrmSegmentsService>('CrmSegmentsService', [
      'campaign',
      'campaignRecipients',
      'estimateCampaignRetry',
      'retryCampaign',
      'followUpCampaign',
      'campaignSendWindow',
      'estimateSavedCampaign',
      'rescheduleCampaign',
    ]);
    api.campaignSendWindow.and.returnValue(of({ allowed: true, reason: null, send_at: '2026-10-27T15:00:00Z' }));
    api.campaign.and.returnValue(of(detail));
    api.campaignRecipients.and.returnValue(of({ data: rows, total: rows.length, page: 1, totalPages: 1 }));
    await TestBed.configureTestingModule({
      imports: [CampaignDetailModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => null, getCurrentStoreId: () => null } },
        { provide: CrmSegmentsService, useValue: api },
        { provide: CurrencyFormatService, useValue: { format: (amount: number) => `$${amount}` } },
        {
          provide: CrmEmailsService,
          useValue: { preview: () => of({ html: '<p>Hola Ana</p>', inline_image_origins: [], remote_images: false }) },
        },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => permissions === 'all',
            hasPermission: (name: string) => permissions === 'all' || permissions.includes(name),
          },
        },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']) },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(CampaignDetailModalComponent);
    fixture.componentRef.setInput('campaignId', 30);
    fixture.componentRef.setInput('isOpen', true);
    await settle();
  };
  const settle = async () => {
    for (let i = 0; i < 3; i += 1) {
      fixture.detectChanges();
      await fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve));
    }
    fixture.detectChanges();
  };
  const host = () => fixture.nativeElement as HTMLElement;
  const text = () => host().textContent ?? '';
  const figures = () => Array.from(host().querySelectorAll<HTMLButtonElement>('[data-testid="campaign-figure"]'));
  /** «Enviados 8»: label and value of each figure. */
  const metrics = () =>
    Object.fromEntries(
      figures().map((button) => {
        const [label, value] = Array.from(button.querySelectorAll('span')).map((span) => span.textContent!.trim());
        return [label, Number(value)];
      }),
    );
  const press = async (label: string) => {
    const button = Array.from(host().querySelectorAll('button')).find((b) => b.textContent?.includes(label));
    expect(button).withContext(label).toBeDefined();
    button!.click();
    await settle();
  };

  it('tarjeta de fidelidad: el costo estimado de los premios sigue en los resultados (QUI-1492)', async () => {
    const card = { channel: 'loyalty_card' as const, email_template_id: null, email_template_name: null };
    await open(campaign({ ...card, prize_cost: { amount: 14000, currency: 'COP', basis: 'value' } }));
    expect(text()).toContain('Costo estimado de los premios');
    expect(text()).toContain('$14000');
  });

  it('shows the template, sent, failed, opens with their rate and unsubscribes of an email campaign', async () => {
    await open(campaign());
    expect(metrics()).toEqual(
      jasmine.objectContaining({ Enviados: 8, Fallidos: 2, Aperturas: 4, Contestaron: 3, 'Se dieron de baja': 1 }),
    );
    expect(figures().find((b) => b.textContent?.includes('Aperturas'))?.textContent).toContain('50 %');
    expect(text()).toContain('Plantilla: Bienvenida');
    expect(text()).toContain('aproximadas');
  });

  it('QUI-1395 · asks for the recipients per page the person chose', async () => {
    panelReading.set({ ...DEFAULT_READING_PREFERENCES, page_size: 50 });
    try {
      await open(campaign());
      expect(api.campaignRecipients.calls.allArgs().map((args) => args[1].limit)).toContain(50);
    } finally {
      panelReading.set(DEFAULT_READING_PREFERENCES);
    }
  });

  it('keeps «Leídos» for WhatsApp; an SMS says it does not report them', async () => {
    await open(campaign({ channel: 'whatsapp', email_template_id: null, email_template_name: null }));
    expect(metrics()['Leídos']).toBe(4);
    expect(metrics()['Contestaron']).toBe(3);
    expect(metrics()['Aperturas']).toBeUndefined();
    expect(text()).not.toContain('aproximadas');
    TestBed.resetTestingModule();
    const sms = campaign({ channel: 'sms', email_template_id: null, email_template_name: null });
    await open({ ...sms, metrics: { ...sms.metrics, read: 0, replied: 0 } });
    expect(metrics()['Leídos']).toBeUndefined();
    expect(text()).toContain('no informan si fueron leídos');
    // Vendix gets no answers by SMS: a 0 would read as a real figure (QUI-1482).
    expect(metrics()['Contestaron']).toBeUndefined();
    expect(text()).toContain('no recibe las respuestas por SMS');
    expect(host().querySelector('[data-testid="campaign-reply-rule"]')).toBeNull();
  });

  it('QUI-1198 r5 H1: a bounced recipient reads «Rebotado» and counts as failed', async () => {
    const bounced = recipient({
      status: 'bounced',
      error_code: 'bounce_no_email',
      delivered_at: null,
      read_at: null,
    });
    await open(
      campaign({
        metrics: {
          queued: 0,
          sent: 7,
          delivered: 6,
          read: 4,
          failed: 3,
          bounced: 1,
          opted_out: 0,
          failed_by_reason: { bounce_no_email: 1 },
        },
      }),
      [bounced],
    );
    expect(metrics()).toEqual(jasmine.objectContaining({ Enviados: 7, Fallidos: 3 }));
    const badge = Array.from(host().querySelectorAll('app-badge')).find((b) => b.textContent?.includes('Rebotado'));
    expect(badge).toBeDefined();
  });

  describe('QUI-1482 · seguimiento del envío', () => {
    it('dice quién lo envió, el costo confirmado y el de lo que salió, sin llamarlo real', async () => {
      await open(
        campaign({ sent_by: { id: 5, name: 'Laura Mesa', via: 'vex' }, estimated_cost: 0.5, charged_cost: 0.3, cost: 0.4 }),
      );
      const summary = host().querySelector('[data-testid="campaign-summary"]')!.textContent!;
      expect(summary).toContain('Vex, a nombre de Laura Mesa');
      expect(summary).toContain('0,5000');
      expect(summary).toContain('0,4000');
      expect(summary).toContain('El proveedor no lo informa');
      expect(summary).not.toContain('0,3000');
    });

    it('un correo con plantilla se ve como le llegó al cliente, no como el nombre de la plantilla', async () => {
      await open(campaign(), [
        recipient({ body: 'Bienvenida\n\nDarse de baja: x', email_templated: true, email_preview: true }),
      ]);
      const content = host().querySelector('[data-testid="campaign-content"]')!;
      expect(content.querySelector('app-crm-email-preview-frame')).not.toBeNull();
      expect(content.textContent).not.toContain('Darse de baja: x');
    });

    it('sin permiso para abrir el chat no pide el correo y lo explica', async () => {
      await open(campaign(), [
        recipient({ body: 'Bienvenida', email_templated: true, email_preview: false, conversation_id: null }),
      ]);
      expect(host().querySelector('app-crm-email-preview-frame')).toBeNull();
      expect(text()).toContain('necesitas permiso para abrir este chat');
    });

    it('cancelar un reintento dice que el envío conserva sus resultados', async () => {
      await open(campaign({ status: 'sending' }));
      expect(text()).toContain('Cancelar reintento');
    });

    it('tocar una cifra filtra los clientes y tocarla otra vez quita el filtro', async () => {
      await open(campaign(), [recipient()]);
      expect(text()).toContain('7 días');
      await press('Contestaron');
      expect(api.campaignRecipients.calls.mostRecent().args[1].result).toBe('replied');
      expect(figures().find((b) => b.getAttribute('aria-pressed') === 'true')?.textContent).toContain('Contestaron');
      await press('Contestaron');
      expect(api.campaignRecipients.calls.mostRecent().args[1].result).toBeUndefined();
    });

    it('muestra la primera respuesta y el chat solo si la persona puede abrirlo', async () => {
      const replied = { replied_at: '2026-12-01T11:00:00Z', reply_text: 'Quiero dos' };
      await open(campaign(), [
        recipient(replied),
        recipient({ ...replied, id: 2, conversation_id: null, reply_text: null }),
      ]);
      const rows = Array.from(host().querySelectorAll('[data-testid="campaign-recipient"]'));
      expect(rows[0].textContent).toContain('Quiero dos');
      expect(rows[0].querySelector('a[href*="/inbox?c=9"]')).not.toBeNull();
      expect(rows[0].querySelector('a[href="/admin/customers/3"]')).not.toBeNull();
      expect(rows[1].textContent).toContain('Contestó');
      expect(rows[1].querySelector('a[href*="/inbox"]')).toBeNull();
    });

    it('reintentar pide confirmar destinatarios y costo antes de enviar', async () => {
      await open(campaign({ retryable: 1 }));
      api.estimateCampaignRetry.and.returnValue(
        of({
          segment_total: 2,
          recipients: 1,
          recipients_unknown_consent: 1,
          excluded_not_retryable: 1,
          excluded_no_address: 0,
          estimated_cost: 0.01,
          max_recipients: 5000,
          channel: 'email',
        } as CampaignEstimate),
      );
      api.retryCampaign.and.returnValue(of(campaign({ status: 'sending' })));
      await press('Reintentar fallidos (1)');
      expect(text()).toContain('Volverían a fallar por el mismo motivo');
      expect(host().querySelector('[data-testid="campaign-unknown-consent"]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
        'Sin permiso registrado: 1 · también la recibe',
      );
      await press('Reintentar fallidos');
      expect(api.retryCampaign).not.toHaveBeenCalled();
      host().querySelector<HTMLInputElement>('[data-testid="campaign-confirm"]')!.click();
      await settle();
      await press('Reintentar fallidos');
      expect(api.retryCampaign).toHaveBeenCalledOnceWith(30, 0.01);
    });

    it('sin nada que se pueda reintentar no ofrece reintentar', async () => {
      await open(campaign({ retryable: 0 }));
      expect(text()).not.toContain('Reintentar fallidos');
      expect(text()).toContain('Enviar de nuevo');
    });

    it('el seguimiento ofrece solo lo permitido y manda la cantidad que se vio', async () => {
      permissions = ['store:crm_tasks:manage'];
      await open(campaign());
      api.followUpCampaign.and.returnValue(of({ created: 2, failed: 0, segment: null }));
      await press('Hacer seguimiento');
      const pick = async (label: string) => {
        const option = Array.from(host().querySelectorAll('label')).find((l) => l.textContent?.includes(label))!;
        option.querySelector('input')!.click();
        await settle();
      };
      await pick('Lo abrieron y no contestaron');
      expect(text()).not.toContain('Enviarles otra campaña');
      expect(text()).not.toContain('oportunidad por cliente');
      await pick('Crear una tarea por cliente');
      await press('Crear tareas');
      expect(api.followUpCampaign).toHaveBeenCalledOnceWith(
        30,
        jasmine.objectContaining({ group: 'read_no_reply', action: 'task', confirm_customers: 2 }),
      );
    });

    it('el seguimiento de un SMS ofrece a todos los que lo recibieron, sin hablar de respuestas', async () => {
      const detail = campaign({ channel: 'sms', email_template_id: null, email_template_name: null });
      await open({ ...detail, metrics: { ...detail.metrics, read: 0, replied: 0 } });
      await press('Hacer seguimiento');
      const options = Array.from(host().querySelectorAll('[data-testid="campaign-follow-up"] label'));
      expect(options.length).toBe(1);
      expect(options[0].textContent).toContain('Todos los que la recibieron');
      expect(options[0].querySelector('span')?.textContent?.trim()).toBe('8');
    });

    it('un correo programado con plantilla avisa que sale con el diseño vigente', async () => {
      const note = () => host().querySelector('[data-testid="campaign-template-live"]');
      const scheduled = campaign({ status: 'scheduled', scheduled_at: '2099-12-01T10:00:00Z', email_template_enabled: true });
      await open(scheduled);
      expect(note()?.textContent).toContain('sale el diseño nuevo');
      TestBed.resetTestingModule();
      await open({ ...scheduled, email_template_enabled: false });
      expect(note()).toBeNull();
    });

    it('QUI-1495: lo que falta de una campaña a medias dice cuándo sale', async () => {
      await open(campaign({ status: 'sending', recipients_pending: 4, waiting_until: '2026-10-26T12:00:00Z' }));
      const notice = host().querySelector('[data-testid="campaign-waiting"]')?.textContent?.replace(/\s+/g, ' ');
      expect(notice).toContain('los 4 mensajes que faltan salen el');
      expect(notice).toContain('26 de octubre');
    });

    it('el seguimiento no cuenta a quienes se dieron de baja, y lo dice', async () => {
      const detail = campaign();
      await open({
        ...detail,
        metrics: { ...detail.metrics, opted_out: 1, follow_up: { unread: 0, read_no_reply: 1, no_reply: 1, replied: 0 } },
      });
      await press('Hacer seguimiento');
      const option = Array.from(host().querySelectorAll('label')).find((l) => l.textContent?.includes('Lo abrieron y no contestaron'))!;
      expect(option.querySelector('span')?.textContent?.trim()).toBe('1');
      expect(text()).toContain('Quienes se dieron de baja no se incluyen');
    });
  });

  it('QUI-1492: en la tarjeta, la nueva fecha se estima otra vez y se confirma con sus premios', async () => {
    const card = campaign({
      channel: 'loyalty_card',
      status: 'scheduled',
      started_at: null,
      finished_at: null,
      recipients_sent: 0,
      scheduled_at: '2099-01-02T15:00:00Z',
      loyalty_benefit: { kind: 'double_stamp', ends_at: '2099-01-03T15:00:00Z' },
    });
    await open(card);
    api.estimateSavedCampaign.and.returnValue(
      of({
        segment_id: 4, segment_ids: [4], channel: 'loyalty_card', segment_total: 2, segments_overlap: 0, recipients: 2,
        excluded_no_consent: 0, excluded_no_address: 0, excluded_duplicate: 0, estimated_cost: 0, currency: 'USD',
        prize_cost: { amount: 1250, currency: 'COP', basis: 'value' }, benefit_ends_at: '2099-01-06T15:00:00Z',
        spend_remaining: null, exceeds_spend_limit: false, max_recipients: 5000, exceeds_max_recipients: false,
        template_verified: null, sample: null,
      } as CampaignEstimate),
    );
    api.rescheduleCampaign.and.returnValue(of(card));
    const modal = fixture.componentInstance as unknown as {
      startMoving(): void;
      setNewDate(value: string): void;
      loadEstimate(): Promise<void>;
      confirmed: { set(value: boolean): void };
      reschedule(): Promise<void>;
    };
    const summary = () => host().querySelector('[data-testid="campaign-benefit-ends"]');
    const first = toLocalInput('2099-01-05T15:00:00Z');
    const second = toLocalInput('2099-01-05T18:00:00Z');
    modal.startMoving();
    modal.setNewDate(first);
    await modal.loadEstimate();
    await settle();
    expect(api.estimateSavedCampaign).toHaveBeenCalledWith(30, fromLocalInput(first));
    expect(summary()).not.toBeNull();

    // Otra fecha: el resumen anterior ya no vale.
    modal.setNewDate(second);
    await settle();
    expect(summary()).toBeNull();
    await modal.loadEstimate();
    modal.confirmed.set(true);
    await modal.reschedule();
    expect(api.rescheduleCampaign).toHaveBeenCalledOnceWith(30, {
      scheduled_at: fromLocalInput(second)!,
      confirm_estimated_cost: 0,
      confirm_prizes: { recipients: 2, prize_cost: 1250 },
    });
  });
});
