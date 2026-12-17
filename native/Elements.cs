// UI element list (#10). Loaded only for a capture with elements:true; never part of input.
// Reads the front window by handle with UI Automation: control view, visible children only
// (one FindAll per parent), leaves are not expanded, at most MaxNodes nodes and MaxDepth levels.
// The walk runs on its own thread; at the time budget the caller takes what is there and tells
// the walk to stop at its next call. One walk at a time per process (the resident helper).
// Never requests a value or text pattern; the name of an edit field that is, or may be, a
// password field is dropped (unknown counts as password). Bounds are physical screen pixels
// (per-monitor DPI aware thread), like GlideDesktop. Step 0: tests/windows-elements.cs.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Automation;

public static class GlideElements
{
    const int MaxNodes = 600, MaxDepth = 25, MaxItems = 200, MaxName = 80;
    [StructLayout(LayoutKind.Sequential)] struct R { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpi);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out R rect);

    static readonly ControlType[] Listed = { ControlType.Button, ControlType.SplitButton, ControlType.MenuItem, ControlType.TabItem,
        ControlType.Hyperlink, ControlType.Edit, ControlType.ComboBox, ControlType.CheckBox, ControlType.RadioButton,
        ControlType.ListItem, ControlType.TreeItem, ControlType.Slider, ControlType.Spinner, ControlType.DataItem, ControlType.Document };
    // Never asked for children: saves one cross-process call per leaf.
    static readonly ControlType[] Leaves = { ControlType.Button, ControlType.Hyperlink, ControlType.Text, ControlType.Image,
        ControlType.Edit, ControlType.CheckBox, ControlType.RadioButton, ControlType.MenuItem, ControlType.Slider,
        ControlType.ScrollBar, ControlType.Thumb, ControlType.Separator, ControlType.ProgressBar, ControlType.Spinner };
    static readonly AutomationProperty[] Props = { AutomationElement.NameProperty, AutomationElement.ControlTypeProperty,
        AutomationElement.BoundingRectangleProperty, AutomationElement.IsEnabledProperty, AutomationElement.IsOffscreenProperty,
        AutomationElement.IsPasswordProperty };
    static readonly Condition Visible = new AndCondition(Automation.ControlViewCondition,
        new PropertyCondition(AutomationElement.IsOffscreenProperty,false));
    static int running;

    sealed class Walk {
        public readonly List<object[]> Items = new List<object[]>();
        public volatile bool Stop;
        public bool Capped;
        public string Error;
    }

    public static Func<IntPtr,int,Dictionary<string,object>> Open() { return Read; }

    // Returns {items: [[role, name, left, top, right, bottom, enabled, password], ...], capped}.
    static Dictionary<string,object> Read(IntPtr hwnd, int budgetMs) {
        if (hwnd == IntPtr.Zero) throw new InvalidOperationException("No front window to read.");
        if (budgetMs < 50 || budgetMs > 2000) budgetMs = 350;
        if (Interlocked.CompareExchange(ref running,1,0) != 0)
            throw new InvalidOperationException("The previous control list is still being read. Capture again in a moment.");
        Walk w = new Walk();
        Thread t;
        try {
            t = new Thread(() => { try { Run(w,hwnd); } finally { Interlocked.Exchange(ref running,0); } });
            t.IsBackground = true;
            t.SetApartmentState(ApartmentState.MTA);
            t.Start();
        } catch (Exception) { Interlocked.Exchange(ref running,0); throw; }
        bool finished = t.Join(budgetMs);
        w.Stop = true;
        Dictionary<string,object> result = new Dictionary<string,object>();
        lock (w.Items) {
            if (finished && w.Error != null && w.Items.Count == 0) throw new InvalidOperationException(w.Error);
            result["items"] = w.Items.ToArray();
            result["capped"] = !finished || w.Capped;
        }
        return result;
    }

    static object Cached(AutomationElement e, AutomationProperty p) {
        try { return e.GetCachedPropertyValue(p,true); } catch (Exception) { return null; }
    }

    static void Run(Walk w, IntPtr hwnd) {
        try {
            SetThreadDpiAwarenessContext(new IntPtr(-4)); // physical pixels, as in GlideDesktop.InitDpi
            R r;
            if (!GetWindowRect(hwnd,out r)) throw new InvalidOperationException();
            Rect window = new Rect(r.Left,r.Top,Math.Max(0,r.Right-r.Left),Math.Max(0,r.Bottom-r.Top));
            CacheRequest cache = new CacheRequest();
            cache.TreeFilter = Automation.ControlViewCondition;
            foreach (AutomationProperty p in Props) cache.Add(p);
            using (cache.Activate()) {
                Queue<KeyValuePair<AutomationElement,int>> queue = new Queue<KeyValuePair<AutomationElement,int>>();
                queue.Enqueue(new KeyValuePair<AutomationElement,int>(AutomationElement.FromHandle(hwnd),0));
                int visited = 0;
                while (queue.Count > 0) {
                    if (w.Stop || visited >= MaxNodes) { w.Capped = true; return; }
                    KeyValuePair<AutomationElement,int> next = queue.Dequeue();
                    AutomationElementCollection children;
                    try { children = next.Key.FindAll(TreeScope.Children,Visible); } catch (Exception) { continue; }
                    foreach (AutomationElement child in children) {
                        visited++;
                        if (Take(w,child,window) && next.Value+1 < MaxDepth)
                            queue.Enqueue(new KeyValuePair<AutomationElement,int>(child,next.Value+1));
                    }
                }
            }
        } catch (Exception) {
            // A closed window or a blocked provider gives no list; the screenshot still works.
            w.Error = "Could not read the controls of the front window.";
        }
    }

    // Adds a listed control; returns false when its children are not worth a call.
    static bool Take(Walk w, AutomationElement e, Rect window) {
        if (Object.Equals(Cached(e,AutomationElement.IsOffscreenProperty),true)) return false;
        ControlType role = Cached(e,AutomationElement.ControlTypeProperty) as ControlType;
        object box = Cached(e,AutomationElement.BoundingRectangleProperty);
        if (role != null && Array.IndexOf(Listed,role) >= 0 && box is Rect) {
            Rect b = (Rect)box;
            if (!b.IsEmpty && b.Width >= 1 && b.Height >= 1 && b.IntersectsWith(window)) {
                bool password = role == ControlType.Edit && !Object.Equals(Cached(e,AutomationElement.IsPasswordProperty),false);
                string name = password ? "" : Clean(Cached(e,AutomationElement.NameProperty) as string);
                object[] item = { role.ProgrammaticName.Replace("ControlType.",""), name,
                    (int)Math.Floor(b.Left), (int)Math.Floor(b.Top), (int)Math.Ceiling(b.Right), (int)Math.Ceiling(b.Bottom),
                    !Object.Equals(Cached(e,AutomationElement.IsEnabledProperty),false), password };
                lock (w.Items) if (w.Items.Count < MaxItems) w.Items.Add(item);
            }
        }
        return role == null || Array.IndexOf(Leaves,role) < 0;
    }

    static string Clean(string name) {
        if (String.IsNullOrEmpty(name)) return "";
        StringBuilder s = new StringBuilder(MaxName);
        bool space = false;
        foreach (char ch in name) {
            if (s.Length >= MaxName) break;
            if (Char.IsWhiteSpace(ch) || Char.IsControl(ch)) { space = s.Length > 0; continue; }
            if (space) { s.Append(' '); space = false; if (s.Length >= MaxName) break; }
            s.Append(ch);
        }
        // Do not end on half of a surrogate pair.
        if (s.Length > 0 && Char.IsHighSurrogate(s[s.Length-1])) s.Length--;
        return s.ToString();
    }
}
