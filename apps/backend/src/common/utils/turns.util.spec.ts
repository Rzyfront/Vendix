import { Turns } from './turns.util';

describe('Turns', () => {
  it('corre hasta el tope a la vez, en orden, y una falla no se queda con el turno', async () => {
    const turns = new Turns(2);
    const started: number[] = [];
    let running = 0;
    let most = 0;
    const work = (n: number) => async () => {
      started.push(n);
      most = Math.max(most, ++running);
      await new Promise((resolve) => setImmediate(resolve));
      running--;
      if (n === 1) throw new Error('falló');
      return n;
    };

    const results = await Promise.allSettled([1, 2, 3, 4, 5].map((n) => turns.run(work(n))));

    expect(results.map(({ status }) => status)).toEqual([
      'rejected', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled',
    ]);
    expect(started).toEqual([1, 2, 3, 4, 5]);
    expect(most).toBe(2);
  });
});
