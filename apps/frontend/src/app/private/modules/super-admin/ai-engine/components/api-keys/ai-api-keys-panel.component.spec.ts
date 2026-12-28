import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import {
  DialogService,
  ToastService,
} from '../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { AiApiKey } from '../../interfaces';
import { AiApiKeysService } from '../../services/ai-api-keys.service';
import { AiApiKeysPanelComponent } from './ai-api-keys-panel.component';

const KEY: AiApiKey = {
  id: 1,
  name: 'OpenRouter principal',
  provider: 'openrouter',
  provider_label: 'OpenRouter',
  last4: '9999',
  status: 'ok',
  is_default: true,
  expires_at: '2020-01-31',
  last_tested_at: null,
  value_updated_at: null,
  models: [{ id: 7, label: 'Vex', model_id: 'google/gemini', is_active: true }],
};

describe('AiApiKeysPanelComponent (QUI-1479)', () => {
  let fixture: ComponentFixture<AiApiKeysPanelComponent>;
  let api: jasmine.SpyObj<AiApiKeysService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;

  beforeEach(async () => {
    api = jasmine.createSpyObj<AiApiKeysService>('AiApiKeysService', [
      'list',
      'test',
      'remove',
    ]);
    api.list.and.returnValue(of({ keys: [KEY], providers: [] }));
    api.remove.and.returnValue(of(null));
    toast = jasmine.createSpyObj<ToastService>('ToastService', [
      'success',
      'error',
      'warning',
    ]);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    dialog.confirm.and.resolveTo(true);

    await TestBed.configureTestingModule({
      imports: [AiApiKeysPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AiApiKeysService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        // app-input lo inyecta, aunque aquí no hay campos de dinero.
        { provide: CurrencyFormatService, useValue: {} },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(AiApiKeysPanelComponent);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  it('muestra últimos 4, estado, vencimiento y modelos que la usan', () => {
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';

    for (const expected of [
      '••••9999',
      'Funciona',
      'Por defecto',
      'Venció el 31',
      'La usa 1 modelo',
      'Vex',
      'Cambiar clave',
    ]) {
      expect(text).toContain(expected);
    }
  });

  it('una clave que el servidor no puede leer no dice «Funciona»', async () => {
    api.list.and.returnValue(
      of({ keys: [{ ...KEY, status: 'unreadable' as const }], providers: [] }),
    );
    fixture.componentInstance.load();
    await fixture.whenStable();
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';

    expect(text).toContain('No se puede leer');
    expect(text).toContain('Pégala de nuevo');
    expect(text).not.toContain('Funciona');
  });

  it('no deja eliminar una clave en uso y dice en qué modelos', async () => {
    await fixture.componentInstance.remove(KEY);

    expect(api.remove).not.toHaveBeenCalled();
    expect(toast.warning.calls.mostRecent().args[0]).toContain('Vex');
  });

  it('elimina una clave sin uso después de confirmar', async () => {
    await fixture.componentInstance.remove({ ...KEY, models: [] });

    expect(api.remove).toHaveBeenCalledOnceWith(1);
  });

  it('una prueba rechazada actualiza el estado y avisa', () => {
    api.test.and.returnValue(
      of({
        key: { ...KEY, status: 'failed' },
        test: { ok: false, message: 'OpenRouter rechazó la clave' },
      }),
    );
    fixture.componentInstance.test(KEY);

    expect(fixture.componentInstance.keys()[0].status).toBe('failed');
    expect(toast.error).toHaveBeenCalledWith('OpenRouter rechazó la clave');
  });
});
