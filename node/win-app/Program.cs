// WafflesApp.exe: the Windows tray app (node/win-app). What the Mac app is on a
// Mac, smaller:
//
//   - Runs the node. Starts `waffles.exe daemon` (beside this exe) as its child,
//     window hidden, output appended to daemon.log; starts it again if it
//     stops (2 s, doubling to 30 s); stops it on Quit. A node for the same
//     WAFFLES_HOME that it didn't start is left alone.
//   - A tray icon with the Mac menu's rows: the status line, WhatsApp
//     and any source that needs you; Open Waffles, the
//     always-on agent, Pause/Resume; Settings (signed in as, start at login,
//     update automatically, version, check for updates, about); Quit, which asks.
//   - Updates itself from the server's waffles-windows.json (class Updater).
//   - A window: the node's own page (http://127.0.0.1:<port>/) in WebView2.
//     Links elsewhere open in the browser. Closing it leaves the tray icon. The first run's
//     setup is shown in it too (Onboarding.cs), and the page's gear has the menu's settings.
//     Without the WebView2 runtime the same page opens in the browser.
//
// Started at login by the Run entry `waffles service install` writes when this
// exe sits beside waffles.exe: `WafflesApp.exe --background` (no window at first).
// One app per WAFFLES_HOME: opening it again shows the first one's window.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.WinForms;

