import { WorkflowWhatsappTriggerDef } from '../../../../../shared/workflows/contract';
import {
  addKeyword,
  normalizeWhatsapp,
  patchWhatsapp,
  patchWhatsappHours,
  patchWhatsappSilence,
  setSilenceMode,
  setWhatsappHoursEnabled,
  silenceMinutes,
  silenceMode,
  toggleWhatsappHoursDay,
} from './workflow-editor-triggers.utils';

describe('WhatsApp trigger block utils', () => {
  it('strips empty arrays, false flags, zero seconds and default silence', () => {
    expect(
      normalizeWhatsapp({
        only_unassigned: false,
        assigned_to_user_ids: [],
        tags_any: [],
        keywords: [],
        first_message_only: false,
        include_opt_out: false,
        debounce_seconds: 0,
        silence: { after_human_reply: 'minutes', after_human_minutes: 120, when_assigned: false, keywords: [] },
      }),
    ).toBeUndefined();
  });

  it('keeps only what the owner chose', () => {
    expect(
      normalizeWhatsapp({ first_message_only: true, tags_all: [3, 3, 4], debounce_seconds: 500 }),
    ).toEqual({ first_message_only: true, tags_all: [3, 4], debounce_seconds: 120 });
  });

  it('«sin asignar» and «asignados a» exclude each other: the one just touched wins', () => {
    const assigned: WorkflowWhatsappTriggerDef = { assigned_to_user_ids: [7] };
    expect(patchWhatsapp(assigned, { only_unassigned: true })).toEqual({ only_unassigned: true });
    expect(patchWhatsapp({ only_unassigned: true }, { assigned_to_user_ids: [7] })).toEqual({
      assigned_to_user_ids: [7],
    });
    expect(patchWhatsapp({ only_unassigned: true }, { only_unassigned: false })).toBeUndefined();
  });

  it('adds keywords trimmed, without duplicates (case ignored) and ignores blanks', () => {
    expect(addKeyword(['Precio'], '  precio ')).toEqual(['Precio']);
    expect(addKeyword(['Precio'], ' envío ')).toEqual(['Precio', 'envío']);
    expect(addKeyword(undefined, '   ')).toEqual([]);
  });

  it('reads the silence defaults and writes each mode', () => {
    expect(silenceMode(undefined)).toBe('minutes');
    expect(silenceMinutes(undefined)).toBe(120);
    expect(setSilenceMode(undefined, 'until_resumed')).toEqual({ silence: { after_human_reply: 'until_resumed' } });
    expect(setSilenceMode(undefined, 'off')).toEqual({ silence: { after_human_reply: 'off' } });
    expect(setSilenceMode({ silence: { after_human_reply: 'off' } }, 'minutes')).toBeUndefined();
    expect(patchWhatsappSilence(undefined, { after_human_reply: 'minutes', after_human_minutes: 30 })).toEqual({
      silence: { after_human_reply: 'minutes', after_human_minutes: 30 },
    });
    expect(patchWhatsappSilence(undefined, { when_assigned: true, keywords: ['humano'] })).toEqual({
      silence: { when_assigned: true, keywords: ['humano'] },
    });
  });

  it('turns hours on with defaults, edits them and never leaves zero days or a bad time', () => {
    const on = setWhatsappHoursEnabled(undefined, true);
    expect(on?.hours).toEqual({ mode: 'inside', days: [1, 2, 3, 4, 5], from: '08:00', to: '18:00' });
    expect(toggleWhatsappHoursDay(on, 6)?.hours?.days).toEqual([1, 2, 3, 4, 5, 6]);
    expect(toggleWhatsappHoursDay(on, 1)?.hours?.days).toEqual([2, 3, 4, 5]);
    expect(patchWhatsappHours({ hours: { mode: 'inside', days: [2], from: '08:00', to: '18:00' } }, { days: [] })?.hours?.days).toEqual([2]);
    expect(patchWhatsappHours(on, { from: '25:00' })).toBe(on);
    expect(patchWhatsappHours(on, { mode: 'outside', to: '20:30' })?.hours).toEqual({
      mode: 'outside',
      days: [1, 2, 3, 4, 5],
      from: '08:00',
      to: '20:30',
    });
    expect(setWhatsappHoursEnabled(on, false)).toBeUndefined();
  });
});
