// Resident desktop helper (#9): one Windows PowerShell process for all chats, started and
// owned by app/desktop-host.mjs. Desktop.cs, Editable.cs and Elements.cs (#10) are compiled once per process.
// Protocol: ASCII hello GBDESK01, then frames of a 4-byte little-endian length + UTF-8 JSON,
// both ways. Request {id, op, ...same fields as the one-shot script in app/windows.mjs};
// reply {id, ok:true, value} or {id, ok:false, error, code?, effect?}. A frame without id is
// an unsolicited event, today only {event:'user-input', count, device, token} from
// native/Hooks.cs (#11), written by the hook event thread through Write.
// One request at a time. The only state kept between requests is the takeover watch
// (op hooks). The process exits when stdin closes (the parent ended) or after the idle limit.
using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

public static class GlideHost
{
    public const int ProbeEdge = 32; // Same as DESKTOP_PROBE_EDGE in app/windows.mjs.
    const int MaxRequest = 1 << 20, MaxReply = 12000000;
    static readonly byte[] Hello = Encoding.ASCII.GetBytes("GBDESK01");
    static readonly object WriteLock = new object();
    static Stream output;
    static Func<IntPtr,int,Dictionary<string,object>> elementsReader; // #10, null without UI Automation.

    // editable is null when Windows UI Automation could not be loaded. Returns the exit code.
    public static int Run(Func<int,int,uint,string> editable, int idleMs) { return Run(editable,null,idleMs); }

    // elements (native/Elements.cs) is null when it could not be compiled; capture then
    // returns elementsError with the image.
    public static int Run(Func<int,int,uint,string> editable, Func<IntPtr,int,Dictionary<string,object>> elements, int idleMs) {
        elementsReader = elements;
        if (idleMs < 1000) idleMs = 600000;
        Stream input = Console.OpenStandardInput();
        output = Console.OpenStandardOutput();
        BlockingCollection<byte[]> requests = new BlockingCollection<byte[]>();
        Thread reader = new Thread(() => Read(input,requests));
        reader.IsBackground = true;
        reader.Start();
        if (!Write(Hello,false)) return 3;
        GlideHooks.Notify = e => {
            byte[] frame = Encoding.UTF8.GetBytes(Serializer().Serialize(e));
            Write(frame,true);
        };
        for (;;) {
            byte[] body;
            if (!requests.TryTake(out body,idleMs)) return 0; // Idle limit.
            if (body == null) return 0; // stdin closed, or an invalid frame length.
            Dictionary<string,object> q;
            try { q = Serializer().DeserializeObject(Encoding.UTF8.GetString(body)) as Dictionary<string,object>; }
            catch (Exception) { return 2; }
            if (q == null || !q.ContainsKey("id")) return 2;
            Dictionary<string,object> reply = Handle(q,editable);
            byte[] frame = null;
            try { frame = Encoding.UTF8.GetBytes(Serializer().Serialize(reply)); } catch (Exception) { }
            if (frame == null || frame.Length > MaxReply) {
                reply = new Dictionary<string,object>();
                reply["id"] = q["id"]; reply["ok"] = false; reply["error"] = "Desktop response too large.";
                frame = Encoding.UTF8.GetBytes(Serializer().Serialize(reply));
            }
            if (!Write(frame,true)) return 3;
        }
    }

    static JavaScriptSerializer Serializer() {
        JavaScriptSerializer json = new JavaScriptSerializer();
        json.MaxJsonLength = Int32.MaxValue;
        return json;
    }

    static void Read(Stream input, BlockingCollection<byte[]> requests) {
        try {
            byte[] size = new byte[4];
            while (Fill(input,size)) {
                int n = size[0] | size[1] << 8 | size[2] << 16 | size[3] << 24;
                if (n < 2 || n > MaxRequest) break;
                byte[] body = new byte[n];
                if (!Fill(input,body)) break;
                requests.Add(body);
            }
        } catch (Exception) { /* A broken pipe is the same as a closed one. */ }
        requests.Add(null);
    }

    static bool Fill(Stream input, byte[] buffer) {
        int at = 0;
        while (at < buffer.Length) {
            int n = input.Read(buffer,at,buffer.Length-at);
            if (n <= 0) return false;
            at += n;
        }
        return true;
    }

