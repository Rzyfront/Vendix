import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { PosAISummaryModalComponent } from './pos-ai-summary-modal.component';
import { AIStreamEvent, PosCashRegisterService } from '../services/pos-cash-register.service';

describe('PosAISummaryModalComponent — «Reintentar» y «Generar de nuevo» (QUI-1396)', () => {
  let streams: Subject<AIStreamEvent>[];
  let streamClosingSummary: jasmine.Spy;

  const open = async () => {
    streams = [];
    streamClosingSummary = jasmine.createSpy('streamClosingSummary').and.callFake(() => {
      const stream = new Subject<AIStreamEvent>();
      streams.push(stream);
      return stream;
    });
    await TestBed.configureTestingModule({
      imports: [PosAISummaryModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: PosCashRegisterService, useValue: { streamClosingSummary } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(PosAISummaryModalComponent);
    fixture.componentRef.setInput('sessionId', 7);
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
    return fixture.componentInstance;
  };
  const answer = (content: string) => {
    const stream = streams.at(-1)!;
    stream.next({ type: 'text', content });
    stream.next({ type: 'done' });
  };
  const asked = () =>
    streamClosingSummary.calls.allArgs().map(([, options]) => options.regenerate);

  it('si la IA falla al pedir otro, «Reintentar» vuelve a pedir otro', async () => {
    const modal = await open();
    answer('Viejo');
    modal.regenerate();
    streams.at(-1)!.next({ type: 'error', error: 'La IA no respondió' });
    expect(modal.status()).toBe('error');

    modal.retry();
    answer('Nuevo');

    expect(asked()).toEqual([false, true, true]);
    expect(modal.rawText()).toBe('Nuevo');
    expect(modal.status()).toBe('done');
  });

  it('si se corta la conexión, «Reintentar» sigue el que se está generando', async () => {
    const modal = await open();
    answer('Viejo');
    modal.regenerate();
    streams.at(-1)!.next({ type: 'error', connection_lost: true });

    modal.retry();
    answer('Nuevo');

    expect(asked()).toEqual([false, true, false]);
    expect(modal.rawText()).toBe('Nuevo');
  });

  it('si tras el corte vuelve el de antes, no lo da por nuevo: pide otro', async () => {
    const modal = await open();
    answer('Viejo');
    modal.regenerate();
    streams.at(-1)!.next({ type: 'error', connection_lost: true });
    modal.retry();
    answer('Viejo');

    expect(modal.status()).toBe('loading');
    answer('Nuevo');
    expect(asked()).toEqual([false, true, false, true]);
    expect(modal.rawText()).toBe('Nuevo');
  });

  it('un fallo en la primera apertura se reintenta sin pedir uno nuevo', async () => {
    const modal = await open();
    streams.at(-1)!.next({ type: 'error', error: 'Sin cupo' });
    modal.retry();
    expect(asked()).toEqual([false, false]);
  });
});
