import { TestBed } from '@angular/core/testing';

import { ToastService } from '../../shared/components/toast/toast.service';
import { AiPoolNoticeService } from './ai-pool-notice.service';

/** QUI-1473 — the AI pool notice shows once per window, renewal and level. */
describe('AiPoolNoticeService', () => {
  let warning: jasmine.Spy;
  let service: AiPoolNoticeService;

  beforeEach(() => {
    warning = jasmine.createSpy('warning');
    TestBed.configureTestingModule({
      providers: [{ provide: ToastService, useValue: { warning } }],
    });
    service = TestBed.inject(AiPoolNoticeService);
  });

  it('shows the same notice once and a new level again', () => {
    service.show({ key: '7:window:t1:warning', message: 'Se renueva en 2 h.' });
    service.show({ key: '7:window:t1:warning', message: 'Se renueva en 1 h.' });
    service.show({ key: '7:window:t1:paused', message: 'Se reactiva en 1 h.' });
    expect(warning.calls.allArgs().map((a) => a[0])).toEqual([
      'Se renueva en 2 h.',
      'Se reactiva en 1 h.',
    ]);
  });

  it('a turn without notice shows nothing', () => {
    service.show(undefined);
    expect(warning).not.toHaveBeenCalled();
  });
});
