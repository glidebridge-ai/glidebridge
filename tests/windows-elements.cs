// Step 0 feasibility test for #10 (UI element list). Real Windows only, never part of the package.
// PASSIVE: windows are read by handle with UI Automation. Nothing is activated, focused, moved,
// clicked or typed; no app is started or closed. Value/Text patterns are never requested, and the
// name of a password field is dropped. Hit tests use AutomationElement.FromPoint (no pointer move);
// hang checks send WM_NULL with SMTO_ABORTIFHUNG.
// & 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe' /nologo /langversion:5 /out:$env:TEMP\gb-elements.exe
//   /r:C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF\UIAutomationClient.dll
//   /r:C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF\UIAutomationTypes.dll
//   /r:C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF\WindowsBase.dll tests\windows-elements.cs
//   /r:System.Drawing.dll /r:System.Windows.Forms.dll
// & $env:TEMP\gb-elements.exe [runs=5] [mode=hybridv] [annotateDir]   (exit 0 = pass criteria met, 1 = not met)
// Modes: hybridv (default, the product design: FindAll of visible children per node, leaves not
// expanded, partial list taken at a 350 ms soft deadline, then the walk is told to stop), hybrid (same
// without the visible filter), walker (TreeWalker, budget checked per element), children (FindAll
// children per node, budget checked per parent), subtree (one FindAll of all descendants). annotateDir gets one PNG per app: a
// PrintWindow render (no activation) with the listed rectangles drawn, to check the coordinates by eye.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows;
using System.Windows.Automation;

