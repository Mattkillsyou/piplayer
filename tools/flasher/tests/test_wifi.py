import ctypes
import subprocess
import sys

import pytest

import wifi


def _rsn(*akms, caps=0x80):
    """An RSN element: version 1, CCMP group and pairwise cipher, the given 00-0F-AC AKM types, capabilities
    (0x80 protected frames capable, 0xC0 required)."""
    body = (b"\x01\x00" + b"\x00\x0f\xac\x04" + b"\x01\x00" + b"\x00\x0f\xac\x04" + len(akms).to_bytes(2, "little")
            + b"".join(b"\x00\x0f\xac" + bytes([a]) for a in akms) + caps.to_bytes(2, "little"))
    return bytes([48, len(body)]) + body


# The original WPA: vendor element 00-50-F2 type 1 with TKIP and PSK (AKM 2), or 802.1X (AKM 1).
WPA1 = bytes([221, 22]) + b"\x00\x50\xf2\x01\x01\x00" + b"\x00\x50\xf2\x02\x01\x00\x00\x50\xf2\x02\x01\x00\x00\x50\xf2\x02"
WPA1_EAP = WPA1[:-1] + b"\x01"

# Captured from 'netsh wlan show networks mode=bssid' (trailing spaces as netsh prints them).
SCAN = """\
Interface name : Wi-Fi
There are 4 networks currently visible.

SSID 1 : Verizon_JVM7TM
    Network type            : Infrastructure
    Authentication          : WPA2-Personal
    Encryption              : CCMP
    BSSID 1                 : 58:96:71:1e:0d:aa
         Signal             : 3%
         Radio type         : 802.11n
         Band               : 2.4 GHz
         Channel            : 11
         Basic rates (Mbps) : 1 2 5.5 11
         Other rates (Mbps) : 6 9 12 18 24 36 48 54

SSID 2 : 2065 S.Hobart #2
    Network type            : Infrastructure
    Authentication          : WPA2-Personal
    Encryption              : CCMP
    BSSID 1                 : 82:2a:a8:ad:ea:15
         Signal             : 9%
         Radio type         : 802.11n
         Band               : 2.4 GHz
         Channel            : 1
         Bss Load:
             Connected Stations:         1
             Channel Utilization:        150 (58 %)
             Medium Available Capacity:  31250 (1000000 us/s)
    BSSID 2                 : f6:9f:c2:72:81:ac
         Signal             : 27%
         Radio type         : 802.11ac
         Band               : 5 GHz
         Channel            : 36
    BSSID 3                 : f6:9f:c2:71:81:ac
         Signal             : 30%
         Radio type         : 802.11n
         Band               : 2.4 GHz
         Channel            : 6

SSID 3 :
    Network type            : Infrastructure
    Authentication          : WPA2-Personal
    Encryption              : CCMP
    BSSID 1                 : 12:34:56:78:9a:bc
         Signal             : 99%

SSID 4 : Cafe: Free WiFi
    Network type            : Infrastructure
    Authentication          : Open
    Encryption              : None
    BSSID 1                 : 22:34:56:78:9a:bc
         Signal             : 60%
"""

EMPTY_SCAN = """\
Interface name : Wi-Fi
There are 0 networks currently visible.

"""

CONNECTED = """\

There is 1 interface on the system:

    Name                   : Wi-Fi
    Description            : RZ616 Wi-Fi 6E 160MHz
    GUID                   : 33743506-4ee8-4517-9fde-57f69134f23f
    Physical address       : bc:f4:d4:82:52:e9
    Interface type         : Primary
    State                  : connected
    SSID                   : 2065 S.Hobart #2
    BSSID                  : f6:9f:c2:72:81:ac
    Network type           : Infrastructure
    Radio type             : 802.11ac
    Authentication         : WPA2-Personal
    Cipher                 : CCMP
    Connection mode        : Auto Connect
    Band                   : 5 GHz
    Channel                : 36
    Receive rate (Mbps)    : 866.7
    Transmit rate (Mbps)   : 866.7
    Signal                 : 27%
    Profile                : 2065 S.Hobart #2

    Hosted network status  : Not available
"""

