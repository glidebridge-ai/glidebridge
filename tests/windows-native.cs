// Hardware-free native checks. Unlike a Windows smoke test, this never calls Win32.
// mcs -langversion:5 -r:System.Drawing.dll -out:windows-native-check.exe native/Desktop.cs tests/windows-native.cs
// mono windows-native-check.exe
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;

static class WindowsNativeCheck
{
    const BindingFlags Nested = BindingFlags.NonPublic;
    const BindingFlags StaticPrivate = BindingFlags.Static | BindingFlags.NonPublic;

    static void Equal(object actual, object expected) {
        if (!actual.Equals(expected)) throw new Exception("Expected " + expected + "; got " + actual);
    }

    static void Field(Type t, object o, string name, object v) { t.GetField(name).SetValue(o,v); }

    static object Rect(Type t,int left,int top,int right,int bottom) {
        object rect = Activator.CreateInstance(t);
        Field(t,rect,"Left",left); Field(t,rect,"Top",top);
        Field(t,rect,"Right",right); Field(t,rect,"Bottom",bottom);
        return rect;
    }

    static void AssertRect(Type t,object r,int left,int top,int right,int bottom) {
        Equal(t.GetField("Left").GetValue(r),left); Equal(t.GetField("Top").GetValue(r),top);
        Equal(t.GetField("Right").GetValue(r),right); Equal(t.GetField("Bottom").GetValue(r),bottom);
    }

