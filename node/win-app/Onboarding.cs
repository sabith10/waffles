using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Http;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace Waffles {
  // A separate file from the updater's settings. Existing installations
  // stay opted out until someone explicitly saves a choice.
  static class SetupState {
    static readonly string Settings = Path.Combine(Config.Home, "share-usage");
    static readonly string Pending = Path.Combine(Config.Home, "connect-after-signin");
    static readonly HttpClient Client = new HttpClient(new HttpClientHandler { UseCookies = false });
    static readonly string Session = Guid.NewGuid().ToString();
    static readonly string OverlayFile = Path.Combine(Config.Home, "overlay.json");
    static Dictionary<string,object> ReadOverlay() => File.Exists(OverlayFile)
      ? new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(File.ReadAllText(OverlayFile))
      : new Dictionary<string,object>();
    // One switch for the overlay and one per app under it (node/src/overlay.ts): off until someone
    // turns it on, and then on in every app they haven't turned off.
    public static bool Overlay { get { try { return ReadOverlay().TryGetValue("on", out var on) && Equals(on, true); } catch { return false; } } }
    public static Dictionary<string, object> OverlayApps() {
      try { return ReadOverlay().TryGetValue("apps", out var a) && a is Dictionary<string, object> apps ? apps : new Dictionary<string, object>(); } catch { return new Dictionary<string, object>(); }
    }
    // `app`: null for the overlay itself.
    public static void SetOverlay(string app, bool on) {
      if (app != null && app != "whatsapp") return; // the only one drawn here so far (WinOverlay.cs)
      try {
        var o = ReadOverlay();
        if (app == null) o["on"] = on;
        else { var apps = OverlayApps(); apps[app] = on; o["apps"] = apps; }
        File.WriteAllText(OverlayFile, new JavaScriptSerializer().Serialize(o));
      } catch { return; }
      if (app == null) Capture("windows_overlay_toggled");
    }
    public static bool First => Config.IsDefaultHome && !File.Exists(Settings) && !File.Exists(Path.Combine(Config.Home, "config.json"));
    public static bool Offer => File.Exists(Pending);
    public static void Dismiss() { try { File.Delete(Pending); } catch (IOException) { } }
    public static bool Sharing {
      get { try { return File.ReadAllText(Settings) == "on"; } catch { return false; } }
    }
    public static void Share(bool on) => File.WriteAllText(Settings, on ? "on" : "off");
    // Welcome is done: what they chose, and the two pages after sign-in are still to come.
    public static void Begin(bool share) {
      Directory.CreateDirectory(Config.Home);
      File.WriteAllText(Pending, "");
      Share(share);
      Capture("windows_setup_completed"); Capture("windows_app_started");
    }
    public static async void Capture(string name) {
      if (!Config.IsDefaultHome || !Sharing) return;
      try {
        // Only public ingestion credentials and fixed, non-content fields.
        var body = new JavaScriptSerializer().Serialize(new {
          api_key = "phc_WYptPe3ouS3hMDDMFp28qGbI9UcbyZOM6aO8IYMvVBn", @event = name, distinct_id = Session,
          properties = new Dictionary<string,object> {
            ["$process_person_profile"] = false, ["$geoip_disable"] = true,
            ["version"] = typeof(SetupState).Assembly.GetName().Version.ToString(3)
          }
        });
        using (var data = new StringContent(body, Encoding.UTF8, "application/json"))
        using (await Client.PostAsync("https://eu.i.posthog.com/i/v0/e/", data)) { }
      } catch { } // Offline setup still works.
    }
  }

  // The first-run screens (ui/src/setup.js, which says what each message is). They are one page
  // built into this exe and shown in the app's own window, so Welcome needs neither the node nor
  // the network. The page only asks; what it may ask for is this list.
  sealed class Setup {
    public static readonly string Html = Read();
    static string Read() {
      using (var st = typeof(Setup).Assembly.GetManifestResourceStream("setup.html"))
      using (var r = new StreamReader(st, Encoding.UTF8)) return r.ReadToEnd();
    }
    static readonly string[] Networks = { "whatsapp", "slack", "discord", "teams" };
    static readonly string[] AiApps = { "claude-desktop", "claude-code", "codex" };

    readonly LocalApi api;
    readonly Func<Task<Health>> health;
    readonly Action<object> send;
    readonly Action done;
    readonly bool welcome;
    public Setup(LocalApi api, Func<Task<Health>> health, bool welcome, Action<object> send, Action done) {
      this.api = api; this.health = health; this.welcome = welcome; this.send = send; this.done = done;
    }

    static T Get<T>(Dictionary<string, object> d, string k) => d != null && d.TryGetValue(k, out var v) && v is T t ? t : default;

    public async Task Handle(Dictionary<string, object> m) {
      switch (Get<string>(m, "op")) {
        case "hello":
          send(new { type = "state", page = welcome ? "welcome" : "apps", share = welcome || SetupState.Sharing, overlay = new { on = SetupState.Overlay, apps = SetupState.OverlayApps() } });
          break;
        case "continue":
          if (!welcome) return;
          try { SetupState.Begin(Get<bool>(m, "share")); }
          catch (Exception) { send(new { type = "failed", message = "Waffles couldn’t save that. Check that this PC has free disk space, then try again." }); return; }
          done();
          break;
        case "source": {
          var network = Get<string>(m, "network");
          var link = Get<bool>(m, "link");
          if (welcome || Array.IndexOf(Networks, network) < 0) return;
          var (result, error) = await Ask("bridge", new { op = link ? "link" : "status", network }, link);
          send(new { type = "source", network, link, result, error });
          break;
        }
        case "ai": {
          var app = Get<string>(m, "app");
          if (welcome || (app != null && Array.IndexOf(AiApps, app) < 0)) return;
          string error = null;
          if (app != null) (_, error) = await Ask("ai_apps", new { op = "connect", app }, true);
          var (status, failed) = await Ask("ai_apps", new { op = "status" }, false);
          var apps = error == null ? Get<object[]>(status, "apps") : null;
          send(new { type = "ai", app, apps, error = error ?? failed });
          break;
        }
        case "overlay":
          if (!welcome) SetupState.SetOverlay(Get<string>(m, "app"), Get<bool>(m, "on"));
          break;
        case "open":
          var page = Get<string>(m, "page");
          if (page == "privacy" || page == "terms") App.OpenInBrowser("https://waffles.to/" + page);
          break;
        case "done":
          if (!welcome) done();
          break;
      }
    }

    async Task<(Dictionary<string, object>, string)> Ask(string method, object prms, bool slow) {
      try {
        var h = await health();
        if (h != null) return await api.AskAsync(h.Base, method, prms, slow);
      } catch { }
      return (null, "Waffles isn’t answering. Try again in a moment.");
    }
  }
}