DISCONNECTED = """\

There is 1 interface on the system:

    Name                   : Wi-Fi
    Description            : RZ616 Wi-Fi 6E 160MHz
    GUID                   : 33743506-4ee8-4517-9fde-57f69134f23f
    Physical address       : bc:f4:d4:82:52:e9
    Interface type         : Primary
    State                  : disconnected
    Radio status           : Hardware On
                             Software On

    Hosted network status  : Not available
"""

PROFILE = """\

Profile Venue on interface Wi-Fi:
=======================================================================

Applied: All User Profile

Profile information
-------------------
    Version                : 1
    Type                   : Wireless LAN
    Name                   : Venue
    Control options        :
        Connection mode    : Connect automatically
        Network broadcast  : Connect only if this network is broadcasting
        AutoSwitch         : Do not switch to other networks
        MAC Randomization  : Disabled

Connectivity settings
---------------------
    Number of SSIDs        : 1
    SSID name              : "Venue"
    Network type           : Infrastructure
    Radio type             : [ Any Radio Type ]
    Vendor extension          : Not present

Security settings
-----------------
    Authentication         : WPA2-Personal
    Cipher                 : CCMP
    Authentication         : WPA2-Personal
    Cipher                 : GCMP
    Security key           : Present
    Key Content            : p4ss: word 1

Cost settings
-------------
    Cost                   : Unrestricted
"""

PROFILES = """\

Profiles on interface Wi-Fi:

Group policy profiles (read only)
---------------------------------
    <None>

User profiles
-------------
    All User Profile     : daddeero
    All User Profile     : ghosts in the wifi
    All User Profile     : ghost in the wifi

"""


def test_parse_networks_dedupes_bssids_drops_hidden_and_sorts_by_signal():
    nets = wifi.parse_networks(SCAN)
    assert nets == [{"ssid": "Cafe: Free WiFi", "signal": 60, "auth": "Open"},
                    {"ssid": "2065 S.Hobart #2", "signal": 30, "auth": "WPA2-Personal"},
                    {"ssid": "Verizon_JVM7TM", "signal": 3, "auth": "WPA2-Personal"}]


def test_parse_networks_empty_and_garbage():
    assert wifi.parse_networks(EMPTY_SCAN) == []
    assert wifi.parse_networks("") == []
    assert wifi.parse_networks("The Wireless AutoConfig Service (wlansvc) is not running.\n") == []


def test_parse_networks_tolerates_localized_labels():
    """A German-ish dump keeps the 'SSID n :' shape and the 'NN%' value; the auth label is not recognised."""
    text = "Schnittstellenname : WLAN\n\nSSID 1 : Buero\n    Netzwerktyp : Infrastruktur\n" \
           "    Authentifizierung : WPA2-Personal\n    BSSID 1 : 00:11:22:33:44:55\n         Signal : 71%\n"
    assert wifi.parse_networks(text) == [{"ssid": "Buero", "signal": 71, "auth": ""}]


def test_parse_current_ssid():
    assert wifi.parse_current_ssid(CONNECTED) == "2065 S.Hobart #2"
    assert wifi.parse_current_ssid(DISCONNECTED) is None
    assert wifi.parse_current_ssid("") is None
    # A localized State value is unknown; the SSID line only exists while associated, so it decides.
    assert wifi.parse_current_ssid("    Status : verbunden\n    SSID : Buero\n") == "Buero"
    assert wifi.parse_current_ssid("    Status : getrennt\n") is None


def test_parse_saved_password_and_profiles():
    assert wifi.parse_saved_password(PROFILE) == "p4ss: word 1"
    assert wifi.parse_saved_password(PROFILE.replace("Key Content            : p4ss: word 1\n", "")) is None
    assert wifi.parse_saved_password("") is None
    assert wifi.parse_profiles(PROFILES) == ["daddeero", "ghosts in the wifi", "ghost in the wifi"]
    assert wifi.parse_profiles("\nProfiles on interface Wi-Fi:\n\nUser profiles\n-------------\n    <None>\n") == []


