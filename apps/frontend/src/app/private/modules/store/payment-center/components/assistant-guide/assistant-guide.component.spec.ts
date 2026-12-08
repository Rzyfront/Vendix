import { TestBed } from '@angular/core/testing';
import { NO_ERRORS_SCHEMA } from '@angular/core';
import { AssistantGmailCode } from '../../interfaces/payment-assistant.interface';
import { AssistantGuideComponent } from './assistant-guide.component';

describe('AssistantGuideComponent (QUI-1197 F3 guía)', () => {
  function setup(inputs: { canEdit?: boolean; gmailCode?: AssistantGmailCode | null; address?: string | null } = {}) {
    TestBed.configureTestingModule({ imports: [AssistantGuideComponent] }).overrideComponent(AssistantGuideComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(AssistantGuideComponent);
    fixture.componentRef.setInput('canEdit', inputs.canEdit ?? true);
    fixture.componentRef.setInput('gmailCode', inputs.gmailCode ?? null);
    fixture.componentRef.setInput('address', inputs.address ?? 'pagos-abc@in.vendix.com');
    fixture.detectChanges();
    return fixture;
  }
  const text = (f: ReturnType<typeof setup>) => f.nativeElement.textContent as string;

  it('starts on Bancolombia and walks to Gmail and Outlook (with the Microsoft 365 warning)', () => {
    const f = setup();
    expect(text(f)).toContain('alertas y notificaciones');
    f.componentInstance.select('outlook');
    f.detectChanges();
    expect(text(f)).toContain('Microsoft 365');
    expect(text(f)).toContain('pagos-abc@in.vendix.com');
  });

  it('opening Gmail looks for the code once and shows it while it is valid', () => {
    const f = setup({ gmailCode: null });
    const refresh = jasmine.createSpy('refresh');
    f.componentInstance.refreshCode.subscribe(refresh);
    f.componentInstance.select('gmail');
    expect(refresh).toHaveBeenCalledTimes(1);

    f.componentRef.setInput('gmailCode', { available: true, code: '123456789', expires_at: '2999-01-01T00:00:00.000Z' });
    f.detectChanges();
    expect(text(f)).toContain('123456789');
    f.componentInstance.select('gmail');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('an expired code is hidden', () => {
    const f = setup({ gmailCode: { available: true, code: '123456789', expires_at: '2020-01-01T00:00:00.000Z' } });
    f.componentInstance.select('gmail');
    f.detectChanges();
    expect(text(f)).not.toContain('123456789');
    expect(text(f)).toContain('Aún no llega el código');
  });

  it('without the validate permission the code is never shown nor fetched', () => {
    const f = setup({ canEdit: false, gmailCode: { available: true, code: '123456789', expires_at: null } });
    const refresh = jasmine.createSpy('refresh');
    f.componentInstance.refreshCode.subscribe(refresh);
    f.componentInstance.select('gmail');
    f.detectChanges();
    expect(refresh).not.toHaveBeenCalled();
    expect(text(f)).not.toContain('123456789');
    expect(text(f)).toContain('Solo quien puede validar pagos ve el código');
  });
});
