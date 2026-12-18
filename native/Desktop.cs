// Windows 10 1703+/Windows 11 desktop helper. No clipboard. Runs in the resident helper
// (native/Host.cs) or a one-shot process; no state is kept between requests. User takeover
// hooks (#11) live in native/Hooks.cs; here every injected event carries InputTag.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

public static class GlideDesktop
{
    // dwExtraInfo of every SendInput event ("GLID"), so GlideHooks can ignore our own input.
    public const uint InputTag = 0x474C4944;
    // Every pointer step moves to absolute coordinates, so a small bump of the mouse does not change aim.
    const int CursorSlack = 16;
    // After a step the front window may take this long to settle (activation, focus): poll until the same stamp twice.
    const int SettleMs = 300, SettlePollMs = 30;
    [StructLayout(LayoutKind.Sequential)] struct Rect {
        public int Left, Top, Right, Bottom;
        public int Width { get { return Right - Left; } }
        public int Height { get { return Bottom - Top; } }
        public bool Contains(int x, int y) { return x >= Left && x < Right && y >= Top && y < Bottom; }
        public bool Overlaps(Rect other) {
            return Left < other.Right && other.Left < Right && Top < other.Bottom && other.Top < Bottom;
        }
    }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct MonitorInfo {
        public int Size;
        public Rect Bounds, Work;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string Device;
    }
    [StructLayout(LayoutKind.Sequential)] struct GuiInfo {
        public int Size, Flags;
        public IntPtr Active, Focus, Capture, MenuOwner, MoveSize, Caret;
        public Rect CaretRect;
    }
    [StructLayout(LayoutKind.Sequential)] struct Mouse {
        public int X, Y, Data;
        public uint Flags, Time;
        public UIntPtr Extra;
    }
    [StructLayout(LayoutKind.Sequential)] struct Key {
        public ushort VK, Scan;
        public uint Flags, Time;
        public UIntPtr Extra;
    }
    [StructLayout(LayoutKind.Explicit)] struct Union {
        [FieldOffset(0)] public Mouse Mouse;
        [FieldOffset(0)] public Key Key;
    }
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint Type; public Union Value; }
    delegate bool WindowCallback(IntPtr hwnd, IntPtr data);
    delegate bool MonitorCallback(IntPtr mon, IntPtr hdc, IntPtr rect, IntPtr state);

    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr dpi);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpi);
    [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorCallback callback, IntPtr data);
    [DllImport("user32.dll", EntryPoint="GetMonitorInfoW", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern bool GetMonitorInfo(IntPtr mon, ref MonitorInfo info);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateWindowEx(uint exStyle, string cls,
        string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr module, IntPtr param);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hwnd);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
    [DllImport("gdi32.dll")] static extern int ExcludeClipRect(IntPtr dc, int left, int top, int right, int bottom);
    [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr output, int x, int y, int w, int h, IntPtr source, int sx, int sy, uint rop);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiInfo info);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flag);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Point p);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", EntryPoint="GetUserObjectInformationW", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern bool UserObjectInfo(IntPtr obj, int index, StringBuilder output, uint capacity, out uint required);
    [DllImport("user32.dll")] static extern bool SetSystemCursor(IntPtr cursor, uint id);
    [DllImport("user32.dll")] static extern IntPtr CopyIcon(IntPtr icon);
    [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr icon);
    [DllImport("user32.dll")] static extern IntPtr CreateIconIndirect(ref IconInfo info);
    [DllImport("user32.dll")] static extern bool GetIconInfo(IntPtr icon, out IconInfo info);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("user32.dll")] static extern bool SystemParametersInfo(uint action, uint param, IntPtr value, uint update);
    [DllImport("user32.dll")] static extern uint GetDpiForSystem();
    [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern int GetWindowLong(IntPtr hwnd, int index);
    [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr hwnd, ref Point p);
    [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr parent, Point p, uint flags);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);

    [StructLayout(LayoutKind.Sequential)]
    struct IconInfo { public bool Icon; public int HotspotX, HotspotY; public IntPtr Mask, Color; }

    // While Glidebridge sends input, the system pointer has a distinct look, so the user
    // can see who moves the mouse. Screenshots do not change: BitBlt never draws the
    // pointer. Best effort only: a failure here never blocks or classifies input.
    static readonly uint[] AgentCursorIds = { 32512, 32513, 32649 }; // OCR_NORMAL, OCR_IBEAM, OCR_HAND
    public static bool AgentCursor() {
        IntPtr shape = IntPtr.Zero;
        try {
            shape = AgentCursorShape();
            bool all = true;
            foreach (uint id in AgentCursorIds) {
                // SetSystemCursor takes ownership of the handle and destroys it: one copy per ID.
                IntPtr copy = CopyIcon(shape);
                if (copy != IntPtr.Zero && SetSystemCursor(copy,id)) continue;
                if (copy != IntPtr.Zero) DestroyIcon(copy);
                all = false;
            }
            return all;
        } catch (Exception) { return false; }
        finally { if (shape != IntPtr.Zero) DestroyIcon(shape); }
    }

    // Reloads the user's own pointer scheme (SPI_SETCURSORS). Safe when nothing was changed.
    public static bool RestoreCursors() {
        return SystemParametersInfo(0x57,0,IntPtr.Zero,0);
    }

    // Size of the agent pointer: 32 px at 96 dpi, 48 px from 144 dpi (150 %). System DPI of a per-monitor aware thread.
    static int AgentCursorSize() {
        uint dpi = 96;
        try { InitDpi(); dpi = GetDpiForSystem(); } catch (Exception) { dpi = 96; }
        return dpi >= 144 ? 48 : 32;
    }

    // A blue gradient arrow (#60a5fa to #1d4ed8) with a rounded white edge, a soft blue glow and a small
    // light-blue dot at the bottom right, drawn in code (no binary asset). Drawn on a 32-unit grid and
    // scaled to `size`; the hotspot is the tip at (3,3) units. Pure GDI+, so the test can check pixels.
    static Bitmap AgentCursorImage(int size) {
        Require(size == 32 || size == 48,"Invalid agent cursor size.");
        Bitmap image = new Bitmap(size,size,PixelFormat.Format32bppArgb);
        try {
            using (Graphics g = Graphics.FromImage(image))
            using (GraphicsPath arrow = new GraphicsPath())
            using (LinearGradientBrush fill = new LinearGradientBrush(new PointF(3f,3f),new PointF(17f,28f),
                System.Drawing.Color.FromArgb(255,96,165,250),System.Drawing.Color.FromArgb(255,29,78,216)))
            using (SolidBrush dot = new SolidBrush(System.Drawing.Color.FromArgb(255,147,197,253)))
            using (Pen edge = new Pen(System.Drawing.Color.White,1.6f)) {
                g.Clear(System.Drawing.Color.Transparent);
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.ScaleTransform(size/32f,size/32f);
                arrow.AddPolygon(new PointF[] { new PointF(3f,3f), new PointF(3f,24.5f), new PointF(8.2f,19.6f),
                    new PointF(12f,27.6f), new PointF(15.6f,26f), new PointF(11.9f,18.2f), new PointF(19f,18.2f) });
                edge.LineJoin = LineJoin.Round;
                // Soft glow: wide, faint blue strokes under the arrow and the dot.
                foreach (int[] halo in new int[][] { new[] { 7, 34 }, new[] { 4, 70 } })
                    using (Pen glow = new Pen(System.Drawing.Color.FromArgb(halo[1],59,130,246),halo[0])) {
                        glow.LineJoin = LineJoin.Round;
                        g.DrawPath(glow,arrow);
                        g.DrawEllipse(glow,21.2f,21.2f,6.6f,6.6f);
                    }
                g.FillPath(fill,arrow);
                g.DrawPath(edge,arrow);
                g.FillEllipse(dot,21.2f,21.2f,6.6f,6.6f);
                using (Pen ring = new Pen(System.Drawing.Color.White,1.2f)) g.DrawEllipse(ring,21.2f,21.2f,6.6f,6.6f);
            }
            return image;
        } catch { image.Dispose(); throw; }
    }

    static IntPtr AgentCursorShape() {
        int size = AgentCursorSize();
        using (Bitmap image = AgentCursorImage(size)) {
            IntPtr icon = image.GetHicon();
            try {
                IconInfo info;
                Require(GetIconInfo(icon,out info),"Could not read the agent cursor.");
                try {
                    info.Icon = false; info.HotspotX = info.HotspotY = (int)Math.Round(3.0*size/32);
                    IntPtr cursor = CreateIconIndirect(ref info);
                    Require(cursor != IntPtr.Zero,"Could not create the agent cursor.");
                    return cursor;
                } finally { DeleteObject(info.Mask); DeleteObject(info.Color); }
            } finally { DestroyIcon(icon); }
        }
    }

    public sealed class Context {
        public string DisplayId, DisplayState, DesktopState, WindowState, PointedTarget, EditableStamp;
        public long At;
        // Window handles of the screen-glow overlays (app/overlay.mjs), named by main per request. See IsOverlay.
        public long[] Overlays;
        public uint OwnPid;
        public int MaxAge, RegionX, RegionY, RegionW, RegionH, CursorX, CursorY;
        // Per request, set only on the opt-in accessibility check or guarded keyboard
        // input. Never static: the resident helper serves many requests.
        public Func<int,int,uint,string> EditableReader;
        // Resident helper only (#11): true once real user input was seen since the batch
        // started. Checked before every Send; null in the one-shot process.
        public Func<bool> UserActive;
    }

    static void RequireIdleUser(Context c) {
        RequireFresh(c.UserActive == null || !c.UserActive(), "user-active",
            "You are using the mouse or keyboard. Glidebridge paused and sent nothing for this step.");
    }

    // Only Act can certify that an action was blocked before all input. In
    // particular a stale check during later Unicode chunks is NOT safe to retry.
    sealed class StaleCapture : InvalidOperationException {
        public readonly string Code;
        public StaleCapture(string code, string message) : base(message) { Code = code; }
    }

    public sealed class DesktopInputException : InvalidOperationException {
        public readonly string Code, Effect;
        public DesktopInputException(string code, string effect, string message) : base(message) {
            Code = code; Effect = effect;
        }
    }

    sealed class DispatchState {
        public bool Attempted;
        public Exception Classify(Exception error) {
            if (Attempted) return new DesktopInputException("dispatch-unverified", "unverified",
                "Windows input may have partly taken effect. Check the visible result before doing anything else.");
            StaleCapture stale = error as StaleCapture;
            return stale == null ? error : new DesktopInputException(stale.Code, "none", stale.Message);
        }
    }

    static void RequireFresh(bool ok, string code, string message) {
        if (!ok) throw new StaleCapture(code,message);
    }

    sealed class Display {
        public string Id, Mode;
        public Rect Bounds;
        public uint DpiX, DpiY;
        public bool Primary;
        public string Stamp {
            get { return StampOf(Id, Bounds.Left, Bounds.Top, Bounds.Right, Bounds.Bottom, DpiX, DpiY, Primary ? 1 : 0, Mode); }
        }
        public object Public {
            get { return new { id = Id, left = Bounds.Left, top = Bounds.Top, width = Bounds.Width, height = Bounds.Height,
                primary = Primary, dpiX = DpiX, dpiY = DpiY }; }
        }
    }

    sealed class Layout {
        public readonly List<Display> Displays = new List<Display>();
        public Rect Virtual;
        public string Stamp;
        public Display Find(string id) { return Displays.Find(d => String.IsNullOrEmpty(id) ? d.Primary : d.Id == id); }
    }

    sealed class WindowState {
        // Stamp = Window + "/" + focused control. Window: top-level id, mouse capture, menu owner, rect and DPI.
        public string Id, Window, Stamp;
        public IntPtr Hwnd;
        public Rect Bounds;
        public bool FocusOutsideAssistant, AssistantForeground, AssistantPointerRoute;
    }

    static long Now() { return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); }

    static string StampOf(params object[] parts) {
        return String.Join(":", Array.ConvertAll(parts, p => Convert.ToString(p, CultureInfo.InvariantCulture)));
    }

    static object CursorObject(Point p) { return new { x = p.X, y = p.Y }; }

    static bool Near(Point p, int x, int y) { return Math.Abs(p.X-x) <= CursorSlack && Math.Abs(p.Y-y) <= CursorSlack; }

    // The front-window part of a foreground stamp (see WindowState).
    static string WindowPart(string stamp) {
        int slash = stamp == null ? -1 : stamp.IndexOf('/');
        return slash < 0 ? stamp : stamp.Substring(0,slash);
    }

    static void InitDpi() {
        var aware = new IntPtr(-4);
        // An already initialized PowerShell host may refuse the process default.
        // The per-monitor V2 thread scope is mandatory regardless.
        SetProcessDpiAwarenessContext(aware);
        Require(SetThreadDpiAwarenessContext(aware) != IntPtr.Zero, "Per-monitor DPI support is required.");
    }

    static void Require(bool ok, string message) {
        if (!ok) throw new InvalidOperationException(message);
    }

    static string DesktopName(IntPtr h) {
        StringBuilder name = new StringBuilder(256);
        uint len;
        return h != IntPtr.Zero && UserObjectInfo(h, 2, name, 512, out len) ? name.ToString() : null;
    }

    static void RequireInputDesktop() {
        const uint ReadObjects = 1;
        IntPtr h = OpenInputDesktop(0, false, ReadObjects);
        try {
            string attached = DesktopName(GetThreadDesktop(GetCurrentThreadId()));
            string current = DesktopName(h);
            RequireFresh(!String.IsNullOrEmpty(attached) && attached == current, "frame-stale", "Windows desktop changed or is locked.");
        } finally { if (h != IntPtr.Zero) CloseDesktop(h); }
    }

    static uint MonitorDpi(Rect bounds) {
        // A 1px invisible per-monitor-aware probe avoids GetDpiForMonitor's
        // process-DPI virtualization in Windows PowerShell hosts.
        IntPtr hwnd = CreateWindowEx(0x08000080,"Static",String.Empty,0x80000000,
            bounds.Left+bounds.Width/2,bounds.Top+bounds.Height/2,1,1,
            IntPtr.Zero,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero);
        if (hwnd == IntPtr.Zero) return 0;
        try { return GetDpiForWindow(hwnd); }
        finally { DestroyWindow(hwnd); }
    }

    static Layout ReadLayout() {
        RequireInputDesktop();
        Layout layout = new Layout();
        bool ok = EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr mon, IntPtr dc, IntPtr r, IntPtr state) {
            if (layout.Displays.Count == 64) return false;
            MonitorInfo info = new MonitorInfo();
            info.Size = Marshal.SizeOf(typeof(MonitorInfo));
            if (!GetMonitorInfo(mon, ref info)) return false;
            int marker = info.Device.LastIndexOf("DISPLAY",StringComparison.Ordinal);
            string suffix = marker < 0 ? String.Empty : info.Device.Substring(marker+7);
            // Skip mirroring pseudo-monitors lacking physical display IDs.
            if (suffix.Length < 1 || suffix.Length > 6) return true;
            foreach (char digit in suffix) if (digit < '0' || digit > '9') return true;
            if (info.Bounds.Width <= 0 || info.Bounds.Height <= 0) return true;
            uint dpi = MonitorDpi(info.Bounds);
            if (dpi == 0) return false;
            layout.Displays.Add(new Display { Id = "display-" + suffix, Bounds = info.Bounds,
                Mode = mon.ToInt64().ToString(CultureInfo.InvariantCulture), DpiX = dpi, DpiY = dpi, Primary = (info.Flags & 1) != 0 });
            return true;
        }, IntPtr.Zero);
        Require(ok && layout.Displays.Count > 0 && layout.Find(null) != null, "Could not enumerate Windows displays.");
        layout.Displays.Sort((a,b) => StringComparer.Ordinal.Compare(a.Id,b.Id));
        Rect v = layout.Displays[0].Bounds;
        foreach (Display d in layout.Displays) {
            v.Left = Math.Min(v.Left,d.Bounds.Left); v.Top = Math.Min(v.Top,d.Bounds.Top);
            v.Right = Math.Max(v.Right,d.Bounds.Right); v.Bottom = Math.Max(v.Bottom,d.Bounds.Bottom);
        }
        Require(v.Width > 0 && v.Width <= 65536 && v.Height > 0 && v.Height <= 65536, "Unsupported virtual desktop size.");
        layout.Virtual = v;
        layout.Stamp = String.Join("|", layout.Displays.ConvertAll(d => d.Stamp));
        return layout;
    }

    public static object[] Displays() {
        InitDpi();
        return ReadLayout().Displays.ConvertAll(d => d.Public).ToArray();
    }

    static string TargetId(IntPtr hwnd) {
        uint pid;
        uint thread = GetWindowThreadProcessId(hwnd,out pid);
        return hwnd != IntPtr.Zero && thread != 0 ? StampOf(hwnd.ToInt64(),pid,thread) : null;
    }

    static bool IsAssistantWindow(IntPtr hwnd, uint ownPid) {
        if (hwnd == IntPtr.Zero) return false;
        uint pid;
        if (GetWindowThreadProcessId(hwnd,out pid) != 0 && pid == ownPid) return true;
        // A foreign-process child or modal may still be parented to/owned by
        // a Glidebridge window. Check both root and root-owner chains.
        IntPtr root = GetAncestor(hwnd,2), owner = GetAncestor(hwnd,3);
        return (root != IntPtr.Zero && root != hwnd && GetWindowThreadProcessId(root,out pid) != 0 && pid == ownPid) ||
            (owner != IntPtr.Zero && owner != hwnd && owner != root && GetWindowThreadProcessId(owner,out pid) != 0 && pid == ownPid);
    }

    // Screen-glow overlays (app/overlay.mjs) are full-display, click-through windows of this process. They are
    // not "Glidebridge covers this point": every click goes to the window below, and content protection keeps
    // them out of BitBlt. Main names their handles per request (at most 16). A named handle counts only while it
    // is a top-level window of ownPid with WS_EX_LAYERED | WS_EX_TRANSPARENT; anything else stays protected.
    static bool IsOverlay(IntPtr hwnd, uint ownPid, long[] overlays) {
        if (hwnd == IntPtr.Zero || overlays == null || overlays.Length > 16 || Array.IndexOf(overlays,hwnd.ToInt64()) < 0) return false;
        uint pid;
        if (GetWindowThreadProcessId(hwnd,out pid) == 0 || pid != ownPid || pid == 0 || GetAncestor(hwnd,2) != hwnd) return false;
        return PassThrough(hwnd);
    }

    static bool PassThrough(IntPtr hwnd) {
        const int Layered = 0x80000, Transparent = 0x20;
        return (GetWindowLong(hwnd,-20) & (Layered | Transparent)) == (Layered | Transparent); // GWL_EXSTYLE
    }

    static bool Cloaked(IntPtr hwnd) {
        int cloaked;
        return DwmGetWindowAttribute(hwnd,14,out cloaked,4) == 0 && cloaked != 0; // DWMWA_CLOAKED
    }

    // The window that gets a click at (x,y). WindowFromPoint already skips layered, mouse-transparent windows;
    // if it still names an overlay, take the first real top-level window below it in z-order, then its child.
    static IntPtr PointWindow(Context c, int x, int y) {
        IntPtr hit = WindowFromPoint(new Point(x,y));
        return IsOverlay(GetAncestor(hit,2),c.OwnPid,c.Overlays) ? WindowBelow(x,y) : hit;
    }

    static IntPtr WindowBelow(int x, int y) {
        IntPtr below = IntPtr.Zero;
        EnumWindows(delegate(IntPtr hwnd, IntPtr opaque) {
            Rect bounds;
            if (!IsWindowVisible(hwnd) || IsIconic(hwnd) || PassThrough(hwnd) || Cloaked(hwnd) ||
                !GetWindowRect(hwnd,out bounds) || !bounds.Contains(x,y)) return true;
            below = hwnd;
            return false;
        },IntPtr.Zero);
        for (int depth = 0; below != IntPtr.Zero && depth < 32; depth++) {
            Point p = new Point(x,y);
            if (!ScreenToClient(below,ref p)) break;
            IntPtr child = ChildWindowFromPointEx(below,p,0x0007); // CWP_SKIPINVISIBLE | SKIPDISABLED | SKIPTRANSPARENT
            if (child == IntPtr.Zero || child == below) break;
            below = child;
        }
        return below;
    }

    static Rect Intersect(Rect a, Rect b) {
        return new Rect { Left = Math.Max(a.Left,b.Left), Top = Math.Max(a.Top,b.Top),
            Right = Math.Min(a.Right,b.Right), Bottom = Math.Min(a.Bottom,b.Bottom) };
    }

    static List<Rect> OwnClips(uint ownPid, long[] overlays, Rect area) {
        Require(ownPid != 0,"Cannot protect Glidebridge windows.");
        var clips = new List<Rect>();
        bool ok = EnumWindows(delegate(IntPtr hwnd, IntPtr opaque) {
            if (!IsWindowVisible(hwnd) || IsIconic(hwnd) || !IsAssistantWindow(hwnd,ownPid) || IsOverlay(hwnd,ownPid,overlays)) return true;
            Rect bounds;
            if (!GetWindowRect(hwnd,out bounds)) return false;
            Rect clip = Intersect(bounds,area);
            if (clip.Width > 0 && clip.Height > 0) {
                if (clips.Count >= 64) return false;
                clips.Add(clip);
            }
            return true;
        },IntPtr.Zero);
        Require(ok,"Could not verify the Glidebridge windows. Capture again.");
        clips.Sort(delegate(Rect a, Rect b) {
            int v = a.Left.CompareTo(b.Left);
            if (v == 0) v = a.Top.CompareTo(b.Top);
            if (v == 0) v = a.Right.CompareTo(b.Right);
            return v == 0 ? a.Bottom.CompareTo(b.Bottom) : v;
        });
        return clips;
    }

    static bool SameClips(List<Rect> a, List<Rect> b) {
        if (a.Count != b.Count) return false;
        for (int i = 0; i < a.Count; ++i) {
            if (!a[i].Equals(b[i])) return false;
        }
        return true;
    }

    static Rect ImageClip(Rect clip, Rect area, int w, int h) {
        // Round outward after applying each actual image scale. Coordinates
        // relative to the crop, including a crop on a negative-origin screen.
        return new Rect {
            Left = (int)Math.Floor((clip.Left-area.Left)*(double)w/area.Width),
            Top = (int)Math.Floor((clip.Top-area.Top)*(double)h/area.Height),
            Right = (int)Math.Ceiling((clip.Right-area.Left)*(double)w/area.Width),
            Bottom = (int)Math.Ceiling((clip.Bottom-area.Top)*(double)h/area.Height)
        };
    }

    static object ClipObject(Rect r) {
        return new { x = r.Left,y = r.Top,width = r.Width,height = r.Height };
    }

    static bool SegmentOverlaps(Rect r, int x, int y, int toX, int toY) {
        // Parameter range in which the drag passes through a window rectangle.
        // Touching the boundary is conservatively excluded for a drag.
        double enter = 0, leave = 1;
        return ClipAxis(r.Left,r.Right,x,toX,ref enter,ref leave) &&
            ClipAxis(r.Top,r.Bottom,y,toY,ref enter,ref leave);
    }

    static bool ClipAxis(int low, int high, int a, int b, ref double enter, ref double leave) {
        if (a == b) return a >= low && a <= high;
        double p = ((double)low-a)/((double)b-a), q = ((double)high-a)/((double)b-a);
        enter = Math.Max(enter,Math.Min(p,q));
        leave = Math.Min(leave,Math.Max(p,q));
        return enter <= leave;
    }

    static void RequirePointerOutsideAssistant(Context c, Rect area, string kind, int x, int y, int toX, int toY) {
        foreach (Rect r in OwnClips(c.OwnPid,c.Overlays,area)) {
            Require(kind == "drag" ? !SegmentOverlaps(r,x,y,toX,toY) : !r.Contains(x,y),
                "That point or path is covered by Glidebridge. Move its window or use another location.");
        }
    }

    static WindowState Foreground(uint ownPid) {
        IntPtr hwnd = GetForegroundWindow();
        Rect rect;
        uint pid, focusPid;
        GuiInfo info = new GuiInfo();
        info.Size = Marshal.SizeOf(typeof(GuiInfo));
        uint thread = GetWindowThreadProcessId(hwnd, out pid);
        RequireFresh(hwnd != IntPtr.Zero && thread != 0 && GetGUIThreadInfo(thread, ref info) &&
            hwnd == GetForegroundWindow(), "focus-stale", "No stable foreground window. Capture again.");
        RequireFresh(GetWindowRect(hwnd, out rect), "focus-stale", "No stable foreground geometry. Capture again.");
        string id = StampOf(hwnd.ToInt64(), pid, thread);
        bool owned = IsAssistantWindow(hwnd,ownPid);
        bool routed = IsAssistantWindow(info.Capture,ownPid) || IsAssistantWindow(info.MenuOwner,ownPid);
        bool outside = !owned && !routed && info.Focus != IntPtr.Zero &&
            GetWindowThreadProcessId(info.Focus,out focusPid) != 0 && !IsAssistantWindow(info.Focus,ownPid);
        string window = StampOf(id, info.Capture.ToInt64(), info.MenuOwner.ToInt64(),
            rect.Left, rect.Top, rect.Right, rect.Bottom, GetDpiForWindow(hwnd));
        return new WindowState { Id = id, Hwnd = hwnd, Bounds = rect, FocusOutsideAssistant = outside,
            AssistantForeground = owned, AssistantPointerRoute = routed,
            Window = window, Stamp = window + "/" + StampOf(info.Focus.ToInt64()) };
    }

    static Point Cursor() {
        Point p;
        Require(GetCursorPos(out p), "No Windows cursor position available.");
        return p;
    }

    static Rect CaptureRect(Display d, int x, int y, int w, int h) {
        Require(x >= 0 && y >= 0 && w > 0 && h > 0 &&
            (long)x+w <= d.Bounds.Width && (long)y+h <= d.Bounds.Height, "Capture region is outside the display.");
        return new Rect { Left = d.Bounds.Left+x, Top = d.Bounds.Top+y, Right = d.Bounds.Left+x+w, Bottom = d.Bounds.Top+y+h };
    }

    public static object Capture(string id, bool crop, int x, int y, int w, int h, uint ownPid, long[] overlays, string format) {
        return CaptureOnce(id,crop,x,y,w,h,ownPid,overlays,null,Png(format));
    }

    // #10: with elements, also lists the controls of the front window (native/Elements.cs). The
    // reader is null when UI Automation could not be loaded; the screenshot then comes with
    // elementsError instead of a list. The list never fails the capture.
    public const int ElementsBudgetMs = 350;
    public static object Capture(string id, bool crop, int x, int y, int w, int h, uint ownPid, long[] overlays, string format,
        bool elements, Func<IntPtr,int,Dictionary<string,object>> reader) {
        byte[] encoded;
        return CaptureOnce(id,crop,x,y,w,h,ownPid,overlays,null,Png(format),out encoded,elements,reader);
    }

    // JPEG at a fixed quality unless PNG is requested; the model cannot choose the quality.
    static bool Png(string format) {
        Require(format == null || format == "jpeg" || format == "png", "Unsupported image format.");
        return format == "png";
    }

    static string Encode(Bitmap image, bool png, Stream buffer) {
        if (png) { image.Save(buffer,ImageFormat.Png); return "image/png"; }
        ImageCodecInfo jpeg = Array.Find(ImageCodecInfo.GetImageEncoders(), e => e.MimeType == "image/jpeg");
        Require(jpeg != null, "Windows has no JPEG encoder.");
        using (EncoderParameters quality = new EncoderParameters(1)) {
            quality.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality,70L);
            image.Save(buffer,jpeg,quality);
        }
        return "image/jpeg";
    }

    // Hash of the final pixels (size, then each row without stride padding), so
    // "changed" does not depend on the image encoding.
    static string PixelHash(Bitmap image) {
        int row = image.Width * 3;
        BitmapData bits = image.LockBits(new Rectangle(0,0,image.Width,image.Height),ImageLockMode.ReadOnly,PixelFormat.Format24bppRgb);
        try {
            using (SHA256 sha = SHA256.Create()) {
                byte[] line = new byte[row];
                byte[] size = BitConverter.GetBytes(((long)image.Width << 32) | (uint)image.Height);
                sha.TransformBlock(size,0,size.Length,null,0);
                for (int y = 0; y < image.Height; y++) {
                    Marshal.Copy(new IntPtr(bits.Scan0.ToInt64() + (long)y * bits.Stride),line,0,row);
                    sha.TransformBlock(line,0,row,null,0);
                }
                sha.TransformFinalBlock(line,0,0);
                return BitConverter.ToString(sha.Hash).Replace("-","").ToLowerInvariant();
            }
        } finally { image.UnlockBits(bits); }
    }

    sealed class Observation {
        public readonly Stopwatch Clock = Stopwatch.StartNew();
        public Context Anchor;
        public string Digest;
        public long SampleAt;
    }

    // A short, explicitly requested terminal observation, never a background
    // recorder. FPS and the wait budget both apply. If only a single frame
    // fits, spend the requested pause before that one frame instead.
    public static object CaptureObserved(Context c, bool crop, int x, int y, int w, int h,
        string digest, int waitMs, int intervalMs, string format) {
        Require((waitMs == 0 || (waitMs >= 100 && waitMs <= 2500)) &&
            (intervalMs == 500 || intervalMs == 1000 || intervalMs == 2000 || intervalMs == 4000),
            "Invalid observation timing.");
        bool png = Png(format);
        Require(!String.IsNullOrEmpty(digest) && digest.Length == 64,"No comparison frame.");
        if (waitMs > 0 && crop)
            Require(x == c.RegionX && y == c.RegionY && w == c.RegionW && h == c.RegionH,
                "A timed observation must keep its original region.");
        Observation watch = new Observation { Anchor = c };
        if (waitMs < intervalMs && waitMs > 0) SleepUntil(watch.Clock,waitMs);
        int samples = 0;
        long deadline = 0;
        object last;
        for (;;) {
            last = CaptureOnce(c.DisplayId,crop,x,y,w,h,c.OwnPid,c.Overlays,watch,png);
            ++samples;
            if (watch.Digest != digest || samples >= 1 + waitMs / intervalMs) break;
            if (samples == 1) deadline = watch.SampleAt + waitMs;
            long due = NextSample(watch.SampleAt,watch.Clock.ElapsedMilliseconds,deadline,intervalMs);
            if (due < 0) break;
            SleepUntil(watch.Clock,due);
            // Do not continue after a suspended process resumes beyond the budget.
            if (watch.Clock.ElapsedMilliseconds > deadline + 50) break;
        }
        CheckAge(c);
        return new { snapshot = last, samples = samples, elapsedMs = watch.Clock.ElapsedMilliseconds };
    }

    static long NextSample(long previous, long now, long deadline, int interval) {
        long next = Math.Max(previous+interval,now);
        if (next > deadline) return -1;
        return next+interval > deadline ? deadline : next;
    }

    static void SleepUntil(Stopwatch clock, long target) {
        long remaining;
        while ((remaining = target - clock.ElapsedMilliseconds) > 0) Thread.Sleep((int)remaining);
    }

    // A short, explicitly requested motion series in one process. Earlier frames
    // are only evidence: they are joined into one JPEG grid (left to right, then
    // top to bottom) that never becomes a frame. Only the last capture is a normal,
    // actionable frame. Each image already has Glidebridge areas blacked out.
    public static object CaptureSeries(string id, bool crop, int x, int y, int w, int h, uint ownPid, long[] overlays, string format,
        int frames, int intervalMs) {
        Require(frames >= 2 && frames <= 6 && intervalMs >= 250 && intervalMs <= 2000 && (long)frames*intervalMs <= 6000,
            "Invalid capture series.");
        bool png = Png(format);
        Stopwatch clock = Stopwatch.StartNew();
        List<byte[]> earlier = new List<byte[]>();
        object last = null;
        for (int i = 0; i < frames; i++) {
            if (i > 0) SleepUntil(clock,(long)i*intervalMs);
            byte[] encoded;
            object shot = CaptureOnce(id,crop,x,y,w,h,ownPid,overlays,null,png && i == frames-1,out encoded);
            if (i < frames-1) earlier.Add(encoded); else last = shot;
        }
        int count = earlier.Count, cols = count <= 2 ? count : count <= 4 ? 2 : 3, rows = (count+cols-1)/cols;
        int tile = Math.Min(720,1440/Math.Max(cols,rows));
        using (MemoryStream buffer = new MemoryStream()) {
            int gridW = 0, gridH = 0, tileW = 0, tileH = 0;
            Bitmap grid = null;
            try {
                for (int i = 0; i < count; i++)
                    using (MemoryStream source = new MemoryStream(earlier[i]))
                    using (Image frame = Image.FromStream(source)) {
                        if (grid == null) {
                            double scale = Math.Min(1.0,(double)tile/Math.Max(frame.Width,frame.Height));
                            tileW = Math.Max(1,(int)Math.Round(frame.Width*scale));
                            tileH = Math.Max(1,(int)Math.Round(frame.Height*scale));
                            gridW = tileW*cols; gridH = tileH*rows;
                            grid = new Bitmap(gridW,gridH,PixelFormat.Format24bppRgb);
                            using (Graphics g = Graphics.FromImage(grid)) g.Clear(Color.Black);
                        }
                        using (Graphics g = Graphics.FromImage(grid))
                        using (Font font = new Font(FontFamily.GenericSansSerif,14,FontStyle.Bold,GraphicsUnit.Pixel)) {
                            int left = (i % cols)*tileW, top = (i / cols)*tileH;
                            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                            g.DrawImage(frame,new Rectangle(left,top,tileW,tileH));
                            g.FillRectangle(Brushes.Black,left,top,22,20);
                            g.DrawString((i+1).ToString(),font,Brushes.White,left+4,top+1);
                        }
                    }
                Encode(grid,false,buffer);
            } finally { if (grid != null) grid.Dispose(); }
            return new { frame = last, elapsedMs = clock.ElapsedMilliseconds,
                grid = new { width = gridW, height = gridH, frames = count, intervalMs = intervalMs, mime = "image/jpeg",
                    data = Convert.ToBase64String(buffer.ToArray()) } };
        }
    }

    static object CaptureOnce(string id, bool crop, int x, int y, int w, int h, uint ownPid, long[] overlays, Observation watch, bool png) {
        byte[] encoded;
        return CaptureOnce(id,crop,x,y,w,h,ownPid,overlays,watch,png,out encoded);
    }

    static object CaptureOnce(string id, bool crop, int x, int y, int w, int h, uint ownPid, long[] overlays, Observation watch, bool png,
        out byte[] encoded) {
        return CaptureOnce(id,crop,x,y,w,h,ownPid,overlays,watch,png,out encoded,false,null);
    }

    static object CaptureOnce(string id, bool crop, int x, int y, int w, int h, uint ownPid, long[] overlays, Observation watch, bool png,
        out byte[] encoded, bool elements, Func<IntPtr,int,Dictionary<string,object>> reader) {
        encoded = null;
        InitDpi();
        Layout layout = ReadLayout();
        Display d = layout.Find(id);
        Require(d != null, "Display is unavailable. List displays again.");
        if (watch != null) {
            Context c = watch.Anchor;
            Require(layout.Stamp == c.DesktopState && d.Stamp == c.DisplayState,
                "Display layout changed during observation.");
            Require(crop || (c.RegionX == 0 && c.RegionY == 0 &&
                c.RegionW == d.Bounds.Width && c.RegionH == d.Bounds.Height),
                "Cannot expand a cropped observation.");
        }
        if (!crop) {
            x = y = 0;
            w = d.Bounds.Width; h = d.Bounds.Height;
        }
        Require(w <= (crop ? 1440 : 16384) && h <= (crop ? 1440 : 16384) && (long)w*h <= 40000000,
            "Capture dimensions are too large.");
        Rect area = CaptureRect(d,x,y,w,h);
        double scale = Math.Min(1.0, 1440.0/Math.Max(w,h));
        int imageW = Math.Max(1,(int)Math.Round(w*scale)), imageH = Math.Max(1,(int)Math.Round(h*scale));
        using (Bitmap screen = new Bitmap(w,h,PixelFormat.Format24bppRgb))
        using (MemoryStream buffer = new MemoryStream()) {
            WindowState fg = watch == null ? Foreground(ownPid) : Check(watch.Anchor,d,false,false);
            Point cursor = Cursor();
            if (watch != null) {
                Require(cursor == new Point(watch.Anchor.CursorX,watch.Anchor.CursorY),
                    "Pointer moved during observation.");
                watch.SampleAt = watch.Clock.ElapsedMilliseconds;
            }
            long at = Now();
            List<Rect> exclusions = OwnClips(ownPid,overlays,area);
            using (Graphics g = Graphics.FromImage(screen)) {
                g.Clear(Color.Black);
                IntPtr src = GetDC(IntPtr.Zero);
                Require(src != IntPtr.Zero, "Could not read the visible desktop.");
                try {
                    IntPtr dst = g.GetHdc();
                    try {
                        // Clip the destination before BitBlt so assistant pixels are not
                        // copied even if OS-level content protection is unavailable.
                        bool fullyCovered = false;
                        foreach (Rect r in exclusions) {
                            int result = ExcludeClipRect(dst,r.Left-area.Left,r.Top-area.Top,r.Right-area.Left,r.Bottom-area.Top);
                            Require(result != 0,"Windows refused to protect the assistant area.");
                            if (result == 1) { fullyCovered = true; break; } // NULLREGION
                        }
                        if (!fullyCovered) Require(BitBlt(dst,0,0,w,h,src,area.Left,area.Top,0x40CC0020),"Windows refused screen capture.");
                    } finally { g.ReleaseHdc(dst); }
                } finally { ReleaseDC(IntPtr.Zero,src); }
            }
            Require(ReadLayout().Stamp == layout.Stamp && Foreground(ownPid).Stamp == fg.Stamp && Cursor() == cursor &&
                SameClips(exclusions,OwnClips(ownPid,overlays,area)),
                "Desktop, focus, cursor or Glidebridge window changed during capture. Try again.");
            var imageExclusions = exclusions.ConvertAll(r => ImageClip(r,area,imageW,imageH));
            Bitmap image = scale == 1 ? screen : new Bitmap(imageW,imageH,PixelFormat.Format24bppRgb);
            string pixels, mime;
            long encodeMs;
            try {
                if (image != screen) using (Graphics g = Graphics.FromImage(image)) {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.DrawImage(screen,new Rectangle(0,0,imageW,imageH),0,0,w,h,GraphicsUnit.Pixel);
                    foreach (Rect r in imageExclusions)
                        g.FillRectangle(Brushes.Black,r.Left,r.Top,r.Width,r.Height);
                }
                pixels = PixelHash(image);
                Stopwatch clock = Stopwatch.StartNew();
                mime = Encode(image,png,buffer);
                encodeMs = clock.ElapsedMilliseconds;
            } finally { if (image != screen) image.Dispose(); }
            byte[] data = buffer.ToArray();
            encoded = data;
            if (watch != null) {
                watch.Digest = pixels;
                Require(ReadLayout().Stamp == layout.Stamp && SameClips(exclusions,OwnClips(ownPid,overlays,area)),
                    "Display or overlay changed during observation.");
                Check(watch.Anchor,d,false,false);
            }
            object list = null;
            string listError = null;
            if (elements) ReadElements(fg,ownPid,reader,out list,out listError);
            return new { width = imageW, height = imageH, at = at, display = d.Public, desktopState = layout.Stamp,
                displayState = d.Stamp, foreground = fg.Stamp, focusOutsideAssistant = fg.FocusOutsideAssistant,
                region = new { x = x,y = y,width = w,height = h }, cursor = CursorObject(cursor),
                excludedRegions = imageExclusions.ConvertAll(ClipObject).ToArray(), mime = mime, pixelHash = pixels,
                encodeMs = encodeMs, data = Convert.ToBase64String(data), elements = list, elementsError = listError };
        }
    }

    // Reads the window that was in front for the screenshot, and only while it still is.
    static void ReadElements(WindowState fg, uint ownPid, Func<IntPtr,int,Dictionary<string,object>> reader,
        out object list, out string error) {
        list = null; error = null;
        if (reader == null) { error = "Windows accessibility is unavailable, so there is no control list. Use the image."; return; }
        if (fg.AssistantForeground) { error = "Glidebridge is in front, so its controls are not listed."; return; }
        try {
            Dictionary<string,object> read = reader(fg.Hwnd,ElementsBudgetMs);
            if (Foreground(ownPid).Stamp != fg.Stamp) error = "The front window changed while its controls were read. Capture again.";
            else list = read;
        } catch (Exception e) {
            error = e is StaleCapture ? "The front window changed while its controls were read. Capture again." :
                String.IsNullOrEmpty(e.Message) ? "Could not read the controls of the front window." : e.Message;
        }
    }

    static void CheckAge(Context c) {
        long age = Now() - c.At;
        RequireFresh(age >= 0 && age <= c.MaxAge && c.MaxAge <= 45000, "frame-stale", "Capture expired. Capture again.");
    }

    public static object Inspect(Context c) {
        InitDpi();
        CheckAge(c);
        Layout layout = ReadLayout();
        Display d = layout.Find(c.DisplayId);
        string stamp = null;
        if (c.EditableReader != null) {
            Require(d != null && d.Stamp == c.DisplayState && layout.Stamp == c.DesktopState,
                "The display changed before checking the field.");
            stamp = ReadEditable(c,d);
        }
        WindowState f = Foreground(c.OwnPid);
        return new { editableFocused = stamp != null, editableStamp = stamp, desktopStable = layout.Stamp == c.DesktopState, displayStable = d != null && d.Stamp == c.DisplayState,
            windowStable = f.Window == WindowPart(c.WindowState), cursorStable = Near(Cursor(),c.CursorX,c.CursorY),
            focusOutsideAssistant = f.FocusOutsideAssistant };
    }

    static WindowState Check(Context c, Display d, bool keyboard, bool batch) {
        CheckAge(c);
        RequireIdleUser(c);
        RequireInputDesktop();
        WindowState f = Foreground(c.OwnPid);
        // Pointer steps aim at absolute points: only the front window must be the same. A batch keyboard step
        // may follow a focus change inside the window its own click or drag anchored; other keyboard input
        // needs the same focused control.
        RequireFresh(f.Window == WindowPart(c.WindowState), "focus-stale", "The front window changed. Capture again.");
        if (keyboard && !(batch && !String.IsNullOrEmpty(c.PointedTarget) && c.PointedTarget == f.Id))
            RequireFresh(f.Stamp == c.WindowState, "focus-stale", "Keyboard focus moved to another control. Capture again.");
        RequireFresh(Near(Cursor(),c.CursorX,c.CursorY), "cursor-stale", "Cursor moved after capture. Capture again.");
        if (keyboard) {
            Require(f.FocusOutsideAssistant && f.Bounds.Overlaps(d.Bounds),
                "Focus the intended application on the selected display.");
            Require(!batch || c.PointedTarget == f.Id, "Input would not go to the explicitly clicked window.");
        }
        foreach (int vk in new int[] { 1, 2, 4, 16, 17, 18, 91, 92 }) {
            Require((GetAsyncKeyState(vk) & 0x8000) == 0, "Release mouse buttons and modifiers first.");
        }
        return f;
    }

    static uint ValidateFieldPoint(Context c, Display d) {
        Check(c,d,true,true);
        Rect area = CaptureRect(d,c.RegionX,c.RegionY,c.RegionW,c.RegionH);
        RequirePointerOutsideAssistant(c,area,"click",c.CursorX,c.CursorY,0,0);
        RequireFresh(Hit(c,area,c.CursorX,c.CursorY) == c.PointedTarget,"focus-stale",
            "The clicked field is no longer under the pointer.");
        uint pid;
        IntPtr hit = PointWindow(c,c.CursorX,c.CursorY);
        RequireFresh(hit != IntPtr.Zero && TargetId(GetAncestor(hit,2)) == c.PointedTarget,
            "focus-stale","The pointer target changed.");
        RequireFresh(GetWindowThreadProcessId(hit,out pid) != 0 && pid != 0 && pid != c.OwnPid,
            "focus-stale","The target field is no longer available.");
        return pid;
    }

    static string ReadEditable(Context c, Display d) {
        uint pid = ValidateFieldPoint(c,d);
        string stamp = c.EditableReader(c.CursorX,c.CursorY,pid);
        // A provider can block while the user moves focus. No input or positive
        // receipt until both the original window and exact point are valid again.
        RequireFresh(ReadLayout().Stamp == c.DesktopState && ValidateFieldPoint(c,d) == pid,
            "focus-stale","The target changed during the field check.");
        return stamp;
    }

    // Only after a positive field check in this batch. Accessibility may lose a (web) field for a moment; that
    // alone does not stop typing. Another field at the point, or focus on another control, does.
    static void VerifyEditable(Context c, Display d) {
        if (c.EditableReader == null && String.IsNullOrEmpty(c.EditableStamp)) return;
        RequireFresh(c.EditableReader != null && !String.IsNullOrEmpty(c.EditableStamp),"focus-stale",
            "The checked field could not be read again. Inspect the target before continuing.");
        string now = ReadEditable(c,d);
        RequireFresh(now == c.EditableStamp || now == null && Foreground(c.OwnPid).Stamp == c.WindowState,"focus-stale",
            "Another control took the place of the checked field. Inspect the target before continuing.");
    }

    static void Send(Context c, List<Input> inputs, DispatchState dispatch) {
        uint count = (uint)inputs.Count;
        Require(count > 0, "No Windows input queued.");
        // Last look before input: a takeover here still means nothing of this call was sent.
        RequireIdleUser(c);
        Input[] events = inputs.ToArray();
        int size = Marshal.SizeOf(typeof(Input));
        // Set before calling Win32, never clear within this action. A failure
        // after invocation does not prove zero events were delivered.
        dispatch.Attempted = true;
        Require(SendInput(count,events,size) == count, "Windows rejected some or all input.");
    }

    static Input Keyboard(int vk, int scan, uint flags) {
        Input i = new Input();
        i.Type = 1;
        i.Value.Key.VK = (ushort)vk;
        i.Value.Key.Scan = (ushort)scan;
        i.Value.Key.Flags = flags;
        i.Value.Key.Extra = new UIntPtr(InputTag);
        return i;
    }

    static Input VirtualKey(int vk, bool up) {
        Require(vk > 0 && vk < 255,"Invalid key.");
        bool extended = vk == 91 || vk == 45 || vk == 46 || (vk >= 33 && vk <= 40);
        return Keyboard(vk,0,(extended ? 1u : 0u) | (up ? 2u : 0u));
    }

    static Input Pointer(uint flags, int data) {
        Input i = new Input();
        i.Value.Mouse.Flags = flags;
        i.Value.Mouse.Data = data;
        i.Value.Mouse.Extra = new UIntPtr(InputTag);
        return i;
    }

    static string Hit(Context c, Rect region, int x, int y) {
        Require(region.Contains(x,y),"Outside the captured region.");
        IntPtr hit = PointWindow(c,x,y);
        IntPtr root = GetAncestor(hit,2);
        uint pid;
        Require(hit != IntPtr.Zero && root != IntPtr.Zero &&
            GetWindowThreadProcessId(hit,out pid) != 0 && GetWindowThreadProcessId(root,out pid) != 0 &&
            !IsAssistantWindow(hit,c.OwnPid) && !IsAssistantWindow(root,c.OwnPid),
            "Point is covered by Glidebridge or no longer available.");
        return TargetId(root);
    }

    static Input Move(int x, int y, Rect virt) {
        // Use physical virtual-desktop coordinates, including displays left/above the primary.
        Input i = Pointer(0x8000 | 0x4000 | 0x2000 | 0x0001,0);
        i.Value.Mouse.X = (int)((x-virt.Left+0.5)*65536/virt.Width);
        i.Value.Mouse.Y = (int)((y-virt.Top+0.5)*65536/virt.Height);
        return i;
    }

    static object After(Context c, bool batch, string kind, WindowState before, string target, Point intended) {
        if (!batch) return new { sent = true };
        // Never accept an unsolicited change of the front window. A click, or a drag that starts and ends in one
        // window (target), may re-anchor to that window; any other step must leave the same front window (focus may
        // move inside it). The window gets up to SettleMs to settle: the same stamp on two polls in a row.
        try {
            bool keyboard = kind == "key" || kind == "type";
            WindowState after = null, previous = null;
            Stopwatch clock = Stopwatch.StartNew();
            for (;;) {
                Thread.Sleep(SettlePollMs);
                CheckAge(c);
                if (!Near(Cursor(),intended.X,intended.Y)) break;
                WindowState now = Foreground(c.OwnPid);
                bool late = clock.ElapsedMilliseconds >= SettleMs;
                bool onTarget = target != null && now.Id == target && now.FocusOutsideAssistant;
                // A click or drag whose window did not come to the front keeps the old one only after the settle time.
                bool same = now.Window == before.Window && (target == null || late);
                if ((onTarget || same) && previous != null && previous.Stamp == now.Stamp) { after = now; break; }
                if (late) break;
                previous = now;
            }
            if (after != null && ReadLayout().Stamp == c.DesktopState && Near(Cursor(),intended.X,intended.Y) &&
                Foreground(c.OwnPid).Stamp == after.Stamp) {
                bool anchored = target != null && after.Id == target && after.FocusOutsideAssistant;
                return new { sent = true, reanchored = true, foreground = after.Stamp,
                    pointedTarget = anchored ? target : keyboard ? c.PointedTarget : String.Empty, focusOutsideAssistant = after.FocusOutsideAssistant,
                    cursor = CursorObject(intended) };
            }
        } catch (InvalidOperationException) { /* Act already happened; require a fresh capture. */ }
        return new { sent = true, reanchored = false };
    }

    public static object Act(Context c, bool batch, string kind, int x, int y, int toX, int toY,
        int delta, string text, int[] keys) {
        DispatchState dispatch = new DispatchState();
        try {
            return ActCore(c,batch,kind,x,y,toX,toY,delta,text,keys,dispatch);
        } catch (Exception error) {
            Exception classified = dispatch.Classify(error);
            if (classified == error) throw;
            throw classified;
        }
    }

    static object ActCore(Context c, bool batch, string kind, int x, int y, int toX, int toY,
        int delta, string text, int[] keys, DispatchState dispatch) {
        InitDpi();
        Layout layout = ReadLayout();
        Display d = layout.Find(c.DisplayId);
        RequireFresh(d != null && d.Stamp == c.DisplayState && layout.Stamp == c.DesktopState,
            "frame-stale", "Display layout or DPI changed. Capture again.");
        Rect area = CaptureRect(d,c.RegionX,c.RegionY,c.RegionW,c.RegionH);
        bool keyboard = kind == "key" || kind == "type";
        WindowState before = Check(c,d,keyboard,batch);
        Point intended = new Point(c.CursorX,c.CursorY);
        List<Input> events = new List<Input>();
        string hit = null, anchor = null;
        if (kind == "type") {
            Require(!String.IsNullOrEmpty(text) && text.Length <= 2000,"Invalid text.");
            // Unicode packets, not SendKeys syntax, shortcuts or clipboard.
            for (int j = 0; j < text.Length; ++j) {
                char unit = text[j];
                events.Add(Keyboard(0,unit,4)); events.Add(Keyboard(0,unit,6));
                if ((events.Count >= 32 && !Char.IsHighSurrogate(unit)) || j == text.Length-1) {
                    WindowState now = Check(c,d,keyboard,batch);
                    RequireFresh(now.Stamp == before.Stamp,"focus-stale","Keyboard focus moved while typing. Capture again.");
                    RequireFresh(ReadLayout().Stamp == c.DesktopState,"frame-stale","Displays changed while typing. Capture again.");
                    VerifyEditable(c,d);
                    Send(c,events,dispatch); events.Clear();
                    if (j < text.Length-1) Thread.Sleep(12);
                }
            }
            return After(c,batch,kind,before,null,intended);
        }
        if (kind == "key") {
            Require(keys != null && keys.Length > 0 && keys.Length <= 5,"Invalid chord.");
            foreach (int k in keys) events.Add(VirtualKey(k,false));
            for (int j = keys.Length-1; j >= 0; --j) events.Add(VirtualKey(keys[j],true));
        } else {
            Require(!before.AssistantPointerRoute && (kind != "scroll" || !before.AssistantForeground),
                "Glidebridge has the pointer or scroll focus. Use a different target.");
            RequirePointerOutsideAssistant(c,area,kind,x,y,toX,toY);
            hit = Hit(c,area,x,y);
            Require(!String.IsNullOrEmpty(hit),"Pointer target disappeared. Capture again.");
            intended = new Point(x,y);
            events.Add(Move(x,y,layout.Virtual));
            switch (kind) {
                case "click": case "doubleClick":
                    if (kind == "click") anchor = hit;
                    events.Add(Pointer(2,0)); events.Add(Pointer(4,0));
                    if (kind == "doubleClick") { events.Add(Pointer(2,0)); events.Add(Pointer(4,0)); }
                    break;
                case "rightClick":
                    events.Add(Pointer(8,0)); events.Add(Pointer(16,0)); break;
                case "move": break;
                case "scroll":
                    Require(delta >= -20 && delta <= 20 && delta != 0,"Invalid wheel movement.");
                    events.Add(Pointer(0x0800,120*delta)); break;
                case "drag":
                    events.Add(Pointer(2,0));
                    for (int j = 1; j <= 24; ++j) {
                        int dx = x+(toX-x)*j/24, dy = y+(toY-y)*j/24;
                        Hit(c,area,dx,dy);
                        events.Add(Move(dx,dy,layout.Virtual));
                    }
                    intended = new Point(toX,toY);
                    // A drag that starts and ends in one window may anchor keys and typing to that window.
                    if (Hit(c,area,toX,toY) == hit) anchor = hit;
                    events.Add(Pointer(4,0)); break;
                default: throw new InvalidOperationException("Unsupported desktop action.");
            }
        }
        RequireFresh(ReadLayout().Stamp == c.DesktopState,"frame-stale","Display configuration changed. Capture again.");
        if (!keyboard) RequirePointerOutsideAssistant(c,area,kind,x,y,toX,toY);
        WindowState verified = Check(c,d,keyboard,batch);
        if (!keyboard) {
            Require(!verified.AssistantPointerRoute && (kind != "scroll" || !verified.AssistantForeground),
                "Glidebridge has the pointer or scroll focus. Use a different target.");
            RequireFresh(Hit(c,area,x,y) == hit,"focus-stale","Pointer target changed. Capture again.");
        }
        if (keyboard) VerifyEditable(c,d);
        Send(c,events,dispatch);
        return After(c,batch,kind,before,anchor,intended);
    }
}
