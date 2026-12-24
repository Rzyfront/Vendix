import { TestBed } from '@angular/core/testing';
import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { of } from 'rxjs';

import { OrgFiscalScopeSelectorComponent } from './org-fiscal-scope-selector.component';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { ApiErrorService } from '../../../../../core/services/api-error.service';
import { OrganizationStoresService } from '../../stores/services/organization-stores.service';

/** F6-R2, F6-R5, F6-R11: establishment selector in both fiscal scopes. */
describe('OrgFiscalScopeSelectorComponent (F6)', () => {
  const STORES = [
    { id: 11, name: 'Norte' },
    { id: 12, name: 'Sur' },
  ];
  const fiscalScope = signal<'STORE' | 'ORGANIZATION'>('ORGANIZATION');
  let getStores: jasmine.Spy;
  let emitted: Array<number | null>;

  async function render(scope: 'STORE' | 'ORGANIZATION', inputs: Record<string, unknown> = {}) {
    fiscalScope.set(scope);
    emitted = [];
    getStores = jasmine.createSpy('getStores').and.returnValue(of({ data: STORES }));
    TestBed.configureTestingModule({
      imports: [OrgFiscalScopeSelectorComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: AuthFacade,
          useValue: { fiscalScope, userOrganization: signal({ id: 1, name: 'Org D' }) },
        },
        { provide: OrganizationStoresService, useValue: { getStores } },
        { provide: ApiErrorService, useValue: { humanize: (_e: unknown, fallback: string) => fallback } },
      ],
    });
    TestBed.overrideComponent(OrgFiscalScopeSelectorComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(OrgFiscalScopeSelectorComponent);
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    fixture.componentInstance.storeChange.subscribe((id) => emitted.push(id));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture;
  }

  const options = (fixture: { nativeElement: HTMLElement }) =>
    Array.from(fixture.nativeElement.querySelectorAll('option')).map((option) => option.textContent?.trim());
  const select = (fixture: { nativeElement: HTMLElement }) =>
    fixture.nativeElement.querySelector('[data-testid="org-fiscal-store-select"]') as HTMLSelectElement;

  afterEach(() => TestBed.resetTestingModule());

  it('ORGANIZATION: «Establecimiento» con «Todos (consolidado)» y las tiendas por nombre; arranca en Todos', async () => {
    const fixture = await render('ORGANIZATION');
    expect(fixture.nativeElement.textContent).toContain('Establecimiento');
    expect(options(fixture)).toEqual(['Todos (consolidado)', 'Norte', 'Sur']);
    expect(emitted).toEqual([null]);
  });

  it('ORGANIZATION: elegir Norte emite su tienda; volver a Todos emite null', async () => {
    const fixture = await render('ORGANIZATION');
    select(fixture).value = '11';
    select(fixture).dispatchEvent(new Event('change'));
    select(fixture).value = '';
    select(fixture).dispatchEvent(new Event('change'));
    expect(emitted).toEqual([null, 11, null]);
  });

  it('ORGANIZATION: respeta la tienda pedida por la página', async () => {
    await render('ORGANIZATION', { selectedStoreId: 12 });
    expect(emitted).toEqual([12]);
  });

  it('F6-R2 STORE: nunca ofrece «Todos» y siempre manda una tienda (la primera por defecto)', async () => {
    const fixture = await render('STORE');
    expect(options(fixture)).toEqual(['Norte', 'Sur']);
    expect(emitted).toEqual([11]);
  });

  it('ORGANIZATION sin consolidado (allowConsolidated=false) también manda siempre una tienda', async () => {
    const fixture = await render('ORGANIZATION', { allowConsolidated: false });
    expect(options(fixture)).toEqual(['Norte', 'Sur']);
    expect(emitted).toEqual([11]);
  });

  it('pantalla del NIT (entityLevel) en ORGANIZATION: sin selector y null; en STORE sigue eligiendo tienda', async () => {
    const org = await render('ORGANIZATION', { entityLevel: true });
    expect(select(org)).toBeNull();
    expect(getStores).not.toHaveBeenCalled();
    expect(emitted).toEqual([null]);
    TestBed.resetTestingModule();
    await render('STORE', { entityLevel: true });
    expect(emitted).toEqual([11]);
  });

  it('una tienda elegida no se deshace mientras la página la recibe; un valor nuevo de la página sí la cambia', async () => {
    const fixture = await render('STORE');
    expect(emitted).toEqual([11]);
    expect(fixture.componentInstance.currentStoreId()).toBe(11);
    select(fixture).value = '12';
    select(fixture).dispatchEvent(new Event('change'));
    await fixture.whenStable();
    expect(emitted).toEqual([11, 12]);
    expect(fixture.componentInstance.currentStoreId()).toBe(12);
    fixture.componentRef.setInput('selectedStoreId', 11);
    await fixture.whenStable();
    expect(fixture.componentInstance.currentStoreId()).toBe(11);
    expect(emitted).toEqual([11, 12]);
  });

  it('F6-R11: muestra nombres de tienda, nunca ids', async () => {
    const fixture = await render('ORGANIZATION', { selectedStoreId: 11 });
    expect(fixture.componentInstance.selectedStoreName()).toBe('Establecimiento: Norte');
    expect(options(fixture).join(' ')).not.toMatch(/\b1[12]\b/);
  });
});
