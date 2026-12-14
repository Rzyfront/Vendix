import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components';
import { CrmAgentPendingAction } from '../crm-inbox.interface';
import { CrmInboxService } from '../crm-inbox.service';
import { AgentPendingActionsComponent } from './agent-pending-actions.component';

describe('AgentPendingActionsComponent', () => {
  const action = (extra: Partial<CrmAgentPendingAction> = {}): CrmAgentPendingAction => ({
    call_key: 'stage:1:call',
    instance_id: 7,
    stage_key: 'stage',
    capability: 'sales.create_order',
    label: 'Crear pedido',
    permission: 'store:orders:create',
    args: { customer: 'Ana Ruiz', total: 50000 },
    requested_at: '2026-12-08T15:00:00.000Z',
    can_decide: true,
    ...extra,
  });

  let inbox: jasmine.SpyObj<CrmInboxService>;
  let toast: jasmine.SpyObj<ToastService>;
  let fixture: ComponentFixture<AgentPendingActionsComponent>;
  let host: HTMLElement;
  let decided: number;

  async function render(list: CrmAgentPendingAction[], count = list.length): Promise<void> {
    inbox = jasmine.createSpyObj<CrmInboxService>('CrmInboxService', [
      'pendingActions',
      'confirmPendingAction',
      'rejectPendingAction',
    ]);
    inbox.pendingActions.and.returnValue(of(list));
    inbox.confirmPendingAction.and.returnValue(of({}));
    inbox.rejectPendingAction.and.returnValue(of({}));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    TestBed.configureTestingModule({
      imports: [AgentPendingActionsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmInboxService, useValue: inbox },
        { provide: ToastService, useValue: toast },
      ],
    });
    fixture = TestBed.createComponent(AgentPendingActionsComponent);
    fixture.componentRef.setInput('conversationId', 3);
    fixture.componentRef.setInput('count', count);
    decided = 0;
    fixture.componentInstance.decided.subscribe(() => decided++);
    host = fixture.nativeElement as HTMLElement;
    await settle();
  }

  async function settle(): Promise<void> {
    fixture.detectChanges();
    // The approve/reject chain awaits several promises that whenStable does not track.
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const q = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

  it('renders a pulsing «La IA pide permiso» card with label, args summary and time', async () => {
    await render([action()]);
    const card = q('pending-card')!;
    expect(card.textContent).toContain('La IA pide permiso');
    expect(card.textContent).toContain('Crear pedido');
    expect(card.textContent).toContain('customer: Ana Ruiz');
    expect(card.textContent).toContain('total: 50000');
    expect(card.className).toContain('animate-pulse');
    expect(card.className).toContain('motion-reduce:animate-none');
    expect(inbox.pendingActions).toHaveBeenCalledWith(3);
  });

  it('renders nothing when the count is zero and does not call the API', async () => {
    await render([action()], 0);
    expect(q('pending-card')).toBeNull();
    expect(inbox.pendingActions).not.toHaveBeenCalled();
  });

  it('«Aprobar» confirms the action, reloads the list and tells the parent', async () => {
    await render([action()]);
    q('approve')!.click();
    await settle();
    expect(inbox.confirmPendingAction).toHaveBeenCalledWith(3, 7, 'stage:1:call');
    expect(inbox.pendingActions).toHaveBeenCalledTimes(2);
    expect(toast.success).toHaveBeenCalled();
    expect(decided).toBe(1);
  });

  it('«Rechazar» asks for an optional reason and sends it', async () => {
    await render([action()]);
    q('reject')!.click();
    await settle();
    const input = host.querySelector('input') as HTMLInputElement;
    input.value = 'No corresponde';
    input.dispatchEvent(new Event('input'));
    q('reject-confirm')!.click();
    await settle();
    expect(inbox.rejectPendingAction).toHaveBeenCalledWith(3, 7, 'stage:1:call', 'No corresponde');
    expect(decided).toBe(1);
  });

  it('«Rechazar» without a reason sends no reason', async () => {
    await render([action()]);
    q('reject')!.click();
    await settle();
    q('reject-confirm')!.click();
    await settle();
    expect(inbox.rejectPendingAction).toHaveBeenCalledWith(3, 7, 'stage:1:call', undefined);
  });

  it('disables both buttons and explains the permission when can_decide is false', async () => {
    await render([action({ can_decide: false })]);
    expect((q('approve') as HTMLButtonElement).disabled).toBeTrue();
    expect((q('reject') as HTMLButtonElement).disabled).toBeTrue();
    expect(q('pending-hint')!.textContent).toContain('Necesitas el permiso store:orders:create');
  });
});
