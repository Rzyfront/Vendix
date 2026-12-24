import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of } from 'rxjs';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { WorkflowSecretsApiService } from '../../../secrets/workflow-secrets-api.service';
import { WorkflowSecretRow } from '../../../secrets/workflow-secrets.interfaces';
import { HttpActionApiService } from './http-action-api.service';
import { HttpActionEditorComponent } from './http-action-editor.component';

const row = (name: string, kind: 'secret' | 'api_key'): WorkflowSecretRow => ({
  id: name.length,
  name,
  description: null,
  kind,
  meta: kind === 'api_key' ? { placement: 'bearer', allowed_host: 'api.alegra.com' } : null,
  last_used_at: null,
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
});

/** QUI-1225 · review r2 H12/H13: «Credencial» selector and `{{secrets.X}}` shortcuts of the HTTP action. */
describe('HttpActionEditorComponent (QUI-1225)', () => {
  let fixture: ComponentFixture<HttpActionEditorComponent>;
  let list: jasmine.Spy;

  const render = (map: Record<string, string> = {}) => {
    fixture = TestBed.createComponent(HttpActionEditorComponent);
    fixture.componentRef.setInput('map', map);
    fixture.detectChanges();
    return fixture.componentInstance;
  };

  beforeEach(() => {
    list = jasmine
      .createSpy('list')
      .and.returnValue(of([row('CRM_TOKEN', 'secret'), row('ALEGRA_KEY', 'api_key'), row('FIRMA', 'secret')]));
    TestBed.configureTestingModule({
      imports: [HttpActionEditorComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: WorkflowSecretsApiService, useValue: { list } },
        { provide: HttpActionApiService, useValue: {} },
        // `app-input` formats money: a stub keeps the real service (HttpClient, tenant) out.
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyFormatStyle: signal('dot_comma'),
            currencyDecimals: signal(0),
            loadCurrency: () => undefined,
            format: (v: number) => String(v),
          },
        },
      ],
    });
  });

  it('the credential selector offers «Sin credencial» and only API keys', () => {
    const c = render();
    expect(c.credentialOptions()).toEqual([
      { value: '__none__', label: 'Sin credencial' },
      { value: 'ALEGRA_KEY', label: 'ALEGRA_KEY' },
    ]);
  });

  it('the {{secrets.X}} shortcuts list secrets and never API keys', () => {
    const c = render();
    fixture.detectChanges();
    expect(c.secretNames()).toEqual(['CRM_TOKEN', 'FIRMA']);
    const shortcuts: string =
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="insert-url"]')?.textContent ?? '';
    expect(shortcuts).toContain('CRM_TOKEN');
    expect(shortcuts).not.toContain('ALEGRA_KEY');
  });

  it('H12: a saved credential is marked as gone only after the list arrives', () => {
    const pending = new Subject<WorkflowSecretRow[]>();
    list.and.returnValue(pending);
    const c = render({ credential: 'VIEJA_KEY' });
    expect(c.credentialOptions().at(-1)).toEqual({ value: 'VIEJA_KEY', label: 'VIEJA_KEY' });
    pending.next([row('ALEGRA_KEY', 'api_key')]);
    expect(c.credentialOptions().at(-1)).toEqual({ value: 'VIEJA_KEY', label: 'VIEJA_KEY (ya no existe)' });
  });

  it('H12: when the list fails the saved credential stays without the mark', () => {
    const failing = new Subject<WorkflowSecretRow[]>();
    list.and.returnValue(failing);
    const c = render({ credential: 'ALEGRA_KEY' });
    failing.error(new Error('boom'));
    expect(c.secretsError()).toBeTrue();
    expect(c.credentialOptions().at(-1)).toEqual({ value: 'ALEGRA_KEY', label: 'ALEGRA_KEY' });
  });
});
