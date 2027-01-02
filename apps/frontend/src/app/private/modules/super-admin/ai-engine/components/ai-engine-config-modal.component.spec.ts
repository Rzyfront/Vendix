import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Observable, of, throwError } from 'rxjs';
import {
  AiApiKey,
  AiApiKeyList,
  AiApiKeyProvider,
  AIEngineConfig,
} from '../interfaces';
import { AiApiKeysService } from '../services/ai-api-keys.service';
import {
  AIEngineConfigModalComponent,
  CONTEXT_WINDOW_MAX_TOKENS,
  CONTEXT_WINDOW_MIN_TOKENS,
} from './ai-engine-config-modal.component';

const PROVIDERS: AiApiKeyProvider[] = [
  { code: 'openrouter', label: 'OpenRouter', host: 'openrouter.ai', sdk: null },
  {
    code: 'openai',
    label: 'OpenAI',
    host: 'api.openai.com',
    sdk: 'openai_compatible',
  },
];

const savedKey = (extra: Partial<AiApiKey>): AiApiKey => ({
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
  models: [],
  ...extra,
});

const KEYS = [
  savedKey({}),
  savedKey({ id: 2, name: 'Pruebas', is_default: false }),
];

const model = (extra: Partial<AIEngineConfig>): AIEngineConfig =>
  ({
    id: 7,
    provider: 'Custom',
    sdk_type: 'openai_compatible',
    label: 'Modelo',
    model_id: 'google/gemini',
    base_url: 'https://openrouter.ai/api/v1',
    api_key_ref: '****1234',
    is_default: false,
    is_active: true,
    settings: {},
    ...extra,
  }) as AIEngineConfig;

