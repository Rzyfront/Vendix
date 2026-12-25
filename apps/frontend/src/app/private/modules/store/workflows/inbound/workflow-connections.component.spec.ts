import { NO_ERRORS_SCHEMA } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { DialogService, ToastService } from '../../../../../shared/components/index';
import { WorkflowConnectionsComponent } from './workflow-connections.component';
import { WorkflowInboundApiService } from './workflow-inbound-api.service';
import { MailboxState } from './workflow-inbound.interfaces';

const ADDRESS = `flujos-${'a'.repeat(32)}@recepcion.vendix.online`;

const available = (is_active: boolean): MailboxState => ({
  reception_available: true,
  address: ADDRESS,
  is_active,
  last_received_at: null,
  created_at: '2026-12-01T12:00:00.000Z',
  received_24h: 2,
});

const unavailable = (is_active: boolean): MailboxState => ({
  reception_available: false,
  address: null,
  is_active,
  last_received_at: null,
  created_at: is_active ? '2026-12-01T12:00:00.000Z' : null,
  received_24h: 0,
});

describe('WorkflowConnectionsComponent · «Correo entrante»', () => {
  let api: jasmine.SpyObj<WorkflowInboundApiService>;
  let fixture: ComponentFixture<WorkflowConnectionsComponent>;

  function setup(state: MailboxState | null, inputs: { hasEmail?: boolean; published?: boolean } = {}) {
    api = jasmine.createSpyObj<WorkflowInboundApiService>('WorkflowInboundApiService', [
      'hook',
      'mailbox',
      'activateMailbox',
      'updateMailbox',
    ]);
    api.hook.and.returnValue(of(null));
    api.mailbox.and.returnValue(of(state));
    TestBed.configureTestingModule({
      imports: [WorkflowConnectionsComponent],
      providers: [
        { provide: WorkflowInboundApiService, useValue: api },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'warning']) },
        { provide: DialogService, useValue: jasmine.createSpyObj('DialogService', ['confirm']) },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
      ],
    }).overrideComponent(WorkflowConnectionsComponent, { set: { imports: [], schemas: [NO_ERRORS_SCHEMA] } });
    fixture = TestBed.createComponent(WorkflowConnectionsComponent);
    fixture.componentRef.setInput('definitionId', 11);
    fixture.componentRef.setInput('hasEmail', inputs.hasEmail ?? true);
    fixture.componentRef.setInput('published', inputs.published ?? true);
    fixture.detectChanges();
    fixture.detectChanges();
  }

  const host = () => fixture.nativeElement as HTMLElement;
  const card = () => host().querySelector('[data-testid="mailbox-connection"]');
  const text = () => (card()?.textContent ?? '').replace(/\s+/g, ' ');
  const buttons = () => Array.from(card()?.querySelectorAll('app-button') ?? []).map((b) => b.textContent?.trim());
  const badge = () => card()?.querySelector('app-badge')?.textContent?.trim() ?? null;

  it('without reception and without a mailbox it only says it is not available', () => {
    setup(unavailable(false));

    expect(text()).toContain('La recepción de correos no está disponible por ahora.');
    expect(text()).not.toContain('Aún no tiene buzón');
    expect(text()).not.toContain('Dirección del buzón');
    expect(badge()).toBeNull();
    expect(buttons()).toEqual([]);
  });

  it('without reception an active mailbox keeps its state and can be switched off', () => {
    setup(unavailable(true));
    api.updateMailbox.and.returnValue(of({ ...unavailable(true), is_active: false } as MailboxState));

    expect(text()).toContain('La recepción de correos no está disponible por ahora.');
    expect(text()).not.toContain('Dirección del buzón');
    expect(badge()).toBe('Activo');
    expect(buttons()).toEqual(['Desactivar buzón']);

    card()!.querySelector('app-button')!.dispatchEvent(new CustomEvent('clicked'));
    fixture.detectChanges();

    expect(api.updateMailbox).toHaveBeenCalledOnceWith(11, false);
    expect(text()).toContain('La recepción de correos no está disponible por ahora.');
    expect(badge()).toBeNull();
    expect(buttons()).toEqual([]);
  });

  it('without reception an active mailbox can be switched off after the draft lost its trigger', () => {
    setup(unavailable(true), { hasEmail: false });
    api.updateMailbox.and.returnValue(of({ ...unavailable(true), is_active: false } as MailboxState));

    expect(card()!.querySelector('[data-testid="mailbox-undeclared"]')).not.toBeNull();
    expect(buttons()).toEqual(['Desactivar buzón']);

    fixture.componentInstance.setMailboxActive(false);
    fixture.detectChanges();
    expect(card()).toBeNull();
  });

  it('asks to publish only when some connection could be activated', () => {
    setup(unavailable(false), { published: false });
    expect(host().querySelector('[data-testid="connections-unpublished"]')).toBeNull();

    TestBed.resetTestingModule();
    setup(null, { published: false });
    expect(host().querySelector('[data-testid="connections-unpublished"]')).not.toBeNull();
  });

  it('with reception and without a mailbox it offers to activate it', () => {
    setup(null);

    expect(text()).toContain('Aún no tiene buzón. Al activarlo se crea una dirección propia de este flujo.');
    expect(buttons()).toEqual(['Activar buzón']);
    expect(text()).not.toContain('no está disponible');
  });

  it('with reception it shows the address, the state and its action', () => {
    setup(available(true));
    expect(card()!.querySelector('[data-testid="mailbox-address"]')!.textContent).toBe(ADDRESS);
    expect(text()).toContain('2 correos en las últimas 24 h');
    expect(badge()).toBe('Activo');
    expect(buttons()).toContain('Desactivar buzón');

    TestBed.resetTestingModule();
    setup(available(false));
    expect(card()!.querySelector('[data-testid="mailbox-address"]')!.textContent).toBe(ADDRESS);
    expect(badge()).toBe('Desactivado');
    expect(buttons()).toContain('Activar de nuevo');
    expect(text()).not.toContain('no está disponible');
  });
});
