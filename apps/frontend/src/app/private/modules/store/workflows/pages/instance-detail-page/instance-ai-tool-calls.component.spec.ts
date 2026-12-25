import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../shared/components/index';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { AiToolPendingCall } from '../../interfaces/workflow.interfaces';
import { WorkflowsApiService } from '../../services/workflows-api.service';
import { InstanceAiToolCallsComponent } from './instance-ai-tool-calls.component';

const CALL: AiToolPendingCall = {
  call_key: 'ai_tool:8:3:abc',
  instance_id: 8,
  stage_key: 'clasificar',
  capability: 'vendix.expense.create',
  label: 'Crear gasto',
  permission: 'store:expenses:create',
  args: { description: 'Taxi', amount: 12000, empty: '', extra_key: 'x' },
  requested_at: '2026-12-13T15:00:00.000Z',
  can_decide: true,
};

describe('InstanceAiToolCallsComponent (QUI-1225)', () => {
  let fixture: ComponentFixture<InstanceAiToolCallsComponent>;
  let api: jasmine.SpyObj<WorkflowsApiService>;
  let toast: jasmine.SpyObj<ToastService>;
  let decided: number;

  async function render(calls: AiToolPendingCall[]) {
    api = jasmine.createSpyObj('WorkflowsApiService', [
      'listPendingAiToolCalls',
      'confirmAiToolCall',
      'rejectAiToolCall',
    ]);
    api.listPendingAiToolCalls.and.returnValue(of(calls));
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']);
    await TestBed.configureTestingModule({
      imports: [InstanceAiToolCallsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: WorkflowsApiService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(InstanceAiToolCallsComponent);
    fixture.componentRef.setInput('instanceId', 8);
    decided = 0;
    fixture.componentInstance.decided.subscribe(() => decided++);
    await fixture.whenStable();
  }
  const el = () => fixture.nativeElement as HTMLElement;
  const buttons = () => Array.from(el().querySelectorAll('button'));
  const button = (text: string) => buttons().find((b) => b.textContent?.includes(text));

  it('renders nothing when there are no pending calls', async () => {
    await render([]);
    expect(api.listPendingAiToolCalls).toHaveBeenCalledWith(8);
    expect(el().textContent).not.toContain('La IA pide permiso');
  });

  it('lists each pending call with its label and arguments, and offers to decide it', async () => {
    await render([CALL]);
    expect(el().textContent).toContain('La IA pide permiso');
    const row = el().querySelector('[data-testid="ai-tool-call"]');
    expect(row?.textContent).toContain('Crear gasto');
    const args = row?.querySelector('[data-testid="ai-tool-call-args"]')?.textContent ?? '';
    // H3 r2: the labels of the function's inputs, never internal keys.
    expect(args).toContain('Descripción:');
    expect(args).toContain('Monto:');
    expect(args).not.toContain('description:');
    expect(args).not.toContain('amount:');
    expect(args).toContain('extra_key:');
    expect(args).toContain('Taxi');
    expect(args).toContain('12000');
    expect(args).not.toContain('empty');
    expect(button('Aprobar')).toBeTruthy();
    expect(button('Rechazar')).toBeTruthy();
  });

  it('hides the buttons and names the permission when the user cannot decide', async () => {
    await render([{ ...CALL, can_decide: false }]);
    expect(button('Aprobar')).toBeUndefined();
    expect(button('Rechazar')).toBeUndefined();
    expect(el().querySelector('[data-testid="ai-tool-call-no-permission"]')?.textContent).toContain(
      'Necesitas el permiso store:expenses:create para decidir esta llamada.',
    );
  });

  it('approves a call: success toast, reloads the list and asks the host to reload', async () => {
    await render([CALL]);
    api.confirmAiToolCall.and.returnValue(of({ status: 'done', record_id: 77 }));
    api.listPendingAiToolCalls.and.returnValue(of([]));
    button('Aprobar')?.click();
    await fixture.whenStable();
    expect(api.confirmAiToolCall).toHaveBeenCalledWith(8, 'ai_tool:8:3:abc');
    expect(toast.success).toHaveBeenCalledWith('Llamada aprobada');
    expect(decided).toBe(1);
    expect(el().textContent).not.toContain('La IA pide permiso');
  });

  it('an approved call whose tool failed shows its error as a warning', async () => {
    await render([CALL]);
    api.confirmAiToolCall.and.returnValue(of({ status: 'failed', error: 'Sin caja abierta' }));
    button('Aprobar')?.click();
    await fixture.whenStable();
    expect(toast.warning).toHaveBeenCalledWith('Sin caja abierta');
    expect(toast.success).not.toHaveBeenCalled();
    expect(decided).toBe(1);
  });

  it('rejects a call sending the optional reason', async () => {
    await render([CALL]);
    api.rejectAiToolCall.and.returnValue(of({ status: 'rejected' }));
    button('Rechazar')?.click();
    await fixture.whenStable();
    expect(el().querySelector('[data-testid="ai-tool-call-reject-form"]')).toBeTruthy();
    fixture.componentInstance.reason.set('No corresponde');
    await fixture.whenStable();
    button('Confirmar rechazo')?.click();
    await fixture.whenStable();
    expect(api.rejectAiToolCall).toHaveBeenCalledWith(8, 'ai_tool:8:3:abc', 'No corresponde');
    expect(toast.success).toHaveBeenCalledWith('Llamada rechazada');
    expect(decided).toBe(1);
  });

  it('shows the API message when deciding fails and does not ask the host to reload', async () => {
    await render([CALL]);
    api.confirmAiToolCall.and.returnValue(
      throwError(() => ({ status: 403, error: { message: 'No tienes permiso para esta herramienta' } })),
    );
    button('Aprobar')?.click();
    await fixture.whenStable();
    expect(toast.error).toHaveBeenCalledWith('No tienes permiso para esta herramienta');
    expect(decided).toBe(0);
  });
});
