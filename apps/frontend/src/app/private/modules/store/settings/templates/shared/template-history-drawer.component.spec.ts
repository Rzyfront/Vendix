import { ComponentFixture, TestBed } from '@angular/core/testing';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { of, throwError } from 'rxjs';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { TemplateHistoryDrawerComponent, type TemplateHistoryRestored } from './template-history-drawer.component';
import { TemplatesApiService } from './templates-api.service';
import type { TemplateVersionSummary } from './templates.model';

const VERSIONS: TemplateVersionSummary[] = [
  { id: 30, version: 3, source: 'vex', label: null, created_at: '2026-12-08T15:00:00.000Z', author: { id: 1, name: 'Ana Ruiz' } },
  { id: 29, version: 2, source: 'manual', label: null, created_at: '2026-12-07T15:00:00.000Z', author: { id: 1, name: 'Ana Ruiz' } },
  { id: 28, version: 1, source: 'original', label: 'Original', created_at: '2026-12-06T15:00:00.000Z', author: null },
];

describe('TemplateHistoryDrawerComponent (QUI-1199 P8)', () => {
  let fixture: ComponentFixture<TemplateHistoryDrawerComponent>;
  let api: jasmine.SpyObj<TemplatesApiService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;
  let restored: TemplateHistoryRestored[];

  async function setup(options: { channel?: 'print' | 'email'; ref?: string; versions?: unknown; dirty?: boolean; open?: boolean } = {}) {
    api = jasmine.createSpyObj<TemplatesApiService>('TemplatesApiService', ['versions', 'restoreVersion', 'restoreFactory']);
    api.versions.and.returnValue((options.versions ?? of(VERSIONS)) as never);
    api.restoreVersion.and.returnValue(of({}) as never);
    api.restoreFactory.and.returnValue(of({}) as never);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    dialog.confirm.and.resolveTo(true);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'info', 'warning']);

    await TestBed.configureTestingModule({
      imports: [TemplateHistoryDrawerComponent],
      providers: [
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        { provide: TemplatesApiService, useValue: api },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(TemplateHistoryDrawerComponent);
    fixture.componentRef.setInput('channel', options.channel ?? 'print');
    fixture.componentRef.setInput('templateRef', options.ref ?? 'pos_sale_ticket');
    fixture.componentRef.setInput('templateName', 'Ticket de venta POS');
    fixture.componentRef.setInput('dirty', options.dirty ?? false);
    restored = [];
    fixture.componentInstance.restored.subscribe((event) => restored.push(event));
    fixture.componentInstance.isOpen.set(options.open ?? true);
    await settle();
  }

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const body = () => document.body;
  const versionRow = (n: number) => body().querySelector(`[data-testid="template-version-${n}"]`) as HTMLElement | null;
  const factoryButton = () =>
    body().querySelector('[data-testid="template-history-factory"] button') as HTMLButtonElement;

  afterEach(() => fixture?.destroy());

  it('lists the versions with source, author and the current one first', async () => {
    await setup();
    expect(api.versions).toHaveBeenCalledWith('print', 'pos_sale_ticket');
    expect(versionRow(3)?.textContent).toContain('Diseñada con Vex');
    expect(versionRow(3)?.textContent).toContain('Actual');
    expect(versionRow(3)?.textContent).toContain('Ana Ruiz');
    expect(versionRow(3)?.querySelector('button')).toBeNull();
    expect(versionRow(1)?.textContent).toContain('Original');
    expect(versionRow(1)?.textContent).toContain('Sistema');
    expect(versionRow(2)?.textContent).toContain('Restaurar');
  });

  it('restores a version after confirming and tells the editor', async () => {
    await setup();
    (versionRow(2)!.querySelector('button') as HTMLButtonElement).click();
    await settle();

    expect(dialog.confirm).toHaveBeenCalledWith(jasmine.objectContaining({ title: 'Restaurar la versión 2' }));
    expect(api.restoreVersion).toHaveBeenCalledWith('print', 'pos_sale_ticket', 29);
    expect(toast.success).toHaveBeenCalledWith('Versión 2 restaurada.');
    expect(restored).toEqual([{ kind: 'version', version: 2 }]);
    expect(api.versions).toHaveBeenCalledTimes(2);
  });

  it('does nothing when the confirmation is cancelled', async () => {
    await setup();
    dialog.confirm.and.resolveTo(false);
    (versionRow(2)!.querySelector('button') as HTMLButtonElement).click();
    await settle();

    expect(api.restoreVersion).not.toHaveBeenCalled();
    expect(restored).toEqual([]);
  });

  it('warns that unsaved changes are lost', async () => {
    await setup({ dirty: true });
    (versionRow(1)!.querySelector('button') as HTMLButtonElement).click();
    await settle();

    const message = dialog.confirm.calls.mostRecent().args[0].message;
    expect(message).toContain('Los cambios sin guardar del editor se pierden.');
  });

  it('confirms «Restaurar de fábrica» as a danger action and puts the Vendix standard back', async () => {
    await setup();
    factoryButton().click();
    await settle();

    const confirm = dialog.confirm.calls.mostRecent().args[0];
    expect(confirm.confirmVariant).toBe('danger');
    expect(confirm.message).toContain('vuelve al formato estándar de Vendix');
    expect(api.restoreFactory).toHaveBeenCalledWith('print', 'pos_sale_ticket');
    expect(toast.success).toHaveBeenCalledWith('El formato volvió al estándar de Vendix.');
    expect(restored).toEqual([{ kind: 'factory' }]);
  });

  it('keeps a print format restorable to factory even without history', async () => {
    await setup({ versions: of([]) });
    expect(body().textContent).toContain('Aún no hay versiones');
    expect(factoryButton().disabled).toBeFalse();
  });

  it('H8: hides the action of a library email without versions (no Vendix starting point)', async () => {
    await setup({ channel: 'email', ref: '5', versions: of([]) });
    expect(body().textContent).toContain('Aún no hay versiones');
    expect(factoryButton()).toBeNull();
    expect(body().textContent).not.toContain('Volver a la primera versión');
  });

  it('H8: an email with history says «Volver a la primera versión», never «de fábrica»', async () => {
    await setup({ channel: 'email', ref: '5' });
    expect(factoryButton().disabled).toBeFalse();
    expect(factoryButton().textContent).toContain('Volver a la primera versión');
    expect(factoryButton().textContent).not.toContain('Restaurar de fábrica');
    expect(body().textContent).toContain('deja la plantilla como la primera que se guardó');
  });

  it('H8: a return to the first version is badged «Primera versión» outside print, «De fábrica» on a print format', async () => {
    const returned: TemplateVersionSummary = {
      id: 31,
      version: 4,
      source: 'factory',
      label: null,
      created_at: '2026-12-08T16:00:00.000Z',
      author: { id: 1, name: 'Ana Ruiz' },
    };
    await setup({ channel: 'email', ref: '5', versions: of([returned, ...VERSIONS]) });
    expect(versionRow(4)?.textContent).toContain('Primera versión');
    expect(versionRow(4)?.textContent).not.toContain('De fábrica');
    fixture.destroy();
    TestBed.resetTestingModule();

    await setup({ versions: of([returned, ...VERSIONS]) });
    expect(versionRow(4)?.textContent).toContain('De fábrica');
  });

  it('print keeps «Restaurar de fábrica» in the button', async () => {
    await setup();
    expect(factoryButton().textContent).toContain('Restaurar de fábrica');
  });

  it('H26: the «Más» menu path loads the history and stops with a notice when there is nothing to go back to', async () => {
    await setup({ channel: 'email', ref: '5', versions: of([]), open: false });
    expect(api.versions).not.toHaveBeenCalled();
    await fixture.componentInstance.restoreFactory();
    expect(api.versions).toHaveBeenCalledWith('email', '5');

    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(api.restoreFactory).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledWith('Esta plantilla aún no tiene versiones a las cuales volver.');
  });

  it('H26: the «Más» menu path restores to the first version with the history closed', async () => {
    await setup({ channel: 'email', ref: '5', open: false });
    await fixture.componentInstance.restoreFactory();

    expect(api.versions).toHaveBeenCalledWith('email', '5');
    expect(dialog.confirm.calls.mostRecent().args[0].title).toBe('Volver a la primera versión');
    expect(api.restoreFactory).toHaveBeenCalledWith('email', '5');
    expect(restored).toEqual([{ kind: 'factory' }]);
  });

  it('H26: a role that cannot manage never reaches the confirmation', async () => {
    await setup({ channel: 'email', ref: '5' });
    fixture.componentRef.setInput('canManage', false);
    await fixture.componentInstance.restoreFactory();
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalled();
  });

  it('shows the 422 of a version that no longer validates and keeps the history', async () => {
    await setup();
    api.restoreVersion.and.returnValue(
      throwError(() => ({ status: 422, error: { message: 'La variable «x» no existe para este formato.' } })) as never,
    );
    (versionRow(2)!.querySelector('button') as HTMLButtonElement).click();
    await settle();

    expect(toast.error).toHaveBeenCalled();
    expect(restored).toEqual([]);
    expect(versionRow(2)).not.toBeNull();
  });

  it('shows the error with a retry when the history does not load', async () => {
    await setup({ versions: throwError(() => ({ status: 500 })) });
    expect(body().textContent).toContain('No pudimos cargar el historial');
  });

  it('hides restore actions to a role that cannot manage', async () => {
    await setup();
    fixture.componentRef.setInput('canManage', false);
    await settle();
    expect(versionRow(2)?.querySelector('button')).toBeNull();
    expect(factoryButton().disabled).toBeTrue();
  });
});
