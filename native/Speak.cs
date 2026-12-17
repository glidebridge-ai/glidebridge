// Optional spoken hands-free replies (#15). Runs only while hands-free and the
// setting are on. Windows SAPI voices (System.Speech) only: no network, no
// downloads, no files unless a test passes a WAV path. Line protocol GBTTS01:
//   in:  "S <id> <lang> <base64 UTF-8 text>" speak, "C" cancel all; end of input quits
//   out: "GBTTS01 <langs|->" ready (comma list of installed voice languages),
//        "B <id>" started, "E <id>" finished, "X <id>" cancelled,
//        "N <id>" no enabled voice for <lang>, "F <id>" failed
using System;
using System.Collections.Generic;
using System.IO;
using System.Speech.Synthesis;
using System.Text;

public static class GlideSpeak
{
    private static readonly object Gate = new object();
    private static TextWriter output;
    private static readonly Dictionary<Prompt, string> Open = new Dictionary<Prompt, string>();

    private static void Send(string line)
    {
        lock (Gate) { output.Write(line + "\n"); output.Flush(); }
    }
    private static string Take(Prompt prompt)
    {
        lock (Gate) {
            string id;
            if (prompt == null || !Open.TryGetValue(prompt, out id)) return null;
            Open.Remove(prompt);
            return id;
        }
    }
    private static bool Valid(string value, int max)
    {
        if (string.IsNullOrEmpty(value) || value.Length > max) return false;
        foreach (char c in value) if (!(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-')) return false;
        return true;
    }

    // wavPath is for the passive Windows check only; the app never sets it.
    public static int Run(string wavPath)
    {
        output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        TextReader input = new StreamReader(Console.OpenStandardInput(), Encoding.ASCII);
        using (SpeechSynthesizer synth = new SpeechSynthesizer()) {
            if (string.IsNullOrEmpty(wavPath)) synth.SetOutputToDefaultAudioDevice();
            else synth.SetOutputToWaveFile(wavPath);
            Dictionary<string, string> voices = new Dictionary<string, string>();
            foreach (InstalledVoice voice in synth.GetInstalledVoices()) {
                if (!voice.Enabled) continue;
                string lang = voice.VoiceInfo.Culture.TwoLetterISOLanguageName.ToLowerInvariant();
                if (!voices.ContainsKey(lang)) voices[lang] = voice.VoiceInfo.Name;
            }
            synth.SpeakStarted += (sender, e) => {
                string id;
                lock (Gate) { if (!Open.TryGetValue(e.Prompt, out id)) id = null; }
                if (id != null) Send("B " + id);
            };
            synth.SpeakCompleted += (sender, e) => {
                string id = Take(e.Prompt);
                if (id != null) Send((e.Cancelled ? "X " : e.Error != null ? "F " : "E ") + id);
            };
            Send("GBTTS01 " + (voices.Count > 0 ? string.Join(",", voices.Keys) : "-"));
            string line;
            while ((line = input.ReadLine()) != null) {
                if (line == "C") { synth.SpeakAsyncCancelAll(); continue; }
                string[] part = line.Split(' ');
                if (part.Length != 4 || part[0] != "S" || !Valid(part[1], 16) || !Valid(part[2], 8) || part[3].Length > 8192) return 2;
                string text;
                try { text = Encoding.UTF8.GetString(Convert.FromBase64String(part[3])); }
                catch (FormatException) { return 2; }
                string name;
                if (!voices.TryGetValue(part[2].ToLowerInvariant(), out name) || text.Trim().Length == 0) { Send("N " + part[1]); continue; }
                try {
                    synth.SelectVoice(name);
                    Prompt prompt = new Prompt(text, SynthesisTextFormat.Text);
                    lock (Gate) Open[prompt] = part[1];
                    synth.SpeakAsync(prompt);
                } catch (Exception) { Send("F " + part[1]); }
            }
            synth.SpeakAsyncCancelAll();
        }
        return 0;
    }
}
