/**
 * Deja correr hasta `max` trabajos a la vez en este proceso; los demás esperan
 * su turno en orden de llegada. Para trabajos que retienen una conexión mientras
 * piden otras: si entran tantos como conexiones hay, todos se esperan entre sí.
 */
export class Turns {
  private free: number;
  private readonly waiting: Array<() => void> = [];

  constructor(max: number) {
    this.free = max;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await work();
    } finally {
      // El turno pasa directo al siguiente; solo queda libre si nadie espera.
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }
}
