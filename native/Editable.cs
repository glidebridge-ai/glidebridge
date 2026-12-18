// Loaded only for an explicitly requested editableFocused check and rechecks.
// Never traverse the UI tree, read a field value, or send identity to the model.
using System;
using System.Security.Cryptography;
using System.Windows;
using System.Windows.Automation;

public static class GlideEditable
{
    public static Func<int,int,uint,string> Open() { return Probe; }

    static bool Is(AutomationElement element, AutomationProperty property, object expected) {
        // Unsupported properties must not inherit an unsafe default (e.g. a
        // missing "password" or "read-only" flag must not be treated as false).
        return Object.Equals(element.GetCurrentPropertyValue(property,true),expected);
    }

    static string Probe(int x, int y, uint pid) {
        try {
            AutomationElement edit = AutomationElement.FromPoint(new Point(x,y));
            // An editable ComboBox (e.g. a browser recipient box) counts too; a
            // drop-down list fails the writable ValuePattern check below.
            if (edit == null || !Is(edit,AutomationElement.ProcessIdProperty,(int)pid) ||
                !(Is(edit,AutomationElement.ControlTypeProperty,ControlType.Edit) ||
                  Is(edit,AutomationElement.ControlTypeProperty,ControlType.ComboBox)) ||
                !Is(edit,AutomationElement.IsPasswordProperty,false) ||
                !Is(edit,AutomationElement.IsOffscreenProperty,false) ||
                !Is(edit,AutomationElement.IsEnabledProperty,true) ||
                !Is(edit,ValuePattern.IsReadOnlyProperty,false)) return null;

            int[] runtime = edit.GetRuntimeId();
            if (runtime == null || runtime.Length < 1 || runtime.Length > 64 ||
                !Is(edit,AutomationElement.HasKeyboardFocusProperty,true)) return null;
            byte[] id = new byte[4 + 4*runtime.Length];
            Buffer.BlockCopy(BitConverter.GetBytes(pid),0,id,0,4);
            Buffer.BlockCopy(runtime,0,id,4,id.Length-4);
            using (SHA256 sha = SHA256.Create())
                return BitConverter.ToString(sha.ComputeHash(id)).Replace("-","").ToLowerInvariant();
        } catch (Exception) {
            // A disappeared/blocked provider is not a positive field check.
            return null;
        }
    }
}
