import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { OperatingScopeComponent } from './operating-scope.component';
import { OperatingScopeWizardService } from './services/operating-scope.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';

/** QUI-1269: el menú sigue el modo real sin cerrar sesión. */
describe('OperatingScopeComponent · sesión al día (QUI-1269)', () => {
  let refreshUser: jasmine.Spy;

  function create(real: string, session: string): OperatingScopeComponent {
    refreshUser = jasmine.createSpy('refreshUser');
    TestBed.configureTestingModule({
      imports: [OperatingScopeComponent],
      providers: [
        {
          provide: OperatingScopeWizardService,
          useValue: {
            getCurrent: () => of({ current: real, audit_log_recent: [] }),
          },
        },
        {
          provide: AuthFacade,
          useValue: { operatingScope: signal(session), refreshUser },
        },
      ],
    });
    TestBed.overrideComponent(OperatingScopeComponent, {
      set: { template: '', imports: [] },
    });
    return TestBed.createComponent(OperatingScopeComponent).componentInstance;
  }

  it('refresca la sesión si guarda un modo distinto al real', () => {
    create('ORGANIZATION', 'STORE');
    expect(refreshUser).toHaveBeenCalledTimes(1);
  });

  it('no refresca si ya coincide, y sí tras aplicar un cambio', () => {
    const component = create('STORE', 'STORE');
    expect(refreshUser).not.toHaveBeenCalled();

    component.onApplied({} as never);
    expect(refreshUser).toHaveBeenCalledTimes(1);
  });
});
