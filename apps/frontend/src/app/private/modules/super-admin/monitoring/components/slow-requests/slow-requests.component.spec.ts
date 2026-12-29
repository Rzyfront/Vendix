import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { SlowRequest } from '../../interfaces';
import { SlowRequestsComponent, slowRequestCause } from './slow-requests.component';

const slow = (over: Partial<SlowRequest> = {}): SlowRequest => ({
  timestamp: '2026-12-25T15:00:00.000Z',
  method: 'GET',
  path: '/api/store/orders/:id',
  statusCode: 200,
  totalMs: 1000,
  waitMs: 0,
  dbMs: 0,
  loopMs: 0,
  gcMs: 0,
  queries: 58,
  newConnections: 13,
  concurrent: 2,
  ...over,
});

describe('SlowRequestsComponent (QUI-1396)', () => {
  it('nombra la causa que más pesa, y «Otra» si ninguna explica la mitad', () => {
    expect(slowRequestCause(slow({ waitMs: 700, dbMs: 200 }))).toBe('Espera por conexión');
    expect(slowRequestCause(slow({ loopMs: 800, dbMs: 700 }))).toBe('Servidor ocupado');
    expect(slowRequestCause(slow({ dbMs: 500 }))).toBe('Base de datos');
    expect(slowRequestCause(slow({ dbMs: 300, waitMs: 200 }))).toBe('Otra');
  });

  it('muestra cada respuesta lenta y el estado de las conexiones', async () => {
    TestBed.configureTestingModule({
      imports: [SlowRequestsComponent],
      providers: [provideZonelessChangeDetection()],
    });
    const fixture = TestBed.createComponent(SlowRequestsComponent);
    fixture.componentRef.setInput('requests', [
      slow({ waitMs: 700, slowestQuery: 'SELECT … FROM orders WHERE store_id = $1', slowestQueryMs: 640 }),
      slow({ path: '/api/store/reports', aborted: true }),
    ]);
    fixture.componentRef.setInput('pools', [
      { name: 'a', total: 20, idle: 15, waiting: 3, max: 20 },
      { name: 'b', total: 5, idle: 5, waiting: 0, max: 20 },
    ]);
    await fixture.whenStable();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('GET /api/store/orders/:id');
    expect(text).toContain('GET /api/store/reports (abandonada)');
    expect(text).not.toContain('/api/store/orders/:id (abandonada)');
    expect(text).toContain('1000 ms');
    expect(text).toContain('640 ms · SELECT … FROM orders WHERE store_id = $1');
    expect(text).toContain('Espera por conexión');
    expect(text).toContain('25 abiertas, 5 en uso, 3 en espera');
  });
});
