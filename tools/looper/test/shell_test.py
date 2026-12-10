r"""The shell on a real screen, against a stand-in for the player page (standin.html, standin.js).

    python shell_test.py C:\looper-electron\v45.6.1\electron.exe [folder for the screen grabs]
    python shell_test.py "C:\somewhere\Projection5000 Looper.exe" [folder]       a packaged or installed app

electron.exe runs the app from source (the folder above this one); any other exe is taken to be the app.
Windows only; needs Pillow for the grabs.

For about six and a half minutes the kiosk window covers the screen. The test presses Esc, Tab, Space and
Alt+F4, each one only while a window of the app has the keyboard, so no other program ever gets a key. It
uses its own profile folder and two ports on 127.0.0.1 (the site, and "elsewhere" over TCP and UDP), and kills
what it started. Nothing it asks of the app leaves this computer, also where the app fails the test.

What it shows, each as a line "ok" or "FAIL":
  - the window fills the screen and is black with nothing on it while the page cannot be loaded; while no panel is
    open that holds to the bottom row (no taskbar over the picture)
  - Esc opens the panel above the kiosk window and closes it again, also while the page cannot be loaded; the
    panel's edge is its own square grey border, with no frame of Windows' own around it
  - the app tries again by itself: after a refused connection, an error page and a redirect elsewhere
  - window.looper is as agreed, and the site's page cannot change the display or the login item, or quit
  - a navigation elsewhere, window.open, a fetch, a picture, a frame and a redirect elsewhere are refused; so are
    the ways Electron's webRequest never sees: a WebSocket from a shared worker and from the service worker,
    WebTransport, and a name to look up (a dns-prefetch hint, read from the app's net log). Nothing at all reaches
    the other origin, not a request, a connection or a UDP packet, also when the settings name it as the proxy.
    WebRTC's mDNS is off, a WebRTC connection in the page has no UDP (Chromium's own log says so) and the app
    listens on nothing but this computer's own address while it is open. The connection is made only once mDNS is
    seen to be off, and nothing gathers addresses: either could raise a Windows firewall prompt
  - permissions are refused, except kept storage; so are a download the page starts (no Save dialog) and a paste
    by script
  - a Blob address plays with its sound on and no click, a data: picture loads, a service worker takes the page
  - the page is loaded again after its process dies, after the GPU process dies, after it stops answering (also
    before its load event), and after the site took the request for it and never answered; another page of the
    site that stops answering is left alone (the console's pages wait on a person in confirm(), which looks the
    same), and so are a page of the site still loading after a minute and the page a person went to from it
  - window.close() from the site's page does not end the app: the window and the page come back
  - a second start leaves the one instance; Quit in the panel and Alt+F4 end the app with exit code 0, also
    while the page refuses to be left (beforeunload)
  - a packaged app: its first start turns Start at login on, the panel turns it off, the next start leaves it off
"""
import ctypes
import json
import os
import queue
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import winreg
from ctypes import wintypes
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from PIL import ImageGrab

HERE = Path(__file__).resolve().parent
APP = HERE.parent
APP_ID = "com.mattbrown.projection5000.looper"   # lib.js: the name of the Start at login entry
RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
VK_TAB, VK_MENU, VK_ESCAPE, VK_SPACE, VK_F4 = 0x09, 0x12, 0x1B, 0x20, 0x73
WHITE_PAGE = b'<body style="background:#fff">'  # an answer that must never be seen: it would turn the screen white
SW = b"""self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
// The page runs this as a shared worker too. Either kind opens a WebSocket to the address it is sent and
// answers how that ended.
const socket = (address) => new Promise((done) => {
  const ws = new WebSocket(address);
  ws.onopen = () => done('open');
  ws.onerror = () => done('error');
});
self.addEventListener('message', (e) => e.waitUntil(socket(e.data).then((end) => e.source.postMessage(end))));
self.addEventListener('connect', (e) => {
  const port = e.ports[0];
  port.onmessage = (m) => socket(m.data).then((end) => port.postMessage(end));
});
"""
# Another page of the site: once it has loaded it says it is there and stops answering, as a console page does
# while confirm() waits
OTHER_PAGE = b"""<body style="background:#000"><script>
onload = () => setTimeout(() => fetch('/report', { method: 'POST', body: '{"other": true}' }).then(() => { for (;;); }), 500);
</script>"""
# The page of the site a person leaves for that one while it still loads (a picture that never comes). It loads
# for longer than the app gives a load of the player page (60 s) and is left alone; the load left behind has not
# failed, and nothing loads the player page over the one the person went to
LEAVING_PAGE = b"""<body style="background:#000"><img src="/never" alt="">
<script>setTimeout(() => { location.href = '/other'; }, 65000);</script>"""
# A player page that hangs in its head, before its load event: it takes no new load
HEAD_HANG_PAGE = b"""<head><script>for (;;);</script></head>"""

