/** Minimal Web Speech API wrapper (voice Ask). Feature-detected; no dependency on TS DOM lib types. */

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

interface SpeechRecognitionResultListLike {
  length: number;
  [index: number]: SpeechRecognitionResultLike | undefined;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: SpeechRecognitionResultListLike;
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function speechCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const candidate = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return candidate.SpeechRecognition ?? candidate.webkitSpeechRecognition ?? null;
}

export function speechRecognitionAvailable(): boolean {
  return speechCtor() !== null;
}

export interface VoiceHandlers {
  onResult: (transcript: string, isFinal: boolean) => void;
  onError: (message: string) => void;
  onEnd: () => void;
}

export interface VoiceSession {
  stop: () => void;
  abort: () => void;
}

function friendlySpeechError(code: string | undefined): string {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone permission was denied. Allow it in your browser settings to ask by voice.';
    case 'no-speech':
      return "I didn't catch that — tap the mic and try again.";
    case 'audio-capture':
      return 'No microphone was found on this device.';
    case 'network':
      return 'Voice input needs a network connection.';
    default:
      return 'Voice input failed. Please try again or type your question.';
  }
}

/** Start one short dictation session. Returns null when the browser has no SpeechRecognition. */
export function startVoiceSession(handlers: VoiceHandlers): VoiceSession | null {
  const Ctor = speechCtor();
  if (!Ctor) return null;
  const recognition = new Ctor();
  recognition.lang = 'en-IN';
  recognition.continuous = false;
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;

  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    handlers.onEnd();
  };

  recognition.onresult = (event) => {
    let transcript = '';
    let isFinal = false;
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const result = event.results[i];
      if (!result) continue;
      const alternative = result[0];
      if (alternative?.transcript) transcript += alternative.transcript;
      if (result.isFinal) isFinal = true;
    }
    const trimmed = transcript.trim();
    if (trimmed) handlers.onResult(trimmed, isFinal);
  };
  recognition.onerror = (event) => {
    if (event.error === 'aborted') {
      finish();
      return;
    }
    handlers.onError(friendlySpeechError(event.error));
    finish();
  };
  recognition.onend = () => {
    finish();
  };

  try {
    recognition.start();
  } catch {
    handlers.onError('Voice input could not start. Please try typing instead.');
    finish();
    return null;
  }

  return {
    stop: () => {
      try {
        recognition.stop();
      } catch {
        finish();
      }
    },
    abort: () => {
      finished = true;
      try {
        recognition.abort();
      } catch {
        // ignore
      }
    },
  };
}
