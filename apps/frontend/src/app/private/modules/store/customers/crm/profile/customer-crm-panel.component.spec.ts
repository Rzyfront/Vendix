import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { StoreUserSelectComponent, ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { VendixAccountBlockComponent } from '../../../platform-crm/vendix-account-block.component';
import { OpportunityFormModalComponent } from '../pipeline/opportunity-form-modal.component';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CrmService } from '../shared/crm.service';
import {
  CrmBoard,
  CrmPerson,
  CrmPipeline,
  CrmStage,
  CrmTask,
  CrmTasksPage,
  CrmTimelineItem,
  CustomerCrmProfile,
} from '../shared/crm.interface';
import { CrmTagsManagerModalComponent } from '../shared/crm-tags-manager-modal.component';
import { TaskCompleteModalComponent } from '../shared/task-complete-modal.component';
import { TaskFormModalComponent } from '../shared/task-form-modal.component';
import type { CrmEmailListItem } from '../inbox/crm-inbox.interface';
import { CustomerCrmPanelComponent } from './customer-crm-panel.component';

const stage = (id: number, pipeline_id: number, name: string): CrmStage => ({
  id,
  pipeline_id,
  name,
  kind: 'open',
  probability: null,
  color: '#3b82f6',
});

const PIPELINES: CrmPipeline[] = [
  { id: 1, name: 'Mayoristas', is_default: false, stages: [stage(10, 1, 'Contacto')] },
  { id: 2, name: 'Ventas', is_default: true, stages: [stage(20, 2, 'Prospecto')] },
];

const CARLA: CrmPerson = { id: 5, first_name: 'Carla', last_name: 'Ruiz' };

const profile = (customer: CrmPerson | null = CARLA): CustomerCrmProfile => ({
  customer,
  owner: null,
  source: null,
  stage: null,
  last_contact_at: null,
  consents: { whatsapp: 'unknown', sms: 'unknown', email: 'unknown', ai_ads: 'unknown', updated_at: null, source: 'pos' },
  tags: [],
  open_tasks: 0,
  overdue_tasks: 0,
  open_opportunities: { count: 0, amount: '0' },
  rfm: {
    period_days: 365,
    recency_days: null,
    frequency: 0,
    monetary: '0',
    last_purchase_at: null,
    scores: null,
    segment: null,
    description: null,
  },
});

const emptyBoard = (pipelineId: number): CrmBoard => ({
  pipeline: { id: pipelineId, name: 'x', is_default: false },
  pipelines: [],
  stages: [],
  truncated: false,
});

/** The stubbed `<app-crm-opportunity-form-modal>` receives its bindings as DOM properties. */
interface FormModalElement extends HTMLElement {
  isOpen: boolean;
  presetCustomer: CrmPerson | null;
  lockCustomer: boolean;
  pipelines: CrmPipeline[];
  presetPipelineId: number | null;
}

