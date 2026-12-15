import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { WorkflowSecretsApiService } from '../../../secrets/workflow-secrets-api.service';
import { WorkflowSecretRow } from '../../../secrets/workflow-secrets.interfaces';
import { StoredCredentialPickerComponent, storedCredentialOptions } from './stored-credential-picker.component';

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

/** QUI-1225 · review r1 H6/H7: credential selectors (HTTP «Credencial», «Enviar webhook» signing secret). */
describe('StoredCredentialPickerComponent (QUI-1225)', () => {
  let fixture: ComponentFixture<StoredCredentialPickerComponent>;
  let emitted: Array<string | undefined>;

  const render = (kind: 'secret' | 'api_key', value?: string) => {
    fixture = TestBed.createComponent(StoredCredentialPickerComponent);
    fixture.componentRef.setInput('kind', kind);
    fixture.componentRef.setInput('label', 'Secreto de firma *');
    fixture.componentRef.setInput('required', true);
    fixture.componentRef.setInput('value', value);
    emitted = [];
    fixture.componentInstance.valueChange.subscribe((v) => emitted.push(v));
    fixture.detectChanges();
    return fixture.componentInstance;
  };

  let api: { list: jasmine.Spy };

  beforeEach(() => {
    api = {
      list: jasmine
        .createSpy('list')
        .and.returnValue(of([row('FIRMA', 'secret'), row('ALEGRA_KEY', 'api_key'), row('CRM_TOKEN', 'secret')])),
    };
    TestBed.configureTestingModule({
      imports: [StoredCredentialPickerComponent],
      providers: [provideZonelessChangeDetection(), { provide: WorkflowSecretsApiService, useValue: api }],
    });
  });

  it('the signing secret offers only secrets, never API keys, and marks a name that no longer exists', () => {
    const c = render('secret', 'BORRADO');
    expect(c.options().map((o) => o.label)).toEqual(['Elige un secreto', 'FIRMA', 'CRM_TOKEN', 'BORRADO (ya no existe)']);
    c.choose('FIRMA');
    c.choose('__none__');
    expect(emitted).toEqual(['FIRMA', undefined]);
  });

  it('the HTTP credential offers only API keys', () => {
    const c = render('api_key');
    expect(c.options().map((o) => o.value)).toEqual(['__none__', 'ALEGRA_KEY']);
  });

  it('H12: a saved name is not marked as gone before the list arrives', () => {
    const pending = new Subject<WorkflowSecretRow[]>();
    api.list.and.returnValue(pending);
    const c = render('secret', 'FIRMA');
    expect(c.loaded()).toBeFalse();
    expect(c.options().map((o) => o.label)).toEqual(['Elige un secreto', 'FIRMA']);
    pending.next([row('FIRMA', 'secret')]);
    expect(c.loaded()).toBeTrue();
    expect(c.options().map((o) => o.label)).toEqual(['Elige un secreto', 'FIRMA']);
  });

  it('H12: when the list fails the saved name stays without the mark', () => {
    api.list.and.returnValue(throwError(() => new Error('boom')));
    const c = render('secret', 'FIRMA');
    expect(c.loaded()).toBeFalse();
    expect(c.options().map((o) => o.label)).toEqual(['Elige un secreto', 'FIRMA']);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('No pudimos cargar tus secretos.');
  });

  it('H13: the selector is marked required without a doubled asterisk', () => {
    const c = render('secret', 'FIRMA');
    expect(c.selectorLabel()).toBe('Secreto de firma');
    const label: HTMLElement = fixture.nativeElement.querySelector('label');
    const text = label.textContent ?? '';
    expect(text).toContain('Secreto de firma');
    expect(text.split('*').length - 1).toBe(1);
  });

  it('H13: an API key picker speaks of API keys and credentials, not secrets', () => {
    const c = render('api_key', 'BORRADA');
    expect(c.options()[0].label).toBe('Elige una API key');
    api.list.and.returnValue(throwError(() => new Error('boom')));
    render('api_key');
    fixture.detectChanges();
    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('No pudimos cargar tus credenciales.');
    expect(text).not.toContain('secretos');
  });

  it('storedCredentialOptions keeps the saved name visible when it is missing', () => {
    expect(storedCredentialOptions(['A_KEY'], 'A_KEY', 'Sin credencial', true).map((o) => o.label)).toEqual([
      'Sin credencial',
      'A_KEY',
    ]);
    expect(storedCredentialOptions([], 'OLD', 'Sin credencial', true).at(-1)).toEqual({ value: 'OLD', label: 'OLD (ya no existe)' });
    expect(storedCredentialOptions([], 'OLD', 'Sin credencial', false).at(-1)).toEqual({ value: 'OLD', label: 'OLD' });
  });
});
