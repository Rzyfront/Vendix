import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import {
  CrmNote,
  CrmPerson,
  CrmTimelineItem,
  CrmTimelineFilter,
} from '../../../crm/shared/crm.interface';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerProfileTimelineComponent } from './profile-timeline.component';

const ANA: CrmPerson = { id: 7, first_name: 'Ana', last_name: null };

const item = (overrides: Partial<CrmTimelineItem>): CrmTimelineItem => ({
  type: 'order',
  at: '2026-10-30T12:00:00Z',
  title: 'Pedido',
  summary: null,
  status: null,
  amount: null,
  currency: null,
  ref: { kind: 'order', id: 1 },
  actor: null,
  ...overrides,
});

describe('CustomerProfileTimelineComponent', () => {
  let fixture: ComponentFixture<CustomerProfileTimelineComponent>;
  let store: ReturnType<typeof buildStore>;
  let timezone: string;

  function buildStore() {
    return {
      timeline: signal<CrmTimelineItem[]>([]),
      timelineLoading: signal(false),
      timelineError: signal<string | null>(null),
      nextBefore: signal<string | null>(null),
      types: signal<CrmTimelineFilter[]>([]),
      notes: signal<CrmNote[]>([]),
      canUpdate: signal(true),
      canReadInvoices: signal(true),
      canReadInbox: signal(true),
      offersBookings: signal(true),
      setTypes: jasmine.createSpy('setTypes'),
      toggleType: jasmine.createSpy('toggleType'),
      togglePin: jasmine.createSpy('togglePin'),
      setPinned: jasmine.createSpy('setPinned'),
      loadTimeline: jasmine.createSpy('loadTimeline'),
    };
  }

  const host = () => fixture.nativeElement as HTMLElement;
  const text = () => host().textContent ?? '';
  const button = (label: string) =>
    Array.from(host().querySelectorAll('button')).find((b) => b.textContent?.trim().includes(label));

  async function render(): Promise<void> {
    await TestBed.configureTestingModule({
      imports: [CustomerProfileTimelineComponent],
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
    }).compileComponents();
    fixture = TestBed.createComponent(CustomerProfileTimelineComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  beforeEach(() => {
    store = buildStore();
    timezone = 'America/Bogota';
  });

  it('QUI-1221: shows the completed task with its outcome and the follow-up that came from it', async () => {
    store.timeline.set([
      item({
        type: 'task',
        at: '2026-10-31T09:00:01Z',
        title: 'Enviar cotización',
        summary: 'Viene de «Primera llamada»',
        status: 'pending',
        due_at: '2026-11-03T14:00:00Z',
        ref: { kind: 'task', id: 63 },
        actor: ANA,
        event: 'created',
        previous_task: { id: 62, title: 'Primera llamada' },
      }),
      item({
        type: 'task',
        at: '2026-10-31T09:00:00Z',
        title: 'Tarea completada: Primera llamada',
        summary: 'Resultado: Le interesa el plan anual',
        status: 'done',
        ref: { kind: 'task', id: 62 },
        actor: ANA,
        event: 'completed',
        outcome_note: 'Le interesa el plan anual',
      }),
      item({
        type: 'message',
        at: '2026-10-30T12:00:00Z',
        title: 'Mensaje recibido por whatsapp',
        summary: 'Hola, ¿me envían el plan?',
        status: 'received',
        ref: { kind: 'message', id: 7 },
        channel: 'whatsapp',
      }),
    ]);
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
    const badges = Array.from(host().querySelectorAll('app-badge')).map((b) => b.textContent?.trim());
    expect(badges).toContain('Pendiente');
    expect(badges).toContain('Completada');
    expect(badges).not.toContain('done');
    expect(content).toContain('Vence 03/11/2026 09:00');
    expect(content).not.toContain('2026-11-03T14:00');
  });

  it('labels logged activities by kind', async () => {
    store.timeline.set([
      item({ type: 'activity', title: 'Llamada con Carla', ref: { kind: 'activity', id: 1 }, activity_kind: 'call' }),
      item({ type: 'activity', title: 'Visita a la tienda', ref: { kind: 'activity', id: 2 }, activity_kind: 'visit' }),
    ]);
    await render();

    const badges = Array.from(host().querySelectorAll('app-badge')).map((b) => b.textContent?.trim());
    expect(badges).toContain('Llamada');
    expect(badges).toContain('Visita');
  });

  it('offers the filters in order and delegates to the store', async () => {
    await render();

    const labels = Array.from(host().querySelectorAll('[role="group"] button')).map((b) =>
      b.textContent?.trim(),
    );
    expect(labels).toEqual([
      'Todo',
      'Notas',
      'Correos',
      'WhatsApp',
      'Otros mensajes',
      'Llamadas y actividades',
      'Tareas',
      'Pedidos',
      'Pagos',
      'Facturas',
      'Reservas',
      'Cotizaciones',
      'Segmentos',
    ]);
    button('Correos')!.click();
    button('Otros mensajes')!.click();
    button('Todo')!.click();
    expect(store.toggleType).toHaveBeenCalledWith('email');
    // r1 H2: SMS and other channels are reachable without «Todo».
    expect(store.toggleType).toHaveBeenCalledWith('other_message');
    expect(store.setTypes).toHaveBeenCalledWith([]);
  });

  it('r5 H3 · «Facturas» and «Reservas» follow the rules of their tabs', async () => {
    store.canReadInvoices.set(false);
    store.offersBookings.set(false);
    await render();

    const labels = Array.from(host().querySelectorAll('[role="group"] button')).map((b) =>
      b.textContent?.trim(),
    );
    expect(labels).not.toContain('Facturas');
    expect(labels).not.toContain('Reservas');
    expect(labels).toContain('Pedidos');
  });

  it('shows pinned notes above the list and lets the person unpin them', async () => {
    store.notes.set([
      { id: 1, body: 'Prefiere llamadas', is_pinned: true, created_at: '2026-10-30T12:00:00Z', created_by: ANA },
      { id: 2, body: 'Nota suelta', is_pinned: false, created_at: '2026-10-30T12:00:00Z', created_by: ANA },
    ]);
    await render();

    expect(text()).toContain('Fijada');
    expect(text()).toContain('Prefiere llamadas');
    expect(text()).not.toContain('Nota suelta');
    button('Desfijar')!.click();
    expect(store.togglePin).toHaveBeenCalledWith(store.notes()[0]);
  });

  it('r2 H7 · pins an existing note from the timeline; pinned notes and activities do not offer it', async () => {
    store.notes.set([
      { id: 1, body: 'Prefiere llamadas', is_pinned: true, created_at: '2026-10-30T12:00:00Z', created_by: ANA },
    ]);
    store.timeline.set([
      item({ type: 'note', title: 'Nota', ref: { kind: 'note', id: 1 } }),
      item({ type: 'note', title: 'Nota', ref: { kind: 'note', id: 2 } }),
      item({ type: 'activity', title: 'Llamada', ref: { kind: 'activity', id: 3 }, activity_kind: 'call' }),
    ]);
    await render();

    expect(host().querySelector('[data-testid="pin-note-1"]')).toBeNull();
    expect(host().querySelector('[data-testid="pin-note-3"]')).toBeNull();
    (host().querySelector('[data-testid="pin-note-2"]') as HTMLButtonElement).click();
    expect(store.setPinned).toHaveBeenCalledOnceWith(2, true);
  });

  it('QUI-1254 · a note written in the inbox links to its conversation and can be pinned', async () => {
    store.timeline.set([
      item({
        type: 'note',
        title: 'Nota',
        summary: 'Pidió envío a Medellín',
        ref: { kind: 'note', id: 8 },
        actor: ANA,
        source_conversation_id: 1,
      }),
      item({ type: 'note', title: 'Nota', summary: 'Escrita en el perfil', ref: { kind: 'note', id: 9 } }),
    ]);
    await render();

    const link = host().querySelector('[data-testid="note-inbox-8"]') as HTMLAnchorElement;
    expect(link.textContent?.trim()).toBe('Desde la Bandeja');
    expect(link.getAttribute('href')).toBe('/admin/customers/inbox?c=1');
    expect(host().querySelector('[data-testid="note-inbox-9"]')).toBeNull();
    expect(text().match(/Pidió envío a Medellín/g)?.length).toBe(1);
    (host().querySelector('[data-testid="pin-note-8"]') as HTMLButtonElement).click();
    expect(store.setPinned).toHaveBeenCalledOnceWith(8, true);
  });

  it('QUI-1254 · a pinned note from the inbox keeps its link; one from the profile has none', async () => {
    store.notes.set([
      { id: 8, body: 'Pidió envío a Medellín', is_pinned: true, created_at: '2026-10-30T12:00:00Z', created_by: ANA, source_conversation_id: 1 },
      { id: 9, body: 'Prefiere llamadas', is_pinned: true, created_at: '2026-10-30T12:00:00Z', created_by: ANA, source_conversation_id: null },
    ]);
    await render();

    const link = host().querySelector('[data-testid="pinned-note-inbox-8"]') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/admin/customers/inbox?c=1');
    expect(link.textContent?.trim()).toBe('Desde la Bandeja');
    expect(host().querySelector('[data-testid="pinned-note-inbox-9"]')).toBeNull();
  });

  it('r1 H4 · without inbox access «Desde la Bandeja» names the origin but links nowhere', async () => {
    store.canReadInbox.set(false);
    store.notes.set([
      { id: 8, body: 'Pidió envío a Medellín', is_pinned: true, created_at: '2026-10-30T12:00:00Z', created_by: ANA, source_conversation_id: 1 },
    ]);
    store.timeline.set([
      item({
        type: 'note',
        title: 'Nota',
        summary: 'Pidió envío a Medellín',
        ref: { kind: 'note', id: 8 },
        source_conversation_id: 1,
      }),
    ]);
    await render();

    for (const testId of ['pinned-note-inbox-8', 'note-inbox-8']) {
      const origin = host().querySelector(`[data-testid="${testId}"]`) as HTMLElement;
      expect(origin.tagName).toBe('SPAN');
      expect(origin.textContent?.trim()).toBe('Desde la Bandeja');
      expect(origin.hasAttribute('href')).toBeFalse();
    }
    expect(host().querySelector('a[href^="/admin/customers/inbox"]')).toBeNull();
  });

  it('QUI-1254 · an old inbox note (a message) keeps its title link and shows no «sent»', async () => {
    store.timeline.set([
      item({
        type: 'message',
        title: 'Nota interna en la bandeja',
        summary: 'Nota vieja',
        status: null,
        channel: 'internal_note',
        ref: { kind: 'message', id: 1 },
      }),
    ]);
    await render();

    const title = Array.from(host().querySelectorAll('a')).find((a) =>
      a.textContent?.includes('Nota interna en la bandeja'),
    ) as HTMLAnchorElement;
    expect(title.getAttribute('href')).toBe('/admin/customers/inbox?c=1');
    expect(text()).not.toContain('sent');
    expect(text()).not.toContain('Desde la Bandeja');
  });

  it('r2 H7 · without update permission there is no «Fijar»', async () => {
    store.canUpdate.set(false);
    store.timeline.set([item({ type: 'note', title: 'Nota', ref: { kind: 'note', id: 2 } })]);
    await render();
    expect(host().querySelector('[data-testid="pin-note-2"]')).toBeNull();
  });

  it('r2 H11 · event dates use the store time zone, like «Vence»', async () => {
    // 20:00 UTC on Oct 30 is already Oct 31 in Tokyo, still Oct 30 in Bogotá.
    timezone = 'Asia/Tokyo';
    store.timeline.set([item({ at: '2026-10-30T20:00:00Z', title: 'Pedido nocturno' })]);
    await render();
    const expected = new Intl.DateTimeFormat('es-CO', {
      timeZone: 'Asia/Tokyo',
      day: 'numeric',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date('2026-10-30T20:00:00Z'));
    expect(expected).toContain('31');
    expect(text()).toContain(expected);
  });

  it('shows the empty state, the error and «Cargar más»', async () => {
    store.timelineError.set('No se pudo cargar');
    store.nextBefore.set('2026-10-01T00:00:00Z');
    await render();

    expect(text()).toContain('Sin actividad todavía.');
    expect(text()).toContain('No se pudo cargar');
    button('Cargar más')!.click();
    expect(store.loadTimeline).toHaveBeenCalledWith(false);
  });
});
