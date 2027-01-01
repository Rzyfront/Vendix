/** opus-recorder 8.0.5 ships no types: only what the inbox voice note uses. */
declare module 'opus-recorder' {
  export interface OpusRecorderConfig {
    encoderPath: string;
    /** 2048 = voice. */
    encoderApplication: number;
    encoderBitRate: number;
    numberOfChannels: number;
    sourceNode: MediaStreamAudioSourceNode;
  }

  export default class Recorder {
    constructor(config: OpusRecorderConfig);
    static isRecordingSupported(): boolean;
    ondataavailable: (file: Uint8Array<ArrayBuffer>) => void;
    start(): Promise<void>;
    stop(): Promise<void>;
    close(): Promise<void>;
  }
}