    // One locked writer, so a later event thread cannot interleave with a reply.
    internal static bool Write(byte[] body, bool framed) {
        lock (WriteLock) {
            try {
                if (framed) {
                    byte[] size = { (byte)body.Length, (byte)(body.Length >> 8), (byte)(body.Length >> 16), (byte)(body.Length >> 24) };
                    output.Write(size,0,4);
                }
                output.Write(body,0,body.Length);
                output.Flush();
                return true;
            } catch (Exception) { return false; }
        }
    }

    static Dictionary<string,object> Handle(Dictionary<string,object> q, Func<int,int,uint,string> editable) {
        Dictionary<string,object> reply = new Dictionary<string,object>();
        reply["id"] = q["id"];
        string op = Str(q,"op");
        try {
            reply["value"] = Dispatch(op,q,editable);
            reply["ok"] = true;
        } catch (Exception error) {
            Exception e = error.GetBaseException();
            reply.Remove("value");
            reply["ok"] = false;
            reply["error"] = String.IsNullOrEmpty(e.Message) ? "Desktop operation failed." : e.Message;
            // Same rule as the one-shot script: only Act certifies a code and an effect.
            GlideDesktop.DesktopInputException input = e as GlideDesktop.DesktopInputException;
            if (op == "act" && input != null) { reply["code"] = input.Code; reply["effect"] = input.Effect; }
        }
        return reply;
    }

    static object Dispatch(string op, Dictionary<string,object> q, Func<int,int,uint,string> editable) {
        uint ownPid = UInt(q,"ownPid");
        long[] overlays = Longs(q,"overlays"); // Screen-glow overlay handles; GlideDesktop.IsOverlay checks each one.
        string format = Str(q,"format");
        Dictionary<string,object> r = Obj(q,"region");
        if (op == "list") return new { displays = GlideDesktop.Displays() };
        if (op == "hooks") {
            // on:true/false arms or disarms the takeover watch; without on, only reads its state.
            object on = Get(q,"on");
            return on is bool ? GlideHooks.Arm((bool)on) : GlideHooks.State();
        }
        if (op == "capture") {
            bool probe = Bool(q,"probe"), elements = Bool(q,"elements");
            string id = Str(q,"displayId");
            if (probe && elements) throw new InvalidOperationException("Desktop check must use the small display test area.");
            if (probe && (r == null || !DisplayId(id) || !IntIs(r,"x",0,0) || !IntIs(r,"y",0,0) ||
                !IntIs(r,"width",1,ProbeEdge) || !IntIs(r,"height",1,ProbeEdge)))
                throw new InvalidOperationException("Desktop check must use the small display test area.");
            // Probe the current primary, not a display that recently lost that role.
            object v = elements ?
                GlideDesktop.Capture(id, r != null, Int(r,"x"), Int(r,"y"), Int(r,"width"), Int(r,"height"), ownPid, overlays, format, true, elementsReader) :
                GlideDesktop.Capture(probe ? null : id, r != null, Int(r,"x"), Int(r,"y"), Int(r,"width"), Int(r,"height"), ownPid, overlays, format);
            if (!probe) return v;
            object d = Prop(v,"display");
            if (!(bool)Prop(d,"primary") || (string)Prop(d,"id") != id)
                throw new InvalidOperationException("The primary display changed; try again.");
            if (((Array)Prop(v,"excludedRegions")).Length != 0)
                throw new InvalidOperationException("The desktop test area is covered by Glidebridge.");
            // The image never leaves this process.
            return new { width = Prop(v,"width"), height = Prop(v,"height") };
        }
        if (op == "series")
            return GlideDesktop.CaptureSeries(Str(q,"displayId"), r != null, Int(r,"x"), Int(r,"y"), Int(r,"width"), Int(r,"height"),
                ownPid, overlays, format, Int(q,"frames"), Int(q,"intervalMs"));
        if (op != "inspect" && op != "act" && op != "observe") throw new InvalidOperationException("Unknown desktop request.");
        Dictionary<string,object> f = Obj(q,"frame"), fr = Obj(f,"region"), fd = Obj(f,"display"), fc = Obj(f,"cursor");
        GlideDesktop.Context context = new GlideDesktop.Context();
        context.DisplayId = Str(fd,"id");
        context.DisplayState = Str(f,"displayState");
        context.DesktopState = Str(f,"desktopState");
        context.WindowState = Str(f,"foreground");
        context.PointedTarget = Str(f,"pointedTarget");
        context.At = Long(f,"at");
        context.MaxAge = Int(q,"maxAge");
        context.OwnPid = ownPid;
        context.Overlays = overlays;
        context.RegionX = Int(fr,"x"); context.RegionY = Int(fr,"y");
        context.RegionW = Int(fr,"width"); context.RegionH = Int(fr,"height");
        context.CursorX = Int(fc,"x"); context.CursorY = Int(fc,"y");
        if (Bool(q,"editable")) {
            if (editable == null) throw new InvalidOperationException("Windows accessibility checks are unavailable. No guarded text was entered.");
            context.EditableReader = editable;
            context.EditableStamp = Str(q,"expectedEdit");
        }
        if (op == "observe")
            return GlideDesktop.CaptureObserved(context, r != null, Int(r,"x"), Int(r,"y"), Int(r,"width"), Int(r,"height"),
                Str(f,"hash"), Int(q,"waitMs"), Int(q,"intervalMs"), format);
        if (op == "inspect") return GlideDesktop.Inspect(context);
        Dictionary<string,object> a = Obj(q,"action");
        string watch = Str(q,"watchToken");
        if (watch != null) {
            // Any user event since the batch armed the watch stops this act before input.
            int epoch = Int(q,"userEpoch");
            GlideHooks.Keep();
            context.UserActive = () => GlideHooks.Changed(watch,epoch);
        }
        if (Bool(q,"agentCursor")) GlideDesktop.AgentCursor();
        return GlideDesktop.Act(context, Bool(q,"batch"), Str(a,"kind"), Int(a,"x"), Int(a,"y"), Int(a,"toX"), Int(a,"toY"),
            Int(a,"delta"), Str(a,"text"), Ints(a,"keys"));
    }

