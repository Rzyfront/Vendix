import { HttpEventType, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { GuestOrderSseService } from './guest-order-sse.service';

class FakeEventSource {
  static all: FakeEventSource[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(readonly url: string) { FakeEventSource.all.push(this); }
  close(): void { this.closed = true; }
  send(payload: unknown): void {
    this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) } as MessageEvent);
  }
}

describe('GuestOrderSseService · seguimiento en vivo (QUI-1486)', () => {
  const realEventSource = window.EventSource;
  let service: GuestOrderSseService;
  let http: HttpTestingController;
  let visibility: DocumentVisibilityState;
  let refresh: jasmine.Spy;
  const last = () => FakeEventSource.all[FakeEventSource.all.length - 1];
  const progress = (stage: string) => ({ kitchen: true, fulfillment: 'delivery', stage });
  const setVisibility = (value: DocumentVisibilityState) => {
    visibility = value;
    document.dispatchEvent(new Event('visibilitychange'));
  };

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-28T20:00:00Z'));
    FakeEventSource.all = [];
    (window as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
    visibility = 'visible';
    spyOnProperty(document, 'visibilityState').and.callFake(() => visibility);
    refresh = jasmine.createSpy('refresh');
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(GuestOrderSseService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    try { TestBed.resetTestingModule(); }
    finally {
      window.EventSource = realEventSource;
      jasmine.clock().uninstall();
    }
  });

  it('solo dice «En vivo» cuando llega el primer dato, y aplica el avance', () => {
    service.connect('tok', 7, refresh);
    expect(last().url).toContain('/ecommerce/invoice-data/tok/stream?store_id=7');
    expect(service.connectionState()).toBe('connecting');
    last().send({ type: 'snapshot', order: { state: 'processing', progress: progress('preparing') } });
    expect(service.connectionState()).toBe('open');
    expect(service.progress()?.stage).toBe('preparing');
    last().send({ type: 'order.progress', state: 'processing', progress: progress('ready') });
    expect(service.progress()?.stage).toBe('ready');
    last().send({ type: 'order.progress', state: 'processing', progress: { stage: 'inventado' } });
    expect(service.progress()?.stage).toBe('ready');
  });

  it('volver de otra aplicación rehace la conexión aunque figure abierta', () => {
    service.connect('tok', 7, refresh);
    last().send({ type: 'snapshot', order: { state: 'processing' } });
    setVisibility('hidden');
    jasmine.clock().tick(5 * 60_000);
    const before = FakeEventSource.all.length;
    setVisibility('visible');
    expect(FakeEventSource.all.length).toBe(before + 1);
    expect(service.connectionState()).toBe('reconnecting');
    last().send({ type: 'snapshot', order: { state: 'finished', progress: progress('completed') } });
    expect(service.progress()?.stage).toBe('completed');
    expect(service.connectionState()).toBe('open');
  });

  it('perder la red quita «En vivo» y al volver se reconecta de inmediato', () => {
    service.connect('tok', 7, refresh);
    last().send({ type: 'snapshot', order: { state: 'processing' } });
    window.dispatchEvent(new Event('offline'));
    expect(service.connectionState()).toBe('error');
    window.dispatchEvent(new Event('online'));
    expect(FakeEventSource.all.length).toBe(2);
  });

  it('una conexión muda se da por muerta; con latidos sigue viva', () => {
    service.connect('tok', 7, refresh);
    last().send({ type: 'snapshot', order: { state: 'processing' } });
    for (let i = 0; i < 4; i++) { jasmine.clock().tick(30_000); last().send(': heartbeat'); }
    expect(FakeEventSource.all.length).toBe(1);
    jasmine.clock().tick(100_000);
    expect(FakeEventSource.all.length).toBeGreaterThan(1);
  });

  it('sin conexión consulta cada 20 s solo con la página visible; conectada no consulta', () => {
    service.connect('tok', 7, refresh);
    last().onerror?.();
    jasmine.clock().tick(20_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    visibility = 'hidden';
    jasmine.clock().tick(20_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    visibility = 'visible';
    last().send({ type: 'snapshot', order: { state: 'processing' } });
    jasmine.clock().tick(20_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('con cuenta lee el stream por HttpClient, sin sesión en la dirección, aun con bloques partidos', () => {
    service.connectAccount(95, refresh);
    expect(FakeEventSource.all.length).toBe(0);
    const request = http.expectOne((req) => req.url.endsWith('/ecommerce/account/orders/95/stream'));
    expect(request.request.urlWithParams).not.toContain('token');
    const push = (partialText: string) =>
      request.event({ type: HttpEventType.DownloadProgress, loaded: partialText.length, partialText });
    const first = `id: 1\ndata: ${JSON.stringify({ type: 'snapshot', order: { state: 'created', progress: progress('confirmed') } })}\n\n`;
    const second = `id: 2\ndata: ${JSON.stringify({ type: 'order.progress', state: 'created', progress: progress('ready') })}\n\n`;
    push(first.slice(0, 20));
    expect(service.connectionState()).toBe('connecting');
    push(first + second.slice(0, 30));
    expect(service.progress()?.stage).toBe('confirmed');
    push(first + second);
    expect(service.progress()?.stage).toBe('ready');
    expect(service.connectionState()).toBe('open');

    request.flush(first + second);
    expect(service.connectionState()).toBe('error');
    jasmine.clock().tick(1_000);
    http.expectOne((req) => req.url.endsWith('/ecommerce/account/orders/95/stream'));
  });

  it('al desconectar suelta la conexión, las escuchas y la consulta de respaldo', () => {
    service.connect('tok', 7, refresh);
    service.disconnect();
    expect(last().closed).toBeTrue();
    window.dispatchEvent(new Event('online'));
    jasmine.clock().tick(120_000);
    expect(FakeEventSource.all.length).toBe(1);
    expect(refresh).not.toHaveBeenCalled();
  });
});
