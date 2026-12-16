using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

public static class GlideMic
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
    [DllImport("winmm.dll")] private static extern uint waveInOpen(out IntPtr handle, uint id, ref Format format, IntPtr callback, IntPtr instance, uint flags);
    [DllImport("winmm.dll")] private static extern uint waveInPrepareHeader(IntPtr handle, IntPtr header, uint length);
    [DllImport("winmm.dll")] private static extern uint waveInAddBuffer(IntPtr handle, IntPtr header, uint length);
    [DllImport("winmm.dll")] private static extern uint waveInStart(IntPtr handle);
    [DllImport("winmm.dll")] private static extern uint waveInReset(IntPtr handle);
    [DllImport("winmm.dll")] private static extern uint waveInUnprepareHeader(IntPtr handle, IntPtr header, uint length);
    [DllImport("winmm.dll")] private static extern uint waveInClose(IntPtr handle);

    private static void Check(uint code)
    {
        if (code != 0) throw new InvalidOperationException();
    }

    public static void Capture()
    {
        var fmt = new Format { tag=1, channels=1, rate=16000, throughput=32000, alignment=2, bits=16 };
        IntPtr h = IntPtr.Zero;
        var pointers = new IntPtr[4];
        var data = new IntPtr[4];
        var prepared = new bool[4];
        uint headerSize = (uint)Marshal.SizeOf(typeof(Header));
        byte[] frame = new byte[3200];
        try
        {
            Check(waveInOpen(out h, UInt32.MaxValue, ref fmt, IntPtr.Zero, IntPtr.Zero, 0));
            for (int i=0; i<pointers.Length; i++)
            {
                data[i] = Marshal.AllocHGlobal(frame.Length);
                pointers[i] = Marshal.AllocHGlobal((int)headerSize);
                Marshal.StructureToPtr(new Header { data=data[i], length=(uint)frame.Length }, pointers[i], false);
                Check(waveInPrepareHeader(h, pointers[i], headerSize));
                prepared[i] = true;
                Check(waveInAddBuffer(h, pointers[i], headerSize));
            }
            Check(waveInStart(h));
            Stream output = Console.OpenStandardOutput();
            byte[] magic = System.Text.Encoding.ASCII.GetBytes("GBMIC01\n");
            output.Write(magic, 0, magic.Length);
            output.Flush();
            var clock = System.Diagnostics.Stopwatch.StartNew();
            int next = 0;
            // 20 minutes; keep in sync with VOICE_LIMIT_MS in app/voice.mjs.
            while (clock.ElapsedMilliseconds < 1200000)
            {
                IntPtr p = pointers[next];
                Header state = (Header)Marshal.PtrToStructure(p, typeof(Header));
                if ((state.flags & 1) == 0) { Thread.Sleep(8); continue; }
                if (state.recorded > 0 && state.recorded <= frame.Length && state.recorded % 2 == 0)
                {
                    Marshal.Copy(data[next], frame, 0, (int)state.recorded);
                    output.Write(frame, 0, (int)state.recorded);
                    output.Flush();
                }
                Check(waveInAddBuffer(h, p, headerSize));
                next = (next + 1) % pointers.Length;
            }
        }
        finally
        {
            Array.Clear(frame, 0, frame.Length);
            if (h != IntPtr.Zero) waveInReset(h);
            for (int i=0; i<pointers.Length; i++)
            {
                if (prepared[i]) waveInUnprepareHeader(h, pointers[i], headerSize);
                if (pointers[i] != IntPtr.Zero) Marshal.FreeHGlobal(pointers[i]);
                if (data[i] != IntPtr.Zero) Marshal.FreeHGlobal(data[i]);
            }
            if (h != IntPtr.Zero) waveInClose(h);
        }
    }
}
