import { Injector } from '@angular/core';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { VEX_TOUR_CONFIG } from '../configs/vex-tour.config';
import { TourService } from './tour.service';

describe('TourService', () => {
  function setup(config: Record<string, unknown>) {
    let settings = { id: 1, user_id: 2, app_type: 'STORE_ADMIN', config };
    const auth = {
      getUserSettings: () => settings,
      updateUserSettings: jasmine
        .createSpy('updateUserSettings')
        .and.callFake((next: typeof settings) => (settings = next)),
    };
    const service = Injector.create({
      providers: [
        { provide: TourService },
        { provide: AuthFacade, useValue: auth },
      ],
    }).get(TourService);
    return { service, auth, current: () => settings };
  }

  it('ofrece el recorrido de Vex solo hasta que se completa o se salta', () => {
    for (const close of ['completeTour', 'skipTour'] as const) {
      const { service } = setup({ panel_ui: {} });
      expect(service.canShowTour(VEX_TOUR_CONFIG.id)).toBeTrue();
      service[close](VEX_TOUR_CONFIG.id);
      expect(service.canShowTour(VEX_TOUR_CONFIG.id)).toBeFalse();
    }
  });

  it('conserva las preferencias y el registro de guías ya retiradas (QUI-1282)', () => {
    const { service, auth, current } = setup({
      theme: 'dark',
      panel_ui: { STORE_ADMIN: { pos: true } },
      tours: { completedTours: ['guia-retirada'], skippedTours: ['otra'] },
    });
    expect(service.canShowTour(VEX_TOUR_CONFIG.id)).toBeTrue();
    expect(auth.updateUserSettings).not.toHaveBeenCalled();

    service.completeTour(VEX_TOUR_CONFIG.id);
    expect(current().config).toEqual({
      theme: 'dark',
      panel_ui: { STORE_ADMIN: { pos: true } },
      tours: {
        completedTours: ['guia-retirada', VEX_TOUR_CONFIG.id],
        skippedTours: ['otra'],
      },
    });
  });
});
