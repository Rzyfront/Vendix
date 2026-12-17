import {
  ComponentFixture,
  DeferBlockBehavior,
  DeferBlockState,
  TestBed,
} from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideRouter } from '@angular/router';
import { By } from '@angular/platform-browser';
import { of, Subject, throwError } from 'rxjs';

import { SupportSettingsComponent } from './support-settings.component';
import { SupportService } from './services/support.service';
import { ToastService } from '../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { CreateTicketModalComponent } from './components';
import {
  CreateTicketRequest,
  Ticket,
  TicketCategory,
  TicketPriority,
  TicketStatus,
} from './models/ticket.model';

describe('SupportSettingsComponent — create ticket flow (QUI-1205)', () => {
  let fixture: ComponentFixture<SupportSettingsComponent>;
  let component: SupportSettingsComponent;
  let supportServiceSpy: jasmine.SpyObj<SupportService>;
  let toastServiceSpy: jasmine.SpyObj<ToastService>;

  const mockTicket: Ticket = {
    id: 42,
    ticket_number: 'TKT10001',
    organization_id: 1,
    store_id: 1,
    created_by_user_id: 1,
    title: 'POS sync issue',
    description: 'Orders take more than 10 seconds to appear in history.',
    category: TicketCategory.PROBLEM,
    priority: TicketPriority.P2,
    status: TicketStatus.NEW,
    sla_breached: false,
    source_channel: 'WEB',
    tags: [],
    created_at: '2026-12-09T12:00:00.000Z',
    updated_at: '2026-12-09T12:00:00.000Z',
    attachments: [],
    comments: [],
  };

  beforeEach(async () => {
    supportServiceSpy = jasmine.createSpyObj<SupportService>('SupportService', [
      'getTicketStats',
      'getTickets',
      'createTicket',
    ]);
    supportServiceSpy.getTicketStats.and.returnValue(
      of({
        total: 0,
        by_status: {},
        by_priority: {},
        by_category: {},
        overdue: 0,
        avg_resolution_time: 0,
        open_tickets: 0,
        my_tickets: 0,
        resolved: 0,
        pending: 0,
      }),
    );
    supportServiceSpy.getTickets.and.returnValue(
      of({
        data: [],
        meta: { total: 0, page: 1, limit: 10, pages: 1 },
      }),
    );

    toastServiceSpy = jasmine.createSpyObj<ToastService>('ToastService', [
      'success',
      'error',
    ]);

    await TestBed.configureTestingModule({
      imports: [SupportSettingsComponent],
      deferBlockBehavior: DeferBlockBehavior.Manual,
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: SupportService, useValue: supportServiceSpy },
        { provide: ToastService, useValue: toastServiceSpy },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            format: (v: unknown) => String(v),
            currencySymbol: () => '$',
            decimalPlaces: () => 2,
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(SupportSettingsComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  async function openAndRenderCreateModal(): Promise<CreateTicketModalComponent> {
    component.openCreateModal();
    fixture.detectChanges();

    const deferBlocks = await fixture.getDeferBlocks();
    expect(deferBlocks.length).toBe(1);
    await deferBlocks[0].render(DeferBlockState.Complete);
    fixture.detectChanges();

    const modalDebugEl = fixture.debugElement.query(
      By.directive(CreateTicketModalComponent),
    );
    expect(modalDebugEl).not.toBeNull();
    return modalDebugEl.componentInstance as CreateTicketModalComponent;
  }

  it('wires (save) and [loading] to create a ticket, close the modal, and refresh list and stats', async () => {
    const response$ = new Subject<Ticket>();
    supportServiceSpy.createTicket.and.returnValue(response$.asObservable());

    const modal = await openAndRenderCreateModal();

    const payload: CreateTicketRequest = {
      title: 'POS sync issue',
      description: 'Orders take more than 10 seconds to appear in history.',
      category: TicketCategory.PROBLEM,
      priority: TicketPriority.P2,
      attachments: [
        {
          base64_data: 'AAAA',
          file_name: 'error.png',
          mime_type: 'image/png',
        },
      ],
    };

    modal.form.patchValue({
      title: payload.title,
      description: payload.description,
      category: payload.category,
      priority: payload.priority,
    });
    modal.selectedImages.set([
      {
        file: new File(['bytes'], 'error.png', { type: 'image/png' }),
        preview: 'data:image/png;base64,AAAA',
        base64: 'AAAA',
      },
    ]);
    fixture.detectChanges();

    modal.onSubmit();
    fixture.detectChanges();

    expect(supportServiceSpy.createTicket).toHaveBeenCalledOnceWith(payload);
    expect(component.actionLoading()).toBeTrue();
    expect(modal.loading()).toBeTrue();

    // Prevent duplicate submission while request is in flight
    modal.onSubmit();
    component.onCreateTicket(payload);
    expect(supportServiceSpy.createTicket).toHaveBeenCalledTimes(1);

    // Prepare refreshed list & stats
    supportServiceSpy.getTickets.and.returnValue(
      of({
        data: [mockTicket],
        meta: { total: 1, page: 1, limit: 10, pages: 1 },
      }),
    );
    supportServiceSpy.getTicketStats.and.returnValue(
      of({
        total: 1,
        by_status: { NEW: 1 },
        by_priority: { P2: 1 },
        by_category: { PROBLEM: 1 },
        overdue: 0,
        avg_resolution_time: 0,
        open_tickets: 1,
        my_tickets: 0,
        resolved: 0,
        pending: 0,
      }),
    );

    response$.next(mockTicket);
    response$.complete();
    fixture.detectChanges();

    expect(component.actionLoading()).toBeFalse();
    expect(modal.loading()).toBeFalse();
    expect(component.isCreateModalOpen()).toBeFalse();
    expect(modal.isOpen()).toBeFalse();
    expect(toastServiceSpy.success).toHaveBeenCalledWith(
      '¡Ticket creado exitosamente! Te responderemos pronto.',
    );
    expect(component.tickets()).toEqual([mockTicket]);
    expect(component.totalItems()).toBe(1);
    expect(component.stats()?.total).toBe(1);
    expect(component.stats()?.open_tickets).toBe(1);
  });

  it('keeps the modal open with form data and shows error toast when createTicket fails', async () => {
    spyOn(console, 'error');
    supportServiceSpy.createTicket.and.returnValue(
      throwError(() => new Error('Server error')),
    );

    const modal = await openAndRenderCreateModal();
    modal.form.patchValue({
      title: 'Failed ticket',
      description: 'Detailed description that should stay after API failure.',
      category: TicketCategory.INCIDENT,
      priority: TicketPriority.P1,
    });
    const file = new File(['bytes'], 'evidence.png', { type: 'image/png' });
    modal.selectedImages.set([
      {
        file,
        preview: 'data:image/png;base64,BBBB',
        base64: 'BBBB',
      },
    ]);
    fixture.detectChanges();

    modal.onSubmit();
    fixture.detectChanges();

    expect(component.actionLoading()).toBeFalse();
    expect(modal.loading()).toBeFalse();
    expect(component.isCreateModalOpen()).toBeTrue();
    expect(modal.isOpen()).toBeTrue();
    expect(toastServiceSpy.error).toHaveBeenCalledWith(
      'Error al crear ticket. Intenta nuevamente.',
    );
    expect(modal.form.value.title).toBe('Failed ticket');
    expect(modal.form.value.description).toBe(
      'Detailed description that should stay after API failure.',
    );
    expect(modal.selectedImages().length).toBe(1);
  });
});