namespace Waffles {
  static class Config {
    // WAFFLES_HOME, or the default: %USERPROFILE%\.waffles.
    public static readonly string DefaultHome = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".waffles");
    public static readonly string Home = Path.GetFullPath(Environment.GetEnvironmentVariable("WAFFLES_HOME") is string h && h.Length > 0 ? h : DefaultHome).TrimEnd('\\');
    public static readonly bool IsDefaultHome = Environment.GetEnvironmentVariable("WAFFLES_HOME") is string g && g.Length > 0 ? string.Equals(Path.GetFullPath(g).TrimEnd('\\'), DefaultHome, StringComparison.OrdinalIgnoreCase) : true;
    // The same id the node puts in /health (paths.ts homeId: sha256 of the path, 12 hex).
    public static readonly string HomeId = Hex(SHA256.Create().ComputeHash(Encoding.UTF8.GetBytes(Home))).Substring(0, 12);
    public static readonly string Dir = AppDomain.CurrentDomain.BaseDirectory;
    public static readonly string Exe = Path.Combine(Dir, "waffles.exe");
    public static int DefaultPort => int.TryParse(Environment.GetEnvironmentVariable("WAFFLES_PORT"), out var p) ? p : 7790;
    static string Hex(byte[] b) { var s = new StringBuilder(); foreach (var x in b) s.Append(x.ToString("x2")); return s.ToString(); }
  }

  // What the app itself does, in ~/.waffles/app.log, so a report can say why a window stayed empty.
  // Never what is in a chat, a sign-in code or a token. At 512 KB the file starts again; the last one is kept.
  static class AppLog {
    static readonly object gate = new object();
    static string last = "";
    static string File_ => Path.Combine(Config.Home, "app.log");
    public static void Write(string m) {
      lock (gate) try {
        var f = new FileInfo(File_);
        if (f.Exists && f.Length > 512 * 1024) { File.Delete(File_ + ".1"); File.Move(File_, File_ + ".1"); }
        File.AppendAllText(File_, DateTime.Now.ToString("s") + " " + m + "\r\n");
      } catch { }
    }
    // For what is looked at every few seconds: only when it is news.
    public static void Change(string m) { lock (gate) { if (m == last) return; last = m; } Write(m); }
  }

  sealed class Health { public bool Ok, Connected, SignedIn, UnderWay; public string Version = "", Base = ""; }

  // The node's local API (node/src/api.ts).
  sealed class LocalApi {
    readonly HttpClient http = new HttpClient(new HttpClientHandler { UseProxy = false }) { Timeout = TimeSpan.FromSeconds(4) };
    // Connecting WhatsApp restarts it to take its key: the answer takes a while.
    readonly HttpClient patient = new HttpClient(new HttpClientHandler { UseProxy = false }) { Timeout = TimeSpan.FromMinutes(4) };
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    public dynamic Read(string file) { try { return json.DeserializeObject(File.ReadAllText(Path.Combine(Config.Home, file))); } catch { return null; } }
    public int? NodePid { get { try { return Convert.ToInt32(Read("api.json")["pid"]); } catch { return null; } } }
    public async Task<Health> HealthAsync() {
      var ports = new System.Collections.Generic.List<int>();
      try { ports.Add(Convert.ToInt32(Read("api.json")["port"])); } catch { }
      if (!ports.Contains(Config.DefaultPort)) ports.Add(Config.DefaultPort);
      foreach (var port in ports) {
        var b = $"http://127.0.0.1:{port}";
        try {
          var j = json.DeserializeObject(await http.GetStringAsync(b + "/health").ConfigureAwait(false)) as System.Collections.Generic.Dictionary<string, object>;
          if (j == null || !(j.TryGetValue("app", out var a) && a as string == "waffles") || (j.TryGetValue("home", out var hm) ? hm as string : null) != Config.HomeId) continue;
          return new Health { Ok = j.TryGetValue("ok", out var ok) && ok is bool o && o, Connected = j.TryGetValue("connected", out var c) && c is bool cc && cc, SignedIn = j.TryGetValue("signedIn", out var s) && s is bool ss && ss, UnderWay = j.TryGetValue("underWay", out var u) && u != null, Version = j.TryGetValue("version", out var v) ? v as string ?? "" : "", Base = b };
        } catch { }
      }
      return null;
    }
    public async Task<dynamic> RpcAsync(string baseUrl, string method, object prms = null, bool slow = false) {
      string token = "";
      try { token = File.ReadAllText(Path.Combine(Config.Home, "local-token")).Trim(); } catch { }
      var req = new HttpRequestMessage(HttpMethod.Post, baseUrl + "/rpc") { Content = new StringContent(json.Serialize(new { method, @params = prms ?? new { } }), Encoding.UTF8, "application/json") };
      req.Headers.Add("x-waffles-token", token);
      var res = await (slow ? patient : http).SendAsync(req).ConfigureAwait(false);
      var j = json.DeserializeObject(await res.Content.ReadAsStringAsync().ConfigureAwait(false)) as System.Collections.Generic.Dictionary<string, object>;
      return j != null && j.TryGetValue("result", out var r) ? r : null;
    }
    // The same, with what went wrong in the node's own words.
    public async Task<(System.Collections.Generic.Dictionary<string, object>, string)> AskAsync(string baseUrl, string method, object prms, bool slow) {
      var req = new HttpRequestMessage(HttpMethod.Post, baseUrl + "/rpc") { Content = new StringContent(json.Serialize(new { method, @params = prms }), Encoding.UTF8, "application/json") };
      req.Headers.Add("x-waffles-token", File.ReadAllText(Path.Combine(Config.Home, "local-token")).Trim());
      var res = await (slow ? patient : http).SendAsync(req).ConfigureAwait(false);
      var j = json.DeserializeObject(await res.Content.ReadAsStringAsync().ConfigureAwait(false)) as System.Collections.Generic.Dictionary<string, object>;
      if (j != null && j.TryGetValue("result", out var r)) return (r as System.Collections.Generic.Dictionary<string, object>, null);
      var e = j != null && j.TryGetValue("error", out var x) ? x as System.Collections.Generic.Dictionary<string, object> : null;
      return (null, e != null && e.TryGetValue("message", out var m) ? m as string : "That didn’t work. Try again.");
    }
    // The sidebar opens only with the token or a one-time code (node/src/api.ts): ask for a code
    // (POST /open). null from a node before that; the page it serves then still works.
    static readonly HttpClient openHttp = new HttpClient(new HttpClientHandler { UseProxy = false }) { Timeout = TimeSpan.FromSeconds(4) };
    public static async Task<string> OpenUrlAsync(string baseUrl) {
      try {
        string token = File.ReadAllText(Path.Combine(Config.Home, "local-token")).Trim();
        var req = new HttpRequestMessage(HttpMethod.Post, baseUrl + "/open");
        req.Headers.Add("x-waffles-token", token);
        var res = await openHttp.SendAsync(req).ConfigureAwait(false);
        var j = new JavaScriptSerializer().DeserializeObject(await res.Content.ReadAsStringAsync().ConfigureAwait(false)) as System.Collections.Generic.Dictionary<string, object>;
        return j != null && j.TryGetValue("url", out var u) ? u as string : null;
      } catch { return null; }
    }
  }

  // `waffles daemon` as our child, kept running.
  sealed class Node {
    Process proc;
    int backoff = 2000;
    bool stopping;
    public bool Ours => proc != null && !proc.HasExited;
    public string Note = "";
    public void Start(Func<bool> someoneElse) {
      if (stopping || Ours) return;
      if (someoneElse()) { Note = "A Waffles node this app didn't start is running for this folder."; return; }
      if (!File.Exists(Config.Exe)) { Note = $"waffles.exe is missing from {Config.Dir}. Run the installer again."; return; }
      Directory.CreateDirectory(Config.Home);
      var log = Path.Combine(Config.Home, "daemon.log");
      var psi = new ProcessStartInfo(Config.Exe, "daemon") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true, WorkingDirectory = Config.Home };
      // The settings `waffles service install` was run with (WAFFLES_SERVER and the like), as the supervisor uses them.
      try {
        if (new JavaScriptSerializer().DeserializeObject(File.ReadAllText(Path.Combine(Config.Home, "service.json"))) is System.Collections.Generic.Dictionary<string, object> sj
            && sj.TryGetValue("env", out var envObj) && envObj is System.Collections.Generic.Dictionary<string, object> env)
          foreach (var kv in env) if (kv.Value is string v) psi.EnvironmentVariables[kv.Key] = v;
      } catch { }
      psi.EnvironmentVariables["WAFFLES_HOME"] = Config.Home;
      psi.EnvironmentVariables["WAFFLES_APP"] = "windows";
      psi.StandardOutputEncoding = Encoding.UTF8;
      psi.StandardErrorEncoding = Encoding.UTF8;
      try {
        var p = Process.Start(psi);
        var w = TextWriter.Synchronized(new StreamWriter(new FileStream(log, FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete)) { AutoFlush = true });
        p.OutputDataReceived += (s, e) => { if (e.Data != null) try { w.WriteLine(e.Data); } catch { } };
        p.ErrorDataReceived += (s, e) => { if (e.Data != null) try { w.WriteLine(e.Data); } catch { } };
        p.BeginOutputReadLine(); p.BeginErrorReadLine();
        p.EnableRaisingEvents = true;
        var started = DateTime.UtcNow;
        p.Exited += (s, e) => {
          try { w.Dispose(); } catch { }
          if (stopping) return;
          // A long run resets the wait; one that stops at once waits longer each time.
          backoff = (DateTime.UtcNow - started).TotalSeconds > 60 ? 2000 : Math.Min(backoff * 2, 30000);
          new Thread(() => { Thread.Sleep(backoff); Start(someoneElse); }) { IsBackground = true }.Start();
        };
        proc = p;
        Note = "";
      } catch (Exception ex) { Note = "Couldn't start the node: " + ex.Message; }
    }
    // After Pause: run the node again.
    public void Resume(Func<bool> someoneElse) { stopping = false; backoff = 2000; Start(someoneElse); }
    public void Stop() {
      stopping = true;
      try { if (Ours) { proc.Kill(); proc.WaitForExit(5000); } } catch { }
    }
  }

  sealed class MainWindow : Form {
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    readonly WebView2 web = new WebView2 { Dock = DockStyle.Fill };
    string loaded = ""; // the node's address its page was asked from; "" for none
    bool arrived; // that page is really there
    bool waiting; // "Waffles is starting…" is up instead
    bool asking; // a request for it is being made
    bool pending; // asked for, not answered yet (from Navigate on: NavigationStarting comes a moment later)
    ulong going; // its navigation, once it has started
    DateTime asked;
    public bool HasPage => arrived;
    public MainWindow() {
      Text = "Waffles";
      Icon = App.MakeIcon(32);
      ClientSize = new Size(1100, 760);
      MinimumSize = new Size(560, 420);
      // On a small screen, no bigger than what the taskbar leaves: the setup's switches are at the bottom.
      var room = Screen.PrimaryScreen.WorkingArea.Size;
      Size = new Size(Math.Min(Width, room.Width), Math.Min(Height, room.Height));
      StartPosition = FormStartPosition.CenterScreen;
      Controls.Add(web);
      FormClosing += (s, e) => { if (e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; Hide(); } };
    }
    Task starting;
    Setup setup; // while its pages are shown; null for the node's page
    public bool InSetup => setup != null;
    // A message from the node's page (ui/src/desktop.js).
    public Action<Dictionary<string, object>> FromPage = m => { };
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    async Task StartBrowser() {
      // The browser's own data lives with Waffles's, not beside the exe.
      var env = await Microsoft.Web.WebView2.Core.CoreWebView2Environment.CreateAsync(null, Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "waffles", "WebView2"));
      await web.EnsureCoreWebView2Async(env);
      // Anything that isn't the node's page opens in the browser. (Setup is a data: page: NavigateToString.)
      web.CoreWebView2.NewWindowRequested += (s, e) => { e.Handled = true; App.OpenInBrowser(e.Uri); };
      web.CoreWebView2.NavigationStarting += (s, e) => {
        if (InSetup || waiting ? e.Uri.StartsWith("data:text/html") || e.Uri == "about:blank" : false) return;
        if (!InSetup && loaded.Length > 0 && e.Uri.StartsWith(loaded)) { going = e.NavigationId; return; }
        e.Cancel = true;
        if (e.Uri.StartsWith("http")) App.OpenInBrowser(e.Uri);
      };
      web.CoreWebView2.NavigationCompleted += (s, e) => {
        if (InSetup || going == 0 || e.NavigationId != going) return;
        going = 0; pending = false;
        arrived = e.IsSuccess;
        AppLog.Write(arrived ? "window: the page is there" : $"window: the page didn't load ({e.WebErrorStatus}, {e.HttpStatusCode})");
        if (arrived) waiting = false; else ShowWaiting();
      };
      // The page's own process ended (out of memory, a crash): it is white from then on, so ask again.
      web.CoreWebView2.ProcessFailed += (s, e) => {
        AppLog.Write($"window: WebView2 {e.ProcessFailedKind}");
        if (e.ProcessFailedKind == Microsoft.Web.WebView2.Core.CoreWebView2ProcessFailedKind.RenderProcessExited && !InSetup) BeginInvoke((Action)ShowWaiting);
      };
      // Each page is heard only while it is the one shown.
      web.CoreWebView2.WebMessageReceived += async (s, e) => {
        try {
          if (!(json.DeserializeObject(e.WebMessageAsJson) is Dictionary<string, object> m)) return;
          if (InSetup) { if (e.Source == "about:blank") await setup.Handle(m); }
          else if (loaded.Length > 0 && e.Source.StartsWith(loaded)) FromPage(m);
        } catch { }
      };
    }
    // Call a function the page put on `window`, if it is there.
    public void Tell(string function, object arg) {
      if (IsDisposed || web.CoreWebView2 == null) return;
      try { _ = web.CoreWebView2.ExecuteScriptAsync($"window.{function}?.({json.Serialize(arg)})"); } catch { }
    }
    public async Task Present() {
      if (!Visible) Show();
      if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
      // Started hidden (the Run entry, or `waffles service install`, which starts us with no window):
      // Windows applies that "hidden" to this process's first ShowWindow, so Show() above can leave
      // the window invisible while WinForms thinks it is visible. Say it again, natively.
      ShowWindow(Handle, 5 /* SW_SHOW */);
      SetForegroundWindow(Handle);
      Activate();
      // One start for the browser, shared: two quick opens (setup's and the app's own) used to
      // make two environments, and WebView2 refuses the second ("already initialized with a
      // different CoreWebView2Environment").
      if (starting == null || starting.IsFaulted) starting = StartBrowser();
      await starting;
    }
    public async Task ShowSetup(Setup s) {
      await Present();
      setup = s; Forget();
      web.CoreWebView2.NavigateToString(Setup.Html);
    }
    public void EndSetup() { setup = null; Forget(); }
    void Forget() { loaded = ""; arrived = waiting = pending = false; going = 0; }
    // Instead of a white window, until the node's page is there (KeepPage keeps asking).
    void ShowWaiting() {
      if (InSetup || waiting || web.CoreWebView2 == null) return;
      Forget();
      waiting = true;
      web.CoreWebView2.NavigateToString(Waiting);
    }
    const string Waiting = "<!doctype html><meta charset=utf-8><title>Waffles</title><body style=\"margin:0;height:100vh;display:grid;place-items:center;font:16px 'Segoe UI',sans-serif;color:#15151a;background:#fff\"><div style=\"text-align:center\"><h1 style=\"font:32px Georgia,serif;margin:0 0 10px\">Waffles is starting…</h1><p style=\"margin:0;color:#555\">With a lot of messages this can take a few minutes.</p></div>";
    public async Task ShowPage(string baseUrl) {
      await Present();
      await KeepPage(baseUrl);
    }
    // Get the node's page into the window, if it isn't there: when it is opened, and every few seconds
    // while it is open (App.Refresh). null: the node didn't answer. A page that is up is left alone, also
    // while the node restarts: it reconnects by itself, and may hold something half typed.
    public async Task KeepPage(string baseUrl) {
      if (InSetup || asking || web.CoreWebView2 == null) return; // in setup: Continue or Open Waffles moves on
      // WAFFLES_WINDOW_URL: another page in the same window, for checks (docs/windows.md: reading WebView2's files while it runs).
      var other = Environment.GetEnvironmentVariable("WAFFLES_WINDOW_URL") is string u && u.Length > 0 ? u : null;
      var page = other ?? (baseUrl != null ? baseUrl + "/" : null);
      if (page == null) { if (!arrived) ShowWaiting(); return; }
      if (loaded == page && (arrived || pending && DateTime.UtcNow - asked < TimeSpan.FromMinutes(1))) return;
      asking = true;
      try {
        // Through a one-time link (`loaded` stays the plain address, for the check above). Without one the
        // node only serves a page that says to open Waffles from its app, so that is never shown: ask again later.
        var go = other ?? await LocalApi.OpenUrlAsync(baseUrl);
        if (InSetup || IsDisposed) return;
        if (go == null) { AppLog.Write("window: the node didn't give a link to its page"); if (!arrived) ShowWaiting(); return; }
        if (!waiting && !arrived) ShowWaiting(); // stays up until the page takes over
        loaded = page; arrived = false; pending = true; asked = DateTime.UtcNow;
        AppLog.Write("window: asking for the page");
        web.CoreWebView2.Navigate(go);
      } finally { asking = false; }
    }

    // The page may still be loading: ask until it is there, for ten seconds.
    public async Task PlayYear() {
      for (int i = 0; i < 40 && !IsDisposed; i++) {
        if (web.CoreWebView2 != null && await web.CoreWebView2.ExecuteScriptAsync("window.wafflesWrapped ? (window.wafflesWrapped(), true) : false") == "true") return;
        await Task.Delay(250);
      }
    }
  }

  // Updates (what the Mac's Updater.swift does, for Windows). The server publishes
  // /dl/waffles-windows.json: { version, notes?, setup: { file, sha256 }, … }. The setup that
  // installed us wrote installed.json with its own SHA-256; a different one on the server is a
  // newer build. We look a minute after launch and every six hours, download the setup to
  // %TEMP%, check its SHA-256 against the manifest, and run it with /quiet: it stops this app
  // and the node, swaps the files and starts the app again. With "Update automatically" on (the
  // default) that happens while the window is closed, or within seconds of closing it (App.Refresh),
  // but not while the node is connecting an app or signing in; otherwise the menu says "Restart to update".
  // The notes are kept in update-note.json and shown once after the swap.
  sealed class Updater {
    public enum Phase { Idle, Checking, UpToDate, Downloading, Ready, Failed }
    public Phase State = Phase.Idle;
    public string Version = "", Error = "";
    public long Build;
    public string[] Notes = new string[0];
    string staged;
    readonly HttpClient http = new HttpClient() { Timeout = TimeSpan.FromMinutes(5) };
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    public Action Changed = () => { };
    bool tried; // started by itself once: if that failed, it is left to the person or the next check
    public void ApplyByItself() {
      if (State != Phase.Ready || tried || !Automatic) return;
      tried = true;
      Apply();
    }
    static string SettingsFile => Path.Combine(Config.Home, "app-settings.json");
    public static bool Automatic {
      get { try { var j = new JavaScriptSerializer().DeserializeObject(File.ReadAllText(SettingsFile)) as Dictionary<string, object>; return !(j != null && j.TryGetValue("autoUpdate", out var v) && Equals(v, false)); } catch { return true; } }
      set { try { File.WriteAllText(SettingsFile, "{\"autoUpdate\":" + (value ? "true" : "false") + "}"); } catch { } }
    }
    public static Dictionary<string, object> Installed() { try { return new JavaScriptSerializer().DeserializeObject(File.ReadAllText(Path.Combine(Config.Home, "installed.json"))) as Dictionary<string, object>; } catch { return null; } }
    // The server the node uses (server-reach.json), else waffles.to.
    static string Server() {
      if (Environment.GetEnvironmentVariable("WAFFLES_UPDATE_SERVER") is string u && u.Length > 0) return u.TrimEnd('/');
      try { foreach (System.Text.RegularExpressions.Match m in System.Text.RegularExpressions.Regex.Matches(File.ReadAllText(Path.Combine(Config.Home, "server-reach.json")), "https://[^\"]+")) return m.Value.TrimEnd('/'); } catch { }
      return "https://waffles.to";
    }
    public async Task Check(bool byHand) {
      if (State == Phase.Checking || State == Phase.Downloading) return;
      var inst = Installed();
      // Installed by install.ps1 (no installed.json): only a check by hand moves it to the setup's way.
      if (inst == null && !byHand) return;
      State = Phase.Checking; Changed();
      try {
        var server = Server();
        var m = json.DeserializeObject(await http.GetStringAsync(server + "/dl/waffles-windows.json").ConfigureAwait(false)) as Dictionary<string, object>;
        var setup = m?["setup"] as Dictionary<string, object>;
        var sha = (setup?["sha256"] as string ?? "").ToLowerInvariant();
        var file = setup?["file"] as string;
        Version = m?["version"] as string ?? "";
        Notes = (m != null && m.TryGetValue("notes", out var n) && n is object[] arr) ? Array.ConvertAll(arr, x => x as string ?? "") : new string[0];
        if (sha.Length != 64 || string.IsNullOrEmpty(file)) throw new Exception("the server's update file is incomplete");
        // Newer only: the manifest's build number above the installed one. A manifest without one
        // (from before build numbers) can't be compared, so it never replaces what is here.
        long Num(Dictionary<string, object> d) { try { return d != null && d.TryGetValue("build", out var b) ? Convert.ToInt64(b) : 0; } catch { return 0; } }
        long theirs = Num(m), ours = Num(inst);
        bool same = inst != null && string.Equals(inst.TryGetValue("setupSha256", out var have) ? have as string : "", sha, StringComparison.OrdinalIgnoreCase);
        Build = theirs;
        if (same || theirs == 0 || theirs <= ours) { State = Phase.UpToDate; Changed(); return; }
        State = Phase.Downloading; Changed();
        var dir = Path.Combine(Path.GetTempPath(), "Waffles-update"); Directory.CreateDirectory(dir);
        var dst = Path.Combine(dir, "Waffles-setup-" + sha.Substring(0, 8) + ".exe");
        var bytes = await http.GetByteArrayAsync(server + "/dl/" + Uri.EscapeDataString(file)).ConfigureAwait(false);
        string got; using (var h = SHA256.Create()) got = string.Concat(Array.ConvertAll(h.ComputeHash(bytes), b => b.ToString("x2")));
        if (got != sha) throw new Exception("the download didn't match its checksum");
        File.WriteAllBytes(dst, bytes);
        staged = dst; tried = false; State = Phase.Ready; AppLog.Write($"update: {Version} ({theirs}) is ready"); Changed();
      } catch (Exception x) { Error = x.Message; State = Phase.Failed; Changed(); }
    }
    public void Apply() {
      if (staged == null || !File.Exists(staged)) return;
      AppLog.Write($"update: installing {Version} ({Build})");
      try { File.WriteAllText(Path.Combine(Config.Home, "update-note.json"), json.Serialize(new { version = Version, build = Build, notes = Notes, pending = true, at = DateTime.UtcNow.ToString("o") })); } catch { }
      var psi = new ProcessStartInfo(staged, "/quiet") { UseShellExecute = false, CreateNoWindow = true };
      psi.EnvironmentVariables["WAFFLES_HOME"] = Config.Home;
      try { Process.Start(psi); } catch (Exception x) { Error = x.Message; State = Phase.Failed; Changed(); }
    }
  }

  sealed class App : ApplicationContext {
    readonly NotifyIcon tray = new NotifyIcon();
    readonly LocalApi api = new LocalApi();
    readonly Node node = new Node();
    readonly Updater updater = new Updater();
    readonly ContextMenuStrip menu = new ContextMenuStrip();
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 5000 };
    readonly System.Windows.Forms.Timer updates = new System.Windows.Forms.Timer { Interval = 60000 };
    MainWindow window;
    bool first = SetupState.First;
    bool noWebView; // told once per run

    MainWindow Window() {
      if (window == null || window.IsDisposed) window = new MainWindow { FromPage = FromPage };
      return window;
    }
    // Setup's pages: Welcome on the first run, or Connect your apps and your AI once signed in.
    async void ShowSetup() {
      var w = Window();
      bool welcome = first;
      if (!welcome && last?.SignedIn != true) { OpenWindow(); return; }
      try {
        if (w.InSetup) { await w.Present(); return; }
        await w.ShowSetup(new Setup(api, async () => last ?? await api.HealthAsync(), welcome, m => w.Tell("wafflesSetup", m), () => {
          if (welcome) first = false; else SetupState.Dismiss();
          w.EndSetup();
          OpenWindow();
        }));
      } catch (Exception) { WithoutWebView(); }
    }
    // No WebView2 runtime (it comes with Windows 11, not with every Windows 10): Waffles' page opens
    // in the browser instead, where + connects apps. Nobody was asked about usage data, so none is shared.
    async void WithoutWebView() {
      window?.Hide();
      if (first) {
        try { SetupState.Begin(false); } catch { }
        SetupState.Dismiss();
        first = false;
      }
      var h = await api.HealthAsync();
      for (int i = 0; h == null && !paused && i < 20; i++) { await Task.Delay(1000); h = await api.HealthAsync(); }
      string page = null;
      for (int i = 0; h != null && page == null && i < 10; i++) { page = await LocalApi.OpenUrlAsync(h.Base); if (page == null) await Task.Delay(2000); }
      if (page != null) App.OpenInBrowser(page);
      if (noWebView) return;
      noWebView = true;
      if (MessageBox.Show("Waffles is open in your browser. For its own window, this PC needs Microsoft’s free WebView2 Runtime.\n\nGet it from Microsoft now?", "Waffles", MessageBoxButtons.YesNo, MessageBoxIcon.Information) == DialogResult.Yes)
        OpenInBrowser("https://go.microsoft.com/fwlink/p/?LinkId=2124703");
    }

    // ── The same things in the window (ui/src/desktop.js), as the Mac app does ──
    object DesktopState() {
      object update;
      switch (updater.State) {
        case Updater.Phase.Checking: update = new { phase = "checking" }; break;
        case Updater.Phase.UpToDate: update = new { phase = "current" }; break;
        case Updater.Phase.Downloading: update = new { phase = "downloading", version = updater.Version }; break;
        case Updater.Phase.Ready: update = new { phase = "ready", version = updater.Version }; break;
        case Updater.Phase.Failed: update = new { phase = "failed", message = "Couldn’t check for updates: " + updater.Error }; break;
        default: update = new { phase = "idle" }; break;
      }
      var switches = new List<object>();
      if (Agent != null) switches.Add(new { id = "agent", label = "Always-on agent", note = "Answers other people's agents while you're away", on = AgentOn });
      switches.Add(new { id = "overlay", label = "Overlay", note = "What your agents are doing, next to the chat you have open", on = SetupState.Overlay });
      if (SetupState.Overlay) {
        switches.Add(new { id = "overlay:whatsapp", label = "WhatsApp", on = OverlayOnWhatsApp, sub = true });
        foreach (var name in new[] { "Slack", "Discord", "Teams" }) switches.Add(new { id = "overlay:" + name.ToLowerInvariant(), label = name, sub = true, soon = "Not on Windows yet" });
      }
      switches.Add(new { id = "autoUpdate", label = "Update automatically", on = Updater.Automatic });
      switches.Add(new { id = "login", label = "Start at login", on = StartsAtLogin() });
      if (Config.IsDefaultHome) switches.Add(new { id = "usage", label = "Share usage data", note = "Never your messages", on = SetupState.Sharing });
      var buttons = new List<object>();
      if (Config.IsDefaultHome && last?.SignedIn == true) buttons.Add(new { id = "connect", label = "Connect apps and AI…" });
      // No Pause here: it stops the page too, and only the tray could bring it back.
      return new { version = AppVersion, build = Updater.Installed() is Dictionary<string, object> i && i.TryGetValue("build", out var b) ? Convert.ToString(b) : "unknown", update, switches, buttons };
    }
    bool AgentOn => Agent != null && Agent.TryGetValue("on", out var on) && Equals(on, true);
    static bool OverlayOnWhatsApp => !(SetupState.OverlayApps().TryGetValue("whatsapp", out var on) && Equals(on, false));
    // A press in the page. Each switch says which way it should be, so a second press can't undo the first.
    void FromPage(Dictionary<string, object> m) {
      var id = Get<string>(m, "id");
      bool on = m.TryGetValue("on", out var v) && Equals(v, true);
      switch (Get<string>(m, "op")) {
        case "set":
          switch (id) {
            case "agent": if (AgentOn != on) ToggleAgent(); break;
            case "overlay": SetupState.SetOverlay(null, on); break;
            case "overlay:whatsapp": SetupState.SetOverlay("whatsapp", on); break;
            case "autoUpdate": Updater.Automatic = on; break;
            case "login": if (StartsAtLogin() != on) ToggleLogin(); break;
            case "usage": try { SetupState.Share(on); } catch { } break;
          }
          break;
        case "do":
          switch (id) {
            case "install": updater.Apply(); break;
            case "check": _ = updater.Check(true); break;
            case "connect": ShowSetup(); return;
          }
          break;
      }
      TellPage();
    }
    void TellPage() { if (window != null && !window.IsDisposed && !window.InSetup) window.Tell("wafflesDesktop", DesktopState()); }

    Health last;
    DateTime answered = DateTime.UtcNow; // when the node last did
    DateTime? held; // since when something has kept an update waiting
    Dictionary<string, object> status, whatsapp;
    bool paused;

    public App(bool background, EventWaitHandle show) {
      AppLog.Write($"app: started, build {(Updater.Installed() is Dictionary<string, object> b0 && b0.TryGetValue("build", out var bn0) ? bn0 : "unknown")}{(background ? ", in the tray" : "")}");
      tray.Icon = MakeIcon(16);
      tray.Text = "Waffles";
      tray.ContextMenuStrip = menu;
      menu.Items.Add("Starting…");
      menu.Opening += (s, e) => { BuildMenu(); e.Cancel = false; };
      tray.DoubleClick += (s, e) => OpenWindow();
      // The drawing over the chat apps (WinOverlay.cs): off unless overlay.json turns it on.
      try { WinOverlay.Start(api); } catch { }
      tray.BalloonTipClicked += (s, e) => { if (NotePending()) ShowNote(); else OpenWindow(); };
      tray.Visible = true;
      if (!first) SetupState.Capture("windows_app_started");
      node.Start(SomeoneElsesNode);
      timer.Tick += async (s, e) => await Refresh();
      timer.Start();
      var ui = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
      updater.Changed = () => ui.Post(_ => TellPage(), null);
      updates.Tick += async (s, e) => { updates.Interval = 6 * 3600 * 1000; await updater.Check(false); };
      updates.Start();
      // Another copy was opened: show our window.
      var ctx = SynchronizationContext.Current;
      new Thread(() => { while (show.WaitOne()) ctx.Post(_ => OpenWindow(), null); }) { IsBackground = true }.Start();
      if (!background) OpenWindow();
      if (NotePending() && FirstTelling()) tray.ShowBalloonTip(10000, "Waffles is updated", "Click to see what changed.", ToolTipIcon.Info);
      _ = Refresh();
    }

    bool SomeoneElsesNode() {
      var pid = api.NodePid;
      if (pid == null) return false;
      try { var p = Process.GetProcessById(pid.Value); return !p.HasExited && api.HealthAsync().GetAwaiter().GetResult() != null; } catch { return false; }
    }

    async Task Refresh() {
      var h = paused ? null : await api.HealthAsync();
      last = h;
      AppLog.Change(h == null ? paused ? "node: paused" : "node: no answer" : $"node: {h.Version} answers, {(h.Connected ? "connected" : "not connected")}, {(h.SignedIn ? "signed in" : "signed out")}");
      if (window != null && !window.IsDisposed && window.Visible) try { await window.KeepPage(h?.Base); } catch (Exception x) { AppLog.Write("window: " + x.GetType().Name + ": " + x.Message); }
      // An update that is ready goes in once the window is closed, whenever that is.
      // A node that doesn't answer may be in the middle of connecting WhatsApp: give it five minutes.
      var now = DateTime.UtcNow;
      if (h != null) answered = now;
      bool free = h != null ? !h.UnderWay && (h.SignedIn || now - signInOpened > TimeSpan.FromMinutes(10)) : paused || now - answered > TimeSpan.FromMinutes(5);
      // Nothing holds it for ever.
      if (free) held = null; else held = held ?? now;
      if (now - held > TimeSpan.FromMinutes(30)) free = true;
      if (free && (window == null || window.IsDisposed || !window.Visible)) updater.ApplyByItself();
      if (h == null) { status = null; whatsapp = null; tray.Text = paused ? "Waffles: paused" : "Waffles"; return; }
      try { status = await api.RpcAsync(h.Base, "status") as Dictionary<string, object>; } catch { status = null; }
      try { whatsapp = await api.RpcAsync(h.Base, "bridge", new { op = "status", network = "whatsapp" }) as Dictionary<string, object>; } catch { whatsapp = null; }
      tray.Text = h.Connected ? "Waffles: connected" : "Waffles";
      PromoteTrayIconOnce();
      TellPage();
      if (!first && h.SignedIn && window?.Visible == true && !window.InSetup && SetupState.Offer) ShowSetup();
    }

    static T Get<T>(Dictionary<string, object> d, string k) where T : class => d != null && d.TryGetValue(k, out var v) ? v as T : null;
    Dictionary<string, object> Agent => Get<Dictionary<string, object>>(status, "agent");

    // The first line: the one thing to know (as the Mac's menu says it).
    string StatusLine() {
      if (paused) return "Paused: nothing is being read";
      if (last == null) return node.Note.Length > 0 ? node.Note : "Starting…";
      if (!last.SignedIn) return "Not signed in yet: open Waffles to sign in";
      var a = Agent;
      if (a != null && Equals(a.TryGetValue("on", out var on) ? on : null, true) && a.ContainsKey("problem") && a["problem"] is string) return "Agent: needs Claude Code or Codex signed in";
      return last.Connected ? "Connected" : "Not connected to the server yet";
    }

    // WhatsApp, in a line.
    string WhatsAppLine() {
      if (last == null || !last.SignedIn) return null;
      var w = whatsapp;
      var st = Get<string>(w, "status");
      var code = Get<string>(Get<Dictionary<string, object>>(w, "error"), "code");
      if (st == "linked") {
        var imp = Get<Dictionary<string, object>>(w, "importing");
        return imp != null ? $"WhatsApp: bringing in history, {imp["done"]} of {imp["total"]}" : Get<string>(w, "via") == "firefox" ? "WhatsApp: connected (Firefox)" : "WhatsApp: connected";
      }
      if (code == "wa_web_needs_key") return "WhatsApp: needs a key from Firefox";
      if (code == "wa_not_installed") return "WhatsApp: the app isn't installed";
      return null; // not connected and nothing wrong: the window's + menu offers it
    }

    // Slack, Teams, Discord and email, once connected: a line only for one that needs you.
    IEnumerable<string> OtherSourceLines() {
      var bridges = Get<Dictionary<string, object>>(status, "bridges");
      if (bridges == null) yield break;
      foreach (var (key, name) in new[] { ("slack", "Slack"), ("teams", "Teams"), ("discord", "Discord"), ("email", "Email") }) {
        var b = Get<Dictionary<string, object>>(bridges, key);
        if (b == null || Get<string>(b, "status") != "linked") continue;
        var stalled = Get<string>(Get<Dictionary<string, object>>(b, "stalled"), "code");
        var imp = Get<Dictionary<string, object>>(b, "import");
        if (imp != null && imp.TryGetValue("done", out var d) && imp.TryGetValue("total", out var t) && Convert.ToInt32(t) > 0 && Convert.ToInt32(d) < Convert.ToInt32(t)) yield return $"{name}: importing {d} of {t}";
        else if (stalled != null && stalled.EndsWith("_app_closed")) yield return $"{name}: open {name} so new messages come in";
        else if (stalled != null || b.ContainsKey("error")) yield return $"{name}: couldn't be read just now";
      }
    }

    void BuildMenu() {
      menu.Items.Clear();
      ToolStripMenuItem Add(ToolStrip to, string text, Action act = null, bool on = false, bool enabled = true) {
        var i = new ToolStripMenuItem(text) { Checked = on, Enabled = enabled && act != null };
        if (act != null) i.Click += (s, e) => act();
        if (to is ContextMenuStrip c) c.Items.Add(i); else ((ToolStripDropDown)to).Items.Add(i);
        return i;
      }
      var info = new List<string> { StatusLine() };
      if (WhatsAppLine() is string wl) info.Add(wl);
      info.AddRange(OtherSourceLines());
      foreach (var l in info) Add(menu, l);
      menu.Items.Add(new ToolStripSeparator());
      if (NotePending()) Add(menu, "Updated: see what changed", ShowNote);
      if (updater.State == Updater.Phase.Ready) Add(menu, $"Restart to update to Waffles {updater.Version} ({updater.Build})", updater.Apply);
      if (Config.IsDefaultHome && last?.SignedIn == true) Add(menu, "Connect apps and AI…", ShowSetup);
      Add(menu, "Open Waffles", OpenWindow).Font = new Font(menu.Font, FontStyle.Bold);
      // In December and January (node/src/wrapped.ts, inSeason).
      if (DateTime.Now.Month == 12 || DateTime.Now.Month == 1) Add(menu, "Your year on WhatsApp…", ShowYear, enabled: !paused);
      var a = Agent;
      if (a != null && last != null && last.SignedIn && !paused) {
        var digest = a.TryGetValue("digest", out var dg) ? Convert.ToInt32(dg) : 0;
        if (digest > 0) Add(menu, $"Your agent picked up {digest} thing{(digest == 1 ? "" : "s")}…", OpenWindow);
        Add(menu, "Always-on agent", ToggleAgent, on: Equals(a.TryGetValue("on", out var on) ? on : null, true));
      }
      if (paused) Add(menu, "Resume", Resume); else Add(menu, "Pause", Pause, enabled: node.Ours);
      menu.Items.Add(new ToolStripSeparator());
      var settings = new ToolStripMenuItem("Settings");
      var more = settings.DropDown;
      var name = Get<string>(Get<Dictionary<string, object>>(status, "user"), "name");
      if (name != null) Add(more, "Signed in as " + name);
      Add(more, "Overlay", () => SetupState.SetOverlay(null, !SetupState.Overlay), on: SetupState.Overlay);
      if (SetupState.Overlay) Add(more, "    On WhatsApp", () => SetupState.SetOverlay("whatsapp", !OverlayOnWhatsApp), on: OverlayOnWhatsApp);
      if (Config.IsDefaultHome && !first) Add(more, "Share usage data", () => { try { SetupState.Share(!SetupState.Sharing); } catch { } }, on: SetupState.Sharing);
      Add(more, "Start at login", ToggleLogin, on: StartsAtLogin());
      Add(more, "Update automatically", () => Updater.Automatic = !Updater.Automatic, on: Updater.Automatic);
      more.Items.Add(new ToolStripSeparator());
      Add(more, "Waffles " + AppVersion + (Updater.Installed() is Dictionary<string, object> iv && iv.TryGetValue("build", out var bn) ? $" ({bn})" : ""));
      switch (updater.State) {
        case Updater.Phase.Checking: Add(more, "Looking for updates…"); break;
        case Updater.Phase.Downloading: Add(more, $"Downloading Waffles {updater.Version}…"); break;
        case Updater.Phase.UpToDate: Add(more, "Up to date"); Add(more, "Check for updates…", () => _ = updater.Check(true)); break;
        case Updater.Phase.Failed: Add(more, "Couldn't check for updates: " + updater.Error); Add(more, "Check for updates…", () => _ = updater.Check(true)); break;
        case Updater.Phase.Ready: break;
        default: Add(more, "Check for updates…", () => _ = updater.Check(true)); break;
      }
      Add(more, "About Waffles", ShowAbout);
      menu.Items.Add(settings);
      menu.Items.Add(new ToolStripSeparator());
      Add(menu, "Quit Waffles", Quit);
    }

    static string AppVersion => typeof(App).Assembly.GetName().Version.ToString(3);

    async void ToggleAgent() {
      var h = last; if (h == null) return;
      var on = Equals(Agent?.TryGetValue("on", out var o) == true ? o : null, true);
      try { await api.RpcAsync(h.Base, "agent", new { op = on ? "off" : "on" }); } catch { }
      await Refresh();
    }

    // Pause: the node stops, so nothing is read or sent until Resume (the Mac's Pause).
    void Pause() { paused = true; node.Stop(); last = null; _ = Refresh(); }
    void Resume() { paused = false; node.Resume(SomeoneElsesNode); _ = Refresh(); }

    void ShowAbout() {
      var inst = Updater.Installed();
      var when = inst != null && inst.TryGetValue("at", out var at) && DateTime.TryParse(at as string, out var t) ? "\nInstalled " + t.ToLocalTime().ToString("d MMMM yyyy, HH:mm") : "";
      var notes = LastNote();
      MessageBox.Show($"Waffles {AppVersion}{when}" + (notes.Length > 0 ? "\n\nWhat changed last:\n• " + string.Join("\n• ", notes) : ""), "About Waffles", MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    static string NoteFile => Path.Combine(Config.Home, "update-note.json");
    // The notification comes once per update, clicked or not; the menu's "Updated: see what changed" stays until it is read.
    static bool FirstTelling() {
      try {
        var t = File.ReadAllText(NoteFile);
        if (t.Contains("\"told\":true")) return false;
        File.WriteAllText(NoteFile, t.Replace("\"pending\":true", "\"pending\":true,\"told\":true"));
      } catch { }
      return true;
    }
    // Shown once, and only if the build the note was for is the one installed now.
    static bool NotePending() {
      try {
        var t = File.ReadAllText(NoteFile);
        var b = System.Text.RegularExpressions.Regex.Match(t, "\"build\":(\\d+)").Groups[1].Value;
        var inst = Updater.Installed();
        return t.Contains("\"pending\":true") && inst != null && inst.TryGetValue("build", out var ib) && Convert.ToString(ib) == b;
      } catch { return false; }
    }
    static string[] LastNote() {
      try { var j = new JavaScriptSerializer().DeserializeObject(File.ReadAllText(NoteFile)) as Dictionary<string, object>; return j != null && j["notes"] is object[] a ? Array.ConvertAll(a, x => x as string ?? "") : new string[0]; } catch { return new string[0]; }
    }
    void ShowNote() {
      var notes = LastNote();
      try { File.WriteAllText(NoteFile, File.ReadAllText(NoteFile).Replace("\"pending\":true", "\"pending\":false")); } catch { }
      MessageBox.Show(notes.Length > 0 ? "• " + string.Join("\n• ", notes) : "Waffles was updated to the newest version.", "Waffles is updated", MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    async void OpenWindow() => await OpenWindowAsync();
    async Task OpenWindowAsync() {
      if (first) { ShowSetup(); return; }
      var w = Window();
      AppLog.Write("window: opened");
      try {
        await w.ShowPage(last?.Base); // at once: the page, or that Waffles is starting
        if (w.HasPage) return;
        var h = last ?? await api.HealthAsync();
        await w.KeepPage(h?.Base);
        if (h == null) { await Task.Delay(1500); var again = await api.HealthAsync(); if (again != null) await w.KeepPage(again.Base); } // and Refresh from here on
      } catch (Exception x) { AppLog.Write("window: " + x.GetType().Name + ": " + x.Message); WithoutWebView(); }
    }

    // `waffles service install|uninstall`, quietly: it writes or removes the Run entry and leaves what runs alone.
    static bool StartsAtLogin() => Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run")?.GetValue(RunName()) != null;
    static string RunName() => Config.IsDefaultHome ? "waffles" : "waffles-" + Config.HomeId;
    void ToggleLogin() {
      var psi = new ProcessStartInfo(Config.Exe, StartsAtLogin() ? "service uninstall" : "service install") { UseShellExecute = false, CreateNoWindow = true };
      psi.EnvironmentVariables["WAFFLES_HOME"] = Config.Home;
      psi.EnvironmentVariables["WAFFLES_SERVICE_QUIET"] = "1";
      try { Process.Start(psi).WaitForExit(15000); } catch { }
    }

    // The year on WhatsApp plays in our own window (ui/src/wrapped.js).
    async void ShowYear() {
      await OpenWindowAsync();
      if (window != null && !window.IsDisposed) await window.PlayYear();
    }

    // Quit asks first, as on the Mac: quitting stops the reading.
    void Quit() {
      if (!File.Exists(Path.Combine(Config.Home, "quit-dont-ask"))) {
        using (var f = new Form { Text = "Waffles", FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false, MinimizeBox = false, StartPosition = FormStartPosition.CenterScreen, ClientSize = new Size(440, 170), Icon = MakeIcon(32), TopMost = true, BackColor = Color.White }) {
          f.Controls.Add(new Label { Text = "Keep Waffles running?", Font = new Font("Segoe UI Semibold", 12f), Location = new Point(20, 16), AutoSize = true });
          f.Controls.Add(new Label { Text = "Waffles keeps your chats ready for your AI while it runs in the tray. If you quit, your AI can't see new messages until you open Waffles again.", Font = new Font("Segoe UI", 9.5f), Location = new Point(20, 46), Size = new Size(400, 56) });
          var again = new CheckBox { Text = "Don't ask again", Location = new Point(20, 128), AutoSize = true };
          var keep = new Button { Text = "Keep running", DialogResult = DialogResult.Cancel, Location = new Point(220, 122), Size = new Size(104, 30) };
          var quit = new Button { Text = "Quit", DialogResult = DialogResult.OK, Location = new Point(332, 122), Size = new Size(90, 30) };
          f.Controls.AddRange(new Control[] { again, keep, quit });
          f.AcceptButton = keep; f.CancelButton = keep;
          if (f.ShowDialog() != DialogResult.OK) return;
          if (again.Checked) try { File.WriteAllText(Path.Combine(Config.Home, "quit-dont-ask"), "1"); } catch { }
        }
      }
      timer.Stop();
      node.Stop();
      tray.Visible = false;
      ExitThread();
    }

    // Waffles' own sign-in page, opened from the window: the node waits for it to be finished there.
    static DateTime signInOpened = DateTime.MinValue;
    public static void OpenInBrowser(string url) {
      if (url.Contains("/link?code=")) signInOpened = DateTime.UtcNow;
      try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
    }

    // The icon: the "ff" mark (Waffles.ico, built by make-icon.swift, embedded in the exe).
    public static Icon MakeIcon(int px) {
      using (var st = typeof(App).Assembly.GetManifestResourceStream("Waffles.ico")) return new Icon(st, px, px);
    }

    // Windows 11 puts a new tray icon behind the ^ overflow arrow. The Mac's menu-bar item is
    // always in view, so once (never again, so a person who hides it keeps it hidden) we show
    // ours beside the clock: the per-user switch Settings › Personalization › Taskbar › Other
    // system tray icons writes (HKCU\Control Panel\NotifyIconSettings\<id>\IsPromoted). Explorer
    // creates that key a moment after the icon first appears, so this runs from the refresh.
    void PromoteTrayIconOnce() {
      var flag = Path.Combine(Config.Home, "tray-shown");
      if (File.Exists(flag)) return;
      try {
        using (var root = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Control Panel\NotifyIconSettings", true)) {
          if (root == null) return;
          var me = Path.Combine(Config.Dir, "WafflesApp.exe");
          foreach (var id in root.GetSubKeyNames())
            using (var k = root.OpenSubKey(id, true)) {
              if (k == null || !string.Equals(k.GetValue("ExecutablePath") as string, me, StringComparison.OrdinalIgnoreCase)) continue;
              k.SetValue("IsPromoted", 1, Microsoft.Win32.RegistryValueKind.DWord);
              File.WriteAllText(flag, DateTime.UtcNow.ToString("o"));
              return;
            }
        }
      } catch { }
    }

    [STAThread]
    static void Main(string[] args) {
      // `--geometry <app> <out.json> [--names]`: where the chat app's views are, once, as JSON
      // (WinGeometry.cs; frames only, the chat's name only with --names). For checks and the overlay's tests.
      if (args.Length >= 3 && args[0] == "--geometry") {
        var g = WinGeometry.Read(args[1]);
        File.WriteAllText(args[2], new JavaScriptSerializer().Serialize(g.ToJson(Array.IndexOf(args, "--names") >= 0)));
        return;
      }
      if (args.Length >= 3 && args[0] == "--overlay-render") { WinOverlay.RenderMock(args[1], args[2]); return; }
      bool background = Array.IndexOf(args, "--background") >= 0;
      using (var mutex = new Mutex(true, "Local\\waffles-" + Config.HomeId, out bool first))
      using (var show = new EventWaitHandle(false, EventResetMode.AutoReset, "Local\\waffles-show-" + Config.HomeId)) {
        if (!first) { show.Set(); return; }
        // `waffles service uninstall` and the installer find us here (node/src/service.ts appFile).
        try { Directory.CreateDirectory(Config.Home); File.WriteAllText(Path.Combine(Config.Home, "app.json"), $"{{\"pid\":{Process.GetCurrentProcess().Id}}}"); } catch { }
        // WebView2's loader, where the build puts it.
        var loader = Path.Combine(Config.Dir, "runtimes", "win-x64", "native");
        if (Directory.Exists(loader)) Microsoft.Web.WebView2.Core.CoreWebView2Environment.SetLoaderDllFolderPath(loader);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new App(background, show));
      }
    }
  }
}
