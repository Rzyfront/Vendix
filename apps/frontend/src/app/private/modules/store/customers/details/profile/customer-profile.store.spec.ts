import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components';
import { CrmSegmentsService } from '../../crm/shared/crm-segments.service';
import { CrmService } from '../../crm/shared/crm.service';
import { CrmPerson, CrmTask, CrmTimelineItem } from '../../crm/shared/crm.interface';
import type { CrmEmailListItem } from '../../crm/inbox/crm-inbox.interface';
import { CustomersService } from '../../services/customers.service';
import { CustomerProfileStore, TaskCompleter } from './customer-profile.store';

const CARLA: CrmPerson = { id: 5, first_name: 'Carla', last_name: 'Ruiz' };

const email = (subject: string): CrmEmailListItem =>
  ({ id: 40, conversation_id: 9, subject, status: 'delivered' }) as unknown as CrmEmailListItem;

const timelineItem = (title: string): CrmTimelineItem => ({
  type: 'order',
  at: '2026-10-30T12:00:00Z',
  title,
  summary: null,
  status: null,
  amount: null,
  currency: null,
  ref: { kind: 'order', id: 1 },
  actor: null,
});

describe('CustomerProfileStore', () => {
  let store: CustomerProfileStore;
  let crm: jasmine.SpyObj<CrmService>;
  let toast: jasmine.SpyObj<ToastService>;
  let owner: boolean;
  let granted: string[] | null;
  let segmentsApi: { segments: () => unknown; createSegment: jasmine.Spy };

  const flush = () => new Promise<void>((resolve) => setTimeout(resolve));

  beforeEach(() => {
    crm = jasmine.createSpyObj<CrmService>('CrmService', [
      'profile',
      'notes',
      'tags',
      'customerSegments',
      'tasks',
      'pipelines',
      'board',
      'timeline',
      'customerEmails',
      'completeTask',
      'updateProfile',
      'createNote',
      'updateNote',
      'createTag',
      'setTags',
      'addToSegment',
    ]);
    owner = true;
    granted = null;
    crm.profile.and.returnValue(of({ customer: CARLA }) as never);
    crm.notes.and.returnValue(of([]));
    crm.tags.and.returnValue(of([]));
    crm.customerSegments.and.returnValue(of({ customer_id: 5, tags: [], segments: [] }));
    crm.tasks.and.returnValue(of({ data: [], total: 0, page: 1, totalPages: 1 }) as never);
    crm.pipelines.and.returnValue(of([]));
    crm.board.and.returnValue(of({ stages: [] }) as never);
    crm.timeline.and.returnValue(of({ data: [], meta: { has_more: false, next_before: null } }));
    crm.customerEmails.and.returnValue(of({ data: [], total: 0 }));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'warning']);
    segmentsApi = {
      segments: () => of([]),
      createSegment: jasmine.createSpy('createSegment'),
    };

    TestBed.configureTestingModule({
      providers: [
        CustomerProfileStore,
        { provide: CrmService, useValue: crm },
        { provide: CrmSegmentsService, useValue: segmentsApi },
        {
          provide: CustomersService,
          useValue: {
            getCustomer: () => of({ id: 5, first_name: 'Carla' }),
            updateCustomer: jasmine.createSpy('updateCustomer').and.returnValue(of({ id: 5 })),
            updateCustomerAddress: jasmine.createSpy('updateCustomerAddress').and.returnValue(of({ id: 1 })),
            createCustomerAddress: jasmine.createSpy('createCustomerAddress').and.returnValue(of({ id: 2 })),
          },
        },
        { provide: ToastService, useValue: toast },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => owner,
            hasPermission: (code: string) => granted === null || granted.includes(code),
            userId: () => 7,
          },
        },
      ],
    });
    store = TestBed.inject(CustomerProfileStore);
  });

  it('r4 H4: the late answer of the previous customer neither shows its emails nor ends the loading of the new one', async () => {
    const first = new Subject<{ data: CrmEmailListItem[]; total: number }>();
    const second = new Subject<{ data: CrmEmailListItem[]; total: number }>();
    const answers = [first, second];
    crm.customerEmails.and.callFake(() => answers.shift()!.asObservable());

    store.load(5);
    await flush();
    store.load(6);
    await flush();
    first.next({ data: [email('Correo de otro cliente')], total: 1 });
    first.complete();
    await flush();

    expect(store.emailsLoading()).toBeTrue();
    expect(store.emails()).toEqual([]);

    second.next({ data: [email('Correo de este cliente')], total: 1 });
    second.complete();
    await flush();

    expect(store.emailsLoading()).toBeFalse();
    expect(store.emails()[0].subject).toBe('Correo de este cliente');
  });

  it('a new customer discards the state of the previous one', async () => {
    crm.timeline.and.returnValue(
      of({ data: [timelineItem('Pedido viejo')], meta: { has_more: false, next_before: null } }),
    );
    store.load(5);
    await flush();
    expect(store.timeline().length).toBe(1);

    crm.timeline.and.returnValue(new Subject<never>().asObservable());
    store.load(6);

    expect(store.customerId()).toBe(6);
    expect(store.timeline()).toEqual([]);
    expect(store.profile()).toBeNull();
  });

  it('the latest timeline request wins over one still in flight', async () => {
    const slow = new Subject<{ data: CrmTimelineItem[]; meta: { has_more: boolean; next_before: string | null } }>();
    crm.timeline.and.returnValue(slow.asObservable());
    store.load(5);
    await flush();

    crm.timeline.and.returnValue(
      of({ data: [timelineItem('Filtrado')], meta: { has_more: false, next_before: null } }),
    );
    store.setTypes(['order']);
    await flush();
    slow.next({ data: [timelineItem('Tardío')], meta: { has_more: true, next_before: 'x' } });
    slow.complete();
    await flush();

    expect(store.timeline().map((row) => row.title)).toEqual(['Filtrado']);
    expect(store.nextBefore()).toBeNull();
    expect(store.timelineLoading()).toBeFalse();
  });

  describe('completeTask', () => {
    const task = { id: 63, title: 'Enviar cotización' } as CrmTask;

    it('does nothing when the outcome modal is dismissed', async () => {
      store.load(5);
      await flush();
      const completer: TaskCompleter = { complete: () => Promise.resolve(null) };
      const timelines = crm.timeline.calls.count();

      await store.completeTask(task, completer);

      expect(toast.success).not.toHaveBeenCalled();
      expect(crm.timeline.calls.count()).toBe(timelines);
      expect(store.completingId()).toBeNull();
    });

    it('reloads the board when the task moved an opportunity', async () => {
      crm.pipelines.and.returnValue(
        of([{ id: 2, name: 'Ventas', is_default: true, stages: [] }]) as never,
      );
      store.load(5);
      await flush();
      const completed = {
        id: 63,
        opportunity_move: { moved: true, stage: { id: 20, name: 'Prospecto' } },
      } as unknown as CrmTask;
      const completer: TaskCompleter = { complete: () => Promise.resolve(completed) };
      const boards = crm.board.calls.count();
      const timelines = crm.timeline.calls.count();

      await store.completeTask(task, completer);
      await flush();

      expect(toast.success).toHaveBeenCalledWith(
        'Tarea completada · oportunidad movida a «Prospecto»',
      );
      expect(crm.timeline.calls.count()).toBeGreaterThan(timelines);
      expect(crm.board.calls.count()).toBeGreaterThan(boards);
      expect(store.completingId()).toBeNull();
    });
  });

  describe('r1 H6 · switching customers', () => {
    type Page = { data: CrmTimelineItem[]; meta: { has_more: boolean; next_before: string | null } };

    it('a timeline answer of the previous customer is not painted while the new profile loads', async () => {
      const slowA = new Subject<Page>();
      crm.timeline.and.returnValue(slowA.asObservable());
      store.load(5);
      await flush();
      store.setTypes(['order']);
      await flush();

      const profileB = new Subject<never>();
      crm.profile.and.returnValue(profileB.asObservable());
      store.load(6);
      slowA.next({ data: [timelineItem('Pedido de A')], meta: { has_more: true, next_before: 'x' } });
      slowA.complete();
      await flush();

      expect(store.timeline()).toEqual([]);
      expect(store.nextBefore()).toBeNull();
      // Filters do not travel from one customer to the next.
      expect(store.types()).toEqual([]);
    });

    it('a profile change answered after switching does not overwrite the new customer', async () => {
      store.load(5);
      await flush();
      const answer = new Subject<unknown>();
      crm.updateProfile.and.returnValue(answer.asObservable() as never);
      const pending = store.setStage(3);

      const profileB = new Subject<never>();
      crm.profile.and.returnValue(profileB.asObservable());
      store.load(6);
      answer.next({ customer: CARLA, stage: { id: 3 } });
      answer.complete();
      await pending;

      expect(store.profile()).toBeNull();
      expect(toast.success).not.toHaveBeenCalled();
    });
  });

  describe('r1 H8 · pending balance', () => {
    it('is null when the API omits it (no Cartera permission)', async () => {
      crm.profile.and.returnValue(of({ customer: CARLA, pending_balance: null }) as never);
      store.load(5);
      await flush();
      expect(store.indicators()?.pending_balance).toBeNull();
    });

    it('is a number when the API sends it', async () => {
      crm.profile.and.returnValue(of({ customer: CARLA, pending_balance: '1500.50' }) as never);
      store.load(5);
      await flush();
      expect(store.indicators()?.pending_balance).toBe(1500.5);
    });
  });

  describe('r1 H3 · POS shortcuts permissions', () => {
    it('without POS access neither order nor quotation is offered', () => {
      owner = false;
      granted = ['store:quotations:create'];
      expect(store.canUsePos()).toBeFalse();
      expect(store.canQuote()).toBeFalse();
    });

    it('POS access alone allows the order but not the quotation', () => {
      owner = false;
      granted = ['store:pos:access'];
      expect(store.canUsePos()).toBeTrue();
      expect(store.canQuote()).toBeFalse();
    });

    it('POS access plus quotations:create allows both', () => {
      owner = false;
      granted = ['store:pos:access', 'store:quotations:create'];
      expect(store.canUsePos()).toBeTrue();
      expect(store.canQuote()).toBeTrue();
    });
  });

  describe('r2 H8 · email sent from the profile', () => {
    afterEach(() => jasmine.clock().uninstall());

    it('reloads now and again once the outbound queue logged it', async () => {
      store.load(5);
      await flush();
      jasmine.clock().install();
      crm.timeline.calls.reset();
      crm.customerEmails.calls.reset();

      store.afterEmailSent();
      expect(crm.timeline).toHaveBeenCalledTimes(1);
      expect(crm.customerEmails).toHaveBeenCalledTimes(1);

      jasmine.clock().tick(CustomerProfileStore.EMAIL_LOG_DELAY_MS);
      expect(crm.timeline).toHaveBeenCalledTimes(2);
      expect(crm.customerEmails).toHaveBeenCalledTimes(2);
    });

    it('the delayed reload never runs for another customer', async () => {
      store.load(5);
      await flush();
      jasmine.clock().install();
      store.afterEmailSent();
      store.load(6);
      crm.timeline.calls.reset();
      jasmine.clock().tick(CustomerProfileStore.EMAIL_LOG_DELAY_MS);
      expect(crm.timeline).not.toHaveBeenCalled();
    });
  });

  describe('r2 H10', () => {
    it('without a profile (loading or failed) the balance is unknown, not $0', async () => {
      crm.profile.and.returnValue(new Subject<never>() as never);
      store.load(5);
      await flush();
      expect(store.customer()).not.toBeNull();
      expect(store.indicators()?.pending_balance).toBeNull();
    });

    it('a saved note whose reload fails still counts as saved (no duplicate on retry)', async () => {
      store.load(5);
      await flush();
      crm.createNote.and.returnValue(of({ id: 1 }) as never);
      crm.notes.and.returnValue(throwError(() => new Error('network')));
      await expectAsync(store.addNote({ body: 'Llamar mañana' })).toBeResolvedTo(true);
      expect(crm.createNote).toHaveBeenCalledTimes(1);
      expect(toast.success).toHaveBeenCalledWith('Nota guardada');
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('a note that was not saved returns false', async () => {
      store.load(5);
      await flush();
      crm.createNote.and.returnValue(throwError(() => new Error('boom')));
      await expectAsync(store.addNote({ body: 'Llamar mañana' })).toBeResolvedTo(false);
      expect(toast.error).toHaveBeenCalled();
    });
  });

  it('r2 H7 · pins an existing note and reloads the notes', async () => {
    store.load(5);
    await flush();
    crm.updateNote.and.returnValue(of({}) as never);
    crm.notes.calls.reset();
    await store.setPinned(12, true);
    expect(crm.updateNote).toHaveBeenCalledOnceWith(5, 12, { is_pinned: true });
    expect(crm.notes).toHaveBeenCalledTimes(1);
  });

  describe('r2 H2 · managing email templates', () => {
    it('a seller with only crm_inbox:manage cannot manage templates', () => {
      owner = false;
      granted = ['store:crm_inbox:manage', 'store:crm_inbox:read'];
      expect(store.canMessage()).toBeTrue();
      expect(store.canManageEmailTemplates()).toBeFalse();
    });

    it('templates write (old or new permission) can manage them', () => {
      owner = false;
      granted = ['store:email_templates:write'];
      expect(store.canManageEmailTemplates()).toBeTrue();
      granted = ['store:templates:manage'];
      expect(store.canManageEmailTemplates()).toBeTrue();
    });
  });

  describe('r5 H4 · writes after switching customers', () => {
    it('a tag created for A is never given to B', async () => {
      store.load(5);
      await flush();
      const created = new Subject<{ id: number; name: string }>();
      crm.createTag.and.returnValue(created.asObservable() as never);
      const pending = store.createTag('Mayorista');

      store.load(6);
      created.next({ id: 30, name: 'Mayorista' });
      created.complete();

      await expectAsync(pending).toBeResolvedTo(false);
      expect(crm.setTags).not.toHaveBeenCalled();
    });

    it('a segment created for A is never added to B', async () => {
      store.load(5);
      await flush();
      const created = new Subject<{ id: number; name: string }>();
      segmentsApi.createSegment.and.returnValue(created.asObservable());
      const pending = store.createSegment('Frecuentes');

      store.load(6);
      created.next({ id: 40, name: 'Frecuentes' });
      created.complete();

      await expectAsync(pending).toBeResolvedTo(false);
      expect(crm.addToSegment).not.toHaveBeenCalled();
    });

    it('a slow write of A neither disables B nor shows A\'s error on B', async () => {
      store.load(5);
      await flush();
      const answer = new Subject<never>();
      crm.addToSegment.and.returnValue(answer.asObservable());
      const pending = store.addToSegment(40);
      expect(store.segmentSaving()).toBeTrue();

      store.load(6);
      expect(store.segmentSaving()).toBeFalse();
      expect(store.saving()).toBeFalse();
      expect(store.completingId()).toBeNull();

      answer.error(new Error('boom'));
      await expectAsync(pending).toBeResolvedTo(false);
      expect(toast.error).not.toHaveBeenCalled();
      expect(store.segmentSaving()).toBeFalse();
    });

    it('a note of A that fails after switching shows no error on B', async () => {
      store.load(5);
      await flush();
      const answer = new Subject<never>();
      crm.createNote.and.returnValue(answer.asObservable());
      const pending = store.addNote({ body: 'Llamar' });
      store.load(6);
      expect(store.savingNote()).toBeFalse();
      answer.error(new Error('boom'));
      await expectAsync(pending).toBeResolvedTo(false);
      expect(toast.error).not.toHaveBeenCalled();
    });
  });

  describe('r5 H9 · messaging needs reading the Bandeja', () => {
    it('manage without read does not offer WhatsApp or payment link', () => {
      owner = false;
      granted = ['store:crm_inbox:manage'];
      expect(store.canMessage()).toBeFalse();
    });

    it('manage plus read does', () => {
      owner = false;
      granted = ['store:crm_inbox:manage', 'store:crm_inbox:read'];
      expect(store.canMessage()).toBeTrue();
    });
  });

  describe('r5 H11 · next booking', () => {
    it('is unknown (undefined) while the CRM profile has not loaded', async () => {
      crm.profile.and.returnValue(new Subject<never>() as never);
      store.load(5);
      await flush();
      expect(store.indicators()?.next_booking).toBeUndefined();
    });

    it('is null when the profile says there is none', async () => {
      crm.profile.and.returnValue(of({ customer: CARLA, next_booking: null }) as never);
      store.load(5);
      await flush();
      expect(store.indicators()?.next_booking).toBeNull();
    });
  });

  describe('QUI-1250 S4 · header strip indicators', () => {
    const loadWith = async (customer: Record<string, unknown>, profile: Record<string, unknown>) => {
      spyOn(TestBed.inject(CustomersService), 'getCustomer').and.returnValue(of(customer) as never);
      crm.profile.and.returnValue(of({ customer: CARLA, ...profile }) as never);
      store.load(5);
      await flush();
    };

    it('derives the average ticket from the same total and orders, plus since and last contact', async () => {
      await loadWith(
        { id: 5, first_name: 'Carla', total_spend: '486000', total_orders: 18, created_at: '2026-01-15T10:00:00Z' },
        { last_contact_at: '2026-12-01T15:00:00Z' },
      );
      const indicators = store.indicators();
      expect(indicators?.average_ticket).toBe(27000);
      expect(indicators?.customer_since).toBe('2026-01-15T10:00:00Z');
      expect(indicators?.last_contact_at).toBe('2026-12-01T15:00:00Z');
    });

    it('has no average ticket without orders and no last contact when the CRM never logged one', async () => {
      await loadWith({ id: 5, first_name: 'Carla', total_spend: 0, total_orders: 0 }, { last_contact_at: null });
      expect(store.indicators()?.average_ticket).toBeNull();
      expect(store.indicators()?.customer_since).toBeNull();
      expect(store.indicators()?.last_contact_at).toBeNull();
    });
  });

  describe('QUI-1267 · updateCustomer coordinated order with address', () => {
    const addressEdit = {
      existingAddressId: 91,
      dto: {
        address_line_1: 'Carrera 43A # 1-50',
        city: 'Medellín',
        state: 'Antioquia',
        country: 'CO',
        municipality_code: '05001',
      },
    };

    it('solo documento sin cambio de dirección: guarda cliente, no toca dirección y muestra un único aviso', async () => {
      const customersApi = TestBed.inject(CustomersService) as unknown as {
        updateCustomer: jasmine.Spy;
        updateCustomerAddress: jasmine.Spy;
        createCustomerAddress: jasmine.Spy;
      };
      store.load(5);
      await flush();

      const ok = await store.updateCustomer({ document_number: '9988776655' });

      expect(ok).toBeTrue();
      expect(customersApi.updateCustomer).toHaveBeenCalledOnceWith(5, {
        document_number: '9988776655',
      });
      expect(customersApi.updateCustomerAddress).not.toHaveBeenCalled();
      expect(customersApi.createCustomerAddress).not.toHaveBeenCalled();
      expect(toast.success).toHaveBeenCalledOnceWith('Cliente actualizado');
      expect(toast.error).not.toHaveBeenCalled();
      expect(toast.warning).not.toHaveBeenCalled();
    });

    it('si falla el cliente, NO guarda la dirección, NO muestra éxito y devuelve false (modal abierto)', async () => {
      const customersApi = TestBed.inject(CustomersService) as unknown as {
        updateCustomer: jasmine.Spy;
        updateCustomerAddress: jasmine.Spy;
      };
      customersApi.updateCustomer.and.returnValue(
        throwError(() => ({
          status: 409,
          error: {
            error_code: 'SYS_CONFLICT_001',
            message: 'Ya existe un cliente con este correo en la organización',
            details: { kind: 'email', value: 'dup@ejemplo.com' },
          },
        })),
      );
      store.load(5);
      await flush();

      const ok = await store.updateCustomer(
        { email: 'dup@ejemplo.com', document_number: '9988776655' },
        addressEdit,
      );

      expect(ok).toBeFalse();
      expect(customersApi.updateCustomerAddress).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.warning).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.error.calls.mostRecent().args[0]).toContain('correo');
      expect(toast.error.calls.mostRecent().args[0]).not.toContain('documento');
    });

    it('si cambian documento y dirección, guarda primero cliente y luego dirección con un único aviso', async () => {
      const customersApi = TestBed.inject(CustomersService) as unknown as {
        updateCustomer: jasmine.Spy;
        updateCustomerAddress: jasmine.Spy;
      };
      const order: string[] = [];
      customersApi.updateCustomer.and.callFake(() => {
        order.push('customer');
        return of({ id: 5 });
      });
      customersApi.updateCustomerAddress.and.callFake(() => {
        order.push('address');
        return of({ id: 91 });
      });
      store.load(5);
      await flush();

      const ok = await store.updateCustomer(
        { document_number: '9988776655' },
        addressEdit,
      );

      expect(ok).toBeTrue();
      expect(order).toEqual(['customer', 'address']);
      expect(customersApi.updateCustomerAddress).toHaveBeenCalledOnceWith(
        91,
        addressEdit.dto,
      );
      expect(toast.success).toHaveBeenCalledOnceWith('Cliente actualizado');
      expect(toast.warning).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('si solo falla completar el código DANE, no avisa de la dirección', async () => {
      const customersApi = TestBed.inject(CustomersService) as unknown as {
        updateCustomerAddress: jasmine.Spy;
      };
      customersApi.updateCustomerAddress.and.returnValue(throwError(() => ({ status: 500 })));
      store.load(5);
      await flush();

      const ok = await store.updateCustomer(
        { document_number: '9988776655' },
        {
          existingAddressId: 91,
          dto: { municipality_code: '05001' },
          municipalityCodeOnly: true,
        },
      );

      expect(ok).toBeTrue();
      expect(customersApi.updateCustomerAddress).toHaveBeenCalledOnceWith(91, {
        municipality_code: '05001',
      });
      expect(toast.success).toHaveBeenCalledOnceWith('Cliente actualizado');
      expect(toast.warning).not.toHaveBeenCalled();
    });

    it('si se guarda el cliente pero falla la dirección, avisa qué se guardó y qué no', async () => {
      const customersApi = TestBed.inject(CustomersService) as unknown as {
        updateCustomer: jasmine.Spy;
        updateCustomerAddress: jasmine.Spy;
      };
      customersApi.updateCustomerAddress.and.returnValue(
        throwError(() => ({ status: 500 })),
      );
      store.load(5);
      await flush();

      const ok = await store.updateCustomer(
        { document_number: '9988776655' },
        addressEdit,
      );

      expect(ok).toBeTrue();
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.warning).toHaveBeenCalledTimes(1);
      const msg = toast.warning.calls.mostRecent().args[0];
      expect(msg).toContain('cliente');
      expect(msg).toContain('dirección');
    });
  });
});
