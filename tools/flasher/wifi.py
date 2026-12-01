"""The Wi-Fi networks this PC sees, through the WLAN API and netsh (Windows, stdlib only).

The list comes from the WLAN API (wlanapi.dll through ctypes) when it answers: each access point's own security
announcement says whether a Raspberry Pi can join it. netsh cannot tell: it prints "WPA3-Personal" both for a
WPA2/WPA3 network, which a Pi joins, and for a WPA3-only one, which it never joins (the card holds a pre-hashed
key and only WPA2 takes one). Without the API the netsh list is used as it is.

Parsing keys on the English labels netsh prints ("SSID n :", "Signal", "Authentication", "State", "Key Content")
and, where it can, on shape instead of words: any "SSID <n> : name" line (kept verbatim by most localized builds),
any "label : NN%" value as the signal, and any indented "label : value" line of "show profiles" as a profile name.
On a non-English Windows the scan may still come back empty or without auth: the flasher then shows a plain
editable box and the operator types the network name. Never log what saved_password returns.

netsh writes UTF-8 to a pipe (whatever the console code page; checked on Windows 11 under the flasher's own
console-less launch), so the output is decoded as UTF-8 first and as the OEM code page only when it is not.
"""
import ctypes
import os
import re
import subprocess
import time

NETSH = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "netsh.exe")
TIMEOUT = 10  # seconds; a scan normally takes 1-3 s
SSID_RE = re.compile(r"^SSID(?: \d+)?$")
PERCENT_RE = re.compile(r"^(\d+)\s*%$")


def _run(*args) -> str:
    """stdout of 'netsh wlan <args>', '' on any failure (missing netsh, non-zero exit, timeout)."""
    try:
        p = subprocess.run([NETSH, "wlan", *args], capture_output=True, timeout=TIMEOUT,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.SubprocessError):
        return ""
    if p.returncode != 0:
        return ""
    return decode(p.stdout)


def decode(raw: bytes) -> str:
    """netsh's pipe output: UTF-8 (Windows 10/11), else the OEM code page (an older build; accented OEM bytes are
    almost never valid UTF-8, so the first try fails loudly rather than silently)."""
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        try:
            return raw.decode("oem", "replace")
        except LookupError:  # not Windows
            return raw.decode("utf-8", "replace")


def _pairs(text: str):
    """(indent, label, value) for every 'label : value' line, split at the first colon (SSIDs may hold colons).
    The value is what follows the one space after the colon, verbatim: an SSID or a saved password may begin
    or end with a space (validate_cfg then says so instead of a silently different name)."""
    for line in text.rstrip("\n").split("\n"):
        line = line.rstrip("\r")
        if ":" not in line:
            continue
        label, _, value = line.partition(":")
        if value.startswith(" "):
            value = value[1:]
        yield len(line) - len(line.lstrip()), label.strip(), value


def parse_networks(text: str) -> list:
    """[{ssid, signal, auth}] from 'netsh wlan show networks mode=bssid': one entry per SSID with the strongest
    signal across its BSSIDs, hidden (blank) SSIDs dropped, strongest first."""
    nets = {}
    cur = None
    for _, label, value in _pairs(text):
        if SSID_RE.match(label):
            cur = nets.setdefault(value, {"ssid": value, "signal": 0, "auth": ""}) if value.strip() else None
        elif cur is None:
            continue
        elif label == "Authentication":
            cur["auth"] = cur["auth"] or value.strip()
        else:
            m = PERCENT_RE.match(value.strip())  # "Signal : 27%" in any language; "150 (58 %)" does not match
            if m:
                cur["signal"] = max(cur["signal"], int(m.group(1)))
    return sorted(nets.values(), key=lambda n: -n["signal"])


def parse_current_ssid(text: str):
    """The connected SSID from 'netsh wlan show interfaces', None when no adapter is connected. One block per
    adapter (each starts with its Name line); netsh prints an SSID line only while associated, so its presence
    is the localized fallback for 'State : connected'."""
    blocks = [[]]
    for _, label, value in _pairs(text):
        if label == "Name" and blocks[-1]:
            blocks.append([])
        blocks[-1].append((label, value))
    for block in blocks:
        ssid = state = None
        for label, value in block:
            if label == "State":
                state = value.strip()
            elif SSID_RE.match(label) and ssid is None:
                ssid = value if value.strip() else None
        if ssid and (state is None or state.lower() == "connected"):
            return ssid
    return None


def parse_saved_password(text: str):
    """The 'Key Content' value of 'netsh wlan show profile name=X key=clear', else None."""
    for _, label, value in _pairs(text):
        if label == "Key Content":
            return value or None
    return None


