import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { CampaignSendWindow } from '../shared/crm-segments.interface';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CampaignSendWindowComponent } from './campaign-send-window.component';

describe('CampaignSendWindowComponent (QUI-1495)', () => {
  let fixture: ComponentFixture<CampaignSendWindowComponent>;
  let api: jasmine.SpyObj<CrmSegmentsService>;
  let moved: boolean[];

  const open = async (answer: CampaignSendWindow | 'error', at: string | null = null, inputs: Record<string, unknown> = {}) => {
    api = jasmine.createSpyObj<CrmSegmentsService>('CrmSegmentsService', ['campaignSendWindow']);
    api.campaignSendWindow.and.returnValue(answer === 'error' ? throwError(() => new Error('x')) : of(answer));
    await TestBed.configureTestingModule({
      imports: [CampaignSendWindowComponent],
      providers: [provideZonelessChangeDetection(), { provide: CrmSegmentsService, useValue: api }],
    }).compileComponents();
    fixture = TestBed.createComponent(CampaignSendWindowComponent);
    moved = [];
    fixture.componentInstance.movedChange.subscribe((value) => moved.push(value));
    fixture.componentRef.setInput('at', at);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    for (let i = 0; i < 2; i += 1) {
      fixture.detectChanges();
      await fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    fixture.detectChanges();
  };
  const text = () => (fixture.nativeElement as HTMLElement).textContent?.replace(/\s+/g, ' ') ?? '';

  it('dentro del horario sale apenas se confirma', async () => {
    await open({ allowed: true, reason: null, send_at: '2026-10-27T15:00:00Z' });
    expect(text()).toContain('Sale apenas confirmes');
    expect(moved.at(-1)).toBeFalse();
  });

  it('en un festivo dice por qué no sale y cuándo saldrá, en hora de Colombia', async () => {
    await open({ allowed: false, reason: 'holiday', send_at: '2026-11-03T12:00:00Z' }, '2026-11-02T15:00:00Z');
    expect(api.campaignSendWindow).toHaveBeenCalledOnceWith('2026-11-02T15:00:00Z');
    expect(text()).toContain('Ese día es festivo');
    expect(text()).toMatch(/3 de noviembre.*7:00/);
    expect(moved.at(-1)).toBeTrue();
  });

  it('si no se puede consultar, dice el horario en vez de prometer una hora', async () => {
    await open('error');
    expect(text()).toContain('lunes a viernes de 7 a. m. a 7 p. m.');
    expect(moved.at(-1)).toBeFalse();
  });

  it('QUI-1492: en la tarjeta el beneficio queda ya; dice cuándo saldrá el aviso y que en iPhone no suena', async () => {
    await open({ allowed: false, reason: 'after_hours', send_at: '2026-10-28T13:00:00Z' }, null, { card: true });
    expect(api.campaignSendWindow).toHaveBeenCalledWith(null, 'loyalty_card');
    expect(text()).toContain('El beneficio queda en la tarjeta apenas confirmes');
    expect(text()).toContain('fuera del horario de avisos de la sede: el aviso saldrá el');
    expect(text()).toContain('En iPhone no suena');
    // El envío no se corre: el botón sigue enviando ahora.
    expect(moved.at(-1)).toBeFalse();
  });

  it('QUI-1492: avisa si el doble sello termina antes de que pueda sonar', async () => {
    await open({ allowed: false, reason: 'after_hours', send_at: '2026-10-28T13:00:00Z' }, null, {
      card: true,
      endsAt: '2026-10-28T02:00:00Z',
    });
    expect(text()).toContain('no alcanza a sonar');
  });
});
