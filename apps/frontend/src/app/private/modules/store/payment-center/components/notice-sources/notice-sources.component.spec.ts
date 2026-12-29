import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { NoticeSource, NoticeSourceList } from '../../interfaces/notice-source.interface';
import { PaymentAssistantService } from '../../services/payment-assistant.service';
import { PaymentCenterService } from '../../services/payment-center.service';
import { NoticeSourcesComponent } from './notice-sources.component';

const source = (over: Partial<NoticeSource> = {}): NoticeSource => ({
  id: 1,
  scope: 'store',
  name: 'Correo principal',
  email: 'pagos@ejemplo.co',
  mailbox_address: 'pagos-abc@in.example',
  state: 'connected',
  last_notice_at: '2026-12-27T14:00:00.000Z',
  days_without_notices: 0,
  bank_account_ids: [3],
  accounts: [{ id: 3, name: 'Principal', bank_name: 'Bancolombia', last4: '1234' }],
  store_ids: [7],
  stores: [],
  can_edit: true,
  ...over,
});
const nequi = source({
  id: 2, name: 'Correo de Nequi', email: 'nequi@ejemplo.co', state: 'unconfirmed', last_notice_at: null, bank_account_ids: [], accounts: [],
});

describe('NoticeSourcesComponent (QUI-1467)', () => {
  let api: jasmine.SpyObj<PaymentAssistantService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;
  let navigate: jasmine.Spy;
  let fixture: ComponentFixture<NoticeSourcesComponent>;

  async function settle(): Promise<void> {
    fixture.detectChanges();
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  }

  async function open(list: Partial<NoticeSourceList>, inputs: Record<string, unknown> = {}) {
    api = jasmine.createSpyObj<PaymentAssistantService>('PaymentAssistantService', [
      'sources', 'createSource', 'updateSource', 'removeSource', 'rotateMailbox',
    ]);
    api.sources.and.returnValue(of({ sources: [], unlisted: [], stores: [], ...list }));
    api.updateSource.and.callFake((id) => of(source({ id })));
    api.removeSource.and.returnValue(of(undefined));
    const center = jasmine.createSpyObj<PaymentCenterService>('PaymentCenterService', ['bankAccounts']);
    center.bankAccounts.and.returnValue(of([{ id: 8, name: 'Nequi', bank_name: 'Nequi', last4: '5678' }]));
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    TestBed.configureTestingModule({
      imports: [NoticeSourcesComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: PaymentAssistantService, useValue: api },
        { provide: PaymentCenterService, useValue: center },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$ ${v}` } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
      ],
    });
    navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    fixture = TestBed.createComponent(NoticeSourcesComponent);
    for (const [name, value] of Object.entries({ canEdit: true, receiving: true, ...inputs })) fixture.componentRef.setInput(name, value);
    await settle();
    return fixture.componentInstance;
  }
  const text = () => ((fixture.nativeElement as HTMLElement).textContent ?? '').replace(/\s+/g, ' ');
  const cards = () => [...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>('[data-testid="notice-source"]')];
  async function press(root: HTMLElement, label: string): Promise<void> {
    const button = [...root.querySelectorAll('button')].find((b) => b.textContent?.includes(label));
    if (!button) throw new Error(`no button «${label}»`);
    button.click();
    await settle();
  }
  const guide = (queryParams: Record<string, number>) => [['/admin/payments/connect-bank'], { queryParams }];

  afterEach(() => fixture.destroy());

  it('each mail shows its name, accounts, state and last notice', async () => {
    await open({ sources: [source(), nequi] });
    expect(cards().length).toBe(2);
    expect(cards()[0].textContent).toContain('pagos@ejemplo.co');
    expect(cards()[0].textContent).toContain('Bancolombia · ••1234');
    expect(cards()[0].textContent).toContain('Conectado');
    expect(cards()[0].textContent).toContain('27/12/2026');
    expect(cards()[1].textContent).toContain('Esperando el primer aviso');
    expect(cards()[1].textContent).toContain('Falta elegir a qué cuentas te pagan');
    expect(cards()[1].textContent).toContain('Aún no llega ningún aviso');
  });

  it('«Probar» and «Seguir conectando» open the step by step of that mail', async () => {
    await open({ sources: [source(), nequi] });
    await press(cards()[0], 'Probar');
    expect(navigate.calls.mostRecent().args).toEqual(guide({ correo: 1, paso: 6 }));
    await press(cards()[1], 'Seguir conectando');
    expect(navigate.calls.mostRecent().args).toEqual(guide({ correo: 2 }));
  });

  it('«Agregar otro correo» creates it and opens its own step by step; the first one is created there', async () => {
    await open({ sources: [source()] });
    api.createSource.and.returnValue(of(nequi));
    await press(fixture.nativeElement, 'Agregar otro correo');
    expect(api.createSource).toHaveBeenCalledOnceWith({});
    expect(navigate.calls.mostRecent().args).toEqual(guide({ correo: 2, paso: 1 }));
    fixture.destroy();
    TestBed.resetTestingModule();

    await open({});
    expect(text()).toContain('Todavía no hay correos conectados');
    await press(fixture.nativeElement, 'Conectar un correo');
    expect(api.createSource).not.toHaveBeenCalled();
    expect(navigate.calls.mostRecent().args).toEqual(guide({ paso: 1 }));
  });

  it('a mail that is not in the list is offered, with its address already written', async () => {
    await open({ sources: [source()], unlisted: [{ email: 'otro@ejemplo.co', last_notice_at: '2026-12-27T14:00:00.000Z', verified: true }] });
    api.createSource.and.returnValue(of(nequi));
    const notice = (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('[data-testid="unlisted-source"]');
    expect(notice?.textContent).toContain('otro@ejemplo.co');
    expect(notice?.textContent).toContain('No se usó');
    if (notice) await press(notice, 'Agregarlo');
    expect(api.createSource).toHaveBeenCalledOnceWith({ email: 'otro@ejemplo.co' });
  });

  it('pauses, resumes and removes only that mail; removing asks first', async () => {
    const page = await open({ sources: [source(), source({ id: 2, name: 'Correo de Nequi', state: 'paused' })] });
    const changed = jasmine.createSpy('changed');
    page.changed.subscribe(changed);
    await press(cards()[0], 'Pausar');
    expect(api.updateSource).toHaveBeenCalledOnceWith(1, { paused: true });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(cards()[1].textContent).not.toContain('Probar');
    await press(cards()[1], 'Reanudar');
    expect(api.updateSource.calls.mostRecent().args).toEqual([2, { paused: false }]);

    dialog.confirm.and.resolveTo(false);
    await press(cards()[1], 'Quitar');
    expect(dialog.confirm.calls.mostRecent().args[0].message).toContain('los pagos que ya validó no cambian');
    expect(api.removeSource).not.toHaveBeenCalled();
    dialog.confirm.and.resolveTo(true);
    await press(cards()[1], 'Quitar');
    expect(api.removeSource).toHaveBeenCalledOnceWith(2);
  });

  it('editing sends only what changed', async () => {
    const page = await open({ sources: [source()] });
    page.edit(source());
    await settle();
    expect(page.accountOptions().map((option) => option.value)).toEqual([3, 8]);
    await page.save();
    expect(api.updateSource).not.toHaveBeenCalled();
    page.edit(source());
    page.form.patchValue({ name: ' Correo del local ', bank_account_ids: [3, 8] });
    await page.save();
    expect(api.updateSource).toHaveBeenCalledOnceWith(1, { name: 'Correo del local', bank_account_ids: [3, 8] });
    expect(page.showEdit()).toBeFalse();
  });

  it('«Cambiar correo» asks before dropping what was edited, and only then', async () => {
    const page = await open({ sources: [source()] });
    page.edit(source());
    await page.changeEmail(source());
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledTimes(1);

    page.edit(source());
    page.form.patchValue({ name: 'Correo del local' });
    dialog.confirm.and.resolveTo(false);
    await page.changeEmail(source());
    expect(dialog.confirm.calls.mostRecent().args[0].title).toBe('Tienes cambios sin guardar');
    expect(page.showEdit()).toBeTrue();
    expect(page.form.getRawValue().name).toBe('Correo del local');
    expect(navigate).toHaveBeenCalledTimes(1);
    dialog.confirm.and.resolveTo(true);
    await page.changeEmail(source());
    expect(page.showEdit()).toBeFalse();
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it('with several stores a mail must serve at least one', async () => {
    const shared = source({ scope: 'organization', store_ids: [7, 9], stores: [
      { id: 7, name: 'Centro', active: true, assistant_on: true }, { id: 9, name: 'Norte', active: true, assistant_on: false },
    ] });
    const page = await open({ sources: [shared], stores: [{ id: 7, name: 'Centro' }, { id: 9, name: 'Norte' }] });
    expect(cards()[0].textContent).toContain('Centro, Norte (asistente apagado)');
    page.edit(shared);
    page.form.patchValue({ store_ids: [] });
    await page.save();
    expect(api.updateSource).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('Elige al menos una tienda.');
    page.form.patchValue({ store_ids: [7] });
    await page.save();
    expect(api.updateSource).toHaveBeenCalledOnceWith(1, { store_ids: [7] });
  });

  it('a deactivated store is named, and it can be taken out of the mail', async () => {
    const shared = source({ scope: 'organization', store_ids: [7, 9], stores: [
      { id: 7, name: 'Centro', active: true, assistant_on: true }, { id: 9, name: 'Norte', active: false, assistant_on: true },
    ] });
    const page = await open({ sources: [shared] });
    expect(cards()[0].textContent).toContain('Centro, Norte (desactivada)');
    page.edit(shared);
    expect(page.storeOptions().map((option) => option.label)).toEqual(['Centro', 'Norte (desactivada)']);
    page.form.patchValue({ store_ids: [7] });
    await page.save();
    expect(api.updateSource).toHaveBeenCalledOnceWith(1, { store_ids: [7] });
  });

  it('a mail that could not be proven to be from the bank is offered with a warning', async () => {
    await open({ sources: [source()], unlisted: [{ email: 'otro@ejemplo.co', last_notice_at: '2026-12-27T14:00:00.000Z', verified: false }] });
    expect(text()).toContain('dice ser de tu banco');
    expect(text()).toContain('Agrégalo solo si conoces ese correo');
  });

  it('changing the address asks first and warns to update the forwarding', async () => {
    const page = await open({ sources: [source()] });
    api.rotateMailbox.and.returnValue(of({ address: 'pagos-new@in.example', rotated_at: '2026-12-27T14:00:00.000Z' }));
    page.edit(source());
    dialog.confirm.and.resolveTo(false);
    await page.rotate(source());
    expect(api.rotateMailbox).not.toHaveBeenCalled();
    dialog.confirm.and.resolveTo(true);
    await page.rotate(source());
    expect(api.rotateMailbox).toHaveBeenCalledOnceWith(1);
    expect(page.editing()?.mailbox_address).toBe('pagos-new@in.example');
  });

  it('who only reads, or does not manage all its stores, cannot change it', async () => {
    await open({ sources: [source()] }, { canEdit: false });
    expect((fixture.nativeElement as HTMLElement).querySelectorAll('button').length).toBe(0);
    fixture.destroy();
    TestBed.resetTestingModule();
    const page = await open({ sources: [source({ can_edit: false })] });
    expect(cards()[0].querySelectorAll('button').length).toBe(0);
    expect(text()).toContain('solo lo cambia quien las maneja todas');
    await page.remove(source({ can_edit: false }));
    expect(dialog.confirm).not.toHaveBeenCalled();
  });

  it('says when nothing can arrive, and lets retry when the list cannot be read', async () => {
    const page = await open({ sources: [source()] }, { unavailable: true, receiving: false });
    expect(text()).toContain('La recepción de correos no está disponible por ahora');
    expect(text()).not.toContain('Agregar otro correo');
    api.sources.and.returnValue(throwError(() => new Error('offline')));
    await page.load();
    await settle();
    expect(text()).toContain('Reintentar');
  });
});
