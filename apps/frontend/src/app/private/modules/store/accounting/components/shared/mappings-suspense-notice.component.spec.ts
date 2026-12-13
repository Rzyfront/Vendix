import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';

import { MappingsSuspenseNoticeComponent } from './mappings-suspense-notice.component';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { selectAccountMappings } from '../../state/selectors/accounting.selectors';
import { loadAccountMappings } from '../../state/actions/accounting.actions';

describe('MappingsSuspenseNoticeComponent — permiso account_mappings:read (r11 H16)', () => {
  const blockedRow = {
    mapping_key: 'a',
    account_status: 'missing',
    suspense_account_code: '289590',
    suspense_account_name: 'Partidas por Clasificar',
  };
  let dispatch: jasmine.Spy;

  function setup(allowed: boolean, rows: unknown[]) {
    dispatch = jasmine.createSpy('dispatch');
    const has = jasmine.createSpy('hasPermission').and.callFake((p: string) =>
      allowed && p === 'store:accounting:account_mappings:read',
    );
    TestBed.configureTestingModule({
      imports: [MappingsSuspenseNoticeComponent],
      providers: [
        provideRouter([]),
        {
          provide: Store,
          useValue: {
            select: (s: unknown) => (s === selectAccountMappings ? of(rows) : of(null)),
            dispatch,
          },
        },
        { provide: AuthFacade, useValue: { fiscalScope: signal('STORE'), hasPermission: has } },
      ],
    });
    const fixture = TestBed.createComponent(MappingsSuspenseNoticeComponent);
    fixture.detectChanges();
    return fixture;
  }

  it('sin el permiso no carga los mapeos ni muestra el aviso', () => {
    const fixture = setup(false, [blockedRow]);
    expect(dispatch).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('[data-testid="mappings-suspense-notice"]')).toBeNull();
  });

  it('con el permiso carga los mapeos si no hay y muestra el aviso si hay bloqueos', () => {
    const empty = setup(true, []);
    expect(dispatch).toHaveBeenCalledWith(loadAccountMappings({}));
    expect(empty.nativeElement.querySelector('[data-testid="mappings-suspense-notice"]')).toBeNull();
    TestBed.resetTestingModule();
    const fixture = setup(true, [blockedRow]);
    expect(fixture.nativeElement.querySelector('[data-testid="mappings-suspense-notice"]')).not.toBeNull();
  });
});
