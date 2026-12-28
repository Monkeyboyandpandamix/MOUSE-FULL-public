import test from "node:test";
import assert from "node:assert/strict";
import { speakableText, ttsInvocations } from "../../server/services/ttsCommand";

test("tts: text is one argument after --, and never read as an option", () => {
  for (const platform of ["darwin", "linux"]) {
    for (const inv of ttsInvocations(platform, "-o /tmp/x.aiff", 1, "default")) {
      const i = inv.args.indexOf("--");
      assert.ok(i >= 0, `${inv.engine}: no --`);
      assert.equal(inv.args.length, i + 2, `${inv.engine}: text must be the last single argument`);
      assert.equal(inv.args[i + 1].startsWith("-"), false);
    }
  }
  assert.equal(speakableText("--help"), " --help");
  assert.equal(speakableText("hello\u0007world"), "hello world");
  assert.equal(speakableText("Return to base"), "Return to base");
});

test("tts: on Windows the text never appears in the PowerShell script", () => {
  const hostile = "hi\u2019); Remove-Item C:\\ -Recurse; (\u2018";
  const [inv] = ttsInvocations("win32", hostile, 1, "default");
  assert.equal(inv.command, "powershell");
  const script = inv.args[inv.args.length - 1];
  assert.equal(script.includes("Remove-Item"), false);
  assert.match(script, /\$env:MOUSE_TTS_TEXT/);
  assert.equal(inv.env?.MOUSE_TTS_TEXT, hostile);
});

test("tts: rate is clamped and a bad rate falls back to normal speed", () => {
  const rateArg = (rate: number) => ttsInvocations("darwin", "x", rate, "default")[0].args[3];
  assert.equal(rateArg(1), "200");
  assert.equal(rateArg(10), "400");
  assert.equal(rateArg(0.1), "100");
  assert.equal(rateArg(NaN), "200");
  assert.deepEqual(ttsInvocations("aix", "x", 1, "default"), []);
});
