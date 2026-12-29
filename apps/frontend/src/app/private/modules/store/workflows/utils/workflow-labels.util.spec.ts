import { countdownText, eventDescription, eventLabel, fieldDisplayValue, outcomeLabel } from './workflow-labels.util';

describe('workflow-labels.util — motor avanzado (P2)', () => {
  it('rotula los resultados nuevos en español', () => {
    expect(outcomeLabel('joined')).toBe('Unir ramas');
    expect(outcomeLabel('elapsed')).toBe('Espera cumplida');
    expect(outcomeLabel('continue')).toBe('Otra vuelta');
    expect(outcomeLabel('done')).toBe('Terminado');
  });

  it('rotula cada evento nuevo de la línea de tiempo', () => {
    for (const type of [
      'branch_completed', 'joined', 'subflow_started', 'subflow_closed', 'subflow_failed', 'waiting',
      'loop_iteration', 'loop_done', 'guard_redirected', 'guard_blocked', 'action_failed',
      'action_executed', 'action_retried', 'error_routed', 'migrated',
    ]) {
      expect(eventLabel(type)).not.toBe(type);
    }
  });

  it('describe la vuelta, la rama, el subflujo y la migración con sus datos', () => {
    expect(eventDescription('loop_iteration', { iteration: 1, max: 3 })).toBe('Vuelta 1 de 3');
    expect(eventDescription('branch_completed', { branch_name: 'TI', done: 2, total: 3 })).toBe(
      'Rama completada: TI (2 de 3)',
    );
    expect(eventDescription('subflow_started', { child_reference: 'FLU-12', flow_key: 'alta' })).toContain('FLU-12');
    expect(eventDescription('migrated', { from_version: 1, to_version: 2 })).toBe('Migrada de v1 a v2');
    // A manual retry only re-queues the action: it is not "executed" yet.
    expect(eventDescription('action_retried', { action: 'vendix.crm_task.create' })).toBe(
      'Acción reenviada: vendix.crm_task.create',
    );
    // QUI-1419: el aviso de una acción hecha se lee en el historial.
    expect(
      eventDescription('action_executed', {
        action: 'vendix.expense.approve', warnings: ['Noviembre está cerrado.'],
      }),
    ).toBe('Acción ejecutada: vendix.expense.approve — Noviembre está cerrado.');
    expect(eventDescription('guard_redirected', { message: 'Excede el presupuesto' })).toBe(
      'Redirigida por guarda: Excede el presupuesto',
    );
    expect(eventDescription('started', { via: 'schedule' })).toContain('Programación');
  });

  it('QUI-1495: dice hasta cuándo espera la publicidad y por qué al final no salió', () => {
    const action = 'vendix.email.send';
    expect(
      eventDescription('action_deferred', { action, waits_until: '2026-10-26T12:00:00Z' }),
    ).toMatch(/^Espera el horario de publicidad: .+ sale el lunes.*26 de octubre.*7:00.*hora de Colombia$/);
    expect(eventDescription('action_skipped', { action, reason: 'cancelled' })).toContain('se canceló');
    expect(eventDescription('action_skipped', { action, reason: 'opted_out' })).toContain('no recibir publicidad');
  });

  it('la cuenta regresiva dice días y horas, y "Ya venció" al llegar a cero', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(countdownText('2026-01-03T23:30:00Z', now)).toBe('2 d 23 h');
    expect(countdownText('2026-01-01T05:10:00Z', now)).toBe('5 h 10 min');
    expect(countdownText('2025-12-31T23:59:00Z', now)).toBe('Ya venció');
  });
});