describe('CustomerCrmPanelComponent', () => {
  let crm: jasmine.SpyObj<CrmService>;
  let fixture: ComponentFixture<CustomerCrmPanelComponent>;
  let canManage: boolean;
  let canReadInbox: boolean;
  let emailsResponse: () => ReturnType<CrmService['customerEmails']>;
  let timelineItems: CrmTimelineItem[];
  let pendingTasks: CrmTask[];

  const host = () => fixture.nativeElement as HTMLElement;
  const text = () => host().textContent ?? '';
  const formModal = () =>
    host().querySelector('app-crm-opportunity-form-modal') as FormModalElement | null;
  const newOpportunityButton = () =>
    Array.from(host().querySelectorAll('app-button')).find((button) =>
      button.textContent?.includes('Nueva oportunidad'),
    );

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function render(customer: CrmPerson | null = CARLA): Promise<void> {
    crm = jasmine.createSpyObj<CrmService>('CrmService', [
      'profile',
      'notes',
      'tags',
      'customerSegments',
      'tasks',
      'pipelines',
      'board',
      'timeline',
      'createOpportunity',
      'customerEmails',
      'consentHistory',
    ]);
    crm.consentHistory.and.returnValue(
      of([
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
    );
    crm.profile.and.returnValue(of(profile(customer)));
    crm.notes.and.returnValue(of([]));
    crm.tags.and.returnValue(of([]));
    crm.customerSegments.and.returnValue(of({ customer_id: 5, tags: [], segments: [] }));
    crm.tasks.and.returnValue(
      of({ data: pendingTasks, total: pendingTasks.length, page: 1, totalPages: 1 } as unknown as CrmTasksPage),
    );
    crm.pipelines.and.returnValue(of(PIPELINES));
    crm.board.and.callFake((query) => of(emptyBoard(query.pipeline_id ?? 0)));
    crm.timeline.and.returnValue(
      of({ data: timelineItems, meta: { has_more: false, next_before: null } }),
    );
    crm.customerEmails.and.returnValue(emailsResponse());

    await TestBed.configureTestingModule({
      imports: [CustomerCrmPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CrmService, useValue: crm },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        { provide: CrmSegmentsService, useValue: { segments: () => of([]) } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (value: number) => String(value) },
        },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => canManage,
            hasPermission: (name: string) =>
              canManage || name === 'store:crm_pipeline:read' || (canReadInbox && name === 'store:crm_inbox:read'),
            userId: () => 7,
            userName: () => 'Ana',
            userStore: () => null,
          },
        },
      ],
    })
      .overrideComponent(CustomerCrmPanelComponent, {
        remove: {
          imports: [
            OpportunityFormModalComponent,
            TaskFormModalComponent,
            TaskCompleteModalComponent,
            CrmTagsManagerModalComponent,
            VendixAccountBlockComponent,
            StoreUserSelectComponent,
          ],
        },
        add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(CustomerCrmPanelComponent);
    fixture.componentRef.setInput('customerId', 5);
    await settle();
  }

  beforeEach(() => {
    canManage = true;
    canReadInbox = false;
    emailsResponse = () => of({ data: [], total: 0 });
    timelineItems = [];
    pendingTasks = [];
  });

  describe('Permisos de comunicación', () => {
    it('shows the source of the last change and loads the history on demand', async () => {
      await render();

      expect(text()).toContain('Publicidad inteligente');
      expect(text()).toContain('Último cambio: Punto de venta');
      expect(crm.consentHistory).not.toHaveBeenCalled();
      host().querySelector<HTMLButtonElement>('[data-testid="consent-history-toggle"]')!.click();
      await settle();

      expect(crm.consentHistory).toHaveBeenCalledWith(5);
      const history = host().querySelector('[data-testid="consent-history"]')!.textContent ?? '';
      expect(history).toContain('WhatsApp');
      expect(history).toContain('No acepta');
      expect(history).toContain('Respondió una palabra de baja por WhatsApp');
      expect(history).toContain('El cliente');
    });
  });

  describe('Tablero: nueva oportunidad', () => {
    it('shows one "Nueva oportunidad" button and no stage picker that creates on the spot', async () => {
      await render();

      expect(newOpportunityButton()).toBeDefined();
      expect(text()).not.toContain('Ubicar en la etapa');
      expect(text()).not.toContain('Agregar al tablero');
      expect(formModal()?.isOpen).toBeFalse();
    });

    it('opens the pipeline form with the customer fixed and the default pipeline, without creating anything', async () => {
      await render();

      newOpportunityButton()!.querySelector('button')!.click();
      await settle();

      const modal = formModal()!;
      expect(modal.isOpen).toBeTrue();
      expect(modal.presetCustomer).toEqual(CARLA);
      expect(modal.lockCustomer).toBeTrue();
      expect(modal.pipelines).toEqual(PIPELINES);
      expect(modal.presetPipelineId).toBe(2);
      expect(crm.createOpportunity).not.toHaveBeenCalled();
    });

    it('fixes the customer by id when the profile has no name for it', async () => {
      await render(null);

      expect(formModal()!.presetCustomer).toEqual({ id: 5, first_name: null, last_name: null });
    });

    it('refreshes the board, profile and timeline after the form saves', async () => {
      await render();
      const boards = crm.board.calls.count();
      const profiles = crm.profile.calls.count();
      const timelines = crm.timeline.calls.count();

      formModal()!.dispatchEvent(new CustomEvent('saved'));
      await settle();

      expect(crm.board.calls.count()).toBeGreaterThan(boards);
      expect(crm.profile.calls.count()).toBeGreaterThan(profiles);
      expect(crm.timeline.calls.count()).toBeGreaterThan(timelines);
      expect(crm.createOpportunity).not.toHaveBeenCalled();
    });

    it('without permission to manage the pipeline there is no button nor form', async () => {
      canManage = false;
      await render();

      expect(newOpportunityButton()).toBeUndefined();
      expect(formModal()).toBeNull();
    });
  });

  describe('Correos recibidos (QUI-1198)', () => {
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
    const section = () =>
      Array.from(host().querySelectorAll('app-customer-section')).find(
        (node) => node.getAttribute('title') === 'Correos recibidos',
      ) as HTMLElement | undefined;
    const links = () => Array.from(section()!.querySelectorAll('a')) as HTMLAnchorElement[];

    beforeEach(() => {
      canManage = false;
      canReadInbox = true;
    });

    it('lists the latest emails of this customer, each linked to that email in the Bandeja', async () => {
      emailsResponse = () =>
        of({
          data: [
            email(),
            email({
              id: 41,
              conversation_id: 9,
              subject: null,
              status: 'bounced',
              status_reason: 'La dirección de correo no existe.',
              is_automatic: false,
              origin: 'direct',
              attachments_count: 2,
            }),
          ],
          total: 12,
        });
      await render();

      expect(crm.customerEmails).toHaveBeenCalledWith(5, 5);
      const body = section()!.textContent ?? '';
      expect(body).toContain('Pedido creado');
      expect(body).toContain('Entregado');
      expect(body).toContain('Automático');
      expect(body).toContain('Notificación');
      expect(body).toContain('Sin asunto');
      expect(body).toContain('Rebotado');
      expect(body).toContain('La dirección de correo no existe.');
      const [first] = links();
      // r6 H12: the conversation and the email itself (its detail opens).
      expect(first.getAttribute('href')).toBe('/admin/customers/inbox?c=9&m=40');
      const all = links().find((link) => link.textContent?.includes('Ver todos'))!;
      expect(all.textContent).toContain('Ver todos (12) en Correos enviados');
      expect(all.getAttribute('href')).toBe('/admin/customers/inbox/emails?customer=5');
    });

    it('r4 H8: shows the date in the store time zone, like the detail and «Correos enviados»', async () => {
      emailsResponse = () => of({ data: [email()], total: 1 });
      await render();

      // 15:00:01 UTC is 10:00 in Bogotá.
      expect(section()!.textContent).toContain('08/12/2026 10:00');
    });

    it('r4 H4: the late answer of the previous customer neither shows its emails nor ends the loading of the new one', async () => {
      const first = new Subject<{ data: CrmEmailListItem[]; total: number }>();
      const second = new Subject<{ data: CrmEmailListItem[]; total: number }>();
      const answers = [first, second];
      emailsResponse = () => answers.shift()!.asObservable();
      await render();
      crm.customerEmails.and.callFake(() => answers.shift()!.asObservable());

      fixture.componentRef.setInput('customerId', 6);
      await settle();
      first.next({ data: [email({ subject: 'Correo de otro cliente' })], total: 1 });
      first.complete();
      await settle();

      expect(section()!.querySelector('[role="status"]')).not.toBeNull();
      expect(section()!.textContent).not.toContain('Correo de otro cliente');
      expect(section()!.textContent).not.toContain('Aún no le has enviado correos.');

      second.next({ data: [email({ subject: 'Correo de este cliente' })], total: 1 });
      second.complete();
      await settle();

      expect(section()!.querySelector('[role="status"]')).toBeNull();
      expect(section()!.textContent).toContain('Correo de este cliente');
    });

    it('r6 H12: no «Ver todos» when the profile already lists every email', async () => {
      emailsResponse = () => of({ data: [email(), email({ id: 41 })], total: 2 });
      await render();

      expect(links()).toHaveSize(2);
      expect(links().some((link) => link.textContent?.includes('Ver todos'))).toBeFalse();
    });

    it('shows the empty state without a «Ver todos» link when the customer has no emails', async () => {
      canManage = true;
      await render();

      expect(section()!.textContent).toContain('Aún no le has enviado correos.');
      expect(links().some((link) => link.textContent?.includes('Ver todos'))).toBeFalse();
    });

    it('r9 H8: an advisor without «assign» is told they only see emails of conversations assigned to them', async () => {
      await render();

      expect(crm.customerEmails).toHaveBeenCalled();
      expect(section()!.textContent).toContain('Solo ves los correos de conversaciones asignadas a ti.');
      expect(section()!.querySelector('[data-testid="customer-emails-empty"]')?.textContent).toContain(
        'No hay correos en conversaciones asignadas a ti.',
      );
      expect(section()!.textContent).not.toContain('Aún no le has enviado correos.');
    });

    it('shows the error with a retry that loads the emails again', async () => {
      emailsResponse = () => throwError(() => new Error('boom'));
      await render();

      expect(section()!.querySelector('[role="alert"]')).not.toBeNull();
      const calls = crm.customerEmails.calls.count();
      crm.customerEmails.and.returnValue(of({ data: [email()], total: 1 }));
      const retry = Array.from(section()!.querySelectorAll('app-button')).find((button) =>
        button.textContent?.includes('Reintentar'),
      )!;
      retry.querySelector('button')!.click();
      await settle();

      expect(crm.customerEmails.calls.count()).toBe(calls + 1);
      expect(section()!.querySelector('[role="alert"]')).toBeNull();
      expect(section()!.textContent).toContain('Pedido creado');
    });

    it('without access to the Bandeja there is no section nor request', async () => {
      canReadInbox = false;
      await render();

      expect(section()).toBeUndefined();
      expect(crm.customerEmails).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1221 · completed task with its outcome and the follow-up', () => {
    const ana: CrmPerson = { id: 7, first_name: 'Ana', last_name: null };
    const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

    it('the activity shows the completed task with its outcome and the follow-up that came from it', async () => {
      timelineItems = [
        {
          type: 'task',
          at: '2026-10-31T09:00:01Z',
          title: 'Enviar cotización',
          summary: 'Viene de «Primera llamada»',
          status: 'pending',
          due_at: '2026-11-03T14:00:00Z',
          amount: null,
          currency: null,
          ref: { kind: 'task', id: 63 },
          actor: ana,
          event: 'created',
          previous_task: { id: 62, title: 'Primera llamada' },
        },
        {
          type: 'task',
          at: '2026-10-31T09:00:00Z',
          title: 'Tarea completada: Primera llamada',
          summary: 'Resultado: Le interesa el plan anual',
          status: 'done',
          amount: null,
          currency: null,
          ref: { kind: 'task', id: 62 },
          actor: ana,
          event: 'completed',
          outcome_note: 'Le interesa el plan anual',
        },
        {
          type: 'message',
          at: '2026-10-30T12:00:00Z',
          title: 'Mensaje recibido por whatsapp',
          summary: 'Hola, ¿me envían el plan?',
          status: 'received',
          amount: null,
          currency: null,
          ref: { kind: 'message', id: 7 },
          actor: null,
        },
      ];
      await render();
      const content = text();
      const order = [
        'Enviar cotización',
        'Viene de «Primera llamada»',
        'Tarea completada: Primera llamada',
        'Resultado: Le interesa el plan anual',
        'Mensaje recibido por whatsapp',
      ].map((fragment) => content.indexOf(fragment));
      expect(order.every((index) => index >= 0)).toBeTrue();
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      // Statuses in Spanish and the due date in the store time zone, never raw.
      const badges = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('app-badge'),
      ).map((badge) => badge.textContent?.trim());
      expect(badges).toContain('Pendiente');
      expect(badges).toContain('Completada');
      expect(badges).not.toContain('done');
      expect(badges).not.toContain('pending');
      expect(content).toContain('Vence 03/11/2026 09:00');
      expect(content).not.toContain('2026-11-03T14:00');
    });

    it('a pending follow-up says which task it came from', async () => {
      pendingTasks = [
        {
          id: 63,
          title: 'Enviar cotización',
          description: null,
          status: 'pending',
          due_at: null,
          is_overdue: false,
          completed_at: null,
          customer: CARLA,
          assigned_user: ana,
          created_by: ana,
          opportunity: null,
          previous_task: { id: 62, title: 'Primera llamada', status: 'done' },
          conversation_id: null,
          created_at: '2026-10-31T09:00:01Z',
        },
      ];
      await render();
      expect(text()).toContain('Viene de «Primera llamada»');
    });
  });
});
