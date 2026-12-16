// Source-only, local Windows benchmark. Run from the repository root:
// powershell.exe -NoProfile -STA -Command "Add-Type -LiteralPath '.\tests\practice-form.cs' -ReferencedAssemblies 'System.Windows.Forms.dll','System.Drawing.dll'; [GlidebridgePractice]::Run()"
// No submissions, keyboard hooks, file operations or network calls.
using System;
using System.Drawing;
using System.Windows.Forms;

public static class GlidebridgePractice
{
    public static string CheckDraft(string project, string city) {
        return project == "Maple" && city == "Moncton" ? "Ready: Maple / Moncton" : "Check both fields";
    }

    public static void Run() {
        Application.EnableVisualStyles();
        using (var form = new Form {
            Text = "Glidebridge Practice", StartPosition = FormStartPosition.CenterScreen,
            AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, AutoScaleMode = AutoScaleMode.Font,
            FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false, Font = SystemFonts.MessageBoxFont
        })
        using (var timer = new Timer { Interval = 1200 }) {
            var layout = new FlowLayoutPanel {
                FlowDirection = FlowDirection.TopDown, WrapContents = false,
                AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, Padding = new Padding(20)
            };
            var project = new TextBox { AccessibleName = "Project", Width = 360, TabIndex = 0 };
            var city = new TextBox { AccessibleName = "City", Width = 360, TabIndex = 1 };
            var button = new Button { Text = "Check draft", AutoSize = true, TabIndex = 2, Margin = new Padding(3,14,3,8) };
            var result = new Label { Text = "Not checked yet", AutoSize = true, AccessibleName = "Draft result" };
            layout.Controls.AddRange(new Control[] {
                new Label { Text = "Local practice only. Nothing is saved or submitted.", AutoSize = true },
                new Label { Text = "Project", AutoSize = true, Margin = new Padding(3,18,3,2) }, project,
                new Label { Text = "City", AutoSize = true, Margin = new Padding(3,12,3,2) }, city,
                button, result
            });
            form.Controls.Add(layout);

            EventHandler edited = delegate {
                timer.Stop();
                result.Text = "Not checked yet";
            };
            project.TextChanged += edited;
            city.TextChanged += edited;
            button.Click += delegate {
                if (timer.Enabled) return;
                result.Text = "Checking draft...";
                timer.Start();
            };
            timer.Tick += delegate {
                timer.Stop();
                result.Text = CheckDraft(project.Text,city.Text);
            };
            form.FormClosed += delegate { timer.Stop(); };
            form.ShowDialog();
        }
    }
}
