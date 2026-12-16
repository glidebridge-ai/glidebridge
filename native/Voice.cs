using System;
using System.Globalization;
using System.Diagnostics;
using System.Collections.Generic;
using System.Text.RegularExpressions;
using System.Speech.Recognition;
using System.Threading;

public static class GlideVoice
{
    // Only the installed, in-process Windows recognizer. No shared recognizer or recordings.
    private static bool IsLocale(string value)
    {
        return Regex.IsMatch(value, @"\A[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\z") && value.Length <= 40;
    }

    private static RecognizerInfo SelectRecognizer(IEnumerable<RecognizerInfo> choices, string requestedCulture)
    {
        RecognizerInfo selected = null;
        foreach (var r in choices)
        {
            if (!IsLocale(r.Culture.Name)) continue;
            if (!String.IsNullOrEmpty(requestedCulture))
            {
                if (String.Equals(r.Culture.Name, requestedCulture, StringComparison.OrdinalIgnoreCase)) return r;
                continue;
            }
            if (r.Culture.Equals(CultureInfo.CurrentUICulture)) return r;
            if (selected == null || r.Culture.Equals(CultureInfo.CurrentCulture)) selected = r;
        }
        return selected;
    }

    public static void ListLanguages()
    {
        try
        {
            var choices = SpeechRecognitionEngine.InstalledRecognizers();
            var selected = SelectRecognizer(choices, null);
            var cultures = new List<string>();
            foreach (var choice in choices)
                if (IsLocale(choice.Culture.Name) && !cultures.Contains(choice.Culture.Name))
                    cultures.Add(choice.Culture.Name);
            cultures.Sort(StringComparer.OrdinalIgnoreCase);
            if (cultures.Count > 128) { Error("language"); return; }
            var values = new List<string>();
            foreach (string name in cultures) values.Add("\"" + name + "\"");
            string fallback = selected == null ? "null" : "\"" + selected.Culture.Name + "\"";
            Console.WriteLine("{\"type\":\"languages\",\"cultures\":[" + String.Join(",", values.ToArray()) +
                "],\"defaultCulture\":" + fallback + "}");
        }
        catch (Exception) { Error("language"); }
    }

    public static void Listen(string requestedCulture)
    {
        string stage = "language";
        try
        {
            var selected = SelectRecognizer(SpeechRecognitionEngine.InstalledRecognizers(), requestedCulture);
            if (selected == null && !String.IsNullOrEmpty(requestedCulture))
            { Error("language-unavailable"); return; }
            if (selected == null) throw new InvalidOperationException();
            using (var engine = new SpeechRecognitionEngine(selected))
            using (var ended = new ManualResetEvent(false))
            {
                engine.LoadGrammar(new DictationGrammar());
                stage = "microphone";
                engine.SetInputToDefaultAudioDevice();
                object gate = new object();
                bool listening = true;
                var clock = Stopwatch.StartNew();
                long lastMeter = -100;
                engine.AudioLevelUpdated += delegate(object sender, AudioLevelUpdatedEventArgs e)
                {
                    lock (gate)
                    {
                        long now = clock.ElapsedMilliseconds;
                        if (!listening || now - lastMeter < 100) return;
                        lastMeter = now;
                        int level = Math.Max(0, Math.Min(100, e.AudioLevel));
                        Console.WriteLine("{\"type\":\"audio\",\"level\":" +
                            level.ToString(CultureInfo.InvariantCulture) + "}");
                    }
                };
                engine.SpeechDetected += delegate
                {
                    lock (gate) { if (listening) Emit("speech"); }
                };
                engine.SpeechRecognitionRejected += delegate
                {
                    lock (gate) { if (listening) Reject("no-match"); }
                };
                engine.SpeechRecognized += delegate(object sender, SpeechRecognizedEventArgs e)
                {
                    lock (gate)
                    {
                        var r = e.Result;
                        if (!listening) return;
                        if (r == null || String.IsNullOrWhiteSpace(r.Text) || r.Text.Length > 2048)
                        { Reject("no-match"); return; }
                        if (!(r.Confidence >= 0.70f)) { Reject("low-confidence"); return; }
                        // Base64 keeps arbitrary speech out of the NDJSON framing.
                        string data = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(r.Text));
                        Console.WriteLine("{\"type\":\"text\",\"data\":\"" + data +
                            "\",\"confidence\":" + r.Confidence.ToString(CultureInfo.InvariantCulture) + "}");
                    }
                };
                engine.RecognizeCompleted += delegate { lock (gate) { if (listening) ended.Set(); } };
                lock (gate)
                {
                    engine.RecognizeAsync(RecognizeMode.Multiple);
                    Console.WriteLine("{\"type\":\"ready\",\"culture\":\"" + selected.Culture.Name + "\"}");
                }
                stage = "engine";
                bool unexpected = ended.WaitOne(TimeSpan.FromMinutes(5));
                lock (gate) { listening = false; }
                if (unexpected) throw new InvalidOperationException();
                engine.RecognizeAsyncCancel();
            }
            Console.WriteLine("{\"type\":\"done\"}");
        }
        catch (Exception)
        {
            Error(stage);
        }
    }

    private static void Error(string code)
    {
        Console.WriteLine("{\"type\":\"error\",\"code\":\"" + code + "\"}");
    }

    private static void Emit(string type)
    {
        Console.WriteLine("{\"type\":\"" + type + "\"}");
    }

    private static void Reject(string code)
    {
        Console.WriteLine("{\"type\":\"rejected\",\"code\":\"" + code + "\"}");
    }
}