def parse_profiles(text: str) -> list:
    """Profile names from 'netsh wlan show profiles': every indented 'label : value' line."""
    return [value for indent, _, value in _pairs(text) if indent and value.strip()]


# ---------------------------------------------------------------- what a Raspberry Pi can join
# 30 Nov 2026: the list offered the router's WPA3-only network (same name as the home network plus an "s", 5 and
# 6 GHz only) and two cards were made for it; their Pis never joined. A Pi (CYW43455 and older) has no 6 GHz radio.
PI_AKMS = {2, 4, 6}  # WPA2-PSK, FT-PSK, PSK-SHA256: what a pre-hashed key can use
WPA3_AKMS = {8, 9, 18, 24, 25}  # SAE, FT-SAE, OWE, SAE-EXT-KEY, FT-SAE-EXT-KEY
ENTERPRISE_AKMS = {1, 3, 5, 11, 12, 13, 22, 23}
RSN_OUI = b"\x00\x0f\xac"
WPA1_IE = b"\x00\x50\xf2\x01"  # the vendor element of the original WPA; its suites use OUI 00-50-F2
SCAN_WAIT = 4.0  # s: WlanScan's documented time for the driver to finish a scan


def _elements(ies: bytes):
    """(id, body) for each information element; a truncated last one is dropped."""
    i = 0
    while i + 2 <= len(ies):
        end = i + 2 + ies[i + 1]
        if end > len(ies):
            return
        yield ies[i], ies[i + 2:end]
        i = end


def _akm_suites(body: bytes, oui: bytes):
    """The AKM suite types under oui that an RSN element body lists (or a WPA element's, past its 4-byte
    header: the same layout), None when it is too short to tell."""
    if len(body) < 8:
        return None
    off = 8 + 4 * int.from_bytes(body[6:8], "little")  # past version, group cipher and the pairwise list
    count = int.from_bytes(body[off:off + 2], "little")
    suites = body[off + 2:off + 2 + 4 * count]
    if len(body) < off + 2 or not count or len(suites) < 4 * count:
        return None
    return {suites[k + 3] for k in range(0, len(suites), 4) if suites[k:k + 3] == oui}


def _security(privacy: bool, ies: bytes):
    """(rsn AKMs, WPA AKMs) of an access point, each None without that element; False when an element is
    too short to read."""
    rsn = wpa = None
    for eid, body in _elements(ies):
        if eid == 48:
            rsn = _akm_suites(body, RSN_OUI)
        elif eid == 221 and body[:4] == WPA1_IE:
            wpa = _akm_suites(body[4:], WPA1_IE[:3])
        else:
            continue
        if (rsn if eid == 48 else wpa) is None:
            return False
    return rsn, wpa


def bss_problem(mhz: int, privacy: bool, ies: bytes) -> str:
    """'' when a Pi with a card from this flasher can join this access point, else why not, in a few words."""
    if mhz >= 5925:
        return "6 GHz only"
    sec = _security(privacy, ies)
    if sec is False:
        return ""  # an element too short to read: not ours to refuse
    rsn, wpa = sec
    if rsn is None and wpa is None:  # neither element: open, or WEP
        return "WEP" if privacy else ""
    rsn, wpa = rsn or set(), wpa or set()
    if rsn & PI_AKMS or 2 in wpa:  # 00-50-F2:02 is the original WPA's PSK
        return ""
    if rsn & WPA3_AKMS:
        return "WPA3 only"
    return "enterprise sign-in" if rsn & ENTERPRISE_AKMS or 1 in wpa else "unsupported security"


def merge_bss(rows) -> list:
    """[{ssid, signal, auth, pi_ok, why, band24}] from (ssid, signal %, MHz, privacy bit, elements) rows: one
    entry per name with its strongest signal, hidden names (blank or zero bytes) dropped, strongest first.
    pi_ok when any of its access points lets a Pi in, otherwise why says what stops it (a 2.4/5 GHz reason
    before "6 GHz only"); band24 when one of those is on 2.4 GHz; auth (Open/Secured) from one a Pi can use."""
    nets = {}
    for ssid, signal, mhz, privacy, ies in rows:
        if not ssid.replace("\x00", "").strip():
            continue
        why = bss_problem(mhz, privacy, ies)
        e = nets.setdefault(ssid, {"ssid": ssid, "signal": 0, "auth": "", "pi_ok": False, "why": why,
                                   "band24": False})
        e["signal"] = max(e["signal"], signal)
        if not e["auth"] or (not why and not e["pi_ok"]):
            e["auth"] = "Open" if _security(privacy, ies) == (None, None) and not privacy else "Secured"
        if not why:
            e["pi_ok"], e["why"] = True, ""
            e["band24"] = e["band24"] or mhz < 2500
        elif not e["pi_ok"] and e["why"] == "6 GHz only":
            e["why"] = why
    return sorted(nets.values(), key=lambda n: -n["signal"])


