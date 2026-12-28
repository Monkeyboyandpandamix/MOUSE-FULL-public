/**
 * Builds the local text-to-speech commands for POST /api/audio/tts.
 *
 * The text is spoken as one argv element, never through a shell, and:
 * - text that starts with "-" is prefixed with a space, so `say`/`espeak`
 *   cannot read it as an option (`say -o<path>` writes a file);
 * - on Windows the text reaches PowerShell through an environment variable,
 *   not inside the script. It used to be spliced into a single-quoted string
 *   with `'` doubled, but PowerShell also ends such strings at the curly quotes
 *   U+2018..U+201B, so a message containing one could run commands.
 */
export type TtsInvocation = { engine: string; command: string; args: string[]; env?: Record<string, string> };

export function speakableText(text: string): string {
  // Control characters have no place in speech and confuse some engines.
  const clean = String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ");
  return /^\s*-/.test(clean) ? ` ${clean}` : clean;
}

export function ttsInvocations(platform: string, text: string, rate: number, voiceType: string): TtsInvocation[] {
  const normalizedRate = Math.max(0.5, Math.min(2, Number.isFinite(rate) && rate ? rate : 1));
  const spoken = speakableText(text);
  if (platform === "darwin") {
    const voice = voiceType === "female" ? "Samantha" : voiceType === "male" ? "Daniel" : "Alex";
    return [{ engine: "say", command: "say", args: ["-v", voice, "-r", String(Math.round(normalizedRate * 200)), "--", spoken] }];
  }
  if (platform === "linux") {
    return [
      { engine: "espeak", command: "espeak", args: ["-s", String(Math.round(normalizedRate * 175)), "--", spoken] },
      { engine: "spd-say", command: "spd-say", args: ["--", spoken] },
    ];
  }
  if (platform === "win32") {
    const script = [
      "Add-Type -AssemblyName System.Speech",
      "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
      "$s.Rate = 0",
      "$s.Speak($env:MOUSE_TTS_TEXT)",
    ].join("; ");
    return [{ engine: "powershell-sapi", command: "powershell", args: ["-NoProfile", "-NonInteractive", "-Command", script], env: { MOUSE_TTS_TEXT: spoken } }];
  }
  return [];
}
