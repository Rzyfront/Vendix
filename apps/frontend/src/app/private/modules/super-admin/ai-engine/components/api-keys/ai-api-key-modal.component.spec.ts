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
import { AiApiKeyModalComponent } from './ai-api-key-modal.component';

const KEY: AiApiKey = {
  id: 1,
  name: 'OpenRouter principal',
  provider: 'openrouter',
  provider_label: 'OpenRouter',
  last4: '9999',
  status: 'ok',
  is_default: true,
  expires_at: null,
  last_tested_at: null,
  value_updated_at: null,
  models: [{ id: 7, label: 'Vex', model_id: 'google/gemini', is_active: true }],
};

describe('AiApiKeyModalComponent · vaciar una clave (QUI-1479)', () => {
  let fixture: ComponentFixture<AiApiKeyModalComponent>;
  let api: jasmine.SpyObj<AiApiKeysService>;
  let dialog: jasmine.SpyObj<DialogService>;

  beforeEach(async () => {
    api = jasmine.createSpyObj<AiApiKeysService>('AiApiKeysService', [
      'update',
      'create',
    ]);
    api.update.and.returnValue(of({ key: KEY, test: null }));
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);

    await TestBed.configureTestingModule({
      imports: [AiApiKeyModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AiApiKeysService, useValue: api },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj<ToastService>('ToastService', ['error']),
        },
        { provide: DialogService, useValue: dialog },
        // app-input lo inyecta, aunque aquí no hay campos de dinero.
        { provide: CurrencyFormatService, useValue: {} },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(AiApiKeyModalComponent);
    fixture.componentRef.setInput('mode', 'value');
    fixture.componentRef.setInput('apiKey', KEY);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  async function pressClear(): Promise<void> {
    const button = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Vaciarla'),
    );
    expect(button).toBeDefined();
    button?.click();
    await fixture.whenStable();
  }

  it('pide confirmar, nombra los modelos y no cambia nada si se cancela', async () => {
    dialog.confirm.and.resolveTo(false);
    await pressClear();

    const { message } = dialog.confirm.calls.mostRecent().args[0];
    expect(message).toContain('no se puede recuperar');
    expect(message).toContain('Vex');
    expect(api.update).not.toHaveBeenCalled();
  });

  it('la vacía después de confirmar', async () => {
    dialog.confirm.and.resolveTo(true);
    await pressClear();

    expect(api.update).toHaveBeenCalledOnceWith(1, {
      api_key: null,
      expires_at: null,
    });
  });
});
