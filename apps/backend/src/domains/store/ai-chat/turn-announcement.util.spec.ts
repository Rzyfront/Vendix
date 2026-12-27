import {
  TOOL_NOT_ALLOWED_CODE,
  withExecutionContract,
} from '../../../ai-engine/agent-execution.contract';
import type { AgentResult } from '../../../ai-engine/ai-agent.service';
import type { AIStreamChunk } from '../../../ai-engine/interfaces/ai-provider.interface';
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
      // Se quedó sin tiempo o sin vueltas, con o sin texto de cierre.
      { success: true, exhausted: true },
      { success: true, exhausted: true, execution: { outcome: 'partial' } },
      { success: true, cut_short: true, execution: { outcome: 'partial' } },
      // Una consulta o acción quedó en error aunque Vex lo haya contado.
      { success: true, tool_failed: true, execution: { outcome: 'partial' } },
      { plan_continue: true },
      { pending_continuation: true },
      { execution: { outcome: 'unknown_effect' } },
    ])
      expect(shown(result)).toEqual({ status: 'failed' });
    expect(shown({ success: true }, 'partially_applied').status).toBe('failed');
    expect(shown({ success: true }, 'applied').status).toBe('done');
    // El servidor comprobó el cambio: una consulta fallida antes no lo anula.
    expect(
      shown({
        success: true,
        tool_failed: true,
        execution: { outcome: 'completed_verified' },
      }),
    ).toEqual({ status: 'done' });
    // Una pregunta sigue siendo una pregunta aunque el turno se haya cortado.
    expect(
      shown({ cut_short: true, execution: { outcome: 'needs_user_input' } }),
    ).toEqual({ status: 'needs_approval', needs: 'answer' });
    // Una tarjeta por aprobar manda sobre lo demás.
    expect(
      announcedOutcome({ status: 'needs_approval', closing: 'incomplete' }),
    ).toEqual({ status: 'needs_approval', needs: 'approval' });
  });

  it('una herramienta que quedó en error no se anuncia como «Listo»', async () => {
    const run = async (
      ...calls: Array<
        [
          name: string,
          output: Record<string, unknown>,
          args?: Record<string, unknown>,
          rejected_fields?: string[],
        ]
      >
    ) => {
      async function* loop(): AsyncGenerator<AIStreamChunk, AgentResult> {
        for (const [name, output, args, rejected_fields] of calls) {
          // Un rechazo por argumentos no muestra la llamada, solo su resultado.
          if (args && !rejected_fields)
            yield {
              type: 'tool_call',
              tool: { id: name, name, arguments: args },
            };
          yield {
            type: 'tool_result',
            tool: {
              id: name,
              name,
              summary: JSON.stringify(output),
              ...(rejected_fields
                ? { asked: { arguments: args, rejected_fields } }
                : {}),
            },
          };
        }
        return {
          content: 'Esto es lo que encontré.',
          iterations: 2,
          tools_used: [],
          total_tokens: 1,
          success: true,
        };
      }
      const stream = withExecutionContract(loop());
      let step = await stream.next();
      while (!step.done) {
        expect(step.value.tool?.asked).toBeUndefined();
        step = await stream.next();
      }
      return closingOf(step.value);
    };
    const error = { error: 'Falló la consulta', error_code: 'SYS_ERROR' };
    const ok = { total: 10 };

    expect(await run(['ventas', error])).toBe('incomplete');
    expect(await run(['ventas', error], ['pedidos', ok])).toBe('incomplete');
    // Se reintentó bien.
    expect(await run(['ventas', error], ['ventas', ok])).toBeNull();
    // Un nombre que no existe lo corrige el modelo con otra herramienta.
    expect(
      await run(
        ['inventada', { ...error, error_code: TOOL_NOT_ALLOWED_CODE }],
        ['ventas', ok],
      ),
    ).toBeNull();

    // Dos reportes distintos con la misma herramienta: uno falló, en
    // cualquier orden.
    const sales = { report: 'ventas', date_from: '2026-08-01' };
    const stock = { report: 'inventario' };
    expect(
      await run(['get_report', error, sales], ['get_report', ok, stock]),
    ).toBe('incomplete');
    expect(
      await run(['get_report', ok, stock], ['get_report', error, sales]),
    ).toBe('incomplete');
    const denied = { error: 'Sin permiso', error_code: 'FORBIDDEN' };
    expect(
      await run(['get_report', denied, sales], ['get_report', ok, stock]),
    ).toBe('incomplete');
    // El mismo reporte, repetido bien aunque haya otro en medio.
    expect(
      await run(
        ['get_report', error, sales],
        ['get_report', ok, stock],
        ['get_report', ok, { date_from: '2026-08-01', report: 'ventas' }],
      ),
    ).toBeNull();

    // Corrigió justo lo rechazado: es el mismo pedido.
    const invalid = { error: 'Fecha', error_code: 'INVALID_ARGS' };
    const bad = { report: 'ventas', date_from: 8 };
    expect(
      await run(
        ['get_report', invalid, bad, ['date_from']],
        ['get_report', ok, sales],
      ),
    ).toBeNull();
    // Cambió otra cosa: es otro pedido y el primero sigue sin salir.
    expect(
      await run(
        ['get_report', invalid, bad, ['date_from']],
        ['get_report', ok, stock],
      ),
    ).toBe('incomplete');
    // Le faltaba un dato y lo agregó.
    expect(
      await run(
        ['get_report', invalid, { report: 'ventas' }],
        ['get_report', ok, sales],
      ),
    ).toBeNull();

    // Un script corregido para lo mismo es un reintento.
    const script = (source_hash: string, purpose: string) => ({
      source_hash,
      purpose,
      source_omitted: true,
    });
    expect(
      await run(
        ['run_code', error, script('a', 'ventas')],
        ['run_code', ok, script('b', 'ventas')],
      ),
    ).toBeNull();
    expect(
      await run(
        ['run_code', error, script('a', 'ventas')],
        ['run_code', ok, script('b', 'inventario')],
      ),
    ).toBe('incomplete');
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

  it('no corta el resumen en una abreviatura', () => {
    const address =
      'El cliente Sr. Pérez de la Cra. 15 debe $5.000. Escríbele.';
    expect(shortSpokenSummary(address)).toBe(address);
    expect(
      shortSpokenSummary(
        'Abrió a las 8:00 a. m. en Café S.A.S. de Cali. Vendió 5. Cerró tarde.',
      ),
    ).toBe('Abrió a las 8:00 a. m. en Café S.A.S. de Cali. Vendió 5.');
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