    static bool DisplayId(string id) {
        if (id == null || !id.StartsWith("display-",StringComparison.Ordinal) || id.Length < 9 || id.Length > 14) return false;
        for (int i = 8; i < id.Length; i++) if (id[i] < '0' || id[i] > '9') return false;
        return true;
    }

    // Missing values read as null/0/false, like the PowerShell one-shot script.
    static object Get(Dictionary<string,object> d, string key) {
        object v;
        return d != null && d.TryGetValue(key,out v) ? v : null;
    }
    static Dictionary<string,object> Obj(Dictionary<string,object> d, string key) { return Get(d,key) as Dictionary<string,object>; }
    static string Str(Dictionary<string,object> d, string key) {
        object v = Get(d,key);
        return v == null ? null : Convert.ToString(v,CultureInfo.InvariantCulture);
    }
    static bool Bool(Dictionary<string,object> d, string key) { return Get(d,key) is bool && (bool)Get(d,key); }
    static int Int(Dictionary<string,object> d, string key) {
        object v = Get(d,key);
        return v == null ? 0 : Convert.ToInt32(v,CultureInfo.InvariantCulture);
    }
    static long Long(Dictionary<string,object> d, string key) {
        object v = Get(d,key);
        return v == null ? 0 : Convert.ToInt64(v,CultureInfo.InvariantCulture);
    }
    static uint UInt(Dictionary<string,object> d, string key) {
        object v = Get(d,key);
        return v == null ? 0 : Convert.ToUInt32(v,CultureInfo.InvariantCulture);
    }
    static bool IntIs(Dictionary<string,object> d, string key, int low, int high) {
        object v = Get(d,key);
        if (!(v is int)) return false;
        int n = (int)v;
        return n >= low && n <= high;
    }
    static int[] Ints(Dictionary<string,object> d, string key) {
        IList list = Get(d,key) as IList;
        if (list == null) return null;
        int[] values = new int[list.Count];
        for (int i = 0; i < values.Length; i++) values[i] = Convert.ToInt32(list[i],CultureInfo.InvariantCulture);
        return values;
    }
    static long[] Longs(Dictionary<string,object> d, string key) {
        IList list = Get(d,key) as IList;
        if (list == null) return null;
        long[] values = new long[list.Count];
        for (int i = 0; i < values.Length; i++) values[i] = Convert.ToInt64(list[i],CultureInfo.InvariantCulture);
        return values;
    }
    static object Prop(object o, string name) { return o.GetType().GetProperty(name).GetValue(o,null); }
}
