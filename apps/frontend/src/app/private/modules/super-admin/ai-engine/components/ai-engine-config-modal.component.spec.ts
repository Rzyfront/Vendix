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
import { AIEngineConfigModalComponent } from './ai-engine-config-modal.component';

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
