// Live mode playback (#19). Plays reply audio (24 kHz mono PCM16) on the default output with winmm waveOut. No network, no files.
// Runs in one resident Windows PowerShell child (app/speaker.mjs). Keep C# 5 compatible. Protocol GBPLAY01:
//   in  (stdin, binary frames): [1 byte op][4 bytes length, little endian][payload]
//        'A' audio (even length), 'C' clear at once, 'M' mark: payload is an item id (A-Z a-z 0-9 _ -, up to 64) that starts with the next audio,
//        'Q' quit. End of input also quits.
//   out (stdout lines): "GBPLAY01" ready, "P <ms>" played position (about every 100 ms while audio is queued),
//        "I <queuedMs>" the queue drained (queuedMs = everything written since the last clear),
//        "C <playedMs> <itemMs> <id|->" cleared: what was heard in total, how far into the marked item, and its id.
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class GlidePlay
{
    [StructLayout(LayoutKind.Sequential, Pack=2)]
    private struct Format
    {
        public ushort tag, channels;
        public uint rate, throughput;
        public ushort alignment, bits, extra;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct Header
    {
        public IntPtr data;
        public uint length, recorded;
        public IntPtr user;
        public uint flags, loops;
        public IntPtr next, reserved;
    }
    [StructLayout(LayoutKind.Explicit)]
    private struct MmTime
    {
        [FieldOffset(0)] public uint type;
        [FieldOffset(4)] public uint value;
        [FieldOffset(8)] public uint spare;
    }
    private class Block
    {
        public IntPtr header, data;
        public int bytes;
    }
    private class Mark
    {
        public long offset;
        public string id;
    }
    [DllImport("winmm.dll")] private static extern uint waveOutOpen(out IntPtr handle, uint id, ref Format format, IntPtr callback, IntPtr instance, uint flags);
    [DllImport("winmm.dll")] private static extern uint waveOutPrepareHeader(IntPtr handle, IntPtr header, uint length);
    [DllImport("winmm.dll")] private static extern uint waveOutWrite(IntPtr handle, IntPtr header, uint length);
    [DllImport("winmm.dll")] private static extern uint waveOutReset(IntPtr handle);
    [DllImport("winmm.dll")] private static extern uint waveOutUnprepareHeader(IntPtr handle, IntPtr header, uint length);
    [DllImport("winmm.dll")] private static extern uint waveOutGetPosition(IntPtr handle, ref MmTime time, uint size);
    [DllImport("winmm.dll")] private static extern uint waveOutClose(IntPtr handle);

    private const int BytesPerMs = 48; // 24000 samples/s * 2 bytes
    private static readonly object Gate = new object();
    private static readonly List<Block> Pending = new List<Block>();
    private static readonly List<Mark> Marks = new List<Mark>();
    private static TextWriter output;
    private static IntPtr handle = IntPtr.Zero;
    private static uint headerSize;
    private static long queued;   // bytes written since the last clear
    private static long finished; // bytes of blocks that completed since the last clear
    private static bool playing;
    private static bool quit;

    private static void Send(string line)
    {
        lock (Gate) { output.Write(line + "\n"); output.Flush(); }
    }
    private static bool Valid(string value)
    {
        if (string.IsNullOrEmpty(value) || value.Length > 64) return false;
        foreach (char c in value) if (!(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_')) return false;
        return true;
    }
    private static bool ReadFull(Stream input, byte[] buffer, int count)
    {
        int got = 0;
        while (got < count) {
            int n = input.Read(buffer, got, count - got);
            if (n <= 0) return false;
            got += n;
        }
        return true;
    }
    private static void Free(Block block)
    {
        waveOutUnprepareHeader(handle, block.header, headerSize);
        Marshal.FreeHGlobal(block.header);
        Marshal.FreeHGlobal(block.data);
    }
    // Bytes played since the last clear. The device position when it reports bytes, else only the finished blocks.
    private static long Played()
    {
        MmTime time = new MmTime();
        time.type = 4; // TIME_BYTES
        if (waveOutGetPosition(handle, ref time, 12) == 0 && time.type == 4) return Math.Min(queued, (long)time.value);
        return finished;
    }
    private static void Queue(byte[] payload)
    {
        lock (Gate) {
            Block block = new Block();
            block.bytes = payload.Length;
            block.data = Marshal.AllocHGlobal(payload.Length);
            block.header = Marshal.AllocHGlobal((int)headerSize);
            Marshal.Copy(payload, 0, block.data, payload.Length);
            Marshal.StructureToPtr(new Header { data = block.data, length = (uint)payload.Length }, block.header, false);
            if (waveOutPrepareHeader(handle, block.header, headerSize) != 0) {
                Marshal.FreeHGlobal(block.header); Marshal.FreeHGlobal(block.data);
                throw new InvalidOperationException();
            }
            if (waveOutWrite(handle, block.header, headerSize) != 0) {
                Free(block);
                throw new InvalidOperationException();
            }
            Pending.Add(block);
            queued += payload.Length;
            playing = true;
        }
    }
    private static void Clear()
    {
        lock (Gate) {
            long played = Played();
            string id = "-";
            long start = 0;
            foreach (Mark mark in Marks) if (mark.offset <= played) { id = mark.id; start = mark.offset; }
            waveOutReset(handle);
            foreach (Block block in Pending) Free(block);
            Pending.Clear();
            Marks.Clear();
            queued = 0; finished = 0; playing = false;
            Send("C " + (played / BytesPerMs) + " " + ((played - start) / BytesPerMs) + " " + id);
        }
    }
    // Every 50 ms: free finished blocks, report the position, report idle.
    private static void Watch()
    {
        int tick = 0;
        while (!quit) {
            Thread.Sleep(50);
            lock (Gate) {
                while (Pending.Count > 0) {
                    Header state = (Header)Marshal.PtrToStructure(Pending[0].header, typeof(Header));
                    if ((state.flags & 1) == 0) break;
                    finished += Pending[0].bytes;
                    Free(Pending[0]);
                    Pending.RemoveAt(0);
                }
                if (playing && Pending.Count == 0) {
                    playing = false;
                    // Keep only the newest mark that is already behind us.
                    if (Marks.Count > 1) Marks.RemoveRange(0, Marks.Count - 1);
                    Send("I " + (queued / BytesPerMs));
                } else if (playing && ++tick % 2 == 0) Send("P " + (Played() / BytesPerMs));
            }
        }
    }

    public static int Run()
    {
        output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        Stream input = Console.OpenStandardInput();
        headerSize = (uint)Marshal.SizeOf(typeof(Header));
        Format fmt = new Format { tag = 1, channels = 1, rate = 24000, throughput = 48000, alignment = 2, bits = 16 };
        if (waveOutOpen(out handle, UInt32.MaxValue, ref fmt, IntPtr.Zero, IntPtr.Zero, 0) != 0) return 1;
        Thread watcher = new Thread(Watch);
        watcher.IsBackground = true;
        try {
            Send("GBPLAY01");
            watcher.Start();
            byte[] head = new byte[5];
            while (ReadFull(input, head, 5)) {
                int length = BitConverter.ToInt32(head, 1);
                if (length < 0 || length > 1048576) return 2;
                byte[] payload = new byte[length];
                if (length > 0 && !ReadFull(input, payload, length)) break;
                char op = (char)head[0];
                if (op == 'Q') break;
                else if (op == 'C') Clear();
                else if (op == 'A') {
                    if (length == 0 || length % 2 != 0) return 2;
                    Queue(payload);
                }
                else if (op == 'M') {
                    string id = Encoding.ASCII.GetString(payload);
                    if (!Valid(id)) return 2;
                    lock (Gate) { Marks.Add(new Mark { offset = queued, id = id }); }
                }
                else return 2;
            }
            return 0;
        }
        catch (InvalidOperationException) { return 1; }
        finally {
            quit = true;
            lock (Gate) {
                waveOutReset(handle);
                foreach (Block block in Pending) Free(block);
                Pending.Clear();
                waveOutClose(handle);
            }
        }
    }
}
