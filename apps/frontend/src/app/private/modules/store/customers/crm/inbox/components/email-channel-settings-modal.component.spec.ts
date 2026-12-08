import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components';
import { StoreSettingsService } from '../../../../settings/general/services/store-settings.service';
import { EmailChannelSettingsModalComponent } from './email-channel-settings-modal.component';

/**
 * QUI-1198 r6 H11: the store setting that sends customers' email replies to
 * the Bandeja (plan S9, D45): load, save, errors and late answers.
 */
describe('EmailChannelSettingsModalComponent', () => {
  type Response = { data?: { crm?: { email_replies_to_inbox?: boolean } } };

  function setup(getSettings: () => ReturnType<StoreSettingsService['getSettings']>) {
    const settings = {
      getSettings: jasmine.createSpy('getSettings').and.callFake(getSettings),
      saveSettingsNow: jasmine
        .createSpy('saveSettingsNow')
        .and.returnValue(of({ data: { crm: { email_replies_to_inbox: true } } } as Response)),
    };
    const toast = { success: jasmine.createSpy('success'), error: jasmine.createSpy('error') };
    TestBed.configureTestingModule({
      imports: [EmailChannelSettingsModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreSettingsService, useValue: settings },
        { provide: ToastService, useValue: toast },
      ],
    });
    // Shared building blocks are stubs: their inputs land as DOM properties.
    TestBed.overrideComponent(EmailChannelSettingsModalComponent, {
      set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    const fixture: ComponentFixture<EmailChannelSettingsModalComponent> = TestBed.createComponent(
      EmailChannelSettingsModalComponent,
    );
    return { fixture, settings, toast, host: fixture.nativeElement as HTMLElement };
  }

  async function settle(fixture: ComponentFixture<unknown>) {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  }

  async function open(fixture: ComponentFixture<EmailChannelSettingsModalComponent>) {
    fixture.componentRef.setInput('isOpen', true);
    await settle(fixture);
  }

  type Toggle = HTMLElement & { ngModel: boolean };
  type Button = HTMLElement & { disabled: boolean; loading: boolean };
  const toggle = (host: HTMLElement) => host.querySelector('app-setting-toggle') as Toggle | null;
  const saveButton = (host: HTMLElement) =>
    Array.from(host.querySelectorAll('app-button')).find((b) => b.textContent?.includes('Guardar')) as Button;

  it('loads the setting only when it opens, fresh from the API', async () => {
    const { fixture, settings, host } = setup(() =>
      of({ data: { crm: { email_replies_to_inbox: true } } } as Response) as never,
    );
    await settle(fixture);
    expect(settings.getSettings).not.toHaveBeenCalled();

    await open(fixture);
    expect(settings.getSettings).toHaveBeenCalledOnceWith({ forceRefresh: true });
    expect(toggle(host)?.ngModel).toBeTrue();
    // Nothing changed yet: «Guardar» stays disabled.
    expect(saveButton(host).disabled).toBeTrue();
  });

  it('r7 H1 N5: tells the advisor when the change applies and that team copies keep the store reply address', async () => {
    const { fixture, host } = setup(() =>
      of({ data: { crm: { email_replies_to_inbox: false } } } as Response) as never,
    );
    await open(fixture);
    const scope = host.querySelector('[data-testid="email-replies-scope"]')?.textContent ?? '';
    expect(scope).toContain('a partir del próximo minuto');
    expect(scope).toContain('las copias a tu equipo siguen respondiéndose a tu correo');
  });

  it('saves the new value, tells the advisor and closes', async () => {
    const { fixture, settings, toast, host } = setup(() => of({ data: {} } as Response) as never);
    await open(fixture);
    expect(toggle(host)?.ngModel).toBeFalse();

    (fixture.componentInstance as unknown as { draft: { set(v: boolean): void } }).draft.set(true);
    await settle(fixture);
    expect(saveButton(host).disabled).toBeFalse();

    saveButton(host).dispatchEvent(new CustomEvent('clicked'));
    await settle(fixture);
    expect(settings.saveSettingsNow).toHaveBeenCalledOnceWith({ crm: { email_replies_to_inbox: true } });
    expect(toast.success).toHaveBeenCalledWith('Las respuestas por correo llegarán a la Bandeja');
    expect(fixture.componentInstance.isOpen()).toBeFalse();
  });

  it('a failed save keeps the modal open with the choice and shows the error', async () => {
    const { fixture, settings, toast } = setup(() => of({ data: {} } as Response) as never);
    await open(fixture);
    settings.saveSettingsNow.and.returnValue(throwError(() => new Error('down')));
    (fixture.componentInstance as unknown as { draft: { set(v: boolean): void } }).draft.set(true);
    await settle(fixture);

    saveButton(fixture.nativeElement).dispatchEvent(new CustomEvent('clicked'));
    await settle(fixture);
    expect(toast.error).toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(fixture.componentInstance.isOpen()).toBeTrue();
  });

  it('a failed load shows the error state with a retry and blocks «Guardar»', async () => {
    let fail = true;
    const { fixture, settings, host } = setup(() =>
      (fail ? throwError(() => new Error('down')) : of({ data: { crm: { email_replies_to_inbox: true } } })) as never,
    );
    await open(fixture);
    const empty = host.querySelector('app-empty-state') as HTMLElement;
    expect(empty.getAttribute('title')).toBe('No pudimos cargar el ajuste');
    expect(toggle(host)).toBeNull();
    expect(saveButton(host).disabled).toBeTrue();

    fail = false;
    empty.dispatchEvent(new CustomEvent('refreshClick'));
    await settle(fixture);
    expect(settings.getSettings).toHaveBeenCalledTimes(2);
    expect(host.querySelector('app-empty-state')).toBeNull();
    expect(toggle(host)?.ngModel).toBeTrue();
  });

  it('the late answer of a previous opening never overwrites the newer one', async () => {
    const answers = [new Subject<Response>(), new Subject<Response>()];
    const pending = [...answers];
    const { fixture, host } = setup(() => pending.shift()!.asObservable() as never);
    await open(fixture);
    fixture.componentRef.setInput('isOpen', false);
    await settle(fixture);
    await open(fixture);

    answers[1].next({ data: { crm: { email_replies_to_inbox: true } } });
    answers[1].complete();
    await settle(fixture);
    answers[0].next({ data: { crm: { email_replies_to_inbox: false } } });
    answers[0].complete();
    await settle(fixture);

    expect(toggle(host)?.ngModel).toBeTrue();
    expect(host.querySelector('[role="status"]')).toBeNull();
  });
});