describe('AIEngineConfigModalComponent · clave guardada o escrita (QUI-1479)', () => {
  let fixture: ComponentFixture<AIEngineConfigModalComponent>;
  let sent: Record<string, unknown>;
  let list: () => Observable<AiApiKeyList>;

  beforeEach(async () => {
    list = () => of({ keys: KEYS, providers: PROVIDERS });
    await TestBed.configureTestingModule({
      imports: [AIEngineConfigModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: AiApiKeysService,
          useValue: { list: () => list() },
        },
      ],
    })
      .overrideComponent(AIEngineConfigModalComponent, {
        set: { template: '', imports: [] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(AIEngineConfigModalComponent);
    fixture.componentInstance.submit.subscribe((dto) => {
      sent = dto as Record<string, unknown>;
    });
  });

  function open(config: AIEngineConfig | null): AIEngineConfigModalComponent {
    fixture.componentRef.setInput('config', config);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    return fixture.componentInstance;
  }

  it('un modelo con clave escrita sigue con ella y no reenvía la máscara', () => {
    open(model({ api_key_id: null })).onSubmit();

    expect(sent['api_key_id']).toBeNull();
    expect('api_key_ref' in sent).toBeFalse();
  });

  it('al pasar a una clave guardada envía su id y no toca la escrita', () => {
    const modal = open(model({ api_key_id: null }));
    modal.chooseKeySource('saved');
    modal.onSubmit();

    expect(sent['api_key_id']).toBe(1);
    expect('api_key_ref' in sent).toBeFalse();
  });

  it('abre un modelo conectado con su propia clave guardada', () => {
    open(model({ api_key_id: 2 })).onSubmit();

    expect(sent['api_key_id']).toBe(2);
  });

  it('un modelo nuevo de OpenRouter nace con la clave por defecto', () => {
    const modal = open(null);
    modal.form.patchValue({
      provider: 'Custom',
      label: 'Nuevo',
      model_id: 'google/gemini',
      base_url: 'https://openrouter.ai/api/v1',
    });
    modal.onSubmit();

    expect(sent['api_key_id']).toBe(1);
  });

  it('«Escribir clave» envía la clave tecleada y desconecta la guardada', () => {
    const modal = open(model({ api_key_id: 1 }));
    modal.chooseKeySource('written');
    modal.form.patchValue({ api_key_ref: ' clave-inventada ' });
    modal.onSubmit();

    expect(sent['api_key_id']).toBeNull();
    expect(sent['api_key_ref']).toBe('clave-inventada');
  });

  it('al cambiar la dirección a otro proveedor no arrastra la clave', () => {
    const modal = open(model({ api_key_id: 1 }));
    modal.form.patchValue({ base_url: 'https://api.openai.com/v1' });
    modal.onSubmit();

    expect(sent['api_key_id']).toBeNull();
  });

  it('recuerda la clave escogida mientras se reescribe la dirección', () => {
    const modal = open(model({ api_key_id: null }));
    modal.chooseKeySource('saved');
    modal.form.patchValue({ saved_key: '2' });
    modal.form.patchValue({ base_url: 'https://openr' });
    modal.form.patchValue({ base_url: 'https://openrouter.ai/api/v1' });
    modal.onSubmit();

    expect(sent['api_key_id']).toBe(2);
  });

  it('una clave tecleada antes de la dirección no se reemplaza por la guardada', () => {
    const modal = open(null);
    modal.form.patchValue({
      provider: 'Custom',
      label: 'Nuevo',
      model_id: 'google/gemini',
      api_key_ref: 'clave-inventada',
    });
    modal.form.patchValue({ base_url: 'https://openrouter.ai/api/v1' });
    modal.onSubmit();

    expect(sent['api_key_ref']).toBe('clave-inventada');
    expect(sent['api_key_id']).toBeNull();
  });

  it('si la lista de claves falla, solo cambia algo al escribir una', () => {
    list = () => throwError(() => new Error('sin red'));
    const modal = open(model({ api_key_id: 1 }));
    modal.onSubmit();
    expect('api_key_id' in sent).toBeFalse();

    modal.form.patchValue({ api_key_ref: 'clave-inventada' });
    modal.onSubmit();
    expect(sent['api_key_id']).toBeNull();
    expect(sent['api_key_ref']).toBe('clave-inventada');
  });

  it('un modelo «OpenRouter» sin dirección no recibe la clave de OpenAI', () => {
    list = () =>
      of({
        keys: [...KEYS, savedKey({ id: 3, name: 'OpenAI', provider: 'openai' })],
        providers: PROVIDERS,
      });
    const modal = open(
      model({ api_key_id: null, provider: 'OpenRouter', base_url: undefined }),
    );
    modal.chooseKeySource('saved');
    modal.onSubmit();

    expect(sent['api_key_id']).toBeNull();
  });

  it('no ofrece claves para una dirección que imita a OpenRouter', () => {
    const modal = open(
      model({ api_key_id: null, base_url: 'https://openrouter.ai.evil.com' }),
    );
    modal.chooseKeySource('saved');
    modal.onSubmit();

    expect(sent['api_key_id']).toBeNull();
  });
});

describe('AIEngineConfigModalComponent · ventana de contexto (tokens)', () => {
  let fixture: ComponentFixture<AIEngineConfigModalComponent>;
  let emitted: Record<string, unknown>[];

  beforeEach(async () => {
    emitted = [];
    await TestBed.configureTestingModule({
      imports: [AIEngineConfigModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: AiApiKeysService,
          useValue: { list: () => of({ keys: KEYS, providers: PROVIDERS }) },
        },
      ],
    })
      .overrideComponent(AIEngineConfigModalComponent, {
        set: { template: '', imports: [] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(AIEngineConfigModalComponent);
    fixture.componentInstance.submit.subscribe((dto) => {
      emitted.push(dto as Record<string, unknown>);
    });
  });

  function open(
    config: AIEngineConfig | null,
    prefill: AIEngineConfig | null = null,
  ): AIEngineConfigModalComponent {
    fixture.componentRef.setInput('config', config);
    fixture.componentRef.setInput('prefill', prefill);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    return fixture.componentInstance;
  }

  function lastSettings(): Record<string, unknown> {
    const last = emitted[emitted.length - 1];
    return (last?.['settings'] ?? {}) as Record<string, unknown>;
  }

  it('agrega context_window_tokens en settings al guardar sin perder otras claves', () => {
    const modal = open(
      model({
        settings: {
          maxTokens: 4096,
          custom_preserved: 'keep-me',
        },
      }),
    );

    modal.form.patchValue({ context_window_tokens: '128000' });
    modal.onSubmit();

    expect(emitted.length).toBe(1);
    expect(lastSettings()['context_window_tokens']).toBe(128000);
    expect(lastSettings()['maxTokens']).toBe(4096);
    expect(lastSettings()['custom_preserved']).toBe('keep-me');
  });

  it('carga context_window_tokens al abrir y lo conserva si no se edita', () => {
    const modal = open(
      model({
        settings: {
          context_window_tokens: 200000,
          custom_preserved: true,
        },
      }),
    );

    expect(modal.form.get('context_window_tokens')?.value).toBe(200000);
    modal.onSubmit();

    expect(emitted.length).toBe(1);
    expect(lastSettings()['context_window_tokens']).toBe(200000);
    expect(lastSettings()['custom_preserved']).toBe(true);
  });

  it('si el campo se deja vacío o se borra, elimina context_window_tokens de settings', () => {
    const modal = open(
      model({
        settings: {
          context_window_tokens: 128000,
          maxTokens: 2048,
          custom_preserved: 'keep',
        },
      }),
    );

    modal.form.patchValue({ context_window_tokens: '' });
    modal.onSubmit();

    expect(emitted.length).toBe(1);
    expect('context_window_tokens' in lastSettings()).toBeFalse();
    expect(lastSettings()['maxTokens']).toBe(2048);
    expect(lastSettings()['custom_preserved']).toBe('keep');
  });

  it('al crear una configuración nueva sin ventana de contexto no escribe la clave', () => {
    const modal = open(null);
    modal.form.patchValue({
      provider: 'Custom',
      label: 'Nuevo modelo',
      model_id: 'google/gemini-2.5',
    });
    modal.onSubmit();

    expect(emitted.length).toBe(1);
    expect('context_window_tokens' in lastSettings()).toBeFalse();
  });

  it('copia context_window_tokens al duplicar (prefill) y limpia al abrir otra sin valor', () => {
    const duplicated = open(
      null,
      model({ settings: { context_window_tokens: 256000 } }),
    );
    expect(duplicated.form.get('context_window_tokens')?.value).toBe(256000);
    duplicated.onSubmit();
    expect(lastSettings()['context_window_tokens']).toBe(256000);

    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();

    const other = open(model({ settings: {} }), null);
    expect(other.form.get('context_window_tokens')?.value).toBeNull();
  });

  it('acepta los límites válidos (1024 y 2.000.000) y rechaza menores, mayores o decimales', () => {
    const modal = open(model({ settings: {} }));

    for (const valid of [
      null,
      '',
      CONTEXT_WINDOW_MIN_TOKENS,
      128000,
      CONTEXT_WINDOW_MAX_TOKENS,
    ]) {
      modal.form.patchValue({ context_window_tokens: valid });
      expect(modal.contextWindowControl.valid).toBeTrue();
      expect(modal.contextWindowError()).toBe('');
    }

    const invalidCases: Array<{ value: unknown; expectedMessage: string }> = [
      { value: 1023, expectedMessage: 'Debe ser al menos 1.024 tokens.' },
      { value: 0, expectedMessage: 'Debe ser al menos 1.024 tokens.' },
      { value: -500, expectedMessage: 'Debe ser al menos 1.024 tokens.' },
      { value: 2_000_001, expectedMessage: 'No puede superar 2.000.000 tokens.' },
      { value: 32768.5, expectedMessage: 'Debe ser un número entero.' },
      { value: 'abc', expectedMessage: 'Debe ser un número entero.' },
    ];

    for (const { value, expectedMessage } of invalidCases) {
      modal.form.patchValue({ context_window_tokens: value });
      expect(modal.contextWindowControl.invalid).toBeTrue();
      expect(modal.contextWindowError()).toBe(expectedMessage);
      modal.onSubmit();
    }

    expect(emitted.length).toBe(0);
  });

  it('avisa cuando Max Tokens es mayor o igual que la ventana configurada o el default de 32.768', () => {
    const modal = open(model({ settings: {} }));

    modal.form.patchValue({ max_tokens: 4096, context_window_tokens: 128000 });
    expect(modal.maxTokensWarning()).toBeNull();

    modal.form.patchValue({ max_tokens: 8192, context_window_tokens: 8192 });
    expect(modal.maxTokensWarning()).toContain('8.192');
    expect(modal.maxTokensWarning()).toContain('mayor o igual');

    modal.form.patchValue({ max_tokens: 16384, context_window_tokens: 8192 });
    expect(modal.maxTokensWarning()).toContain('16.384');
    expect(modal.maxTokensWarning()).toContain('8.192');

    // Con ventana vacía aplica el fallback del motor (32.768)
    modal.form.patchValue({ max_tokens: 32768, context_window_tokens: '' });
    expect(modal.maxTokensWarning()).toContain('32.768');

    modal.form.patchValue({ max_tokens: 4096, context_window_tokens: '' });
    expect(modal.maxTokensWarning()).toBeNull();

    // Si la ventana tiene error de validación propio, no duplica aviso cruzado
    modal.form.patchValue({ max_tokens: 4096, context_window_tokens: 500 });
    expect(modal.maxTokensWarning()).toBeNull();
  });
});
