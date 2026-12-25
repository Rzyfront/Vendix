import { performance, PerformanceObserver } from 'perf_hooks';

const TICK_MS = 20;
const MIN_PAUSE_MS = 20;
const MAX_PAUSES = 500;

interface Pause {
  from: number;
  to: number;
}

const overlap = (pauses: Pause[], from: number, to: number): number =>
  pauses.reduce(
    (sum, p) => sum + Math.max(0, Math.min(p.to, to) - Math.max(p.from, from)),
    0,
  );

/**
 * Momentos en que el hilo del servidor no pudo atender a nadie, y cuáles
 * fueron por recolección de memoria. Un temporizador de 20 ms que llega tarde
 * delata la pausa: cuesta unas 50 restas por segundo.
 */
export class RuntimePauses {
  private readonly loop: Pause[] = [];
  private readonly gc: Pause[] = [];
  private lastTick = 0;
  private timer?: NodeJS.Timeout;
  private observer?: PerformanceObserver;

  start(): void {
    if (this.timer) return;
    this.lastTick = performance.now();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
    this.observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        this.push(this.gc, {
          from: entry.startTime,
          to: entry.startTime + entry.duration,
        });
      }
    });
    this.observer.observe({ entryTypes: ['gc'] });
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.observer?.disconnect();
  }

  /** Milisegundos de pausa dentro de la ventana, incluida una que aún no cierra. */
  within(from: number, to: number): { loopMs: number; gcMs: number } {
    const open: Pause = { from: this.lastTick + TICK_MS, to: performance.now() };
    const loop =
      this.timer && open.to - open.from >= MIN_PAUSE_MS
        ? [...this.loop, open]
        : this.loop;
    return { loopMs: overlap(loop, from, to), gcMs: overlap(this.gc, from, to) };
  }

  private tick(): void {
    const now = performance.now();
    this.push(this.loop, { from: this.lastTick + TICK_MS, to: now });
    this.lastTick = now;
  }

  private push(list: Pause[], pause: Pause): void {
    if (pause.to - pause.from < MIN_PAUSE_MS) return;
    list.push(pause);
    if (list.length > MAX_PAUSES) list.shift();
  }
}

export const runtimePauses = new RuntimePauses();
