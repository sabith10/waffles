// The overlay on Windows: the Mac app's drawing over a chat app
// (node/mac-app/Sources/Overlay*.swift), first for WhatsApp, in the Thread
// style: a fine line down the conversation's margin that blooms at the message
// the agents are on, and a few words under it.
//
//   where      WinGeometry.cs reads the chat window through UI Automation (frames
//              and the open chat's name only, never message text)
//   what       the node's `overlay` answer (node/src/overlay.ts overlayView): the
//              state (following, live, settled, suggestion) and the item to draw
//   whether    $WAFFLES_HOME/overlay.json, off unless the person turned it on, as
//              on the Mac
//
// The drawing is a borderless, topmost, layered window over the chat window that
// never takes focus and lets every click through (WS_EX_TRANSPARENT). It shows
// only while the chat app is the window in front, so it never sits over another
// app. Nothing is ever sent, to the node's chats or into the chat app.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace Waffles {
  // What to draw, from the node's answer (OverlayScene.from in OverlayDraw.swift).
  sealed class OverlayScene {
    public string State = "off"; // off, following, live, settled
    public string Id = "", Who = "Claude", Peer, Line = "", Draft;
    public int FromEnd;
    public static OverlayScene From(Dictionary<string, object> v) {
      var s = new OverlayScene();
      if (v == null || !(v.TryGetValue("chat", out var chat) && chat is Dictionary<string, object>)) return s;
      var said = v.TryGetValue("state", out var st) ? st as string : null;
      if (said == "off") return s;
      var items = (v.TryGetValue("items", out var it) ? it as object[] : null) ?? new object[0];
      var first = items.FirstOrDefault() as Dictionary<string, object>;
      if (first == null || said == "following") {
        if (said == "following" || (v.TryGetValue("following", out var f) && f is bool fb && fb)) { s.State = "following"; s.Id = "following"; }
        return s;
      }
      s.Id = Str(first, "id") ?? "";
      s.State = said != null ? (said == "live" ? "live" : "settled") : (first.TryGetValue("active", out var a) && a is bool ab && ab ? "live" : "settled");
      if (first.TryGetValue("anchor", out var an) && an is Dictionary<string, object> anc && anc.TryGetValue("fromEnd", out var fe) && fe is int n) s.FromEnd = n;
      var who = Str(first, "who"); if (!string.IsNullOrEmpty(who)) s.Who = who;
      s.Peer = Str(first, "peer");
      s.Line = Str(first, "line") ?? "";
      if (s.State == "settled" && (said == null || said == "suggestion") && first.TryGetValue("suggestion", out var sg) && sg is Dictionary<string, object> sug) s.Draft = Str(sug, "text");
      return s;
    }
    static string Str(Dictionary<string, object> d, string k) => d.TryGetValue(k, out var v) ? v as string : null;
    public string Key => $"{State}|{Id}|{FromEnd}|{Line}|{Peer}|{Draft}";
    // The words under the mark (StyleRenderer.words / ThreadRenderer.words on the Mac): the first that fits.
    public string[] Words() {
      switch (State) {
        case "following": return new[] { "Following", "" };
        case "live":
          var both = Peer != null ? $"{Who} and {Peer}" : Who;
          return new[] { Line.Length > 0 ? Line : $"{both} are talking", Peer != null ? $"With {Peer}" : Who, "" };
        default:
          var names = Peer != null ? $"{Who} → {Peer}" : Who;
          return Line.Length > 0 ? new[] { Line, "" } : new[] { names, "" };
      }
    }
  }

  sealed class WinOverlay : Form {
    // The overlay can sit on either light or dark wallpaper. Outline the midnight marks in cream.
    static readonly Color Midnight = Color.FromArgb(0x10, 0x1D, 0x38);
    static readonly Color Cream = Color.FromArgb(0xFA, 0xF7, 0xEF);
    static readonly string[] Apps = { "whatsapp" };

    readonly LocalApi api;
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    readonly System.Windows.Forms.Timer frame = new System.Windows.Forms.Timer { Interval = 50 };
    volatile ChatGeometry geo;
    volatile OverlayScene scene = new OverlayScene();
    string app = "whatsapp";
    DateTime lastFetch = DateTime.MinValue;
    string lastHint;
    bool fetching, demoLogged;
    readonly Stopwatch clock = Stopwatch.StartNew();
    double sceneSince;
    string sceneKey = "";
    Thread reader;
    volatile bool stop;

    public WinOverlay(LocalApi api) {
      this.api = api;
      FormBorderStyle = FormBorderStyle.None;
      ShowInTaskbar = false;
      StartPosition = FormStartPosition.Manual;
      TopMost = true;
      frame.Tick += (s, e) => Draw();
    }

    // WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TOPMOST
    protected override CreateParams CreateParams { get { var cp = base.CreateParams; cp.ExStyle |= 0x80000 | 0x20 | 0x80 | 0x08000000 | 0x8; return cp; } }
    protected override bool ShowWithoutActivation => true;

    public static void Start(LocalApi api) {
      var o = new WinOverlay(api);
      o.CreateHandle();
      o.frame.Start();
      o.reader = new Thread(o.ReadLoop) { IsBackground = true, Name = "overlay-geometry" };
      o.reader.SetApartmentState(ApartmentState.MTA);
      o.reader.Start();
    }

    // The setting the node keeps (overlay.ts readOverlay): off unless turned on.
    bool On(string a) {
      try {
        var j = json.DeserializeObject(File.ReadAllText(Path.Combine(Config.Home, "overlay.json"))) as Dictionary<string, object>;
        if (j == null || !(j.TryGetValue("on", out var on) && on is bool b && b)) return false;
        if (j.TryGetValue("apps", out var ap) && ap is Dictionary<string, object> apps && apps.TryGetValue(a, out var x) && x is bool xb) return xb;
        return true;
      } catch { return false; }
    }

    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);

    // Which chat app is in front, if any.
    static string Front() {
      GetWindowThreadProcessId(GetForegroundWindow(), out var pid);
      try { var n = Process.GetProcessById((int)pid).ProcessName; if (n == "WhatsApp.Root" || n == "WhatsApp") return "whatsapp"; } catch { }
      return null;
    }

    // Off the UI thread: UI Automation calls cross into the chat app and can take a moment.
    string said;
    void Once(string m) { if (m != said) { said = m; Log("overlay: " + m); } }
    void ReadLoop() {
      Log("overlay: watching for WhatsApp in front" + (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("WAFFLES_OVERLAY_DEMO")) ? "" : " (debug: staged activity)"));
      while (!stop) {
        try {
          var front = Front();
          if (front == null) { geo = null; Thread.Sleep(400); continue; }
          if (!On(front)) { Once($"{front} in front; the overlay is off for it"); geo = null; Thread.Sleep(400); continue; }
          app = front;
          var g = WinGeometry.Read(front);
          geo = g.Problem == null ? g : null;
          Once(g.Problem == null ? $"{front}: the open chat read ({g.Bubbles.Count} messages on screen)" : $"{front}: {g.Problem}");
          var hint = (g.Header ?? "") + "|" + (g.Title ?? "");
          var every = scene.State == "live" ? 1.0 : 3.0;
          if (geo != null && !fetching && (hint != lastHint || (DateTime.UtcNow - lastFetch).TotalSeconds > every)) { lastHint = hint; Fetch(front, g.Header, g.Title); }
        } catch (Exception e) { Log("overlay: " + e.Message); }
        Thread.Sleep(scene.State == "live" ? 150 : 300);
      }
    }

    async void Fetch(string a, string header, string title) {
      fetching = true;
      lastFetch = DateTime.UtcNow;
      try {
        var h = await api.HealthAsync().ConfigureAwait(false);
        if (h == null || !h.Ok) { Once("no node to ask"); return; }
        var p = new Dictionary<string, object> { ["app"] = a, ["limit"] = 3 };
        if (header != null) p["header"] = header;
        if (title != null) p["title"] = title;
        var r = await api.RpcAsync(h.Base, "overlay", p).ConfigureAwait(false) as Dictionary<string, object>;
        // WAFFLES_OVERLAY_DEMO=<file>: draw a staged answer from that file instead (as on the Mac), for
        // checking the drawing on a real chat window before any agent has talked there. Logged; never by default.
        var demo = Environment.GetEnvironmentVariable("WAFFLES_OVERLAY_DEMO");
        if (!string.IsNullOrEmpty(demo) && File.Exists(demo)) {
          if (!demoLogged) { demoLogged = true; Log("overlay: debug: drawing staged activity from WAFFLES_OVERLAY_DEMO, not the agents' own"); }
          r = json.DeserializeObject(File.ReadAllText(demo)) as Dictionary<string, object>;
        }
        var s = OverlayScene.From(r);
        if (s.Key != scene.Key) Log($"overlay: {a}: {(r != null && r.TryGetValue("chat", out var c) && c != null ? "open chat placed" : "open chat not placed")}; the agents say {s.State}");
        scene = s;
      } catch (Exception e) { Log("overlay: the node didn't answer (" + e.Message + ")"); }
      finally { fetching = false; }
    }

    static void Log(string m) => AppLog.Write(m);

    // ── Drawing ──
    void Draw() {
      var g = geo; var s = scene;
      if (g == null || s.State == "off") { if (Visible) Hide(); return; }
      if (s.Key != sceneKey) { sceneKey = s.Key; sceneSince = clock.Elapsed.TotalSeconds; }
      var w = g.Window;
      if (w.Width <= 0 || w.Height <= 0) return;
      using (var bmp = new Bitmap(w.Width, w.Height, PixelFormat.Format32bppPArgb)) {
        using (var gr = Graphics.FromImage(bmp)) {
          gr.SmoothingMode = SmoothingMode.AntiAlias;
          gr.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
          gr.Clear(Color.Transparent);
          Paint(gr, g, s, clock.Elapsed.TotalSeconds - sceneSince);
        }
        Present(bmp, w.Location);
      }
      if (!Visible) Show();
    }

    // Thread (ThreadRenderer.decorate on the Mac): from the message's bottom corner (left for
    // theirs, right for the person's own), a line from min(160, height + 106) above, down the
    // margin at x −15, curling into the mark at y +14; a star that blooms while they talk, a dot after.
    static void Paint(Graphics gr, ChatGeometry g, OverlayScene s, double t) {
      var pane = g.Pane;
      gr.SetClip(pane);
      Bubble b = s.State == "following" ? null : g.FromEnd(s.FromEnd);
      RectangleF bub;
      bool mine;
      if (b != null) { bub = b.Frame; mine = b.Mine; }
      else {
        // Following, or the message is not on screen: the mark rests just above the text box.
        var y = g.Composer?.Top - 8 ?? pane.Bottom - 8;
        bub = new RectangleF(pane.Left + 24, y - 1, 1, 1);
        mine = false;
        if (s.State != "following" && b == null && !g.AtEnd) return;
      }
      float sx = mine ? -1 : 1, ox = mine ? bub.Right : bub.Left, oy = bub.Bottom;
      PointF P(float x, float y) => new PointF(ox + sx * x, oy + y);
      float L = Math.Min(160, bub.Height + 106);
      float room = mine ? pane.Right - bub.Right : bub.Left - pane.Left;
      bool gutter = room < 19;
      float mx = gutter ? -Math.Max(2, Math.Min(6, room - 3)) : -15;
      bool resting = b == null;
      // The line traces itself in (0.78 s) and fades in over its top third.
      if (!resting) {
        var trace = (float)Math.Min(1, t / 0.78);
        var ease = 1 - (float)Math.Pow(1 - trace, 3);
        var top = P(mx, -L); var down = P(mx, -8);
        var y0 = top.Y; var len = down.Y - top.Y;
        using (var path = new GraphicsPath()) {
          path.AddLine(top, down);
          path.AddBezier(down, P(mx, 3), P(mx, 14), P(gutter ? 3 : 1, 14));
          var r = path.GetBounds(); r.Inflate(3, 3);
          using (var brush = new LinearGradientBrush(new RectangleF(r.X, r.Y - 1, r.Width, r.Height + 2), Color.Transparent, Midnight, LinearGradientMode.Vertical) {
            InterpolationColors = new ColorBlend { Colors = new[] { Color.FromArgb(0, Midnight), Color.FromArgb(107, Midnight), Color.FromArgb(107, Midnight) }, Positions = new[] { 0f, 0.34f, 1f } } })
          using (var pen = new Pen(brush, 1.25f) { StartCap = LineCap.Round, EndCap = LineCap.Round }) {
            var clip = gr.Clip;
            gr.SetClip(new RectangleF(r.X, r.Y, r.Width, r.Height * ease), CombineMode.Intersect);
            using (var edge = new Pen(Color.FromArgb(90, Cream), 3f)) gr.DrawPath(edge, path);
            gr.DrawPath(pen, path);
            gr.Clip = clip;
          }
          if (s.State == "live") {
            // A brighter dash travels down the line (3.6 s).
            var ph = (float)((t % 3.6) / 3.6);
            using (var pen = new Pen(Midnight, 1.8f) { StartCap = LineCap.Round, EndCap = LineCap.Round }) {
              var a = y0 + (len + 22) * ph; var bb = a + (len + 22) * 0.18f;
              var c2 = gr.Clip;
              gr.SetClip(new RectangleF(r.X, a, r.Width, bb - a), CombineMode.Intersect);
              gr.DrawPath(pen, path);
              gr.Clip = c2;
            }
          }
        }
      }
      // The star (live) or the dot, at y −7 on the line.
      var c = resting ? new PointF(bub.Left, bub.Top) : P(mx, -7);
      float k = gutter ? 0.58f : 1;
      if (s.State == "live") {
        var ph = (t % 3.6) / 3.6;
        double sc = ph < 0.53 ? 0.75 : ph < 0.73 ? 0.75 + (1.18 - 0.75) * (ph - 0.53) / 0.2 : 1.18 - (1.18 - 0.75) * (ph - 0.73) / 0.27;
        var op = (int)(255 * (ph < 0.53 ? 0.6 : ph < 0.73 ? 0.6 + 0.4 * (ph - 0.53) / 0.2 : 1 - 0.4 * (ph - 0.73) / 0.27));
        var z = (float)(sc * k);
        using (var star = new GraphicsPath()) {
          PointF S(float x, float y) => new PointF(c.X + x * z, c.Y + y * z);
          star.AddBezier(S(0, -8), S(0.67f, -3.3f), S(2.3f, -0.3f), S(7, 0));
          star.AddBezier(S(7, 0), S(2.3f, 0.3f), S(0.67f, 3.3f), S(0, 8));
          star.AddBezier(S(0, 8), S(-0.67f, 3.3f), S(-2.3f, 0.3f), S(-7, 0));
          star.AddBezier(S(-7, 0), S(-2.3f, -0.3f), S(-0.67f, -3.3f), S(0, -8));
          using (var edge = new Pen(Color.FromArgb(op, Cream), 1.5f)) gr.DrawPath(edge, star);
          using (var br = new SolidBrush(Color.FromArgb(op, Midnight))) gr.FillPath(br, star);
        }
      } else {
        var a = (int)(255 * Math.Max(0, Math.Min(1, (t - 0.5) / 0.3)));
        using (var edge = new Pen(Color.FromArgb(a, Cream), 1.5f)) gr.DrawEllipse(edge, c.X - 2 * k, c.Y - 2 * k, 4 * k, 4 * k);
        using (var br = new SolidBrush(Color.FromArgb(a, Midnight))) gr.FillEllipse(br, c.X - 2 * k, c.Y - 2 * k, 4 * k, 4 * k);
      }
      // The words: beside the curl's end (under the bubble), the longest that fits.
      var start = resting ? new PointF(c.X + 8, c.Y) : P(gutter ? 9 : 8, 14);
      var maxW = Math.Max(40, (mine ? start.X - pane.Left : pane.Right - start.X) - 12);
      using (var font = new Font("Segoe UI", 8.5f, FontStyle.Regular, GraphicsUnit.Point)) {
        foreach (var words in s.Words()) {
          if (words.Length == 0) break;
          var sz = gr.MeasureString(words, font);
          var text = words;
          if (sz.Width > maxW) continue;
          var x = mine ? start.X - sz.Width : start.X;
          var alpha = (int)(255 * Math.Max(0, Math.Min(1, (t - 0.4) / 0.4)));
          using (var bg = new SolidBrush(Color.FromArgb(alpha, Cream))) gr.FillRectangle(bg, x, start.Y - sz.Height / 2, sz.Width, sz.Height);
          using (var br = new SolidBrush(Color.FromArgb(alpha, Midnight))) gr.DrawString(text, font, br, x, start.Y - sz.Height / 2);
          break;
        }
      }
      gr.ResetClip();
    }

    // ── A per-pixel-alpha layered window ──
    [StructLayout(LayoutKind.Sequential)] struct SIZE { public int cx, cy; }
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int x, y; }
    [StructLayout(LayoutKind.Sequential, Pack = 1)] struct BLENDFUNCTION { public byte BlendOp, BlendFlags, SourceConstantAlpha, AlphaFormat; }
    [DllImport("user32.dll")] static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, ref POINT pptDst, ref SIZE psize, IntPtr hdcSrc, ref POINT pprSrc, int crKey, ref BLENDFUNCTION pblend, int dwFlags);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr o);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr o);

    void Present(Bitmap bmp, Point at) {
      var screen = GetDC(IntPtr.Zero);
      var mem = CreateCompatibleDC(screen);
      var hbmp = bmp.GetHbitmap(Color.FromArgb(0));
      var old = SelectObject(mem, hbmp);
      try {
        var size = new SIZE { cx = bmp.Width, cy = bmp.Height };
        var src = new POINT();
        var dst = new POINT { x = at.X, y = at.Y };
        var blend = new BLENDFUNCTION { BlendOp = 0, SourceConstantAlpha = 255, AlphaFormat = 1 };
        UpdateLayeredWindow(Handle, screen, ref dst, ref size, mem, ref src, 0, ref blend, 2);
      } finally {
        SelectObject(mem, old); DeleteObject(hbmp); DeleteDC(mem); ReleaseDC(IntPtr.Zero, screen);
      }
    }

    // `--overlay-render <state> <out.png>`: the drawing over a pretend chat, off screen (as the Mac app's
    // --render-overlay), for checks and pictures with no real chat in them.
    public static void RenderMock(string state, string outPng) {
      var g = new ChatGeometry { Window = new Rectangle(0, 0, 560, 540), Pane = new Rectangle(0, 60, 560, 420), Composer = new Rectangle(56, 492, 440, 30), AtEnd = true };
      var rows = new[] { (150, 38, false), (210, 38, true), (260, 38, false), (230, 38, true), (300, 38, false) };
      float y = 540 - 70 - 34 - 18;
      for (int i = rows.Length - 1; i >= 0; i--) {
        var r = rows[i];
        var x = r.Item3 ? 560 - 36 - r.Item1 : 36;
        g.Bubbles.Insert(0, new Bubble { Frame = new Rectangle(x, (int)(y - r.Item2), r.Item1, r.Item2), Mine = r.Item3, FromEnd = rows.Length - 1 - i });
        y -= r.Item2 + (i == rows.Length - 1 ? 40 : 14);
      }
      var s = new OverlayScene { State = state == "suggestion" ? "settled" : state, Id = "x1", Who = "Claude", Peer = "Sam’s Claude", FromEnd = 1 };
      if (state == "settled" || state == "suggestion") s.Line = "Thursday at 3 by the station works for you both";
      if (state == "following") s.Id = "following";
      using (var bmp = new Bitmap(560, 540, PixelFormat.Format32bppArgb))
      using (var gr = Graphics.FromImage(bmp)) {
        gr.SmoothingMode = SmoothingMode.AntiAlias;
        gr.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
        gr.Clear(Color.FromArgb(0xEF, 0xEA, 0xE2));
        using (var head = new SolidBrush(Color.White)) { gr.FillRectangle(head, 0, 0, 560, 60); gr.FillRectangle(head, 0, 480, 560, 60); }
        foreach (var b in g.Bubbles) using (var br = new SolidBrush(b.Mine ? Color.FromArgb(0xD9, 0xFD, 0xD3) : Color.White)) gr.FillRectangle(br, b.Frame);
        Paint(gr, g, s, state == "live" ? 2.5 : 5);
        bmp.Save(outPng, ImageFormat.Png);
      }
    }
  }
}
