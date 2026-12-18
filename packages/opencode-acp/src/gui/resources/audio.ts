export function makeAudioBlockKey(taskScope: string, blockKey: string): string {
  return `${taskScope}\n${blockKey}`;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
  BASE64_LOOKUP[BASE64_ALPHABET.charCodeAt(i)] = i;
}

/** Pure-JS base64 decoder safe in the Psychoscript VM without Node or DOM globals. */
function decodeBase64(input: string): Uint8Array {
  const cleaned = input.replace(/[\r\n\s]+/g, "");
  const len = cleaned.length;
  if (len === 0) return new Uint8Array(0);

  let padding = 0;
  if (cleaned.charCodeAt(len - 1) === 61) padding += 1;
  if (len > 1 && cleaned.charCodeAt(len - 2) === 61) padding += 1;

  const outLen = Math.max(0, Math.floor((len * 3) / 4) - padding);
  const bytes = new Uint8Array(outLen);
  let outIdx = 0;

  for (let i = 0; i < len; i += 4) {
    const c0 = cleaned.charCodeAt(i);
    const c1 = i + 1 < len ? cleaned.charCodeAt(i + 1) : 61;
    const c2 = i + 2 < len ? cleaned.charCodeAt(i + 2) : 61;
    const c3 = i + 3 < len ? cleaned.charCodeAt(i + 3) : 61;

    const v0 = c0 < 128 ? (BASE64_LOOKUP[c0] ?? 0) : 0;
    const v1 = c1 < 128 ? (BASE64_LOOKUP[c1] ?? 0) : 0;
    const v2 = c2 === 61 ? 0 : c2 < 128 ? (BASE64_LOOKUP[c2] ?? 0) : 0;
    const v3 = c3 === 61 ? 0 : c3 < 128 ? (BASE64_LOOKUP[c3] ?? 0) : 0;

    const triple = (Math.max(0, v0) << 18) | (Math.max(0, v1) << 12) | (Math.max(0, v2) << 6) | Math.max(0, v3);
    if (outIdx < outLen) bytes[outIdx++] = (triple >> 16) & 0xff;
    if (outIdx < outLen) bytes[outIdx++] = (triple >> 8) & 0xff;
    if (outIdx < outLen) bytes[outIdx++] = triple & 0xff;
  }

  return bytes;
}

export interface AudioPlayer {
  playingAudioKey(): string | null;
  toggleAudio(scope: string, audioKey: string, base64Data: string, mimeType: string): void;
  stopAudio(): void;
}

export interface AudioPlayerController extends AudioPlayer {
  clearByScope(matchesScope: (scope: string) => boolean): void;
  dispose(): void;
}

export function createAudioPlayer(ctx: WindowContext, onChange: () => void): AudioPlayerController {
  const I18n = ctx.GetService("I18n");
  const Toast = ctx.GetService("Toast");
  const Audio = ctx.GetService("Audio");

  let playingAudio: { readonly scope: string; readonly key: string } | null = null;
  let audioPlaySeq = 0;

  function stopAudio(): void {
    audioPlaySeq += 1;
    Audio.Stop();
    if (playingAudio !== null) {
      playingAudio = null;
      if (!task.signal.aborted) {
        onChange();
      }
    }
  }

  function toggleAudio(scope: string, audioKey: string, base64Data: string, mimeType: string): void {
    if (task.signal.aborted) return;
    if (playingAudio?.key === audioKey) {
      stopAudio();
      return;
    }
    const seq = ++audioPlaySeq;
    Audio.Stop();
    playingAudio = { scope, key: audioKey };
    onChange();

    task.spawn(async () => {
      if (audioPlaySeq !== seq || task.signal.aborted) return;
      try {
        const bytes = decodeBase64(base64Data);
        const ok = await Audio.PlayBytesAsync(bytes, mimeType);
        if (!ok && audioPlaySeq === seq && !task.signal.aborted) {
          Toast.Error(I18n.T("timeline.audio.failed"));
        }
      } catch {
        if (audioPlaySeq === seq && !task.signal.aborted) {
          Toast.Error(I18n.T("timeline.audio.failed"));
        }
      } finally {
        if (audioPlaySeq === seq && !task.signal.aborted) {
          playingAudio = null;
          onChange();
        }
      }
    });
  }

  function clearByScope(matchesScope: (scope: string) => boolean): void {
    if (playingAudio !== null && matchesScope(playingAudio.scope)) {
      stopAudio();
    }
  }

  function dispose(): void {
    audioPlaySeq += 1;
    playingAudio = null;
    Audio.Stop();
  }

  return {
    playingAudioKey: () => playingAudio?.key ?? null,
    toggleAudio,
    stopAudio,
    clearByScope,
    dispose,
  };
}
