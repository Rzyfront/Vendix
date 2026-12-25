import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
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

  async function render(
    list: CrmAgentPendingAction[],
    count = list.length,
    canManage = true,
  ): Promise<void> {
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
    fixture.componentRef.setInput('canManage', canManage);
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

  it('renders a «La IA pide permiso» card with label, args summary and time; only the icon pulses', async () => {
    await render([action()]);
    const card = q('pending-card')!;
    expect(card.textContent).toContain('La IA pide permiso');
    expect(card.textContent).toContain('Crear pedido');
    expect(card.textContent).toContain('customer: Ana Ruiz');
    expect(card.textContent).toContain('total: 50000');
    expect(card.className).not.toContain('animate-pulse');
    const pulse = q('pending-pulse')!;
    expect(pulse.className).toContain('animate-pulse');
    expect(pulse.className).toContain('motion-reduce:animate-none');
    expect(card.querySelectorAll('.animate-pulse').length).toBe(1);
    expect(inbox.pendingActions).toHaveBeenCalledWith(3);
  });

  it('H7 · the live region is always in the DOM and announces the requests', async () => {
    await render([action(), action({ call_key: 'stage:1:other' })], 0);
    const live = q('pending-live')!;
    expect(live.getAttribute('aria-live')).toBe('polite');
    expect(live.textContent?.trim()).toBe('');
    fixture.componentRef.setInput('count', 2);
    await settle();
    expect(q('pending-live')).toBe(live);
    expect(live.textContent).toContain('La IA pide permiso para 2 acciones');
    expect(q('pending-card')!.getAttribute('aria-live')).toBeNull();
  });

  it('H13 · names the arguments with the catalog labels and keeps unknown keys', async () => {
    await render([
      action({
        capability: 'vendix.crm_task.create',
        label: 'Crear tarea CRM',
        args: { due_in_days: 3, extra_note: 'x' },
      }),
    ]);
    const text = q('pending-card')!.textContent ?? '';
    expect(text).toContain('Vence en (días): 3');
    expect(text).toContain('extra_note: x');
  });

  it('H15 · a failed approval shows the error toast and keeps the card', async () => {
    await render([action()]);
    inbox.confirmPendingAction.and.returnValue(throwError(() => new Error('boom')));
    q('approve')!.click();
    await settle();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
    expect(decided).toBe(0);
    expect(q('pending-card')).not.toBeNull();
    expect((q('approve') as HTMLButtonElement).disabled).toBeFalse();
  });

  it('H12/H15 · a double click on «Aprobar» sends one confirmation', async () => {
    await render([action()]);
    q('approve')!.click();
    q('approve')!.click();
    await settle();
    expect(inbox.confirmPendingAction).toHaveBeenCalledTimes(1);
    expect(decided).toBe(1);
  });

  it('H12/H15 · a double click on «Confirmar rechazo» sends one rejection', async () => {
    await render([action()]);
    q('reject')!.click();
    await settle();
    q('reject-confirm')!.click();
    q('reject-confirm')!.click();
    await settle();
    expect(inbox.rejectPendingAction).toHaveBeenCalledTimes(1);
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
    expect(q('pending-hint')!.textContent).toContain('No tienes permiso para aprobar esta acción');
    expect(q('pending-hint')!.textContent).not.toContain('store:orders:create');
  });

  it('r2 H9 · without store:crm_inbox:manage both buttons stay disabled and explain why', async () => {
    await render([action({ can_decide: true })], 1, false);
    expect((q('approve') as HTMLButtonElement).disabled).toBeTrue();
    expect((q('reject') as HTMLButtonElement).disabled).toBeTrue();
    expect(q('pending-hint')!.textContent).toContain('No tienes permiso para aprobar esta acción');
  });

  it('r2 H9 · changing chat clears the previous actions and the reject draft before loading', async () => {
    await render([action()]);
    q('reject')!.click();
    await settle();
    expect(q('reject-confirm')).not.toBeNull();
    const next = new Subject<CrmAgentPendingAction[]>();
    inbox.pendingActions.and.returnValue(next);
    fixture.componentRef.setInput('conversationId', 4);
    await settle();
    expect(inbox.pendingActions).toHaveBeenCalledWith(4);
    expect(q('pending-card')).toBeNull();
    next.next([action({ instance_id: 9 })]);
    next.complete();
    await settle();
    expect(q('pending-card')).not.toBeNull();
    expect(q('reject-confirm')).toBeNull();
    expect(q('approve')).not.toBeNull();
  });

  it('r2 H13 · the list scrolls past a max height and the reason field does not zoom on iOS', async () => {
    await render([action()]);
    const list = q('pending-list')!;
    expect(list.className).toContain('max-h-60');
    expect(list.className).toContain('overflow-y-auto');
    q('reject')!.click();
    await settle();
    const input = host.querySelector('input') as HTMLInputElement;
    expect(input.className).toContain('text-base');
    expect(input.className).toContain('sm:text-xs');
  });
  it('r4 H6 · an answer for chat A that arrives after switching to B only shows the toast', async () => {
    await render([action()]);
    const answer = new Subject<unknown>();
    inbox.confirmPendingAction.and.returnValue(answer);
    q('approve')!.click();
    await settle();
    expect((q('approve') as HTMLButtonElement).disabled).toBeTrue();

    inbox.pendingActions.and.returnValue(of([action({ instance_id: 9 })]));
    fixture.componentRef.setInput('conversationId', 4);
    await settle();
    // B is usable right away: A's request in flight does not lock its buttons.
    expect((q('approve') as HTMLButtonElement).disabled).toBeFalse();
    q('reject')!.click();
    await settle();
    expect(q('reject-confirm')).not.toBeNull();
    const loads = inbox.pendingActions.calls.count();

    answer.next({});
    answer.complete();
    await settle();
    expect(toast.success).toHaveBeenCalledTimes(1);
    // B keeps its reject draft and is not reloaded nor refreshed by the parent.
    expect(q('reject-confirm')).not.toBeNull();
    expect(inbox.pendingActions.calls.count()).toBe(loads);
    expect(decided).toBe(0);
  });

  it('r4 H6 · tells the parent before reloading, so a reload that empties the card cannot swallow it', async () => {
    await render([action()]);
    const reload = new Subject<CrmAgentPendingAction[]>();
    inbox.pendingActions.and.returnValue(reload);
    q('approve')!.click();
    await settle();
    expect(decided).toBe(1);
    reload.next([]);
    reload.complete();
    await settle();
    expect(q('pending-card')).toBeNull();
  });

  it('r4 H11 · a failing endpoint shows one error toast per chat, not one per SSE count change', async () => {
    await render([action()]);
    inbox.pendingActions.and.returnValue(throwError(() => new Error('boom')));
    fixture.componentRef.setInput('count', 2);
    await settle();
    fixture.componentRef.setInput('count', 3);
    await settle();
    fixture.componentRef.setInput('count', 4);
    await settle();
    expect(toast.error).toHaveBeenCalledTimes(1);
    fixture.componentRef.setInput('conversationId', 5);
    await settle();
    expect(toast.error).toHaveBeenCalledTimes(2);
  });

  it('r4 H11 · buttons and reason field keep a 40 px touch target on phones', async () => {
    await render([action()]);
    expect(q('approve')!.className).toContain('h-10');
    expect(q('approve')!.className).toContain('sm:h-8');
    expect(q('reject')!.className).toContain('h-10');
    q('reject')!.click();
    await settle();
    expect(q('reject-confirm')!.className).toContain('h-10');
    expect(q('reject-cancel')!.className).toContain('h-10');
    const input = host.querySelector('input') as HTMLInputElement;
    expect(input.className).toContain('h-10');
    expect(input.className).toContain('rounded-xl');
  });
});
