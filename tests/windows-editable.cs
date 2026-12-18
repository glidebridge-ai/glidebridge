// Hardware-free tests for the native UIA adapter. Only these narrow test
// doubles are compiled on Linux. They are never part of the Windows package.
// mcs -langversion:5 -define:TEST_UIA -out:editable-check.exe native/Editable.cs tests/windows-editable.cs
// mono editable-check.exe
#if TEST_UIA
using System;
using System.Collections.Generic;
using System.Windows;
using System.Windows.Automation;

namespace System.Windows {
    public struct Point {
        public double X,Y;
        public Point(double x,double y) { X = x; Y = y; }
    }
}
namespace System.Windows.Automation {
    public sealed class AutomationProperty {}
    public static class ControlType { public static readonly object Edit = new object(), ComboBox = new object(); }
    public static class ValuePattern { public static readonly AutomationProperty IsReadOnlyProperty = new AutomationProperty(); }
    public sealed class AutomationElement {
        public static readonly AutomationProperty ProcessIdProperty = new AutomationProperty(),
            ControlTypeProperty = new AutomationProperty(), IsPasswordProperty = new AutomationProperty(),
            IsOffscreenProperty = new AutomationProperty(), IsEnabledProperty = new AutomationProperty(),
            HasKeyboardFocusProperty = new AutomationProperty();
        public static AutomationElement Active;
        public static AutomationElement FromPoint(Point p) { return p.X == -40 && p.Y == 17 ? Active : null; }
        public int[] Runtime = new [] {4,8,15,16,23,42};
        public int[] GetRuntimeId() { return Runtime; }
        public Dictionary<AutomationProperty,object> Fields = new Dictionary<AutomationProperty,object>{
            {ProcessIdProperty,17},{ControlTypeProperty,ControlType.Edit},{IsPasswordProperty,false},
            {IsOffscreenProperty,false},{IsEnabledProperty,true},{ValuePattern.IsReadOnlyProperty,false},
            {HasKeyboardFocusProperty,true}
        };
        public bool Gone;
        public object GetCurrentPropertyValue(AutomationProperty prop, bool ignoreDefault) {
            if (Gone) throw new InvalidOperationException("A disappearing provider must not leak its exception.");
            if (!ignoreDefault || !Fields.ContainsKey(prop)) return new object();
            return Fields[prop];
        }
    }
}

static class EditableTests {
    static void Assert(bool v) { if (!v) throw new Exception("Incorrect editable verification."); }
    public static void Main() {
        var probe = GlideEditable.Open();
        var control = AutomationElement.Active = new AutomationElement();
        string stamp = probe(-40,17,17);
        Assert(stamp != null && stamp.Length == 64 && probe(-40,17,17) == stamp);
        Assert(probe(-41,17,17) == null && probe(-40,17,23) == null);
        foreach (var item in new List<KeyValuePair<AutomationProperty,object>>(control.Fields)) {
            control.Fields.Remove(item.Key);
            Assert(probe(-40,17,17) == null);
            control.Fields[item.Key] = item.Value is bool ? (object)!(bool)item.Value : new object();
            Assert(probe(-40,17,17) == null);
            control.Fields[item.Key] = item.Value;
        }
        // An editable ComboBox passes with the same checks; without a writable ValuePattern it fails.
        control.Fields[AutomationElement.ControlTypeProperty] = ControlType.ComboBox;
        Assert(probe(-40,17,17) == stamp);
        control.Fields.Remove(ValuePattern.IsReadOnlyProperty);
        Assert(probe(-40,17,17) == null);
        control.Fields[ValuePattern.IsReadOnlyProperty] = true;
        Assert(probe(-40,17,17) == null);
        control.Fields[ValuePattern.IsReadOnlyProperty] = false;
        control.Fields[AutomationElement.ControlTypeProperty] = ControlType.Edit;
        control.Runtime[2]++;
        string next = probe(-40,17,17);
        Assert(next != stamp && next != null);
        foreach (var id in new int[][]{null,new int[0],new int[65]}) {
            control.Runtime = id;
            Assert(probe(-40,17,17) == null);
        }
        control.Gone = true;
        Assert(probe(-40,17,17) == null);
        Console.WriteLine("PASS: scoped metadata-only editable guard with synthetic provider; no live UI Automation calls");
    }
}
#endif
