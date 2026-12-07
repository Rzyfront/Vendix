import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { Router, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import {
  FISCAL_SETUP_STATUS_PERMISSION,
  FiscalSetupStatusCardComponent,
} from './fiscal-setup-status-card.component';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { FiscalOperationsService } from '../../../../fiscal-operations/services/fiscal-operations.service';
import { FiscalConfigChecklist } from '../../../../fiscal-operations/interfaces/fiscal-operations.interface';

const item = (key: string, complete: boolean, link_hint = 'fiscal/dian') => ({
  key,
  label: `Pieza ${key}`,
  complete,
  detail: `Detalle ${key}`,
  link_hint,
});

describe('FiscalSetupStatusCardComponent (QUI-1084)', () => {
  const fiscalScope = signal<'STORE' | 'ORGANIZATION'>('STORE');
  const owner = signal(true);
  const permissions = signal<string[]>([]);
  let getConfigChecklist: jasmine.Spy;

  function checklist(items: ReturnType<typeof item>[], pct: number): FiscalConfigChecklist {
    return { completion_pct: pct, items };
  }

  function render(response: unknown) {
    getConfigChecklist.and.returnValue(
      response instanceof Error ? throwError(() => response) : of({ data: response }),
    );
    const fixture = TestBed.createComponent(FiscalSetupStatusCardComponent);
    fixture.detectChanges();
    return fixture;
  }

  const text = (el: HTMLElement) => el.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const card = (el: HTMLElement) =>
    el.querySelector<HTMLElement>('[data-testid="fiscal-setup-status-card"]');

  beforeEach(() => {
    fiscalScope.set('STORE');
    owner.set(true);
    permissions.set([]);
    getConfigChecklist = jasmine.createSpy('getConfigChecklist');
    TestBed.configureTestingModule({
      imports: [FiscalSetupStatusCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: AuthFacade,
          useValue: {
            fiscalScope,
            isOwner: () => owner(),
            hasPermission: (p: string) => permissions().includes(p),
          },
        },
        { provide: FiscalOperationsService, useValue: { getConfigChecklist } },
      ],
    });
  });

  afterEach(() => TestBed.resetTestingModule());

  it('muestra % completo, piezas listas y solo los pendientes del checklist de la tienda', () => {
    const fixture = render(
      checklist([item('a', true), item('b', false), item('c', false, 'invoicing/resolutions')], 33),
    );
    const el: HTMLElement = fixture.nativeElement;

    expect(getConfigChecklist).toHaveBeenCalledOnceWith('store');
    expect(card(el)).not.toBeNull();
    expect(text(el)).toContain('Estado de tu configuración fiscal');
    expect(text(el)).toContain('33% completo');
    expect(text(el)).toContain('1 de 3 piezas listas. Te faltan 2.');
    expect(text(el)).toContain('Pieza b');
    expect(text(el)).toContain('Pieza c');
    expect(text(el)).not.toContain('Pieza a');
  });

  it('con más de 3 pendientes lista los 3 primeros y lo dice', () => {
    const fixture = render(
      checklist([item('a', false), item('b', false), item('c', false), item('d', false)], 0),
    );
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelectorAll('li').length).toBe(3);
    expect(text(el)).toContain('0 de 4 piezas listas. Te faltan 4; abajo las primeras 3.');
    expect(text(el)).not.toContain('Pieza d');
  });

  it('un pendiente lleva a la misma pantalla que Operación fiscal', () => {
    const fixture = render(checklist([item('b', false, 'invoicing/resolutions')], 0));
    const router = TestBed.inject(Router);
    const navigate = spyOn(router, 'navigateByUrl').and.resolveTo(true);
    (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('li button')!.click();
    expect(navigate).toHaveBeenCalledWith('/admin/invoicing/resolutions');
  });

  it('«Ver configuración fiscal» abre Operación fiscal', () => {
    const fixture = render(checklist([item('b', false)], 0));
    const router = TestBed.inject(Router);
    const navigate = spyOn(router, 'navigateByUrl').and.resolveTo(true);
    fixture.componentInstance.openFiscalOperations();
    expect(navigate).toHaveBeenCalledWith('/admin/fiscal');
  });

  it('con la configuración completa no muestra nada', () => {
    const fixture = render(checklist([item('a', true), item('b', true)], 100));
    expect(card(fixture.nativeElement)).toBeNull();
  });

  it('si el checklist falla, la tarjeta queda oculta sin romper el panel', () => {
    const fixture = render(new Error('500'));
    expect(card(fixture.nativeElement)).toBeNull();
  });

  it('tienda con fiscal de la organización: ni pide ni muestra', () => {
    fiscalScope.set('ORGANIZATION');
    const fixture = render(checklist([item('b', false)], 0));
    expect(getConfigChecklist).not.toHaveBeenCalled();
    expect(card(fixture.nativeElement)).toBeNull();
  });

  it('usuario sin permiso del tablero fiscal: ni pide ni muestra', () => {
    owner.set(false);
    const fixture = render(checklist([item('b', false)], 0));
    expect(getConfigChecklist).not.toHaveBeenCalled();
    expect(card(fixture.nativeElement)).toBeNull();
  });

  it('usuario no dueño con el permiso del tablero fiscal sí la ve', () => {
    owner.set(false);
    permissions.set([FISCAL_SETUP_STATUS_PERMISSION]);
    const fixture = render(checklist([item('b', false)], 0));
    expect(card(fixture.nativeElement)).not.toBeNull();
  });
});
