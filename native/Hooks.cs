// User takeover detection (#11), resident helper only (native/Host.cs). While a desktop batch
// is armed, low-level mouse and keyboard hooks (WH_MOUSE_LL, WH_KEYBOARD_LL) run on their own
// background thread with a message loop. The callbacks only count and timestamp an event, then
// call CallNextHookEx: they never block, never read windows, never change or swallow input.
// Ignored: events whose dwExtraInfo is GlideDesktop.InputTag (our own SendInput) and mouse
// moves to the same point. Other injected input (remote control, on-screen keyboards, other
// automation) counts as user activity on purpose: Glidebridge cannot tell it from a person.
// Hooks are refcounted, installed only on request, and switch off by themselves after
// AutoOffMs without Keep (safety net if the app forgets to disarm). The one-shot spawn
// fallback has no hooks and therefore no takeover detection.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class GlideHooks
{
    public const int AutoOffMs = 180000, NotifyGapMs = 200;
    const int MouseLL = 14, KeyboardLL = 13;
    const uint Quit = 0x0012, MouseMove = 0x0200;

    [StructLayout(LayoutKind.Sequential)] struct Pt { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct MouseHook { public Pt Point; public uint Data, Flags, Time; public UIntPtr Extra; }
    [StructLayout(LayoutKind.Sequential)] struct KeyHook { public uint VK, Scan, Flags, Time; public UIntPtr Extra; }
    [StructLayout(LayoutKind.Sequential)] struct Msg { public IntPtr Hwnd; public uint Message; public IntPtr W, L; public uint Time; public Pt Point; }
    delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);

    [DllImport("user32.dll", SetLastError=true)] static extern IntPtr SetWindowsHookEx(int id, HookProc proc, IntPtr module, uint thread);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern int GetMessage(out Msg msg, IntPtr hwnd, uint min, uint max);
    [DllImport("user32.dll")] static extern bool PeekMessage(out Msg msg, IntPtr hwnd, uint min, uint max, uint remove);
    [DllImport("user32.dll")] static extern bool PostThreadMessage(uint thread, uint msg, IntPtr w, IntPtr l);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

    static readonly int MouseExtra = Marshal.OffsetOf(typeof(MouseHook),"Extra").ToInt32();
    static readonly int KeyExtra = Marshal.OffsetOf(typeof(KeyHook),"Extra").ToInt32();
    // Kept in static fields: the native hook chain holds the only other reference.
    static readonly HookProc MouseProc = OnMouse, KeyProc = OnKey;
    static readonly Stopwatch Clock = Stopwatch.StartNew();
    static readonly AutoResetEvent Signal = new AutoResetEvent(false);
    static readonly object Gate = new object();
    static volatile Thread hookThread;
    static Thread eventThread;
    static uint hookThreadId;
    static int refs, count, lastX = Int32.MinValue, lastY = Int32.MinValue;
    static long lastInput, deadline;
    static volatile string token, device;

    // Set by the host: sends an unsolicited event frame. Called on the event thread only.
    public static Action<Dictionary<string,object>> Notify;

    static long Now() { return Clock.ElapsedMilliseconds; }

    static void Seen(string kind) {
        Interlocked.Increment(ref count);
        Interlocked.Exchange(ref lastInput,Now());
        device = kind;
        Signal.Set();
    }

    static bool Ours(IntPtr l, int offset) {
        return (ulong)Marshal.ReadIntPtr(l,offset).ToInt64() == GlideDesktop.InputTag;
    }

    static IntPtr OnMouse(int code, IntPtr w, IntPtr l) {
        try {
            if (code >= 0) {
                bool ours = Ours(l,MouseExtra);
                if ((uint)w.ToInt64() == MouseMove) {
                    int x = Marshal.ReadInt32(l,0), y = Marshal.ReadInt32(l,4);
                    bool same = x == lastX && y == lastY;
                    lastX = x; lastY = y; // Our moves update the point too.
                    if (!ours && !same) Seen("mouse");
                } else if (!ours) Seen("mouse");
            }
        } catch (Exception) { /* Never break the input chain. */ }
        return CallNextHookEx(IntPtr.Zero,code,w,l);
    }

    static IntPtr OnKey(int code, IntPtr w, IntPtr l) {
        try { if (code >= 0 && !Ours(l,KeyExtra)) Seen("keyboard"); }
        catch (Exception) { }
        return CallNextHookEx(IntPtr.Zero,code,w,l);
    }

    // on=true adds a reference (installing the hooks if needed); on=false drops one.
    public static object Arm(bool on) {
        lock (Gate) {
            if (on) {
                if (hookThread == null) Start();
                refs++;
                deadline = Now() + AutoOffMs;
            } else if (refs > 0 && --refs == 0) Stop();
            return StateLocked();
        }
    }

    // Extends the safety timer while acts keep using the watch.
    public static void Keep() {
        lock (Gate) { if (hookThread != null) deadline = Now() + AutoOffMs; }
    }

    public static object State() { lock (Gate) return StateLocked(); }

    static object StateLocked() {
        return new { armed = hookThread != null, refs = refs, count = Thread.VolatileRead(ref count),
            token = token, device = device, quietMs = Now() - Interlocked.Read(ref lastInput) };
    }

    // Fails closed: hooks gone, another session of hooks, or any new user event.
    public static bool Changed(string watch, int epoch) {
        return hookThread == null || watch == null || watch != token || Thread.VolatileRead(ref count) != epoch;
    }

    static void Start() {
        ManualResetEvent ready = new ManualResetEvent(false);
        bool installed = false;
        bool[] abandoned = { false };
        uint id = 0;
        Thread t = new Thread(() => {
            IntPtr mouse = IntPtr.Zero, key = IntPtr.Zero;
            try {
                Msg m;
                PeekMessage(out m,IntPtr.Zero,0,0,0); // Creates the message queue before PostThreadMessage.
                id = GetCurrentThreadId();
                IntPtr module = GetModuleHandle(null);
                mouse = SetWindowsHookEx(MouseLL,MouseProc,module,0);
                key = SetWindowsHookEx(KeyboardLL,KeyProc,module,0);
                installed = mouse != IntPtr.Zero && key != IntPtr.Zero;
                ready.Set();
                if (installed && !abandoned[0]) while (GetMessage(out m,IntPtr.Zero,0,0) > 0) { }
            } catch (Exception) { ready.Set(); }
            finally {
                if (mouse != IntPtr.Zero) UnhookWindowsHookEx(mouse);
                if (key != IntPtr.Zero) UnhookWindowsHookEx(key);
            }
        });
        t.IsBackground = true;
        t.Name = "GlideHooks";
        t.Start();
        if (!ready.WaitOne(3000) || !installed) {
            abandoned[0] = true;
            if (id != 0) PostThreadMessage(id,Quit,IntPtr.Zero,IntPtr.Zero);
            throw new InvalidOperationException("Could not watch for user input.");
        }
        hookThreadId = id;
        hookThread = t;
        token = Guid.NewGuid().ToString("N").Substring(0,12);
        if (eventThread == null) {
            eventThread = new Thread(Events);
            eventThread.IsBackground = true;
            eventThread.Name = "GlideHookEvents";
            eventThread.Start();
        }
    }

    static void Stop() {
        Thread t = hookThread;
        hookThread = null;
        token = null;
        refs = 0;
        if (t == null) return;
        PostThreadMessage(hookThreadId,Quit,IntPtr.Zero,IntPtr.Zero);
        t.Join(2000);
    }

    // Coalesces events (at most one frame per NotifyGapMs) and runs the safety timer.
    static void Events() {
        int sent = Thread.VolatileRead(ref count);
        for (;;) {
            Signal.WaitOne(1000);
            string watch;
            lock (Gate) {
                if (hookThread != null && Now() > deadline) Stop();
                watch = token;
            }
            int n = Thread.VolatileRead(ref count);
            Action<Dictionary<string,object>> notify = Notify;
            if (n == sent || watch == null || notify == null) { sent = n; continue; }
            sent = n;
            Dictionary<string,object> e = new Dictionary<string,object>();
            e["event"] = "user-input"; e["count"] = n; e["device"] = device; e["token"] = watch;
            try { notify(e); } catch (Exception) { }
            Thread.Sleep(NotifyGapMs);
        }
    }
}
