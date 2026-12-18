// Dedicated process for one explicit microphone activation. No ports, audio
// files, network access or model downloads. Whisper is the pinned CPU build.
// The model is the bundled base file or the opt-in large-v3-turbo file that
// main verified against its pinned SHA-256 just before (app/whisper-models.mjs).
using System;
using System.Globalization;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;

public static class GlideDecoder
{
    // Blittable x64 layout from whisper.cpp v1.8.3 include/whisper.h.
    // Never replace a byte with C# bool: native C++ bool has size 1.
    [StructLayout(LayoutKind.Sequential, Pack=8)]
    private struct ContextOptions {
        public byte useGpu, flash;
        public int device;
        public byte dtw;
        public int headsPreset, top;
        public UIntPtr headCount;
        public IntPtr heads;
        public UIntPtr memory;
    }
    [StructLayout(LayoutKind.Sequential, Pack=8)]
    private struct Options {
        public int strategy, threads, maxContext, offset, duration;
        public byte translate, noContext, noTimestamps, singleSegment, special, progress, realtime, timestamps, tokenTimestamps;
        public float wordThreshold, wordSum;
        public int maxLength;
        public byte split;
        public int maxTokens;
        public byte debug;
        public int audioContext;
        public byte diarize;
        public IntPtr regex, initial;
        public byte carry;
        public IntPtr tokens;
        public int tokenCount;
        public IntPtr language;
        public byte detect, suppressBlank, suppressNonSpeech;
        public float temperature, initialLimit, penalty, increment, entropy, logProbability, noSpeech;
        public int bestOf, beam;
        public float patience;
        public IntPtr segmentFn, segmentData, progressFn, progressData, encoderFn, encoderData;
        public IntPtr abortFn, abortData, logitsFn, logitsData, grammar;
        public UIntPtr rules, startRule;
        public float grammarPenalty;
        public byte vad;
        public IntPtr vadFile;
        public float threshold;
        public int speechMs, silenceMs;
        public float maxSpeechSeconds;
        public int speechPadding;
        public float overlap;
    }
    private const string Dll = "whisper.dll";
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    private static extern IntPtr LoadLibraryExW(string path, IntPtr file, uint flags);
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] private static extern IntPtr whisper_version();
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] private static extern ContextOptions whisper_context_default_params();
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] private static extern Options whisper_full_default_params(int strategy);
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] private static extern IntPtr whisper_init_from_file_with_params(string file, ContextOptions options);
    // Same entry point with a NUL-terminated UTF-8 path, for a profile folder with non-ASCII letters.
    [DllImport(Dll, EntryPoint="whisper_init_from_file_with_params", CallingConvention=CallingConvention.Cdecl)] private static extern IntPtr whisper_init_from_utf8(byte[] file, ContextOptions options);
    private const string Turbo = "ggml-large-v3-turbo-q5_0.bin";
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] private static extern int whisper_full(IntPtr ctx, Options options, [In] float[] audio, int count);
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] private static extern int whisper_full_n_segments(IntPtr ctx);
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] private static extern IntPtr whisper_full_get_segment_text(IntPtr ctx, int segment);
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] private static extern void whisper_free(IntPtr ctx);

    // Main launches this helper from the verified payload folder. Resolve DLL
    // dependencies only from that folder and System32, never a user's PATH.
    public static void Run(string culture) { Run(culture, "beam", "4"); }

    public static void Run(string culture, string strategy, string threads) { Run(culture, strategy, threads, null); }

    // Allowlist: strategy "beam" (1, default) or "greedy" (0); 1 to 8 threads;
    // model empty (bundled base) or a full path to an existing large-v3-turbo file.
    public static void Run(string culture, string strategy, string threads, string model) {
        int count;
        if (String.IsNullOrEmpty(model)) model = null;
        else if (!Path.IsPathRooted(model) || Path.GetFileName(model) != Turbo || !File.Exists(model)) throw new InvalidDataException();
        if (IntPtr.Size != 8 || (culture != "auto" && culture != "fa" && culture != "en") ||
            (strategy != "beam" && strategy != "greedy") || threads == null ||
            !int.TryParse(threads, NumberStyles.None, CultureInfo.InvariantCulture, out count) || count < 1 || count > 8 ||
            Marshal.SizeOf(typeof(ContextOptions)) != 48 || Marshal.SizeOf(typeof(Options)) != 304 ||
            (int)Marshal.OffsetOf(typeof(Options), "language") != 104 ||
            (int)Marshal.OffsetOf(typeof(Options), "threshold") != 280) throw new InvalidDataException();
        if (Environment.OSVersion.Platform == PlatformID.Win32NT &&
            LoadLibraryExW(Path.GetFullPath(Dll), IntPtr.Zero, 0x100 | 0x800) == IntPtr.Zero) throw new DllNotFoundException();
        Decode(culture, strategy == "greedy" ? 0 : 1, count, model);
    }

    private static void Decode(string culture, int strategy, int threads, string model) {
        if (Marshal.PtrToStringAnsi(whisper_version()) != "1.8.3") throw new InvalidDataException();
        ContextOptions context = whisper_context_default_params();
        context.useGpu = 0;
        // Flash attention made the turbo encoder slower on CPU (23.0 s vs 15.5 s, docs/MODELS.md); base keeps the measured default.
        if (model != null) context.flash = 0;
        Options args = whisper_full_default_params(strategy); // 1 = beam search, 0 = greedy
        args.threads = threads;
        args.noContext = args.noTimestamps = 1;
        args.maxContext = 0;
        args.special = args.progress = args.realtime = args.timestamps = 0;
        args.increment = 0;
        args.noSpeech = 0.5f;
        args.vad = 1;
        args.threshold = 0.55f;
        args.speechMs = 300;
        IntPtr ctx = model == null ? whisper_init_from_file_with_params("ggml-base.bin", context) :
            whisper_init_from_utf8(Encoding.UTF8.GetBytes(model + "\0"), context);
        if (ctx == IntPtr.Zero) throw new InvalidDataException();
        args.language = Marshal.StringToHGlobalAnsi(culture);
        args.vadFile = Marshal.StringToHGlobalAnsi("ggml-silero-v6.2.0.bin");
        try {
            var input = new BinaryReader(Console.OpenStandardInput());
            var output = new BinaryWriter(Console.OpenStandardOutput());
            output.Write(Encoding.ASCII.GetBytes("GBSTT01\n"));
            output.Flush();
            while (true) {
                int length;
                try { length = input.ReadInt32(); } catch (EndOfStreamException) { return; }
                if (length < 2 || length > 640000 || length % 2 != 0) throw new InvalidDataException();
                byte[] data = input.ReadBytes(length);
                float[] samples = new float[length / 2];
                try {
                    if (data.Length != length) throw new EndOfStreamException();
                    for (int i=0; i<samples.Length; ++i) samples[i] = BitConverter.ToInt16(data, 2*i) / 32768f;
                    if (whisper_full(ctx, args, samples, samples.Length) != 0) throw new InvalidDataException();
                    // Preserve original UTF-8 (including Persian). No write on
                    // stdout until every segment of this request is complete.
                    int count = whisper_full_n_segments(ctx);
                    if (count < 0 || count > 1024) throw new InvalidDataException();
                    byte[] utf8 = new byte[12000];
                    int used = 0;
                    for (int i=0; i<count; ++i) {
                        IntPtr text = whisper_full_get_segment_text(ctx, i);
                        if (text == IntPtr.Zero) throw new InvalidDataException();
                        for (int j=0; ; ++j) {
                            byte b = Marshal.ReadByte(text, j);
                            if (b == 0) break;
                            if (used == utf8.Length) throw new InvalidDataException();
                            utf8[used++] = b;
                        }
                    }
                    output.Write(used);
                    output.Write(utf8, 0, used);
                    output.Flush();
                    Array.Clear(utf8, 0, utf8.Length);
                } finally {
                    Array.Clear(samples, 0, samples.Length);
                    Array.Clear(data, 0, data.Length);
                }
            }
        } finally {
            Marshal.FreeHGlobal(args.language);
            Marshal.FreeHGlobal(args.vadFile);
            whisper_free(ctx);
        }
    }
}