user32 = ctypes.windll.user32
user32.GetForegroundWindow.restype = wintypes.HWND

reports = queue.Queue()   # what the stand-in page posted
elsewhere = []            # whatever reached the other origin: a connection, a request, a UDP packet
site = {"broken": False, "stall": False, "head_hang": False, "next": b"", "elsewhere": 0, "plays": 0}   # plays: requests for /play
failures = []


def check(name, ok, detail=""):
    print(("ok    " if ok else "FAIL  ") + name + (f"   [{detail}]" if detail and not ok else ""), flush=True)
    if not ok:
        failures.append(name)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def answer(self, status, body=b"", kind="text/html", location=None):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if location:
            self.send_header("Location", location)
        self.end_headers()
        self.wfile.write(body)


class Site(Handler):
    """The one origin the app may show."""
    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/play":
            site["plays"] += 1
            if site["stall"]:
                site["stall"] = False
                time.sleep(300)   # taken and never answered: the app has to give up on it and ask again
            elif site["head_hang"]:
                site["head_hang"] = False
                self.answer(200, HEAD_HANG_PAGE)
            elif site["broken"]:
                self.answer(500, WHITE_PAGE + b"broken")
            else:
                self.answer(200, (HERE / "standin.html").read_bytes())
        elif path == "/other":
            self.answer(200, OTHER_PAGE)
        elif path == "/leaving":
            self.answer(200, LEAVING_PAGE)
        elif path == "/never":
            time.sleep(300)
        elif path == "/standin.js":
            self.answer(200, (HERE / "standin.js").read_bytes(), "text/javascript")
        elif path == "/sw.js":
            self.answer(200, SW, "text/javascript")
        elif path == "/clip.mp4":
            self.answer(200, (APP / "smoke.mp4").read_bytes(), "video/mp4")
        elif path == "/redirect":
            self.answer(302, location=f"http://127.0.0.1:{site['elsewhere']}/redirected")
        elif path == "/next":
            next_, site["next"] = site["next"], b""
            self.answer(200, next_, "text/plain")
        else:
            self.answer(404)

    def do_POST(self):
        reports.put(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        self.answer(200)


class Elsewhere(Handler):
    """Another origin: nothing may ever arrive here, not even a connection."""
    def setup(self):
        elsewhere.append("a connection")
        super().setup()

    def do_GET(self):
        elsewhere.append(self.path)
        self.answer(200, WHITE_PAGE + b"elsewhere")


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def serve(handler, port):
    server = ThreadingHTTPServer(("127.0.0.1", port), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def hear_udp(port):
    """The other origin over UDP: QUIC from WebTransport would arrive here."""
    heard = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    heard.bind(("127.0.0.1", port))

    def run():
        while True:
            elsewhere.append("a UDP packet starting " + heard.recv(2048)[:4].hex())

    threading.Thread(target=run, daemon=True).start()


def windows(pid):
    """The visible windows of a process, as (handle, (left, top, right, bottom)), front to back."""
    found = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def each(hwnd, _):
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        rect = wintypes.RECT()
        # 9: the frame as drawn. GetWindowRect adds the unseen border a frameless window keeps for resizing.
        ctypes.windll.dwmapi.DwmGetWindowAttribute(wintypes.HWND(hwnd), 9, ctypes.byref(rect), ctypes.sizeof(rect))
        if owner.value == pid and user32.IsWindowVisible(hwnd) and rect.right > rect.left:
            found.append((hwnd, (rect.left, rect.top, rect.right, rect.bottom)))
        return True

    user32.EnumWindows(each, 0)
    return found


def wait(what, seconds):
    """What `what()` returns once it is true, or its last falsy answer after `seconds`."""
    end = time.monotonic() + seconds
    while True:
        got = what()
        if got or time.monotonic() > end:
            return got
        time.sleep(0.1)


def press(pid, *keys):
    """Press keys together, into the app only: False, and no key at all, unless one of its windows has the keyboard."""
    front = wait(lambda: user32.GetForegroundWindow() in [h for h, _ in windows(pid)], 3)
    if not front:
        return False
    for key in keys:
        user32.keybd_event(key, 0, 0, 0)
    for key in reversed(keys):
        user32.keybd_event(key, 0, 2, 0)   # 2: key up
    time.sleep(0.3)
    return True


def brightest(image, box):
    """0 for a black area of a grab, 255 where something white is in it."""
    return image.crop(box).convert("L").getextrema()[1]


def edge(image, box):
    """The colours of the 1 px ring just inside box."""
    left, top, right, bottom = box
    return ({image.getpixel((x, y)) for x in range(left, right) for y in (top, bottom - 1)}
            | {image.getpixel((x, y)) for x in (left, right - 1) for y in range(top, bottom)})


def next_report(seconds):
    try:
        return reports.get(timeout=seconds)
    except queue.Empty:
        return None


def powershell(command):
    return subprocess.run(["powershell", "-NoProfile", "-Command", command], capture_output=True, text=True).stdout


def listening(pid):
    """What the app and the processes it started hold open on an address other than this computer's own: every
    UDP socket, and every TCP socket that waits for connections. Where the exe has no firewall rule yet, the
    first of them puts a Windows prompt over the picture."""
    lines = powershell(
        f"$ids = @({pid}) + @((Get-CimInstance Win32_Process -Filter 'ParentProcessId={pid}').ProcessId); "
        "Get-NetUDPEndpoint | Where-Object { $ids -contains $_.OwningProcess } | ForEach-Object { \"udp $($_.LocalAddress) $($_.LocalPort)\" }; "
        "Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $ids -contains $_.OwningProcess } "
        "| ForEach-Object { \"tcp $($_.LocalAddress) $($_.LocalPort)\" }").splitlines()
    return [line for line in lines if line.strip() and line.split()[1] not in ("127.0.0.1", "::1")]


def login_entry():
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as key:
            return winreg.QueryValueEx(key, APP_ID)[0]
    except FileNotFoundError:
        return None


def main():
    exe = Path(sys.argv[1]).resolve()
    packaged = exe.name.lower() != "electron.exe"
    shots = Path(sys.argv[2] if len(sys.argv) > 2 else tempfile.mkdtemp(prefix="looper-shots-"))
    shots.mkdir(parents=True, exist_ok=True)
    profile = Path(tempfile.mkdtemp(prefix="looper-profile-"))
    port, site["elsewhere"] = free_port(), free_port()
    command = [str(exe)] + ([] if packaged else [str(APP)]) + [f"--user-data-dir={profile}"]
    env = dict(os.environ, LOOPER_URL=f"http://127.0.0.1:{port}/play?elsewhere={site['elsewhere']}")
    screen = (0, 0, user32.GetSystemMetrics(0), user32.GetSystemMetrics(1))
    # The grabs are judged to the bottom row, but for the corner where a machine whose Windows is not activated
    # says so over every window. While the panel has the keyboard Windows shows the taskbar over the bottom of the
    # picture (the kiosk window is not the active one), so grabs with the panel open leave out the bottom 160 rows.
    corner = (screen[2] - 520, screen[3] - 160, screen[2], screen[3])
    taskbar = (0, screen[3] - 160, screen[2], screen[3])
    mark = (0, 0, 100, 100)   # the stand-in page's white square
    log = open(shots / "app.log", "w")
    netlog = shots / "netlog.json"   # Chromium's own account of what the app asked of the network
    chromium = shots / "chromium.log"   # and its log, with the line on how WebRTC may route
    if packaged and login_entry():
        raise SystemExit(f"{APP_ID} is already a login item on this account ({login_entry()}): not touching it")

    def shows(name, *white, panel=False):
        """Grab the screen: every box in `white` has white in it, and everything else is black."""
        image = ImageGrab.grab()
        image.save(shots / f"{name}.png")
        found = all(brightest(image, box) == 255 for box in white)
        for box in white + (corner,) + ((taskbar,) if panel else ()):
            image.paste((0, 0, 0), box)
        return found and brightest(image, screen) == 0

    def start(*more):
        return subprocess.Popen(command + list(more), env=env, stdout=log, stderr=subprocess.STDOUT)

    def kill(app):
        subprocess.run(["taskkill", "/PID", str(app.pid), "/T", "/F"], capture_output=True)

    def ended(app):
        """The app's exit code, or None when it is still running after 10 seconds."""
        try:
            return app.wait(10)
        except subprocess.TimeoutExpired:
            return None

    def panel_of(app):
        """The panel's rectangle while it is open: the app's window that is not the kiosk window."""
        rects = [r for _, r in windows(app.pid) if r != screen]
        return rects[0] if rects else None

    def centred(rect):
        return bool(rect) and abs(rect[0] + rect[2] - screen[2]) <= 2 and abs(rect[1] + rect[3] - screen[3]) <= 2

    app = start(f"--log-net-log={netlog}", "--enable-logging=file", f"--log-file={chromium}",
                "--vmodule=peer_connection_dependency_factory=3")
    try:
        # ---- nothing is listening yet: the page cannot be loaded ----
        first = wait(lambda: windows(app.pid), 20)
        check("the app opens one window, and it fills the screen", [r for _, r in first] == [screen], str(first))
        time.sleep(3)
        check("the window is black with nothing on it while the page cannot be loaded", shows("1-cannot-load"))
        check("Esc reaches the app while the page cannot be loaded", press(app.pid, VK_ESCAPE))
        rect = wait(lambda: panel_of(app), 5)
        time.sleep(1.5)
        check("Esc opens the panel, above the kiosk window", centred(rect) and shows("2-panel-cannot-load", rect, panel=True),
              str(rect))
        # Windows 11 frames and rounds a window with a caption, in the accent colour under Electron 45: the edge of the
        # panel as drawn must be its border (#727272), with the black window right outside it
        drawn, outside = ImageGrab.grab(), rect and (rect[0] - 1, rect[1] - 1, rect[2] + 1, rect[3] + 1)
        check("the panel's edge is its own square grey border, with no frame of Windows' own around it",
              bool(rect) and edge(drawn, rect) == {(114, 114, 114)} and edge(drawn, outside) == {(0, 0, 0)},
              rect and f"edge {sorted(edge(drawn, rect))[:4]}, outside {sorted(edge(drawn, outside))[:4]}")
        press(app.pid, VK_ESCAPE)
        check("Esc closes the panel", wait(lambda: not panel_of(app), 5))
        check("and the window is black again, to the bottom row", wait(lambda: shows("3-panel-closed"), 3))

        # ---- the site comes up ----
        serve(Elsewhere, site["elsewhere"])
        hear_udp(site["elsewhere"])
        serve(Site, port)
        hello = next_report(30)
        check("the app tries again by itself until the page loads", bool(hello))
        hello = hello or {}
        check("the page ran to its end", "error" not in hello, hello.get("error", ""))
        check("window.looper has the six agreed members", hello.get("looper") == [
            "getState:function", "platform:string", "quit:function", "setDisplay:function", "setOpenAtLogin:function",
            "version:string"], str(hello.get("looper")))
        check("platform is win32 and version is 1.0.0", (hello.get("platform"), hello.get("version")) == ("win32", "1.0.0"))
        state = hello.get("state") or {}
        ids = [d.get("id") for d in state.get("displays", [])]
        check("getState lists the displays, the one the window is on, and Start at login",
              [d.get("label") for d in state.get("displays", [])][:1] == [f"1: {screen[2]} x {screen[3]}"]
              and all(isinstance(i, int) for i in ids) and state.get("display") in ids
              and state.get("openAtLogin") is packaged, str(state))
        check("the site's page cannot change the display or the login item",
              hello.get("setDisplayKnown") == hello.get("setDisplayUnknown") == hello.get("setOpenAtLogin") == state)
        saved = json.loads((profile / "looper.json").read_text()) if (profile / "looper.json").exists() else {}
        check("and nothing it asked for was remembered", saved == ({"loginSet": True} if packaged else {}), str(saved))
        check("window.open is refused", hello.get("open") == ["null", "null", "null"], str(hello.get("open")))
        check("a fetch, a redirected fetch and a picture from elsewhere are refused",
              (hello.get("fetch"), hello.get("redirectedFetch"), hello.get("picture")) == ("TypeError", "TypeError", "error"))
        sockets = (hello.get("sharedWorkerSocket"), hello.get("serviceWorkerSocket"))
        check("a shared worker and the service worker each tried a WebSocket elsewhere, and it failed", sockets == ("error", "error"),
              str(sockets))
        check("permissions are refused", (hello.get("notifications"), hello.get("geolocation"), hello.get("geolocationQuery"))
              == ("denied", 1, "denied"), str([hello.get(k) for k in ("notifications", "geolocation", "geolocationQuery")]))
        check("kept storage is granted", (hello.get("persist"), hello.get("persisted")) == (True, True))
        check("the page cannot paste by script", hello.get("paste") is False, str(hello.get("paste")))
        check("a Blob address plays with its sound on and no click", hello.get("play") == "resolved"
              and hello.get("playing") == {"muted": False, "moved": True, "pictures": True}, str(hello.get("playing")))
        check("a data: picture loads and a service worker takes the page",
              hello.get("dataPicture") == "loaded" and hello.get("worker") in ("activating", "activated"))
        time.sleep(2)   # by now it has tried to navigate elsewhere
        check("a download the page started by itself is refused: no Save dialog", [r for _, r in windows(app.pid)] == [screen],
              str(windows(app.pid)))
        check("a navigation elsewhere is refused: the page is still on the screen", shows("4-page", mark))
        # WebRTC, with no peer, and only once the page's processes show that WebRTC's mDNS is off: it listens on
        # UDP 5353 on every network as soon as a page makes a connection, which is the socket that puts a firewall
        # prompt over the picture. No gathering either: it binds sockets of its own on every network.
        renderers = powershell(f"(Get-CimInstance Win32_Process -Filter 'ParentProcessId={app.pid}' | Where-Object "
                               "{ $_.CommandLine -like '*--type=renderer*' }).CommandLine").splitlines()
        mdns_off = bool(renderers) and all(re.search(r"--disable-features=\S*\bWebRtcHideLocalIpsWithMdns\b", line)
                                           for line in renderers)
        check("WebRTC's mDNS is off in the page's processes", mdns_off, f"{len(renderers)} renderer processes")
        if mdns_off:
            site["next"] = b"rtc"   # the page makes a connection, with no offer: Chromium logs how it may route
            next_report(10)
            routing = [line for line in (chromium.read_text(errors="replace") if chromium.exists() else "").splitlines()
                       if "WebRTC routing preferences" in line]
            check("WebRTC in the site's page has no UDP and no list of this computer's networks (Chromium's log)",
                  bool(routing) and all("multiple_routes: 0, nonproxied_udp: 0" in line for line in routing),
                  routing[0] if routing else "no such line in the log")
        heard = listening(app.pid)
        check("the app listens on nothing but this computer's own address, with the page's connection open", heard == [], str(heard))
        check("a second start ends by itself and leaves one window", subprocess.run(command, env=env, timeout=30).returncode == 0
              and len(windows(app.pid)) == 1)

        # ---- the page stops loading, in three ways, and comes back each time ----
        site["broken"], site["next"] = True, b"reload"
        time.sleep(4)
        check("an error page in place of the player is not shown", shows("5-error-page"))
        site["broken"] = False
        again = next_report(20)
        check("and the app tries again", bool(again))
        check("the service worker has the page from its second load on", bool(again) and again.get("controlledAtStart") is True)
        site["next"] = b"redirect"
        time.sleep(4)
        check("a redirect elsewhere is not followed", shows("6-redirect"))
        check("and the app goes back to the page", bool(next_report(20)))
        # A page of the site still loading after 65 s is left alone, and so is the page it is left for, which stops
        # answering: a console page waiting on a person in confirm() looks the same. Its process is ended next, and
        # the app goes back to the player page.
        plays = site["plays"]
        site["next"] = b"other"
        other = next_report(80)
        time.sleep(70)
        check("a page of the site still loading after 65 s, and the page after it that stops answering, are left alone",
              bool(other and other.get("other")) and next_report(0.1) is None and site["plays"] == plays,
              f"there: {bool(other)}, the player page asked for {site['plays'] - plays} times")
        killed = powershell(f"Get-CimInstance Win32_Process -Filter 'ParentProcessId={app.pid}' | Where-Object {{ $_.CommandLine -like "
                            "'*--type=renderer*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $_.ProcessId }").split()
        check("the page is loaded again after its process died", bool(killed) and bool(next_report(20)), f"killed {killed}")
        # A display driver that resets ends the GPU process: the video on screen fails with it, and the page goes on answering
        killed = powershell(f"Get-CimInstance Win32_Process -Filter 'ParentProcessId={app.pid}' | Where-Object {{ $_.CommandLine -like "
                            "'*--type=gpu-process*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $_.ProcessId }").split()
        check("the page is loaded again after the GPU process died", bool(killed) and bool(next_report(20)), f"killed {killed}")
        site["next"] = b"hang"
        hanging = next_report(10)
        began = time.monotonic()
        back = next_report(120)
        check("the page is loaded again after it stopped answering", bool(hanging and hanging.get("hanging") and back),
              f"{time.monotonic() - began:.0f} s")
        print(f"      (back {time.monotonic() - began:.0f} s after it hung)")
        site["stall"], site["next"] = True, b"reload"   # the site takes the request for the page and never answers
        began = time.monotonic()
        back = next_report(100)
        check("a load the site never answers is made again", bool(back) and time.monotonic() - began < 80,
              f"{time.monotonic() - began:.0f} s")
        print(f"      (back {time.monotonic() - began:.0f} s after the site stopped answering)")
        site["head_hang"], site["next"] = True, b"reload"   # the next page hangs in its head, before its load event
        began = time.monotonic()
        back = next_report(100)
        check("a page that hangs before its load event is loaded again", bool(back) and time.monotonic() - began < 80,
              f"{time.monotonic() - began:.0f} s")
        print(f"      (back {time.monotonic() - began:.0f} s after it hung before its load event)")
        check("nothing at all reached the other origin: no request, no connection, no UDP packet", elsewhere == [],
              str(sorted(set(elsewhere))))

        # ---- the panel over the page, which from here on refuses to be left ----
        site["next"] = b"veto"
        vetoed = next_report(10)
        press(app.pid, VK_ESCAPE)
        rect = wait(lambda: panel_of(app), 5)
        time.sleep(1.5)
        check("Esc opens the panel above the page", centred(rect) and shows("7-panel-over-page", mark, rect, panel=True), str(rect))
        if packaged:
            entry = login_entry()
            check("the first start turned Start at login on, for this exe", (entry or "").strip('"').lower() == str(exe).lower())
            print(f"      (the Run value: {entry})")
            press(app.pid, VK_TAB)
            press(app.pid, VK_TAB)
            press(app.pid, VK_SPACE)
            check("the panel's checkbox turns it off", wait(lambda: login_entry() is None, 5), str(login_entry()))
            shows("8-panel-login-off")
            press(app.pid, VK_TAB)
        else:
            for _ in range(3):
                press(app.pid, VK_TAB)
        shows("9-panel-quit-focused")
        press(app.pid, VK_SPACE)
        code = ended(app)
        check("Quit in the panel ends the app with exit code 0, though the page refuses to be left", bool(vetoed) and code == 0,
              f"veto set: {bool(vetoed)}, exit code {code}")
        kill(app)   # had it not ended, the next start would find it running and leave
        asked = netlog.read_text(errors="replace") if netlog.exists() else ""
        check("the name in the page's dns-prefetch hint was not looked up", bool(asked) and "looper-test-prefetch" not in asked,
              f"net log: {len(asked)} characters")

        # ---- a later start, with a proxy named as the computer's settings may name one: the other origin ----
        app = start(f"--proxy-server=127.0.0.1:{site['elsewhere']}", "--proxy-bypass-list=<-loopback>")
        hello = next_report(30) or {}
        if packaged:
            check("a later start leaves Start at login off", login_entry() is None and (hello.get("state") or {}).get("openAtLogin") is False)
        check("the page loads at the next start", "looper" in hello)
        site["next"] = b"close"
        again = next_report(20)
        check("window.close() from the site's page does not end the app: the window and the page are back",
              bool(again) and app.poll() is None and [r for _, r in windows(app.pid)] == [screen],
              f"page back: {bool(again)}, exit code {app.poll()}, windows {windows(app.pid)}")
        site["next"] = b"veto"
        vetoed = next_report(10)
        pressed = press(app.pid, VK_MENU, VK_F4)
        code = ended(app)
        check("Alt+F4 ends the app with exit code 0, though the page refuses to be left", bool(vetoed) and pressed and code == 0,
              f"veto set: {bool(vetoed)}, Alt+F4 pressed: {pressed}, exit code {code}")
        check("the proxy was not used: still nothing reached the other origin", elsewhere == [], str(sorted(set(elsewhere))))
    finally:
        kill(app)
        if packaged and (login_entry() or "").strip('"').lower() == str(exe).lower():
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as key:
                winreg.DeleteValue(key, APP_ID)
        log.close()
        shutil.rmtree(profile, ignore_errors=True)

    print(f"\n{'FAILED: ' + str(len(failures)) if failures else 'all ok'}   grabs, app.log, netlog.json and chromium.log in {shots}")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