describe('workflow-labels.util — paso de IA (P6)', () => {
  it('rotula los dos eventos del paso de IA', () => {
    expect(eventLabel('ai_step_completed')).toBe('Paso de IA completado');
    expect(eventLabel('ai_step_failed')).toBe('Paso de IA fallido');
  });

  it('un paso completado dice la tarea y la confianza en porcentaje', () => {
    expect(eventDescription('ai_step_completed', { task: 'classify', confidence: 0.824 })).toBe(
      'Paso de IA completado: clasificó (confianza 82 %)',
    );
    expect(eventDescription('ai_step_completed', { task: 'draft', confidence: null })).toBe(
      'Paso de IA completado: redactó',
    );
    expect(eventDescription('ai_step_completed', null)).toBe('Paso de IA completado');
  });

  it('un paso fallido dice el motivo', () => {
    expect(
      eventDescription('ai_step_failed', { task: 'classify', reason_code: 'quota', reason: 'La IA no se ejecutó: el plan no tiene cupo de IA' }),
    ).toBe('Paso de IA fallido: La IA no se ejecutó: el plan no tiene cupo de IA');
    expect(eventDescription('ai_step_failed', {})).toBe('Paso de IA fallido');
  });

  it('QUI-1092: un paso en pausa por plan dice el aviso de mejorar el plan', () => {
    expect(eventLabel('ai_step_paused')).toBe('Paso de IA en pausa');
    expect(
      eventDescription('ai_step_paused', {
        reason_code: 'plan_not_included',
        reason: 'El paso de IA está en pausa: tu plan no incluye los flujos automatizados impulsados con IA. Mejora tu plan para reanudarlo.',
      }),
    ).toBe(
      'Paso de IA en pausa: El paso de IA está en pausa: tu plan no incluye los flujos automatizados impulsados con IA. Mejora tu plan para reanudarlo.',
    );
  });
});

describe('workflow-labels.util — datos de la solicitud (P6)', () => {
  const options = [
    { value: 'queja', label: 'Queja' },
    { value: 'reclamo', label: 'Reclamo' },
  ];

  it('un campo de lista muestra la etiqueta de la opción, no el valor guardado', () => {
    expect(fieldDisplayValue('queja', options)).toBe('Queja');
    expect(fieldDisplayValue(['queja', 'reclamo'], options)).toBe('Queja, Reclamo');
  });

  it('un valor sin opción conocida se muestra tal cual, y un sí/no en español', () => {
    expect(fieldDisplayValue('otro', options)).toBe('otro');
    expect(fieldDisplayValue('Texto libre')).toBe('Texto libre');
    expect(fieldDisplayValue(12)).toBe('12');
    expect(fieldDisplayValue(true)).toBe('Sí');
    expect(fieldDisplayValue(false)).toBe('No');
  });

  it('el avance automático de etapa tiene nombre en la línea de tiempo', () => {
    expect(eventLabel('transitioned')).toBe('Avanzó de etapa');
  });
});

describe('workflow-labels.util — herramientas del paso de IA (QUI-1225)', () => {
  it('cada llamada queda en el historial con el nombre de la función', () => {
    expect(eventLabel('ai_tool_called')).toBe('La IA usó una herramienta');
    expect(eventDescription('ai_tool_called', { capability: 'vendix.expense.create', mode: 'auto' })).toBe(
      'La IA usó una herramienta: Crear gasto',
    );
    expect(eventDescription('ai_tool_called', { capability: 'vendix.expense.create', mode: 'ask' })).toBe(
      'La IA usó una herramienta: Crear gasto (aprobada)',
    );
    expect(eventDescription('ai_tool_call_pending', { capability: 'vendix.crm_task.create' })).toBe(
      'La IA pide permiso: Crear tarea CRM',
    );
    expect(eventDescription('ai_tool_call_failed', { capability: 'vendix.expense.create', error: 'Sin permiso' })).toBe(
      'Herramienta de la IA fallida: Crear gasto — Sin permiso',
    );
    // H2 r2: a call that never ran (tool not offered) names the requested tool.
    expect(
      eventDescription('ai_tool_call_failed', {
        capability: null,
        tool_name: 'search_products',
        reason: 'not_offered',
        error: 'Esa herramienta no está disponible en este paso.',
      }),
    ).toBe('Herramienta de la IA fallida: search_products — Esa herramienta no está disponible en este paso.');
    expect(eventDescription('ai_tool_call_rejected', { capability: 'vendix.nope' })).toBe(
      'Permiso de la IA rechazado: vendix.nope',
    );
  });

  it('QUI-1215: el turno de «Responder con IA» dice cómo terminó', () => {
    expect(outcomeLabel('window_closed')).toBe('Ventana de 24 h cerrada');
    expect(eventDescription('ai_agent_resolved', { outcome: 'handoff' })).toBe(
      'La IA atendió el turno de WhatsApp: pasó a una persona',
    );
  });
});
