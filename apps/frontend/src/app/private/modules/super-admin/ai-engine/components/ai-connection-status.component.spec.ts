import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { of, throwError } from 'rxjs';
import { AIConnectionStatusComponent } from './ai-connection-status.component';
import { AIEngineService } from '../services/ai-engine.service';
import {
  DialogService,
  ToastService,
} from '../../../../../shared/components/index';
import { AIProviderHealth } from '../interfaces';

const HEALTH: AIProviderHealth = {
  connections: [
    {
      label: 'OpenRouter',
      checked_at: '2026-06-01T15:00:00.000Z',
      ok: false,
      can_check: true,
      expires_at: null,
      balance_usd: 4.5,
      balance_unknown: false,
      days_left: 9,
      problems: ['OpenRouter rechaza la conexión: la IA no funciona'],
    },
  ],
  queue: { on_hold: true, since: '2026-06-01T14:00:00.000Z', waiting: 12 },
  last_comparison: null,
};

/** QUI-1478: estado de la conexión de IA en Superadmin → Motor de IA → Salud. */
describe('AIConnectionStatusComponent (QUI-1478)', () => {
  let service: jasmine.SpyObj<AIEngineService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;
  let fixture: ComponentFixture<AIConnectionStatusComponent>;

  const text = () =>
    (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');

  beforeEach(async () => {
    service = jasmine.createSpyObj<AIEngineService>('AIEngineService', [
      'getProviderHealth',
      'reconcileSearchIndex',
    ]);
    service.getProviderHealth.and.returnValue(of(HEALTH));
    service.reconcileSearchIndex.and.returnValue(of(undefined));
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    toast = jasmine.createSpyObj<ToastService>('ToastService', [
      'success',
      'error',
    ]);
    await TestBed.configureTestingModule({
      imports: [AIConnectionStatusComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideMockStore(),
        { provide: AIEngineService, useValue: service },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(AIConnectionStatusComponent);
    await fixture.whenStable();
  });

  it('dice qué pasa, el saldo y cuántos esperan', () => {
    expect(text()).toContain('Con problema');
    expect(text()).toContain('rechaza la conexión');
    expect(text()).toContain('USD 4.50');
    expect(text()).toContain('12 pendientes');
  });

  it('dice cuando el proveedor no informa el saldo', async () => {
    expect(text()).not.toContain('Saldo no informado');
    const connection = {
      ...HEALTH.connections[0],
      ok: true,
      problems: [],
      balance_usd: null,
      balance_unknown: true,
    };
    service.getProviderHealth.and.returnValue(
      of({ ...HEALTH, connections: [connection] }),
    );
    fixture.componentInstance.load();
    await fixture.whenStable();
    expect(text()).toContain('Funciona');
    expect(text()).toContain('Saldo no informado: ponle un tope a la clave');
  });

  it('revisar solo cuenta y no pide confirmación', async () => {
    await fixture.componentInstance.reconcile(true);
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(service.reconcileSearchIndex).toHaveBeenCalledOnceWith(true);
  });

  it('completar pide confirmación y no hace nada si se cancela', async () => {
    dialog.confirm.and.resolveTo(false);
    await fixture.componentInstance.reconcile(false);
    expect(service.reconcileSearchIndex).not.toHaveBeenCalled();
    dialog.confirm.and.resolveTo(true);
    await fixture.componentInstance.reconcile(false);
    expect(service.reconcileSearchIndex).toHaveBeenCalledOnceWith(false);
  });

  it('si no carga, lo dice', async () => {
    service.getProviderHealth.and.returnValue(throwError(() => new Error('x')));
    fixture.componentInstance.load();
    await fixture.whenStable();
    expect(text()).toContain('No se pudo cargar el estado');
  });
});