class _GUID(ctypes.Structure):
    _fields_ = [("data", ctypes.c_uint8 * 16)]


class _IFACE(ctypes.Structure):  # WLAN_INTERFACE_INFO; fixed-width types: the same layout on any OS (tests)
    _fields_ = [("guid", _GUID), ("description", ctypes.c_uint16 * 256), ("state", ctypes.c_uint32)]


class _BSS(ctypes.Structure):  # WLAN_BSS_ENTRY
    _fields_ = [("ssid_len", ctypes.c_uint32), ("ssid", ctypes.c_uint8 * 32), ("phy_id", ctypes.c_uint32),
                ("bssid", ctypes.c_uint8 * 6), ("bss_type", ctypes.c_uint32), ("phy_type", ctypes.c_uint32),
                ("rssi", ctypes.c_int32), ("quality", ctypes.c_uint32), ("in_reg_domain", ctypes.c_uint8),
                ("beacon_period", ctypes.c_uint16), ("timestamp", ctypes.c_uint64),
                ("host_timestamp", ctypes.c_uint64), ("capability", ctypes.c_uint16), ("freq_khz", ctypes.c_uint32),
                ("rates_len", ctypes.c_uint32), ("rates", ctypes.c_uint16 * 126), ("ie_offset", ctypes.c_uint32),
                ("ie_size", ctypes.c_uint32)]


def _api_rows():
    """(ssid, signal %, MHz, privacy bit, elements) for every access point the WLAN API saw lately; None without
    the API (not Windows, the WLAN AutoConfig service stopped). Location off for desktop apps: nothing listed."""
    try:
        api = ctypes.WinDLL("wlanapi.dll")
    except (AttributeError, OSError):
        return None
    version, handle, ifaces = ctypes.c_uint32(), ctypes.c_void_p(), ctypes.c_void_p()
    if api.WlanOpenHandle(2, None, ctypes.byref(version), ctypes.byref(handle)):
        return None
    rows = []
    try:
        if api.WlanEnumInterfaces(handle, None, ctypes.byref(ifaces)) or not ifaces.value:
            return None
        guids = [_IFACE.from_address(ifaces.value + 8 + k * ctypes.sizeof(_IFACE)).guid
                 for k in range(ctypes.c_uint32.from_address(ifaces.value).value)]
        # A fresh scan, not the cache: a router just switched to WPA2/WPA3 must not stay refused (Refresh).
        if sum(not api.WlanScan(handle, ctypes.byref(g), None, None, None) for g in guids):
            time.sleep(SCAN_WAIT)
        for guid in guids:
            bss = ctypes.c_void_p()
            if api.WlanGetNetworkBssList(handle, ctypes.byref(guid), None, 3, False, None, ctypes.byref(bss)):
                continue  # 3: dot11_BSS_type_any
            try:
                for j in range(ctypes.c_uint32.from_address(bss.value + 4).value):
                    addr = bss.value + 8 + j * ctypes.sizeof(_BSS)
                    e = _BSS.from_address(addr)
                    rows.append((bytes(e.ssid[:min(e.ssid_len, 32)]).decode("utf-8", "replace"), e.quality,
                                 e.freq_khz // 1000, bool(e.capability & 0x10),
                                 ctypes.string_at(addr + e.ie_offset, e.ie_size)))
            finally:
                api.WlanFreeMemory(bss)
    finally:
        if ifaces.value:
            api.WlanFreeMemory(ifaces)
        api.WlanCloseHandle(handle, None)
    return rows


def scan_networks() -> list:
    """What this PC sees. From the WLAN API each entry also says whether a Pi can join it (pi_ok, why); netsh's
    list, used when the API gives nothing, does not, and the flasher then offers every network as before."""
    rows = _api_rows()
    if rows:
        return merge_bss(rows)
    return parse_networks(_run("show", "networks", "mode=bssid"))


def current_ssid():
    return parse_current_ssid(_run("show", "interfaces"))


def saved_password(ssid: str):
    if not ssid:
        return None
    # No quotes of our own: subprocess quotes the argument when the name has spaces, and netsh rejects a
    # name that still carries quotes after that ("One or more parameters ... not correct").
    return parse_saved_password(_run("show", "profile", f"name={ssid}", "key=clear"))


def saved_profiles() -> list:
    return parse_profiles(_run("show", "profiles"))
