import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';

import { AuthService } from './auth.service';
import { TokenRefreshTimerService } from './token-refresh-timer.service';

describe('TokenRefreshTimerService — builder preview frame (QUI-1091)', () => {
  let refreshToken: jasmine.Spy;
  let service: TokenRefreshTimerService;

  beforeEach(() => {
    refreshToken = jasmine.createSpy('refreshToken').and.returnValue(of({ data: { expires_in: 3600 } }));
    TestBed.configureTestingModule({
      providers: [
        { provide: AuthService, useValue: { refreshToken } },
        { provide: Store, useValue: { dispatch: jasmine.createSpy('dispatch') } },
      ],
    });
    service = TestBed.inject(TokenRefreshTimerService);
    jasmine.clock().install();
  });

  afterEach(() => {
    service.stopTimer();
    jasmine.clock().uninstall();
  });

  it('outside a preview frame it still renews the session before it expires (unchanged)', () => {
    service.inPreviewFrame = () => false;
    service.startTimer(600_000);
    jasmine.clock().tick(300_001);
    expect(refreshToken).toHaveBeenCalledTimes(1);
    service.stopTimer();
  });

  it('inside a preview frame it never renews the shared session', () => {
    service.inPreviewFrame = () => true;
    service.startTimer(600_000);
    jasmine.clock().tick(600_000);
    expect(refreshToken).not.toHaveBeenCalled();
  });
});