def test_bss_problem_says_whether_a_pi_can_join():
    """Read from the home router on 30 Nov 2026: "ghost in the wifi" offers WPA2 and WPA3 (a Pi joins with its
    pre-hashed key), "ghosts in the wifi" only WPA3 with protected frames required (a Pi never joins)."""
    assert wifi.bss_problem(2457, True, _rsn(2, 8)) == ""
    assert wifi.bss_problem(5240, True, _rsn(2, 8)) == ""
    assert wifi.bss_problem(5240, True, _rsn(8, caps=0xC0)) == "WPA3 only"
    assert wifi.bss_problem(5240, True, _rsn(24)) == "WPA3 only"  # SAE-EXT-KEY (Wi-Fi 7)
    assert wifi.bss_problem(5240, True, _rsn(18)) == "WPA3 only"  # OWE, "enhanced open"
    assert wifi.bss_problem(6375, True, _rsn(2, 8)) == "6 GHz only"  # no Pi has a 6 GHz radio
    assert wifi.bss_problem(2412, True, _rsn(6)) == ""  # PSK-SHA256
    assert wifi.bss_problem(2412, True, _rsn(1)) == "enterprise sign-in"
    assert wifi.bss_problem(2412, True, _rsn(99)) == "unsupported security"
    assert wifi.bss_problem(2412, False, b"") == ""  # open
    assert wifi.bss_problem(2412, True, b"") == "WEP"
    assert wifi.bss_problem(2412, True, WPA1) == ""
    assert wifi.bss_problem(2412, True, WPA1_EAP) == "enterprise sign-in"  # WPA (1) Enterprise
    assert wifi.bss_problem(2412, True, _rsn(1) + WPA1_EAP) == "enterprise sign-in"  # WPA/WPA2 Enterprise
    assert wifi.bss_problem(2412, True, _rsn(8) + WPA1) == ""  # an old WPA-PSK side still lets the Pi in
    assert wifi.bss_problem(2412, True, bytes([48, 4, 1, 0, 0, 0x0F])) == ""  # unreadable RSN: not refused
    assert wifi.bss_problem(2412, True, _rsn()) == ""  # no AKM listed: not refused


def test_merge_bss_one_entry_per_name_with_the_reason_that_counts():
    rows = [("ghost in the wifi", 77, 2457, True, _rsn(2, 8)), ("ghost in the wifi", 84, 2427, True, _rsn(2, 8)),
            ("ghost in the wifi", 18, 6375, True, _rsn(8, caps=0xC0)),
            ("ghosts in the wifi", 69, 6375, True, _rsn(8, caps=0xC0)),  # 6 GHz first: the 5 GHz reason wins
            ("ghosts in the wifi", 79, 5240, True, _rsn(8, caps=0xC0)),
            ("", 99, 2412, True, _rsn(2)), ("\x00" * 8, 98, 2412, True, _rsn(2)),  # hidden: blank or zero bytes
            ("Home-5G", 70, 5180, True, _rsn(2)), ("Cafe", 40, 2412, False, b"")]
    assert wifi.merge_bss(rows) == [
        {"ssid": "ghost in the wifi", "signal": 84, "auth": "Secured", "pi_ok": True, "why": "", "band24": True},
        {"ssid": "ghosts in the wifi", "signal": 79, "auth": "Secured", "pi_ok": False, "why": "WPA3 only",
         "band24": False},
        {"ssid": "Home-5G", "signal": 70, "auth": "Secured", "pi_ok": True, "why": "", "band24": False},
        {"ssid": "Cafe", "signal": 40, "auth": "Open", "pi_ok": True, "why": "", "band24": True}]
    assert wifi.merge_bss([("Six", 50, 6375, True, _rsn(2, 8))])[0]["why"] == "6 GHz only"
    assert wifi.merge_bss([]) == []
    # Open/Secured comes from an access point a Pi can use, whatever order the API lists them in.
    mixed = wifi.merge_bss([("Mixed", 50, 6375, True, _rsn(8)), ("Mixed", 40, 2412, False, b"")])[0]
    assert (mixed["auth"], mixed["pi_ok"], mixed["band24"]) == ("Open", True, True)


