import type { AIMessage } from '../interfaces/ai-provider.interface';
import { fillTurnContext, turnContextSlot } from './turn-context-slot';

const PROMPT =
  'Eres Vex.\nTienda: {{store_profile}}\nAhora: {{current_datetime}}';
const history: AIMessage[] = [
  { role: 'user', content: 'hola' },
  { role: 'assistant', content: 'Hola.' },
];
const goal: AIMessage = { role: 'user', content: '¿cuánto vendí hoy?' };
const vars = (now: string) => ({
  store_profile: 'Tienda de prueba',
  current_datetime: now,
  vex_blocks: 'blk_1',
});

describe('fillTurnContext', () => {
  it('sin la marca no toca nada', () => {
    const variables = vars('10:00');
    const messages = [...history, goal];
    const out = fillTurnContext(PROMPT, variables, messages);
    expect(out.variables).toBe(variables);
    expect(out.messages).toBe(messages);
  });

  it('dos mensajes en minutos distintos comparten todo hasta el dato que cambia', () => {
    const [a, b] = ['10:00', '10:01'].map((now) =>
      fillTurnContext(PROMPT, vars(now), [...history, turnContextSlot(), goal]),
    );
    expect(a.variables).toEqual(b.variables);
    expect(a.messages.slice(0, 2)).toEqual(b.messages.slice(0, 2));
    expect(a.messages[2].content).toContain('10:00');
    expect(b.messages[2].content).toContain('10:01');
    expect(a.messages[3]).toEqual(goal);
    expect(a.messages.some((m) => 'turn_context_slot' in m)).toBe(false);
  });

  it('solo mueve lo que las instrucciones guardadas usan', () => {
    const out = fillTurnContext(PROMPT, vars('10:00'), [
      turnContextSlot(),
      goal,
    ]);
    expect(out.messages[0].content).not.toContain('blk_1');
    expect(out.variables?.store_profile).toBe('Tienda de prueba');
  });

  it('si no hay nada que mover, la marca desaparece', () => {
    const out = fillTurnContext('Eres Vex.', vars('10:00'), [
      turnContextSlot(),
      goal,
    ]);
    expect(out.messages).toEqual([goal]);
  });
});