static class ElementsCheck
{
    delegate bool WindowCallback(IntPtr hwnd, IntPtr data);
    [StructLayout(LayoutKind.Sequential)] struct R { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct P { public int X, Y; }
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr dpi);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpi);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback cb, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out R r);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(P p);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flag);
    [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr result);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);

    sealed class Target { public string Label, Process, Class, Title; public bool Extra; public IntPtr Hwnd; public R Rect; public string Note; }
    sealed class Item { public string Name, Role; public System.Windows.Rect Box; public bool Enabled, Password, Risk; public int[] Runtime; }
    sealed class Read {
        public List<Item> Items = new List<Item>();
        public int Visited, Depth, Passwords, Calls;
        public long Slowest, FromHandleMs;
        public bool Capped, RootMatch;
        public volatile bool Stop;
        public long BackgroundMs = -1;
        public long Ms = -1;
        public string Error;
    }

    static readonly ControlType[] Listed = { ControlType.Button, ControlType.SplitButton, ControlType.MenuItem, ControlType.TabItem,
        ControlType.Hyperlink, ControlType.Edit, ControlType.ComboBox, ControlType.CheckBox, ControlType.RadioButton,
        ControlType.ListItem, ControlType.TreeItem, ControlType.Slider, ControlType.Spinner, ControlType.DataItem, ControlType.Document };
    static readonly Condition Visible = new AndCondition(Automation.ControlViewCondition,
        new PropertyCondition(AutomationElement.IsOffscreenProperty,false));
    // Never asked for children: saves one cross-process call per leaf.
    static readonly ControlType[] Leaves = { ControlType.Button, ControlType.Hyperlink, ControlType.Text, ControlType.Image,
        ControlType.Edit, ControlType.CheckBox, ControlType.RadioButton, ControlType.MenuItem, ControlType.Slider,
        ControlType.ScrollBar, ControlType.Thumb, ControlType.Separator, ControlType.ProgressBar, ControlType.Spinner };
    // No ValuePattern/TextPattern property is ever requested.
    static readonly AutomationProperty[] Props = { AutomationElement.NameProperty, AutomationElement.ControlTypeProperty,
        AutomationElement.BoundingRectangleProperty, AutomationElement.IsEnabledProperty, AutomationElement.IsOffscreenProperty,
        AutomationElement.IsPasswordProperty, AutomationElement.RuntimeIdProperty };
    static readonly Regex RiskWords = new Regex(@"\b(delete|remove|send|pay|buy|purchase|order|submit|publish|install|uninstall|format|erase|sign ?out|log ?out|empty|discard|reset|transfer)\b",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    static string ClassOf(IntPtr h) { StringBuilder s = new StringBuilder(256); GetClassName(h,s,256); return s.ToString(); }
    static string TitleOf(IntPtr h) { StringBuilder s = new StringBuilder(512); GetWindowText(h,s,512); return s.ToString(); }
    static string ProcessOf(IntPtr h) {
        uint pid; GetWindowThreadProcessId(h,out pid);
        try { return Process.GetProcessById((int)pid).ProcessName; } catch (Exception) { return ""; }
    }
    static bool Cloaked(IntPtr h) { int v; return DwmGetWindowAttribute(h,14,out v,4) == 0 && v != 0; }

    static void Find(Target t) {
        IntPtr best = IntPtr.Zero; long area = -1; R bestRect = new R();
        EnumWindows(delegate(IntPtr h, IntPtr d) {
            if (!IsWindowVisible(h) || Cloaked(h)) return true;
            if (!String.Equals(ProcessOf(h),t.Process,StringComparison.OrdinalIgnoreCase)) return true;
            if (t.Class != null && ClassOf(h) != t.Class) return true;
            if (t.Title != null && TitleOf(h) != t.Title) return true;
            if (t.Class != "Shell_TrayWnd" && TitleOf(h).Length == 0) return true;
            R r; GetWindowRect(h,out r);
            long a = IsIconic(h) ? 0 : (long)(r.Right-r.Left)*(r.Bottom-r.Top);
            if (a > area) { area = a; best = h; bestRect = r; }
            return true;
        },IntPtr.Zero);
        t.Hwnd = best; t.Rect = bestRect;
        if (best != IntPtr.Zero && IsIconic(best)) t.Note = "minimized";
    }

    static object Cached(AutomationElement e, AutomationProperty p) {
        try { return e.GetCachedPropertyValue(p,true); } catch (Exception) { return null; }
    }

    // Returns false when the subtree under k is hidden and should not be walked.
    static bool Take(Read r, AutomationElement k, System.Windows.Rect window) {
        r.Visited++;
        if (Object.Equals(Cached(k,AutomationElement.IsOffscreenProperty),true)) return false;
        object box = Cached(k,AutomationElement.BoundingRectangleProperty);
        ControlType role = Cached(k,AutomationElement.ControlTypeProperty) as ControlType;
        bool password = !Object.Equals(Cached(k,AutomationElement.IsPasswordProperty),false);
        if (box is System.Windows.Rect && !((System.Windows.Rect)box).IsEmpty && ((System.Windows.Rect)box).Width > 0 && ((System.Windows.Rect)box).Height > 0 &&
            ((System.Windows.Rect)box).IntersectsWith(window) && role != null && Array.IndexOf(Listed,role) >= 0) {
            Item it = new Item();
            it.Role = role.ProgrammaticName.Replace("ControlType.","");
            it.Password = password && role == ControlType.Edit;
            if (it.Password) r.Passwords++;
            string name = it.Password ? "" : Cached(k,AutomationElement.NameProperty) as string;
            it.Name = name == null ? "" : name.Length > 80 ? name.Substring(0,80) : name;
            it.Box = (System.Windows.Rect)box;
            it.Enabled = Object.Equals(Cached(k,AutomationElement.IsEnabledProperty),true);
            it.Runtime = Cached(k,AutomationElement.RuntimeIdProperty) as int[];
            it.Risk = role != ControlType.Edit && role != ControlType.Document && RiskWords.IsMatch(it.Name);
            lock (r.Items) r.Items.Add(it);
        }
        return role == null || Array.IndexOf(Leaves,role) < 0;
    }

    static Read Walk(string mode, IntPtr hwnd, R win, int maxNodes, int maxDepth, long budgetMs) {
        Read r = new Read();
        Walk(r,mode,hwnd,win,maxNodes,maxDepth,budgetMs);
        return r;
    }

    static void Walk(Read r, string mode, IntPtr hwnd, R win, int maxNodes, int maxDepth, long budgetMs) {
        Stopwatch sw = Stopwatch.StartNew();
        try {
            SetThreadDpiAwarenessContext(new IntPtr(-4));
            CacheRequest cr = new CacheRequest();
            cr.TreeFilter = Automation.ControlViewCondition;
            foreach (AutomationProperty p in Props) cr.Add(p);
            System.Windows.Rect window = new System.Windows.Rect(win.Left,win.Top,Math.Max(0,win.Right-win.Left),Math.Max(0,win.Bottom-win.Top));
            using (cr.Activate()) {
                AutomationElement root = AutomationElement.FromHandle(hwnd);
                r.FromHandleMs = sw.ElapsedMilliseconds;
                object rb = Cached(root,AutomationElement.BoundingRectangleProperty);
                r.RootMatch = rb is System.Windows.Rect && Math.Abs(((System.Windows.Rect)rb).Left-win.Left) <= 1 && Math.Abs(((System.Windows.Rect)rb).Top-win.Top) <= 1 &&
                    Math.Abs(((System.Windows.Rect)rb).Right-win.Right) <= 1 && Math.Abs(((System.Windows.Rect)rb).Bottom-win.Bottom) <= 1;
                if (mode == "subtree") {
                    // One call; cannot be capped by count or depth, only abandoned by the hard timeout.
                    foreach (AutomationElement k in root.FindAll(TreeScope.Descendants,Automation.ControlViewCondition)) Take(r,k,window);
                } else {
                    TreeWalker walker = new TreeWalker(Automation.ControlViewCondition);
                    Queue<KeyValuePair<AutomationElement,int>> queue = new Queue<KeyValuePair<AutomationElement,int>>();
                    queue.Enqueue(new KeyValuePair<AutomationElement,int>(root,0));
                    while (queue.Count > 0 && !r.Capped) {
                        KeyValuePair<AutomationElement,int> next = queue.Dequeue();
                        int depth = next.Value + 1;
                        if (mode == "children" || mode == "hybrid" || mode == "hybridv") {
                            if (r.Stop || r.Visited >= maxNodes || sw.ElapsedMilliseconds > budgetMs) { r.Capped = true; break; }
                            AutomationElementCollection kids;
                            try { kids = next.Key.FindAll(TreeScope.Children,mode == "hybridv" ? Visible : Automation.ControlViewCondition); } catch (Exception) { continue; }
                            foreach (AutomationElement k in kids) {
                                r.Depth = Math.Max(r.Depth,depth);
                                if (Take(r,k,window) && depth < maxDepth) queue.Enqueue(new KeyValuePair<AutomationElement,int>(k,depth));
                            }
                            continue;
                        }
                        AutomationElement k2 = null;
                        long t0 = sw.ElapsedMilliseconds;
                        try { k2 = walker.GetFirstChild(next.Key,cr); } catch (Exception) { }
                        r.Calls++; r.Slowest = Math.Max(r.Slowest,sw.ElapsedMilliseconds-t0);
                        while (k2 != null) {
                            if (r.Visited >= maxNodes || sw.ElapsedMilliseconds > budgetMs) { r.Capped = true; break; }
                            r.Depth = Math.Max(r.Depth,depth);
                            if (Take(r,k2,window) && depth < maxDepth) queue.Enqueue(new KeyValuePair<AutomationElement,int>(k2,depth));
                            t0 = sw.ElapsedMilliseconds;
                            try { k2 = walker.GetNextSibling(k2,cr); } catch (Exception) { k2 = null; }
                            r.Calls++; r.Slowest = Math.Max(r.Slowest,sw.ElapsedMilliseconds-t0);
                        }
                    }
                }
            }
        } catch (Exception e) { r.Error = e.GetType().Name + ": " + e.Message; }
        r.Ms = sw.ElapsedMilliseconds;
    }

    // Hybrid: children per node with no in-walk budget; the caller takes what is there at the
    // soft deadline and lets the walk finish in the background (waited for before the next run).
    static Read Hybrid(string mode, IntPtr hwnd, R win, int softMs, int hardMs, ref bool done, ref long maxPing) {
        Read shared = new Read();
        Stopwatch sw = Stopwatch.StartNew();
        Thread t = new Thread(() => Walk(shared,mode,hwnd,win,600,25,Int64.MaxValue));
        t.IsBackground = true; t.Start();
        bool finished = false;
        while (!(finished = t.Join(Math.Max(1,Math.Min(50,softMs-(int)sw.ElapsedMilliseconds)))) && sw.ElapsedMilliseconds < softMs)
            maxPing = Math.Max(maxPing,Ping(hwnd));
        Read r = new Read();
        lock (shared.Items) r.Items.AddRange(shared.Items);
        r.Ms = sw.ElapsedMilliseconds;
        r.Capped = !finished;
        shared.Stop = true; // stops at the next call boundary
        done = true;
        while (!t.Join(50)) {
            maxPing = Math.Max(maxPing,Ping(hwnd));
            if (sw.ElapsedMilliseconds > softMs + hardMs) { done = false; break; }
        }
        r.BackgroundMs = done ? sw.ElapsedMilliseconds : -1;
        r.Visited = shared.Visited; r.Depth = shared.Depth; r.RootMatch = shared.RootMatch; r.Error = shared.Error;
        foreach (Item it in r.Items) if (it.Password) r.Passwords++;
        return r;
    }

    // PrintWindow renders the window without activating it; listed rectangles are drawn on top.
    static void Annotate(IntPtr hwnd, R win, List<Item> items, string file) {
        int w = win.Right-win.Left, h = win.Bottom-win.Top;
        if (w <= 0 || h <= 0) return;
        using (Bitmap b = new Bitmap(w,h,PixelFormat.Format32bppArgb))
        using (Graphics g = Graphics.FromImage(b)) {
            IntPtr dc = g.GetHdc();
            bool ok = PrintWindow(hwnd,dc,2); // PW_RENDERFULLCONTENT
            g.ReleaseHdc(dc);
            if (!ok) return;
            using (Pen red = new Pen(Color.Red,2)) using (Pen orange = new Pen(Color.Orange,3))
                foreach (Item it in items) g.DrawRectangle(it.Risk ? orange : red, (float)(it.Box.Left-win.Left), (float)(it.Box.Top-win.Top), (float)it.Box.Width, (float)it.Box.Height);
            b.Save(file,ImageFormat.Png);
        }
    }

    // Center hit test: does FromPoint at the item center land on the item (or a child of it)?
    static int[] HitTest(IntPtr hwnd, List<Item> items) {
        int ok = 0, checkedN = 0;
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        List<Item> named = items.FindAll(i => i.Name.Length > 0 && i.Runtime != null && i.Role != "Document");
        int step = Math.Max(1,named.Count/12);
        for (int n = 0; n < named.Count && checkedN < 12; n += step) {
            Item it = named[n];
            P c = new P { X = (int)(it.Box.Left+it.Box.Width/2), Y = (int)(it.Box.Top+it.Box.Height/2) };
            if (GetAncestor(WindowFromPoint(c),2) != hwnd) continue; // covered by another window
            checkedN++;
            try {
                AutomationElement e = AutomationElement.FromPoint(new System.Windows.Point(c.X,c.Y));
                for (int up = 0; e != null && up < 8; up++) {
                    if (Automation.Compare(e.GetRuntimeId(),it.Runtime)) { ok++; break; }
                    e = TreeWalker.ControlViewWalker.GetParent(e);
                }
            } catch (Exception) { }
        }
        return new[] { ok, checkedN };
    }

    static long Ping(IntPtr hwnd) {
        IntPtr result; Stopwatch sw = Stopwatch.StartNew();
        IntPtr ok = SendMessageTimeout(hwnd,0,IntPtr.Zero,IntPtr.Zero,0x2,2000,out result); // WM_NULL, SMTO_ABORTIFHUNG
        return ok == IntPtr.Zero ? 9999 : sw.ElapsedMilliseconds;
    }

    // Runs work on a background thread with a hard timeout; pings the window meanwhile.
    static bool Timed(IntPtr hwnd, int timeoutMs, ThreadStart work, ref long maxPing) {
        Thread t = new Thread(work); t.IsBackground = true; t.SetApartmentState(ApartmentState.MTA); t.Start();
        Stopwatch sw = Stopwatch.StartNew();
        while (!t.Join(50)) {
            maxPing = Math.Max(maxPing,Ping(hwnd));
            if (sw.ElapsedMilliseconds > timeoutMs) return false;
        }
        return true;
    }

    static long Median(List<long> v) {
        if (v.Count == 0) return -1;
        List<long> s = new List<long>(v); s.Sort();
        return s.Count % 2 == 1 ? s[s.Count/2] : (s[s.Count/2-1]+s[s.Count/2])/2;
    }

    static int Main(string[] args) {
        int runs = args.Length > 0 ? Int32.Parse(args[0],CultureInfo.InvariantCulture) : 5;
        string product = args.Length > 1 ? args[1] : "hybridv";
        string annotate = args.Length > 2 ? args[2] : null;
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        Target[] targets = {
            new Target { Label = "Chrome", Process = "chrome", Class = "Chrome_WidgetWin_1" },
            new Target { Label = "Edge", Process = "msedge", Class = "Chrome_WidgetWin_1" },
            new Target { Label = "VS Code", Process = "Code", Class = "Chrome_WidgetWin_1" },
            new Target { Label = "Word", Process = "WINWORD", Class = "OpusApp" },
            new Target { Label = "Outlook", Process = "OUTLOOK", Class = "rctrl_renwnd32" },
            new Target { Label = "Explorer", Process = "explorer", Class = "CabinetWClass" },
            new Target { Label = "Settings", Process = "ApplicationFrameHost", Class = "ApplicationFrameWindow", Title = "Settings" },
            new Target { Label = "Paint (extra)", Process = "mspaint", Extra = true }
        };
        string[] modes = product == "all" ? new[] { "children", "subtree", "walker", "hybrid" } : new[] { product };
        if (product == "all") product = "hybridv";
        int usefulReal = 0, testedReal = 0, passwordsSeen = 0;
        bool hang = false;
        List<long> cappedMedians = new List<long>(), allCapped = new List<long>();
        IntPtr fgBefore = GetForegroundWindow();
        foreach (Target t in targets) {
            Find(t);
            if (t.Hwnd == IntPtr.Zero && t.Label == "Explorer") {
                t.Class = "Shell_TrayWnd"; Find(t); if (t.Hwnd != IntPtr.Zero) t.Note = "no folder window; taskbar (Shell_TrayWnd)";
            }
            if (t.Hwnd == IntPtr.Zero) { Console.WriteLine("{0}: not tested (no visible window)", t.Label); continue; }
            Console.WriteLine("{0}: hwnd 0x{1:X} class {2} rect {3},{4},{5},{6} dpi {7} {8}", t.Label, t.Hwnd.ToInt64(), ClassOf(t.Hwnd),
                t.Rect.Left, t.Rect.Top, t.Rect.Right-t.Rect.Left, t.Rect.Bottom-t.Rect.Top, GetDpiForWindow(t.Hwnd), t.Note ?? "");
            long pingBefore = Ping(t.Hwnd);
            bool useful = false;
            foreach (string mode in modes) {
                List<long> ms = new List<long>();
                long maxPing = 0, bg = -1; int timeouts = 0;
                Read last = null;
                for (int i = 0; i < runs; i++) {
                    Read r = null;
                    IntPtr h = t.Hwnd; R rect = t.Rect;
                    string m = mode;
                    bool done = true;
                    if (m.StartsWith("hybrid")) r = Hybrid(m,h,rect,350,3000,ref done,ref maxPing);
                    else done = Timed(h,3000,delegate { r = Walk(m,h,rect,600,25,350); },ref maxPing);
                    if (!done || r == null) { timeouts++; Console.WriteLine("  {0} run {1}: HARD TIMEOUT (3 s)", mode, i); break; }
                    if (r.Error != null) Console.WriteLine("  {0} run {1}: error {2}", mode, i, r.Error);
                    ms.Add(r.Ms); last = r;
                    if (r.BackgroundMs >= 0) bg = Math.Max(bg,r.BackgroundMs);
                    if (mode == product && !t.Extra) allCapped.Add(r.Ms);
                    Thread.Sleep(150);
                }
                if (timeouts > 0) hang = true;
                if (last == null) continue;
                int named = last.Items.FindAll(i => i.Name.Length > 0).Count;
                int inside = last.Items.FindAll(i => i.Box.Left >= t.Rect.Left-2 && i.Box.Top >= t.Rect.Top-2 &&
                    i.Box.Right <= t.Rect.Right+2 && i.Box.Bottom <= t.Rect.Bottom+2).Count;
                int[] hit = { 0, 0 };
                List<Item> items = last.Items;
                IntPtr hw = t.Hwnd;
                if (!Timed(hw,3000,delegate { hit = HitTest(hw,items); },ref maxPing)) { Console.WriteLine("  hit test HARD TIMEOUT"); hang = true; }
                passwordsSeen += last.Passwords;
                Console.WriteLine("  {0}: listed {1} (named {2}, inside {3}, risk {4}, password {5}) visited {6} depth {7} capped {8} rootRect {9} | ms first {10} median {11} max {12} | hit {13}/{14} | ping before {15} max {16} | calls {17} slowest {18} ms fromHandle {19} ms | walk ended by {20} ms",
                    mode, last.Items.Count, named, inside, last.Items.FindAll(i => i.Risk).Count, last.Passwords, last.Visited, last.Depth,
                    last.Capped, last.RootMatch ? "match" : "DIFF", ms[0], Median(ms), MaxOf(ms),
                    hit[0], hit[1], pingBefore, maxPing, last.Calls, last.Slowest, last.FromHandleMs, bg);
                if (mode == product) {
                    if (!t.Extra) cappedMedians.Add(Median(ms));
                    if (annotate != null) try { Annotate(t.Hwnd,t.Rect,last.Items,System.IO.Path.Combine(annotate,"elements-" + t.Label.Split(' ')[0] + ".png")); } catch (Exception e) { Console.WriteLine("  annotate failed: " + e.Message); }
                    // Automatic usefulness: >= 5 named controls, rects inside the window, and >= 70% of center hit tests land on the element.
                    useful = named >= 5 && inside >= last.Items.Count*9/10 && (hit[1] < 3 || hit[0]*10 >= hit[1]*7);
                    int shown = 0;
                    foreach (Item it in last.Items) {
                        if (it.Name.Length == 0 && !it.Password) continue;
                        if (++shown > 14) break;
                        Console.WriteLine("    {0}{1}{2} '{3}' @{4},{5} {6}x{7}", it.Role, it.Enabled ? "" : " (disabled)", it.Risk ? " RISK" : "",
                            it.Password ? "<password, name dropped>" : it.Name.Replace("\n"," "), (int)it.Box.Left, (int)it.Box.Top, (int)it.Box.Width, (int)it.Box.Height);
                    }
                }
            }
            Console.WriteLine("  => useful(auto) {0}{1}", useful ? "yes" : "no", t.Extra ? " [extra, not counted]" : "");
            if (!t.Extra) { testedReal++; if (useful) usefulReal++; }
        }
        bool passwordOk = PasswordCheck();
        bool foreground = GetForegroundWindow() == fgBefore;
        long median = Median(allCapped), medianOfApps = Median(cappedMedians);
        bool pass = usefulReal >= 4 && median >= 0 && median < 400 && !hang && passwordOk && foreground;
        Console.WriteLine("SUMMARY useful {0}/{1} real targets | median {2} ms (of app medians {3} ms) | hard timeouts {4} | password fields in apps {5}, password self-check {6} | foreground unchanged {7} | {8}",
            usefulReal, testedReal, median, medianOfApps, hang ? "yes" : "no", passwordsSeen, passwordOk ? "ok" : "FAILED", foreground, pass ? "PASS" : "FAIL");
        return pass ? 0 : 1;
    }

    // The test's own window (never activated): a password box and a normal box. The secret must
    // never appear in the list, and the password box must be flagged.
    sealed class QuietForm : System.Windows.Forms.Form {
        protected override bool ShowWithoutActivation { get { return true; } }
    }
    static bool PasswordCheck() {
        const string secret = "Gb-Secret-Pa55";
        QuietForm f = null;
        ManualResetEvent ready = new ManualResetEvent(false);
        Thread ui = new Thread(() => {
            f = new QuietForm();
            f.Text = "Glidebridge elements check"; f.ShowInTaskbar = false; f.FormBorderStyle = System.Windows.Forms.FormBorderStyle.FixedToolWindow;
            f.StartPosition = System.Windows.Forms.FormStartPosition.Manual; f.Bounds = new Rectangle(40,40,320,160);
            System.Windows.Forms.TextBox pw = new System.Windows.Forms.TextBox();
            pw.UseSystemPasswordChar = true; pw.Text = secret; pw.Bounds = new Rectangle(10,10,280,24); pw.AccessibleName = "Password";
            System.Windows.Forms.TextBox plain = new System.Windows.Forms.TextBox();
            plain.Text = "plain-visible-text"; plain.Bounds = new Rectangle(10,44,280,24);
            System.Windows.Forms.Button ok = new System.Windows.Forms.Button();
            ok.Text = "Delete account"; ok.Bounds = new Rectangle(10,78,140,28);
            f.Controls.Add(pw); f.Controls.Add(plain); f.Controls.Add(ok);
            f.Shown += delegate { ready.Set(); };
            System.Windows.Forms.Application.Run(f);
        });
        ui.SetApartmentState(ApartmentState.STA); ui.IsBackground = true; ui.Start();
        if (!ready.WaitOne(5000)) { Console.WriteLine("PASSWORD CHECK: form did not start"); return false; }
        IntPtr h = (IntPtr)f.Invoke(new Func<IntPtr>(() => f.Handle));
        R rect; GetWindowRect(h,out rect);
        Read r = null; long ping = 0;
        bool done = Timed(h,3000,delegate { r = Walk("hybridv",h,rect,600,25,2000); },ref ping);
        f.BeginInvoke(new Action(f.Close));
        if (!done || r == null) { Console.WriteLine("PASSWORD CHECK: timeout"); return false; }
        bool leaked = r.Items.Exists(i => i.Name.IndexOf(secret,StringComparison.Ordinal) >= 0);
        bool plainAsName = r.Items.Exists(i => i.Name.IndexOf("plain-visible-text",StringComparison.Ordinal) >= 0);
        bool risk = r.Items.Exists(i => i.Risk && i.Name == "Delete account");
        Console.WriteLine("PASSWORD CHECK: listed {0}, password fields {1}, secret in output {2}, plain edit text exposed as name {3}, 'Delete account' risk {4}, {5} ms",
            r.Items.Count, r.Passwords, leaked, plainAsName, risk, r.Ms);
        foreach (Item it in r.Items) Console.WriteLine("    {0}{1} '{2}'", it.Role, it.Risk ? " RISK" : "", it.Password ? "<password, name dropped>" : it.Name);
        return r.Passwords >= 1 && !leaked && risk;
    }

    static long MaxOf(List<long> v) { long m = -1; foreach (long x in v) m = Math.Max(m,x); return m; }
}