def test_wlan_api_structs_match_wlanapi_h():
    """WLAN_BSS_ENTRY is 360 bytes (elements offset at 352), WLAN_INTERFACE_INFO 532: a wrong field would read
    every access point's security from the wrong bytes."""
    assert ctypes.sizeof(wifi._BSS) == 360 and wifi._BSS.ie_offset.offset == 352 and wifi._BSS.ie_size.offset == 356
    assert (wifi._BSS.timestamp.offset, wifi._BSS.capability.offset, wifi._BSS.freq_khz.offset) == (72, 88, 92)
    assert ctypes.sizeof(wifi._IFACE) == 532


def test_scan_prefers_the_wlan_api_and_falls_back_to_netsh(monkeypatch):
    monkeypatch.setattr(wifi, "_api_rows", lambda: [("Home", 70, 2412, True, _rsn(2, 8)),
                                                    ("Home7", 70, 5180, True, _rsn(8))])
    assert [(n["ssid"], n["pi_ok"], n["why"]) for n in wifi.scan_networks()] == [
        ("Home", True, ""), ("Home7", False, "WPA3 only")]
    monkeypatch.setattr(wifi, "_run", lambda *a: SCAN)
    for rows in (None, []):  # no API, or it listed nothing: netsh's list, nothing known about the Pi
        monkeypatch.setattr(wifi, "_api_rows", lambda rows=rows: rows)
        nets = wifi.scan_networks()
        assert [n["ssid"] for n in nets] == ["Cafe: Free WiFi", "2065 S.Hobart #2", "Verizon_JVM7TM"]
        assert not any("pi_ok" in n for n in nets)


@pytest.mark.skipif(sys.platform == "win32", reason="the real WLAN API answers on Windows")
def test_no_wlan_api_off_windows():
    assert wifi._api_rows() is None


@pytest.mark.skipif(sys.platform != "win32", reason="the oem codec and CREATE_NO_WINDOW are Windows")
def test_run_wraps_netsh_hidden_with_timeout_and_swallows_errors(monkeypatch):
    monkeypatch.setattr(wifi, "_api_rows", lambda: None)  # the netsh path
    calls = []

    class P:
        returncode = 0
        stdout = SCAN.encode("oem", "replace")

    def fake_run(argv, **kw):
        calls.append((argv, kw))
        return P()

    monkeypatch.setattr(wifi.subprocess, "run", fake_run)
    assert [n["ssid"] for n in wifi.scan_networks()][0] == "Cafe: Free WiFi"
    argv, kw = calls[0]
    assert argv == [wifi.NETSH, "wlan", "show", "networks", "mode=bssid"]
    assert argv[0].lower().startswith("c:\\windows\\system32\\")
    assert kw["timeout"] == 10 and kw["capture_output"] is True
    assert kw["creationflags"] == subprocess.CREATE_NO_WINDOW

    P.stdout = PROFILE.encode("oem", "replace")
    assert wifi.saved_password("Venue") == "p4ss: word 1"
    assert calls[-1][0][2:] == ["show", "profile", "name=Venue", "key=clear"]  # no inner quotes: netsh rejects them
    assert wifi.saved_password("") is None

    P.stdout = CONNECTED.encode("oem", "replace")
    assert wifi.current_ssid() == "2065 S.Hobart #2"
    P.stdout = PROFILES.encode("oem", "replace")
    assert wifi.saved_profiles() == ["daddeero", "ghosts in the wifi", "ghost in the wifi"]

    P.returncode = 1  # e.g. no such profile, wlansvc not running
    assert wifi.scan_networks() == [] and wifi.saved_password("x") is None and wifi.saved_profiles() == []
    P.returncode = 0
    monkeypatch.setattr(wifi.subprocess, "run",
                        lambda *a, **k: (_ for _ in ()).throw(subprocess.TimeoutExpired(a[0], 10)))
    assert wifi.scan_networks() == [] and wifi.current_ssid() is None
    monkeypatch.setattr(wifi.subprocess, "run", lambda *a, **k: (_ for _ in ()).throw(FileNotFoundError("netsh")))
    assert wifi.scan_networks() == [] and wifi.saved_profiles() == []
