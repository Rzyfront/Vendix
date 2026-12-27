import { registerLocaleData } from '@angular/common';
import localeEsCO from '@angular/common/locales/es-CO';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ArCollectionPanelComponent } from './ar-collection-panel.component';
import { CollectionActivitiesService } from '../../services/collection-activities.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { AccountReceivable, CollectionActivitiesResponse } from '../../interfaces/cartera.interface';

registerLocaleData(localeEsCO, 'es-CO');

const RECEIVABLE = {
  id: 5,
  customer: {
    id: 7,
    name: 'Distribuidora Andina S.A.S.',
    document_type: 'NIT',
    document_number: '900123456',
    verification_digit: '7',
    address: { line: 'Cra 7 # 10-20', city: 'Bogotá', state_province: 'Cundinamarca' },
  },
} as unknown as AccountReceivable;

function response(
  overrides: Partial<CollectionActivitiesResponse['contact_policy']> = {},
): CollectionActivitiesResponse {
  return {
    activities: [
      {
        id: 1,
        accounts_receivable_id: 5,
        channel: 'phone_call',
        direction: 'outbound',
        result: 'promise_to_pay',
        promise_date: '2026-12-11',
        contacted_at: '2026-12-06T15:00:00.000Z',
        outside_legal_window: true,
        legal_window_reason: 'sunday',
        created_by: { id: 3, name: 'Laura Cobros' },
        created_at: '2026-12-06T15:00:00.000Z',
      },
    ],
    contact_policy: {
      window: { allowed: true, reason: null, next_allowed_at: '2026-12-07T12:00:00.000Z' },
      contacted_today: false,
      week_channels: [],
      ...overrides,
    },
  };
}

describe('ArCollectionPanelComponent (QUI-1113)', () => {
  let fixture: ComponentFixture<ArCollectionPanelComponent>;
  let service: { list: jasmine.Spy; create: jasmine.Spy };
  let permissions: string[];

  async function render(
    data: CollectionActivitiesResponse,
    scope: 'store' | 'organization' = 'store',
  ): Promise<HTMLElement> {
    service.list.and.returnValue(of({ data }));
    fixture = TestBed.createComponent(ArCollectionPanelComponent);
    fixture.componentRef.setInput('scope', scope);
    fixture.componentRef.setInput('receivable', RECEIVABLE);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => {
    permissions = ['store:accounts_receivable:collection'];
    service = { list: jasmine.createSpy('list'), create: jasmine.createSpy('create') };
    TestBed.configureTestingModule({
      imports: [ArCollectionPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CollectionActivitiesService, useValue: service },
        { provide: AuthFacade, useValue: { hasPermission: (p: string) => permissions.includes(p) } },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['success', 'warning', 'error']),
        },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => String(v) } },
      ],
    });
  });

  it('fuera de horario, el próximo día sale en español', async () => {
    const text = (
      await render(
        response({
          window: { allowed: false, reason: 'after_hours', next_allowed_at: '2026-12-26T08:00:00' },
        } as never),
      )
    ).textContent!.replace(/\s/g, ' ');
    expect(text).toContain('Próximo horario: sábado 26/12 8:00 a. m.');
  });

  it('muestra el documento con DV y la dirección del deudor', async () => {
    const el = await render(response());
    expect(el.textContent).toContain('NIT 900123456-7');
    expect(el.textContent).toContain('Cra 7 # 10-20, Bogotá, Cundinamarca');
  });

  it('lista la gestión con usuario, resultado, promesa y la marca de la Ley 2300', async () => {
    const el = await render(response());
    expect(service.list).toHaveBeenCalledWith('store', 5, null);
    expect(el.textContent).toContain('Llamada');
    expect(el.textContent).toContain('Promesa de pago');
    expect(el.textContent).toContain('Laura Cobros');
    expect(el.textContent).toContain('Fuera de la Ley 2300: domingo');
  });

  it('avisa cuando no se puede contactar y qué canal ya se usó esta semana', async () => {
    const el = await render(
      response({
        window: { allowed: false, reason: 'holiday', next_allowed_at: '2026-12-09T12:00:00.000Z' },
        week_channels: ['whatsapp'],
      }),
    );
    expect(el.textContent).toContain('Fuera del horario permitido por la Ley 2300 (festivo)');
    expect(el.textContent).toContain('Esta semana ya se contactó por: WhatsApp');
  });

  it('sin el permiso de gestión no muestra el formulario', async () => {
    permissions = [];
    const el = await render(response());
    expect(el.textContent).not.toContain('Registrar gestión');
  });

  it('en la organización usa el permiso propio de la organización', async () => {
    permissions = ['organization:accounts_receivable:collection'];
    const el = await render(response(), 'organization');
    expect(service.list).toHaveBeenCalledWith('organization', 5, null);
    expect(el.textContent).toContain('Registrar gestión');
  });
});
