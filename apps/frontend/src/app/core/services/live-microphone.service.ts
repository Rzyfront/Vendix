import { Injectable } from '@angular/core';
import { VoiceResampler } from './voice-activity-detector';

export interface LiveMicrophoneHandlers {
  /** Audio del micrófono a 16 kHz, apenas se oye. */
  audio(samples: Float32Array): void;
  /** Se desconectó, o el equipo se lo llevó (una llamada, por ejemplo). */
  lost(): void;
}

export interface LiveMicrophone {
  /** Apagado, el micrófono solo entrega silencio. */
  setEnabled(enabled: boolean): void;
  close(): void;
}

/** Corre aparte de la pantalla: una vista ocupada no deja huecos en el audio. */
const WORKLET = `
registerProcessor('vendix-live-mic', class extends AudioWorkletProcessor {
  constructor() { super(); this.block = new Float32Array(1024); this.at = 0; }
  process(inputs) {
    const input = inputs[0][0];
    if (input) for (let i = 0; i < input.length; i++) {
      this.block[this.at++] = input[i];
      if (this.at === this.block.length) { this.port.postMessage(this.block.slice()); this.at = 0; }
    }
    return true;
  }
});`;

/** Sin audio durante este rato, el equipo dejó de entregarlo. */
const SILENT_DEVICE_MS = 5000;

/**
 * QUI-1540 · Micrófono abierto de forma continua para conversar en vivo con
 * Vex. Solo entrega audio: nada se guarda ni sale del equipo desde aquí.
 */
@Injectable({ providedIn: 'root' })
export class LiveMicrophoneService {
  supported(): boolean {
    return (
      typeof navigator !== 'undefined' &&
      !!navigator.mediaDevices?.getUserMedia &&
      typeof AudioContext !== 'undefined' &&
      typeof AudioWorkletNode !== 'undefined'
    );
  }

  /** Llamar dentro del toque: el iPhone solo activa el audio desde ahí. */
  async open(handlers: LiveMicrophoneHandlers): Promise<LiveMicrophone> {
    const context = new AudioContext();
    void context.resume().catch(() => undefined);
    let stream: MediaStream | null = null;
    let watchdog: ReturnType<typeof setInterval> | null = null;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      if (watchdog) clearInterval(watchdog);
      stream?.getTracks().forEach((track) => track.stop());
      void context.close().catch(() => undefined);
    };
    const lost = () => {
      if (closed) return;
      close();
      handlers.lost();
    };

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          // Quita del micrófono lo que suena por el altavoz: la voz de Vex.
          echoCancellation: true,
          noiseSuppression: true,
          // Subiría el ruido del lugar en cada silencio y taparía el límite.
          autoGainControl: false,
        },
      });
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
      try {
        await context.audioWorklet.addModule(url);
      } finally {
        URL.revokeObjectURL(url);
      }

      const node = new AudioWorkletNode(context, 'vendix-live-mic');
      const resampler = new VoiceResampler(context.sampleRate);
      let last_audio = Date.now();
      node.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (closed) return;
        last_audio = Date.now();
        handlers.audio(resampler.push(event.data));
      };
      context.createMediaStreamSource(stream).connect(node);
      // No suena nada: Safari solo procesa lo que llega hasta la salida.
      node.connect(context.destination);

      stream.getAudioTracks()[0]?.addEventListener('ended', lost);
      watchdog = setInterval(() => {
        if (context.state !== 'running') void context.resume().catch(() => undefined);
        if (Date.now() - last_audio > SILENT_DEVICE_MS) lost();
      }, 1000);
      const track = stream.getAudioTracks()[0];
      return {
        setEnabled: (enabled) => {
          if (track) track.enabled = enabled;
        },
        close,
      };
    } catch (error) {
      close();
      throw error;
    }
  }
}
