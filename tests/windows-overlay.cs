// Real Windows check of the screen-glow overlay exclusion (app/overlay.mjs). Opens two small windows of its
// own for about a second: a normal one, and a layered, mouse-transparent, topmost one over it (like the overlay).
// It never sends input and never captures the screen. Run on an unlocked desktop:
// & 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe' /nologo /langversion:5 /r:System.Drawing.dll /r:System.Windows.Forms.dll /out:$env:TEMP\gb-overlay.exe native\Desktop.cs tests\windows-overlay.cs
// & $env:TEMP\gb-overlay.exe   (exit 0, prints PASS)
using System;
using System.Diagnostics;
using System.Drawing;
using System.Reflection;
using System.Windows.Forms;

static class WindowsOverlayCheck
{
    const BindingFlags StaticPrivate = BindingFlags.Static | BindingFlags.NonPublic;

    sealed class Glass : Form {
        // Like Electron's focusable:false + setIgnoreMouseEvents(true): layered, transparent to the mouse, no activation, topmost.
        protected override CreateParams CreateParams {
            get { CreateParams p = base.CreateParams; p.ExStyle |= 0x80000 | 0x20 | 0x08000000 | 0x8; return p; }
        }
        protected override bool ShowWithoutActivation { get { return true; } }
    }

    static void Equal(object actual, object expected, string what) {
        if (!Equals(actual,expected)) throw new Exception(what + ": expected " + expected + "; got " + actual);
    }

    [STAThread]
    public static int Main() {
        Type cls = typeof(GlideDesktop), rectType = cls.GetNestedType("Rect",BindingFlags.NonPublic);
        MethodInfo ownClips = cls.GetMethod("OwnClips",StaticPrivate), isOverlay = cls.GetMethod("IsOverlay",StaticPrivate);
        MethodInfo pointWindow = cls.GetMethod("PointWindow",StaticPrivate), below = cls.GetMethod("WindowBelow",StaticPrivate);
        uint pid = (uint)Process.GetCurrentProcess().Id;
        Form under = new Form { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual,
            Bounds = new Rectangle(140,140,320,240), TopMost = true, ShowInTaskbar = false, BackColor = Color.White };
        Glass glass = new Glass { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual,
            Bounds = new Rectangle(100,100,420,320), TopMost = true, ShowInTaskbar = false, BackColor = Color.RoyalBlue, Opacity = 0.4 };
        try {
            under.Show(); glass.Show();
            for (int i = 0; i < 20; i++) { Application.DoEvents(); System.Threading.Thread.Sleep(25); }
            long[] named = { glass.Handle.ToInt64() };
            object area = Activator.CreateInstance(rectType);
            rectType.GetField("Left").SetValue(area,-30000); rectType.GetField("Top").SetValue(area,-30000);
            rectType.GetField("Right").SetValue(area,30000); rectType.GetField("Bottom").SetValue(area,30000);
            // Without the list the glass window is Glidebridge's (fail closed); with it, only the normal window is clipped.
            int all = ((System.Collections.IList)ownClips.Invoke(null,new object[] { pid,null,area })).Count;
            int named1 = ((System.Collections.IList)ownClips.Invoke(null,new object[] { pid,named,area })).Count;
            Equal(all,2,"clips without overlays");
            Equal(named1,1,"clips with the overlay named");
            // A named window that is not mouse-transparent is never skipped; nor one of another process, nor a list over 16.
            Equal(isOverlay.Invoke(null,new object[] { glass.Handle,pid,named }),true,"glass is an overlay");
            Equal(isOverlay.Invoke(null,new object[] { under.Handle,pid,new long[] { under.Handle.ToInt64() } }),false,"a normal window is not");
            Equal(isOverlay.Invoke(null,new object[] { glass.Handle,pid+1,named }),false,"another process");
            Equal(isOverlay.Invoke(null,new object[] { glass.Handle,pid,null }),false,"no list");
            long[] many = new long[17]; many[0] = named[0];
            Equal(isOverlay.Invoke(null,new object[] { glass.Handle,pid,many }),false,"too many handles");
            Equal(((System.Collections.IList)ownClips.Invoke(null,new object[] { pid,new long[] { under.Handle.ToInt64() },area })).Count,2,"naming a normal window changes nothing");
            // The hit test sees the window under the glass, both through WindowFromPoint and the z-order fallback.
            GlideDesktop.Context c = new GlideDesktop.Context();
            c.OwnPid = pid; c.Overlays = named;
            IntPtr hit = (IntPtr)pointWindow.Invoke(null,new object[] { c,300,260 });
            Equal(hit,under.Handle,"point window under the glass");
            Equal((IntPtr)below.Invoke(null,new object[] { 300,260 }),under.Handle,"z-order fallback skips the glass");
            Console.WriteLine("PASS: overlay windows are skipped by OwnClips and the hit test only when named and mouse-transparent");
            return 0;
        } catch (Exception e) {
            Exception inner = e is TargetInvocationException && e.InnerException != null ? e.InnerException : e;
            Console.WriteLine("FAIL: " + inner.Message);
            return 1;
        } finally { glass.Close(); under.Close(); }
    }
}
