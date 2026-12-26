// Waffles-setup.exe: install Waffles for this Windows user, with a window.
//
//   1. Stop a running Waffles for this home: `waffles service stop`.
//   2. Put waffles.exe, WafflesApp.exe and WebView2's files in %USERPROFILE%\.waffles\bin
//      (files in use are renamed *.old first, as install.ps1 does).
//   3. Put that folder on the user's PATH (so `waffles` works in a new terminal).
//   4. `waffles service install`: starts the tray app now and at every login.
//   5. Open the app's window, which asks you to sign in (the browser does the
//      rest and the window moves on by itself).
//   6. Add Waffles to Claude Code, if Claude Code is here.
//   7. A Start menu entry, and an entry under Settings › Apps to uninstall.
//
//   Waffles-setup.exe /quiet       the same, no window (for scripts and tests)
//   Waffles-setup.exe /uninstall   remove the program (keys and messages stay)
// WAFFLES_HOME and WAFFLES_SERVER mean what they mean to waffles.exe.

using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

namespace WafflesSetup {
  static class P {
    static readonly string Given = Environment.GetEnvironmentVariable("WAFFLES_HOME") is string h && h.Length > 0 ? h.TrimEnd('\\', '/') : null;
    // WAFFLES_HOME, or the default: %USERPROFILE%\.waffles.
    public static string Home = Given ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".waffles");
    public static bool IsDefault => Given == null;
    public static string Bin => Path.Combine(Home, "bin");
    public static string Exe => Path.Combine(Bin, "waffles.exe");
    public static string App => Path.Combine(Bin, "WafflesApp.exe");
    public static readonly string Log = Path.Combine(Path.GetTempPath(), "Waffles-setup.log");
    public static void Say(string s) { try { File.AppendAllText(Log, DateTime.Now.ToString("s") + " " + s + Environment.NewLine); } catch { } }
  }

  static class Steps {
    static int Run(string exe, string args, int waitMs = 60000) => Run(exe, args, waitMs, out _);
    static int Run(string exe, string args, int waitMs, out string output) {
      output = "";
      try {
        var psi = new ProcessStartInfo(exe, args) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
        psi.EnvironmentVariables["WAFFLES_HOME"] = P.Home;
        var p = Process.Start(psi);
        var o = p.StandardOutput.ReadToEndAsync(); var e = p.StandardError.ReadToEndAsync();
        if (!p.WaitForExit(waitMs)) { P.Say($"{Path.GetFileName(exe)} {args}: still running after {waitMs} ms"); return -1; }
        P.Say($"{Path.GetFileName(exe)} {args} → {p.ExitCode} {o.Result.Trim()} {e.Result.Trim()}");
        output = o.Result;
        return p.ExitCode;
      } catch (Exception x) { P.Say($"{exe} {args}: {x.Message}"); return -1; }
    }

    public static void Install(Action<string> status) {
      bool was = File.Exists(P.Exe);
      status(was ? "Stopping the running copy…" : "Getting ready…");
      Directory.CreateDirectory(P.Bin);
      if (was) Run(P.Exe, "service stop");
      foreach (var f in Directory.GetFiles(P.Bin, "*.old")) try { File.Delete(f); } catch { }

      status("Copying Waffles…");
      using (var s = typeof(Steps).Assembly.GetManifestResourceStream("payload.zip"))
      using (var zip = new ZipArchive(s, ZipArchiveMode.Read)) {
        foreach (var e in zip.Entries) {
          if (e.FullName.EndsWith("/")) continue;
          var dst = Path.GetFullPath(Path.Combine(P.Bin, e.FullName));
          if (!dst.StartsWith(P.Bin + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) continue;
          Directory.CreateDirectory(Path.GetDirectoryName(dst));
          if (File.Exists(dst)) {
            // A running program can't be overwritten, but it can be renamed.
            try { File.Delete(dst); } catch { File.Move(dst, dst + "." + DateTime.Now.Ticks + ".old"); }
          }
          e.ExtractToFile(dst);
        }
      }
      // Self, for uninstalling from Settings › Apps.
      try { File.Copy(Application.ExecutablePath, Path.Combine(P.Bin, "Waffles-setup.exe"), true); } catch { }
      // What is installed, for the app's updater: the SHA-256 of this setup, which the server's
      // waffles-windows.json names too, so the app can tell a newer build without a version bump.
      try {
        string sha;
        using (var f = File.OpenRead(Application.ExecutablePath)) using (var h = System.Security.Cryptography.SHA256.Create())
          sha = string.Concat(h.ComputeHash(f).Select(b => b.ToString("x2")));
        File.WriteAllText(Path.Combine(P.Home, "installed.json"), "{\"setupSha256\":\"" + sha + "\",\"version\":\"" + typeof(Steps).Assembly.GetName().Version.ToString(3) + "\",\"build\":" + Build() + ",\"at\":\"" + DateTime.UtcNow.ToString("o") + "\"}");
      } catch (Exception x) { P.Say("installed.json: " + x.Message); }

      status("Adding Waffles to your PATH…");
      var path = Environment.GetEnvironmentVariable("Path", EnvironmentVariableTarget.User) ?? "";
      var parts = path.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries).Where(x => !string.Equals(x.TrimEnd('\\'), P.Bin, StringComparison.OrdinalIgnoreCase)).ToList();
      parts.Add(P.Bin);
      var next = string.Join(";", parts);
      if (next != path) Environment.SetEnvironmentVariable("Path", next, EnvironmentVariableTarget.User);

      status("Starting Waffles…");
      Run(P.Exe, "service install");

      // Start menu, and Settings › Apps.
      try {
        var menu = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Waffles.lnk");
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
        dynamic lnk = shell.CreateShortcut(menu);
        lnk.TargetPath = P.App; lnk.WorkingDirectory = P.Bin; lnk.Description = "Waffles"; lnk.IconLocation = P.App + ",0";
        lnk.Save();
      } catch (Exception x) { P.Say("shortcut: " + x.Message); }
      try {
        using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\Waffles")) {
          k.SetValue("DisplayName", "Waffles");
          k.SetValue("Publisher", "Waffles");
          k.SetValue("DisplayIcon", P.App + ",0");
          k.SetValue("DisplayVersion", typeof(Steps).Assembly.GetName().Version.ToString(3));
          k.SetValue("InstallLocation", P.Bin);
          k.SetValue("UninstallString", "\"" + Path.Combine(P.Bin, "Waffles-setup.exe") + "\" /uninstall");
          k.SetValue("NoModify", 1, RegistryValueKind.DWord); k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
        }
      } catch (Exception x) { P.Say("uninstall entry: " + x.Message); }

      // Claude Code, if it's here (as install.ps1 does).
      var claude = Where("claude.exe") ?? Where("claude.cmd");
      if (claude != null) {
        var have = Run(claude, "mcp get waffles", 20000, out var entry) == 0;
        if (!have) Run(claude, $"mcp add -s user waffles \"{P.Exe}\" mcp", 30000);
      }
    }

    public static void Uninstall() {
      if (File.Exists(P.Exe)) Run(P.Exe, "service uninstall");
      foreach (var n in new[] { "waffles.exe", "wafflesd.exe", "WafflesApp.exe", "WafflesApp.exe.config", "uninstall.ps1", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "Microsoft.Web.WebView2.Wpf.dll" }) {
        var p = Path.Combine(P.Bin, n);
        try { if (File.Exists(p)) File.Delete(p); } catch { }
      }
      try { Directory.Delete(Path.Combine(P.Bin, "runtimes"), true); } catch { }
      try { File.Delete(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Waffles.lnk")); } catch { }
      try { Registry.CurrentUser.DeleteSubKeyTree(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\Waffles", false); } catch { }
      var path = Environment.GetEnvironmentVariable("Path", EnvironmentVariableTarget.User) ?? "";
      var next = string.Join(";", path.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries).Where(x => !string.Equals(x.TrimEnd('\\'), P.Bin, StringComparison.OrdinalIgnoreCase)));
      if (next != path) Environment.SetEnvironmentVariable("Path", next, EnvironmentVariableTarget.User);
      // This exe can't delete itself while it runs: Windows does, after a moment.
      try { Process.Start(new ProcessStartInfo("cmd.exe", "/c ping -n 3 127.0.0.1 >nul & del \"" + Path.Combine(P.Bin, "Waffles-setup.exe") + "\"") { CreateNoWindow = true, UseShellExecute = false }); } catch { }
    }

    // The build number build.sh stamps in (InformationalVersion, YYYYMMDDHHMM); 0 if none.
    public static long Build() {
      var a = (System.Reflection.AssemblyInformationalVersionAttribute)Attribute.GetCustomAttribute(typeof(Steps).Assembly, typeof(System.Reflection.AssemblyInformationalVersionAttribute));
      return long.TryParse((a?.InformationalVersion ?? "").Split('+')[0], out var b) ? b : 0;
    }

    static string Where(string exe) {
      foreach (var d in (Environment.GetEnvironmentVariable("Path") + ";" + Environment.GetEnvironmentVariable("Path", EnvironmentVariableTarget.User)).Split(';')) {
        try { var p = Path.Combine(d.Trim(), exe); if (d.Length > 0 && File.Exists(p)) return p; } catch { }
      }
      var local = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".local", "bin", exe);
      return File.Exists(local) ? local : null;
    }
  }

  sealed class Window : Form {
    readonly Label title = new Label { AutoSize = false, Font = new Font("Segoe UI Semibold", 15f), ForeColor = Color.FromArgb(0x15, 0x15, 0x15), Height = 36 };
    readonly Label body = new Label { AutoSize = false, Font = new Font("Segoe UI", 10f), ForeColor = Color.FromArgb(0x44, 0x44, 0x44) };
    readonly Button done = new Button { Text = "Close", Width = 110, Height = 32, Visible = false, FlatStyle = FlatStyle.System };

    public Window() {
      Text = "Waffles setup";
      using (var s = typeof(Window).Assembly.GetManifestResourceStream("Waffles.ico")) Icon = new Icon(s);
      BackColor = Color.White;
      FormBorderStyle = FormBorderStyle.FixedDialog; MaximizeBox = false; MinimizeBox = false;
      StartPosition = FormStartPosition.CenterScreen;
      AutoScaleMode = AutoScaleMode.Dpi;
      ClientSize = new Size(560, 340);
      var logo = new PictureBox { Image = new Icon(Icon, 64, 64).ToBitmap(), SizeMode = PictureBoxSizeMode.Zoom, Location = new Point(28, 28), Size = new Size(64, 64) };
      title.Location = new Point(110, 30); title.Width = 420;
      body.Location = new Point(112, 70); body.Size = new Size(420, 210);
      done.Location = new Point(ClientSize.Width - done.Width - 24, ClientSize.Height - done.Height - 18);
      done.Click += (s, e) => Close();
      Controls.AddRange(new Control[] { logo, title, body, done });
      title.Text = "Installing Waffles";
      body.Text = "Just a moment…";
      Shown += async (s, e) => await Go();
    }

    async Task Go() {
      try {
        await Task.Run(() => {
          if (!Program.Take(120000)) throw new Exception("Another Waffles setup is still running. Close it and try again.");
          try { Steps.Install(m => BeginInvoke((Action)(() => body.Text = m))); } finally { Program.Give(); }
        });
        title.Text = "Waffles is installed";
        body.Text = "Continue in the Waffles window to sign in and connect your apps and your AI.\n\n"
          + "Waffles sits in the tray by the clock and starts when you sign in to Windows.";
        // Open the desktop app for setup.
        try { Process.Start(new ProcessStartInfo(P.App) { UseShellExecute = false, WorkingDirectory = P.Bin }); } catch (Exception x) { P.Say("open: " + x.Message); }
      } catch (Exception x) {
        P.Say("install failed: " + x);
        title.Text = "Waffles couldn't be installed";
        body.Text = x.Message + "\n\nThe details are in " + P.Log + ". Or install from PowerShell instead:\nirm https://waffles.to/install.ps1 | iex";
      }
      done.Visible = true;
      done.Focus();
    }
  }

  static class Program {
    [STAThread]
    static int Main(string[] args) {
      return Program2.Run(args);
    }

    // One setup at a time, while it installs. Edge can open a download twice (Keep anyway, then
    // Open file), and people double-click: two copies racing swapped the running app out from under
    // each other and left two "Waffles is installed" windows. The lock is held only while files
    // move, so a window left open afterwards doesn't block the app's updater (/quiet waits up to 2 min).
    static readonly System.Threading.Mutex Lock = new System.Threading.Mutex(false, "Local\\Waffles-setup");
    public static bool Take(int waitMs) { try { return Lock.WaitOne(waitMs); } catch (System.Threading.AbandonedMutexException) { return true; } }
    public static void Give() { try { Lock.ReleaseMutex(); } catch { } }
  }

  static partial class Program2 {
    public static int Run(string[] args) {
      bool quiet = args.Any(a => a.Equals("/quiet", StringComparison.OrdinalIgnoreCase) || a == "--quiet");
      if (args.Any(a => a.Equals("/uninstall", StringComparison.OrdinalIgnoreCase) || a == "--uninstall")) {
        Steps.Uninstall();
        if (!quiet) MessageBox.Show("Waffles is removed. Your keys and messages are still in " + P.Home + ".", "Waffles");
        return 0;
      }
      if (quiet) {
        if (!Program.Take(120000)) { P.Say("another setup is still installing; giving up"); return 1; }
        try { Steps.Install(m => P.Say(m)); P.Say("installed"); return 0; } catch (Exception x) { P.Say("install failed: " + x); return 1; } finally { Program.Give(); }
      }
      // A second window while one is installing: that one is in front already.
      if (!Program.Take(0)) { P.Say("another setup is installing; this one leaves it to finish"); return 0; }
      Program.Give();
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);
      Application.Run(new Window());
      return 0;
    }
  }
}
