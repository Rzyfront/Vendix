import { isMp4Audio } from './crm-video-format';

/**
 * QUI-1524 · Audio formats WhatsApp takes. Only mono Ogg/Opus arrives as a
 * voice note (what the inbox records); the others arrive as an audio file.
 */
export const CRM_AUDIO_FORMATS = {
  // The codec goes in the type: WhatsApp does not take a bare `audio/ogg`.
  ogg: { mime: 'audio/ogg; codecs=opus', extension: 'ogg' },
  mp4: { mime: 'audio/mp4', extension: 'm4a' },
  mp3: { mime: 'audio/mpeg', extension: 'mp3' },
  aac: { mime: 'audio/aac', extension: 'aac' },
  amr: { mime: 'audio/amr', extension: 'amr' },
} as const;
export type CrmAudioFormat = (typeof CRM_AUDIO_FORMATS)[keyof typeof CRM_AUDIO_FORMATS];

/** Read from the content, never from the name; null when WhatsApp rejects it. */
export function detectAudioFormat(file: Buffer): CrmAudioFormat | null {
  if (file.toString('latin1', 0, 4) === 'OggS') {
    // The first page holds only the Opus header; its byte 9 is the channels.
    const header = file.subarray(0, 512).indexOf('OpusHead');
    return header > 0 && file[header + 9] === 1 ? CRM_AUDIO_FORMATS.ogg : null;
  }
  if (file.toString('latin1', 4, 8) === 'ftyp') {
    return isMp4Audio(file) ? CRM_AUDIO_FORMATS.mp4 : null;
  }
  if (file.toString('latin1', 0, 6) === '#!AMR\n') return CRM_AUDIO_FORMATS.amr;
  if (file.toString('latin1', 0, 3) === 'ID3') return CRM_AUDIO_FORMATS.mp3;
  if (file.length < 2 || file[0] !== 0xff) return null;
  // Frame sync: AAC (ADTS) has layer 0 and MP3 layer 3.
  if ((file[1] & 0xf6) === 0xf0) return CRM_AUDIO_FORMATS.aac;
  return (file[1] & 0xe6) === 0xe2 ? CRM_AUDIO_FORMATS.mp3 : null;
}
