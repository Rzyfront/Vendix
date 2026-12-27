import {
  announcedOutcome,
  closingOf,
  progressOf,
  shortSpokenSummary,
  spokenAnnouncement,
} from './turn-announcement.util';

describe('cómo se anuncia un turno de Vex fuera de su pantalla (QUI-1446)', () => {
  it('nunca dice «Listo» si algo falló, quedó a medias o espera respuesta', () => {
    const shown = (...args: Parameters<typeof closingOf>) =>
      announcedOutcome({
        status: 'done',
        closing: closingOf(...args) ?? undefined,
      });

    expect(shown({ success: true })).toEqual({ status: 'done' });
    // `partial` es el cierre normal de una conversación.
    expect(shown({ execution: { outcome: 'partial' } })).toEqual({
      status: 'done',
    });
    expect(shown({ awaiting_input: true })).toEqual({
      status: 'needs_approval',
      needs: 'answer',
    });
    for (const result of [
      { success: false },
      { plan_continue: true },
      { pending_continuation: true },
      { execution: { outcome: 'unknown_effect' } },
    ])
      expect(shown(result)).toEqual({ status: 'failed' });
    expect(shown({ success: true }, 'partially_applied').status).toBe('failed');
    expect(shown({ success: true }, 'applied').status).toBe('done');
    // Una tarjeta por aprobar manda sobre lo demás.
    expect(
      announcedOutcome({ status: 'needs_approval', closing: 'incomplete' }),
    ).toEqual({ status: 'needs_approval', needs: 'approval' });
  });

  it('cuenta el paso actual y no inventa avance si no lo conoce', () => {
    const steps = (...statuses: string[]) =>
      statuses.map((status) => ({ status }));
    expect(
      progressOf(steps('done', 'in_progress', 'pending', 'pending', 'pending')),
    ).toEqual({ step: 2, total: 5 });
    expect(progressOf(steps('applied', 'unselected', 'running'))).toEqual({
      step: 2,
      total: 2,
    });
    expect(progressOf(steps('done', 'done'))).toEqual({ step: 2, total: 2 });
    expect(progressOf(steps('pending'))).toBeUndefined();
    expect(progressOf(null)).toBeUndefined();
  });

  it('resume en una o dos frases, sin tablas, títulos, código ni formato', () => {
    expect(
      shortSpokenSummary(
        [
          '## Ventas de hoy',
          'Vendiste **$1.250.000** en 8 órdenes. El producto más vendido fue el café. Mañana hay descuento.',
          '| Producto | Total |',
          '|---|---|',
          '```sql\nselect 1\n```',
        ].join('\n'),
      ),
    ).toBe(
      'Vendiste $1.250.000 en 8 órdenes. El producto más vendido fue el café.',
    );
    expect(shortSpokenSummary('| a | b |')).toBe('');
    const long = shortSpokenSummary('palabra '.repeat(200));
    expect(long.length).toBeLessThanOrEqual(261);
    expect(long.endsWith('palabra…')).toBe(true);
  });

  it('con «sin datos en voz alta» no sale nada de la respuesta', () => {
    const answer = 'El cliente de prueba debe $500.000.';
    expect(spokenAnnouncement({ status: 'done' }, answer, false)).toBe(
      `Listo. ${answer}`,
    );
    const quiet = spokenAnnouncement({ status: 'done' }, answer, true);
    expect(quiet).not.toMatch(/\d|cliente/);
    expect(
      spokenAnnouncement({ status: 'interrupted' }, answer, false),
    ).toContain('No pude terminar');
    expect(
      spokenAnnouncement(
        { status: 'needs_approval', needs: 'answer' },
        null,
        false,
      ),
    ).toContain('Te necesito');
  });
});