    public static void Main() {
        Type cls = typeof(GlideDesktop), rectType = cls.GetNestedType("Rect",Nested);
        Type inputType = cls.GetNestedType("Input",Nested), unionType = cls.GetNestedType("Union",Nested);
        Type mouseType = cls.GetNestedType("Mouse",Nested), displayType = cls.GetNestedType("Display",Nested);
        // Win32 INPUT is 40 bytes on x64, 28 on x86.
        Equal(Marshal.SizeOf(inputType),IntPtr.Size == 8 ? 40 : 28);
        Equal(Marshal.OffsetOf(inputType,"Value").ToInt32(),IntPtr.Size == 8 ? 8 : 4);

        object rect = Activator.CreateInstance(rectType);
        Field(rectType,rect,"Left",-1920); Field(rectType,rect,"Top",-1080);
        Field(rectType,rect,"Right",2880); Field(rectType,rect,"Bottom",1620);
        MethodInfo move = cls.GetMethod("Move",StaticPrivate);
        // Test a negative-origin screen's corners, the primary origin and desktop bounds.
        foreach (int x in new int[] { -1920,-1919,-1,0,2879 })
            foreach (int y in new int[] { -1080,-1079,-1,0,1619 }) {
                object input = move.Invoke(null,new object[] { x,y,rect });
                object u = inputType.GetField("Value").GetValue(input);
                object mouse = unionType.GetField("Mouse").GetValue(u);
                int nx = (int)mouseType.GetField("X").GetValue(mouse);
                int ny = (int)mouseType.GetField("Y").GetValue(mouse);
                Equal(mouseType.GetField("Flags").GetValue(mouse),0xE001u);
                Equal(nx*4800/65536-1920,x);
                Equal(ny*2700/65536-1080,y);
                // #11: every injected event carries "GLID", so the takeover hooks ignore it.
                Equal(((UIntPtr)mouseType.GetField("Extra").GetValue(mouse)).ToUInt64(),0x474C4944UL);
            }
        Type keyType = cls.GetNestedType("Key",Nested);
        object keyInput = cls.GetMethod("Keyboard",StaticPrivate).Invoke(null,new object[] { 65,0,0u });
        object keyValue = unionType.GetField("Key").GetValue(inputType.GetField("Value").GetValue(keyInput));
        Equal(((UIntPtr)keyType.GetField("Extra").GetValue(keyValue)).ToUInt64(),(ulong)GlideDesktop.InputTag);
        object click = cls.GetMethod("Pointer",StaticPrivate).Invoke(null,new object[] { 2u,0 });
        object clickValue = unionType.GetField("Mouse").GetValue(inputType.GetField("Value").GetValue(click));
        Equal(((UIntPtr)mouseType.GetField("Extra").GetValue(clickValue)).ToUInt64(),(ulong)GlideDesktop.InputTag);

        object display = Activator.CreateInstance(displayType);
        Field(rectType,rect,"Right",0); Field(rectType,rect,"Bottom",0);
        Field(displayType,display,"Bounds",rect);
        MethodInfo crop = cls.GetMethod("CaptureRect",StaticPrivate);
        object result = crop.Invoke(null,new object[] { display,100,150,640,640 });
        Equal(rectType.GetField("Left").GetValue(result),-1820);
        Equal(rectType.GetField("Top").GetValue(result),-930);
        Equal(rectType.GetField("Right").GetValue(result),-1180);
        Equal(rectType.GetField("Bottom").GetValue(result),-290);
        bool rejected = false;
        try { crop.Invoke(null,new object[] { display,1600,150,321,640 }); }
        catch (TargetInvocationException e) { rejected = e.InnerException is InvalidOperationException; }
        Equal(rejected,true);
        // Widget straddles crop's top-left edge on a negative-origin monitor.
        MethodInfo intersect = cls.GetMethod("Intersect",StaticPrivate), imageClip = cls.GetMethod("ImageClip",StaticPrivate);
        object widget = Rect(rectType,-1830,-950,-1609,-799);
        object clip = intersect.Invoke(null,new object[]{widget,result});
        AssertRect(rectType,clip,-1820,-930,-1609,-799);
        object mask = imageClip.Invoke(null,new object[]{clip,result,320,320});
        AssertRect(rectType,mask,0,0,106,66); // non-integer sides rounded outward
        object clipNoIntersection = intersect.Invoke(null,new object[]{widget,Rect(rectType,-1100,-250,-1000,0)});
        Equal((int)rectType.GetProperty("Width").GetValue(clipNoIntersection,null) > 0,false);
        // Both endpoints are outside the overlay, but a diagonal crossing it
        // still blocks the drag. An exterior path through the same bounding
        // box as a diagonal is not overblocked.
        MethodInfo overlaps = cls.GetMethod("SegmentOverlaps",StaticPrivate);
        Equal(overlaps.Invoke(null,new object[]{widget,-1860,-1000,-1570,-750}),true);
        Equal(overlaps.Invoke(null,new object[]{widget,-1860,-805,-1570,-700}),false);
        Equal(overlaps.Invoke(null,new object[]{widget,-1860,-799,-1570,-799}),true);
        Equal(overlaps.Invoke(null,new object[]{widget,-1860,-1000,-1860,-750}),false);
        Type dispatchType = cls.GetNestedType("DispatchState",Nested);
        object dispatch = Activator.CreateInstance(dispatchType);
        MethodInfo classify = dispatchType.GetMethod("Classify");
        MethodInfo fresh = cls.GetMethod("RequireFresh",StaticPrivate);
        foreach (string code in new string[]{"cursor-stale","focus-stale","frame-stale"}) {
            Exception failure = null;
            try { fresh.Invoke(null,new object[] { false,code,"Test guard." }); }
            catch (TargetInvocationException e) { failure = e.InnerException; }
            Field(dispatchType,dispatch,"Attempted",false);
            var before = (GlideDesktop.DesktopInputException)classify.Invoke(dispatch,new object[]{failure});
            Equal(before.Code,code);
            Equal(before.Effect,"none");
            // This same stale error after a successful earlier Unicode chunk,
            // or uncertain SendInput, must never be eligible for replay.
            Field(dispatchType,dispatch,"Attempted",true);
            var after = (GlideDesktop.DesktopInputException)classify.Invoke(dispatch,new object[]{failure});
            Equal(after.Code,"dispatch-unverified");
            Equal(after.Effect,"unverified");
        }
        Field(dispatchType,dispatch,"Attempted",false);
        var opaqueFailure = new InvalidOperationException("Generic errors get no delivery certification.");
        Equal(classify.Invoke(dispatch,new object[]{opaqueFailure}),opaqueFailure);
        // A timed observation can only sample at/after the FPS interval,
        // schedules its last sample close to the deadline and does not spin.
        MethodInfo next = cls.GetMethod("NextSample",StaticPrivate);
        Equal(next.Invoke(null,new object[]{10L,27L,2510L,500}),510L);
        Equal(next.Invoke(null,new object[]{10L,27L,650L,500}),650L);
        Equal(next.Invoke(null,new object[]{10L,27L,300L,500}),-1L);
        Equal(next.Invoke(null,new object[]{10L,1100L,1000L,500}),-1L);
        foreach (int interval in new int[]{500,1000,2000,4000}) {
            for (long budget = 100; budget <= 2500; budget += 37) {
                long last = 0;
                int count = 1;
                for (;;) {
                    long t = (long)next.Invoke(null,new object[]{last,last+7L,budget,interval});
                    if (t < 0) break;
                    Equal(t >= last+interval && t <= budget,true);
                    ++count;
                    last = t;
                }
                Equal(count <= 1 + budget/interval,true);
            }
        }
        // Even valid-looking hashes may not authorize out-of-bounds timing.
        foreach (int wait in new int[]{-1,1,99,2501}) {
            bool denied = false;
            try { GlideDesktop.CaptureObserved(new GlideDesktop.Context(),false,0,0,0,0,new string('a',64),wait,500,null); }
            catch (InvalidOperationException) { denied = true; }
            Equal(denied,true);
        }
        // The agent pointer replaces exactly the arrow, I-beam and hand system cursors.
        uint[] pointerIds = (uint[])cls.GetField("AgentCursorIds",StaticPrivate).GetValue(null);
        Equal(String.Join(",",pointerIds),"32512,32513,32649");
        Equal(cls.GetMethod("AgentCursor") != null && cls.GetMethod("RestoreCursors") != null,true);
        // The agent pointer image (GDI+ only): a blue gradient arrow from the top-left tip, a light-blue dot at the
        // bottom right, clear corners; 32 px at 96 dpi, 48 px from 144 dpi.
        MethodInfo cursorImage = cls.GetMethod("AgentCursorImage",StaticPrivate);
        foreach (int size in new int[] { 32, 48 })
            using (Bitmap arrow = (Bitmap)cursorImage.Invoke(null,new object[] { size })) {
                float s = size/32f;
                Equal(arrow.Width,size); Equal(arrow.Height,size);
                Color body = arrow.GetPixel((int)(7*s),(int)(15*s)), dot = arrow.GetPixel((int)(24.5f*s),(int)(24.5f*s));
                Equal(body.A,(byte)255); Equal(body.B > body.R + 80 && body.B > body.G,true);
                Equal(dot.A,(byte)255); Equal(dot.B > 230 && dot.R > 120 && dot.R < 175,true);
                Equal(arrow.GetPixel(size-1,0).A,(byte)0); Equal(arrow.GetPixel(0,size-1).A,(byte)0);
                Equal(arrow.GetPixel((int)(3*s)+1,(int)(3*s)+2).A > 200,true); // The tip (hotspot) is solid.
            }
        bool badSize = false;
        try { cursorImage.Invoke(null,new object[] { 40 }); }
        catch (TargetInvocationException e) { badSize = e.InnerException is InvalidOperationException; }
        Equal(badSize,true);
        // A motion series is refused before any screen is read when it is outside the limits.
        foreach (int[] series in new int[][]{ new[]{1,500}, new[]{7,500}, new[]{2,249}, new[]{2,2001}, new[]{4,2000} }) {
            bool denied = false;
            try { GlideDesktop.CaptureSeries(null,false,0,0,0,0,0,null,null,series[0],series[1]); }
            catch (InvalidOperationException) { denied = true; }
            Equal(denied,true);
        }
        // The change check hashes pixels, not encoded bytes: JPEG and PNG of the same
        // bitmap share one hash, and one changed pixel changes it. Width 37 has row padding.
        MethodInfo format = cls.GetMethod("Png",StaticPrivate), encode = cls.GetMethod("Encode",StaticPrivate);
        MethodInfo pixelHash = cls.GetMethod("PixelHash",StaticPrivate);
        Equal(format.Invoke(null,new object[]{null}),false);
        Equal(format.Invoke(null,new object[]{"jpeg"}),false);
        Equal(format.Invoke(null,new object[]{"png"}),true);
        bool unsupported = false;
        try { format.Invoke(null,new object[]{"bmp"}); }
        catch (TargetInvocationException e) { unsupported = e.InnerException is InvalidOperationException; }
        Equal(unsupported,true);
        using (Bitmap image = new Bitmap(37,5,PixelFormat.Format24bppRgb)) {
            image.SetPixel(3,2,Color.FromArgb(200,10,40));
            string before = (string)pixelHash.Invoke(null,new object[]{image});
            Equal(before.Length,64);
            foreach (bool png in new bool[]{false,true})
                using (MemoryStream buffer = new MemoryStream()) {
                    Equal(encode.Invoke(null,new object[]{image,png,buffer}),png ? "image/png" : "image/jpeg");
                    byte[] bytes = buffer.ToArray();
                    Equal(bytes[0],png ? (byte)0x89 : (byte)0xFF);
                    Equal(bytes[1],png ? (byte)0x50 : (byte)0xD8);
                    Equal(pixelHash.Invoke(null,new object[]{image}),before);
                }
            image.SetPixel(36,4,Color.White);
            Equal(pixelHash.Invoke(null,new object[]{image}).Equals(before),false);
        }
        // A small cursor bump (up to 16 physical px on each axis) keeps the anchor; a bigger move does not.
        MethodInfo near = cls.GetMethod("Near",StaticPrivate), windowPart = cls.GetMethod("WindowPart",StaticPrivate);
        Equal(near.Invoke(null,new object[]{new Point(100,100),100,100}),true);
        Equal(near.Invoke(null,new object[]{new Point(116,84),100,100}),true);
        Equal(near.Invoke(null,new object[]{new Point(117,100),100,100}),false);
        Equal(near.Invoke(null,new object[]{new Point(100,-17),100,0}),false);
        // Pointer steps compare only the window part of the foreground stamp.
        Equal(windowPart.Invoke(null,new object[]{"w1:0,0,10,10:96:0:0/f9"}),"w1:0,0,10,10:96:0:0");
        Equal(windowPart.Invoke(null,new object[]{"no-focus-part"}),"no-focus-part");
        Equal(windowPart.Invoke(null,new object[]{""}),"");
        Console.WriteLine("PASS: cursor slack and window part of the foreground stamp");
        Console.WriteLine("PASS: sampling deadlines, FPS cap, and bounds (no Win32 calls)");
        Console.WriteLine("PASS: image format check, JPEG/PNG encoding and format-independent pixel hash");
        Console.WriteLine("PASS: virtual coordinates, crop geometry, INPUT layout, privacy clips/drag paths and dispatch-state errors (no Win32 calls)");
    }
}
