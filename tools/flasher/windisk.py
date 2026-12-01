"""Windows raw disk access for the SD flasher.

Disk/volume enumeration and Clear-Disk go through PowerShell (the Storage
module). The image itself is written with Win32 WriteFile on the PhysicalDriveN device.
write_image also accepts a plain file path as the target so tests run without
admin rights or a card.
"""
import ctypes
import hashlib
import json
import lzma
import os
import struct
import subprocess
import time

CHUNK = 4 * 1024 * 1024
SECTOR = 512
MAX_CARD_BYTES = 256 * 1024 ** 3  # cards for this product are 16-64 GB; anything bigger is not a card
VERIFY_BYTES = 64 * 1024 * 1024
XZ_MAGIC = b"\xfd7zXZ\x00"
# Archives the file picker's "All" filter lets through but that are not raw images.
NOT_IMAGE_MAGIC = {b"\x1f\x8b": "gzip", b"PK\x03\x04": "zip", b"BZh": "bzip2", b"7z\xbc\xaf": "7z", b"Rar!": "rar"}

GENERIC_READ = 0x80000000
GENERIC_WRITE = 0x40000000
FILE_SHARE_READ = 0x1
FILE_SHARE_WRITE = 0x2
OPEN_EXISTING = 3
FILE_FLAG_WRITE_THROUGH = 0x80000000
IOCTL_DISK_UPDATE_PROPERTIES = 0x00070140
IOCTL_DISK_GET_LENGTH_INFO = 0x0007405C
FSCTL_LOCK_VOLUME = 0x00090018
FSCTL_DISMOUNT_VOLUME = 0x00090020
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

POWERSHELL = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "WindowsPowerShell", "v1.0",
                          "powershell.exe")


class Cancelled(Exception):
    pass


class DiskError(Exception):
    pass


# ---------------------------------------------------------------- PowerShell

def _ps(script: str, timeout: int = 120) -> str:
    # Absolute path: an elevated process must not resolve "powershell" through the exe's directory or the CWD.
    cmd = [POWERSHELL, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
           "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " + script]
    # stdin=DEVNULL and CREATE_NO_WINDOW: the --windowed exe has no console to inherit.
    try:
        r = subprocess.run(cmd, capture_output=True, encoding="utf-8", errors="replace", timeout=timeout,
                           stdin=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except subprocess.TimeoutExpired:
        raise DiskError(f"{script.split()[0]} did not finish within {timeout} s") from None
    if r.returncode != 0:
        raise DiskError(_ps_error(r.stderr or r.stdout) or f"PowerShell exit {r.returncode}")
    return r.stdout


def _ps_error(text: str) -> str:
    """The message line of a PowerShell error record, without the 'At line:1 char:1' echo of the command."""
    return text.split("\nAt line:", 1)[0].strip()


def _ps_json(script: str, timeout: int = 120) -> list:
    out = _ps(script, timeout).strip()
    if not out:
        return []
    data = json.loads(out)
    return data if isinstance(data, list) else [data]


DISK_FIELDS = "Number,FriendlyName,BusType,Size,LogicalSectorSize,UniqueId,SerialNumber,Signature,Guid,IsBoot,IsSystem"


def list_disks() -> list:
    """Removable disks as dicts: number, name, bus, size (bytes), sector, unique_id, ... label (for the dropdown).

    USB hard disks and SSDs in enclosures share BusType USB with card readers; Win32_DiskDrive.MediaType
    tells them apart ('External hard disk media' vs 'Removable Media', empty for a reader with no card).
    """
    rows = _ps_json(
        "$m = @{}; Get-CimInstance Win32_DiskDrive | ForEach-Object { $m[[string]$_.Index] = [string]$_.MediaType }; "
        "Get-Disk | Where-Object { $_.BusType -in 'USB','SD','MMC' -and -not $_.IsBoot -and -not $_.IsSystem } "
        f"| Select-Object {DISK_FIELDS},@{{n='MediaType';e={{$m[[string]$_.Number]}}}} | ConvertTo-Json -Compress")
    disks = []
    for r in rows:
        if "hard disk" in (r.get("MediaType") or "").lower():
            continue
        disks.append(_disk_row(r))
    return disks


def _disk_row(r: dict) -> dict:
    d = {"number": int(r["Number"]), "name": (r.get("FriendlyName") or "").strip(),
         "bus": r.get("BusType") or "", "size": int(r.get("Size") or 0),
         "sector": int(r.get("LogicalSectorSize") or 0) or SECTOR,
         "unique_id": r.get("UniqueId") or "", "serial": (r.get("SerialNumber") or "").strip(),
         "signature": r.get("Signature") or r.get("Guid") or "",
         "boot": bool(r.get("IsBoot")) or bool(r.get("IsSystem"))}
    d["label"] = disk_label(d)
    return d


def disk_label(d: dict) -> str:
    size = "(no card)" if d["size"] == 0 else human_size(d["size"])
    return f"Disk {d['number']}  {d['name']}  {size}"


def human_size(n: int) -> str:
    if n >= 1024 ** 3:
        return f"{n / 1024 ** 3:.1f} GiB"
    return f"{n / 1024 ** 2:.0f} MiB"


def _ps_str(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def check_disk(d: dict) -> None:
    """Re-read disk d['number'] and refuse unless it is still the disk the operator confirmed.

    Disk numbers are reused when a reader or drive is unplugged, and a card can be swapped in the same
    slot between Refresh and Flash; UniqueId (the reader slot), Size and the MBR signature / GPT guid
    (the card's own partition table) together catch both.
    """
    rows = _ps_json(f"Update-HostStorageCache; Get-Disk -Number {int(d['number'])} -ErrorAction Stop "
                    f"| Select-Object {DISK_FIELDS} | ConvertTo-Json -Compress")
    if not rows:
        raise DiskError(f"disk {d['number']} is gone; click Refresh and try again")
    now = _disk_row(rows[0])
    for key in ("unique_id", "size", "signature", "bus"):
        if now[key] != d[key]:
            raise DiskError(f"disk {d['number']} is not the one confirmed ({key}: {d[key]!r} is now {now[key]!r}). "
                            "The card or reader changed; click Refresh and try again")
    if now["boot"]:
        raise DiskError(f"disk {d['number']} is the Windows boot or system disk; refusing")


def clear_disk(number: int, unique_id: str = "") -> None:
    """Remove every partition so no volume is mounted; Windows only blocks raw writes inside mounted volumes.

    A RAW removable disk is what Windows shows as one unformatted volume under the reader's drive letter,
    and Explorer then asks "You need to format the disk in drive E:"; an empty partition table is a disk
    with nothing on it, which gets no drive letter at all. So an MBR card loses its partitions one by one
    and keeps its table, never RAW (Clear-Disk first and Initialize-Disk right after still let Explorer
    catch the RAW moment: seen on 30 Nov 2026). A GPT card, or a partition Windows will not remove on its
    own, goes through Clear-Disk and Initialize-Disk in one PowerShell call. Best effort: write_image puts
    the same empty table in sector 0 itself, so a Windows that refuses Initialize-Disk here only leaves a
    shorter window."""
    n = int(number)
    target = f"-UniqueId {_ps_str(unique_id)}" if unique_id else f"-Number {n}"
    init = f"try {{ Initialize-Disk {target} -PartitionStyle MBR -ErrorAction Stop }} catch {{}}; exit 0"
    # Clear-Disk leaves the disk RAW and fails with "The disk has not been initialized" (41000) when it
    # already is (factory-blank card, diskpart clean, or a previous run that failed after this step).
    style = partition_style(n)
    if style == "RAW":
        try:
            _ps(init, timeout=60)
        except DiskError:
            pass  # a stuck storage provider: write_image puts the empty table in sector 0 itself
        return
    if style == "MBR":
        try:
            _ps(f"Get-Disk {target} -ErrorAction Stop | Get-Partition -ErrorAction SilentlyContinue | "
                "Remove-Partition -Confirm:$false -ErrorAction Stop; exit 0", timeout=180)
            return
        except DiskError:
            pass  # e.g. a volume still in use: the whole-disk clear below
    _ps(f"Clear-Disk {target} -RemoveData -RemoveOEM -Confirm:$false -ErrorAction Stop; {init}", timeout=180)


def partition_style(number: int) -> str:
    """'RAW', 'MBR' or 'GPT' as reported by Get-Disk."""
    return _ps(f"(Get-Disk -Number {int(number)} -ErrorAction Stop).PartitionStyle").strip().upper()


def find_boot_volume(number: int, timeout: float = 30.0, cancel_event=None, log=None) -> str:
    """Wait for the FAT boot partition of disk N and return its mount path (e.g. 'E:/', a Path root)."""
    deadline = time.monotonic() + timeout
    polls = 0
    while True:
        if cancel_event is not None and cancel_event.is_set():
            raise Cancelled()
        _ps("Update-HostStorageCache")
        for p in _partitions(number):
            label = (p.get("Label") or "").lower()
            fs = (p.get("FS") or "").upper()
            if label in ("bootfs", "boot") or fs in ("FAT32", "FAT"):
                if p.get("DriveLetter"):
                    return f"{p['DriveLetter']}:/"
                _ps(f"Add-PartitionAccessPath -DiskNumber {int(number)} -PartitionNumber "
                    f"{int(p['PartitionNumber'])} -AssignDriveLetter -ErrorAction Stop")
                break
        if time.monotonic() > deadline:
            raise DiskError(f"no FAT boot partition appeared on disk {number} within {timeout:.0f} s")
        polls += 1
        if log and polls % 5 == 0:
            log("  still waiting for Windows to mount the boot partition ...")
        time.sleep(2)


def _partitions(number: int) -> list:
    # An empty Get-Partition sets $? to false and powershell.exe then exits 1, so the empty case is
    # handled explicitly: "no partitions yet" is the state find_boot_volume polls through.
    return _ps_json(
        f"$p = @(Get-Partition -DiskNumber {int(number)} -ErrorAction SilentlyContinue); "
        "if (-not $p) { '[]'; exit 0 }; "
        "$p | ForEach-Object { "
        "$v = $_ | Get-Volume -ErrorAction SilentlyContinue; "
        "[pscustomobject]@{ PartitionNumber = $_.PartitionNumber; "
        "DriveLetter = [string]$v.DriveLetter; Label = [string]$v.FileSystemLabel; FS = [string]$v.FileSystem; "
        "AccessPaths = @($_.AccessPaths) } "
        "} | ConvertTo-Json -Compress; exit 0")


def eject(letter: str) -> None:
    letter = letter.rstrip(":\\/")
    # No Update-HostStorageCache first: a rescan here could re-read the table reveal_partitions just
    # finished and give the Linux partition a drive letter a second before the eject.
    _ps(f'(New-Object -ComObject Shell.Application).NameSpace(17).ParseName("{letter}:").InvokeVerb("Eject")')


# ---------------------------------------------------------------- Win32 raw disk

if os.name == "nt":
    _k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _k32.CreateFileW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p,
                                 ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]
    _k32.CreateFileW.restype = ctypes.c_void_p
    _k32.WriteFile.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32,
                               ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p]
    _k32.ReadFile.argtypes = _k32.WriteFile.argtypes
    _k32.FlushFileBuffers.argtypes = [ctypes.c_void_p]
    _k32.SetFilePointerEx.argtypes = [ctypes.c_void_p, ctypes.c_int64, ctypes.POINTER(ctypes.c_int64), ctypes.c_uint32]
    _k32.DeviceIoControl.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32,
                                     ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p]
    _k32.CloseHandle.argtypes = [ctypes.c_void_p]


def _winerr(what: str) -> DiskError:
    code = ctypes.get_last_error()
    return DiskError(f"{what} failed: [{code}] {ctypes.FormatError(code).strip()}")


def _open_handle(path: str):
    h = _k32.CreateFileW(path, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                         None, OPEN_EXISTING, FILE_FLAG_WRITE_THROUGH, None)
    if h == INVALID_HANDLE_VALUE or h is None:
        raise _winerr(f"open {path}")
    return h


def _ioctl(handle, code: int, out_len: int = 0) -> bytes:
    out = ctypes.create_string_buffer(out_len) if out_len else None
    ret = ctypes.c_uint32(0)
    if not _k32.DeviceIoControl(handle, code, None, 0, out, out_len, ctypes.byref(ret), None):
        return None
    return out.raw[:ret.value] if out else b""


class PhysicalDrive:
    """Minimal file-like wrapper over a PhysicalDriveN handle (write/read/seek/flush/close)."""

    def __init__(self, number: int, expect_size: int = 0):
        self.path = f"\\\\.\\PhysicalDrive{int(number)}"
        self.number = int(number)
        self.handle = _open_handle(self.path)
        self.volumes = []
        if expect_size:
            length = self.length()
            if length != expect_size:
                self.close()
                raise DiskError(f"{self.path} is {human_size(length)}, not the {human_size(expect_size)} confirmed; "
                                "the card or reader changed. Click Refresh and try again")

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def length(self) -> int:
        raw = _ioctl(self.handle, IOCTL_DISK_GET_LENGTH_INFO, 8)
        if raw is None:
            raise _winerr("IOCTL_DISK_GET_LENGTH_INFO")
        return struct.unpack("<q", raw)[0]

    def lock(self, volume_paths=()) -> None:
        """Lock and dismount every volume on the disk, then lock the disk itself, for the write.

        Windows refuses raw writes that land inside a mounted volume (ERROR_ACCESS_DENIED) and can mount
        partitions as soon as the MBR is written; holding these locks (as Rufus and rpi-imager do) until
        close() prevents both. volume_paths are '\\\\?\\Volume{...}\\' access paths from Get-Partition.
        """
        for vp in volume_paths:
            h = _open_handle(vp.rstrip("\\"))
            self.volumes.append(h)
            if _ioctl(h, FSCTL_LOCK_VOLUME) is None or _ioctl(h, FSCTL_DISMOUNT_VOLUME) is None:
                err = _winerr(f"lock volume {vp}")
                self.close()
                raise DiskError(f"{err}. Another program (Explorer, antivirus) is using the card; close it and retry")
        for _ in range(10):
            if _ioctl(self.handle, FSCTL_LOCK_VOLUME) is not None:
                return
            time.sleep(0.5)
        err = _winerr(f"lock {self.path}")
        self.close()
        raise DiskError(f"{err}. Another program is using the card; close it and retry")

    def write(self, data: bytes) -> int:
        # Raw disk writes must be whole sectors: callers pad to SECTOR multiples.
        buf = (ctypes.c_char * len(data)).from_buffer_copy(data)
        done = ctypes.c_uint32(0)
        if not _k32.WriteFile(self.handle, buf, len(data), ctypes.byref(done), None):
            raise _winerr("WriteFile")
        if done.value != len(data):
            raise DiskError(f"short write: {done.value} of {len(data)} bytes")
        return done.value

    def read(self, n: int) -> bytes:
        buf = ctypes.create_string_buffer(n)
        done = ctypes.c_uint32(0)
        if not _k32.ReadFile(self.handle, buf, n, ctypes.byref(done), None):
            raise _winerr("ReadFile")
        return buf.raw[:done.value]

    def seek(self, offset: int, whence: int = 0) -> None:
        if not _k32.SetFilePointerEx(self.handle, offset, None, whence):
            raise _winerr("SetFilePointerEx")

    def flush(self) -> None:
        if not _k32.FlushFileBuffers(self.handle):
            raise _winerr("FlushFileBuffers")

    deferred_head: bytes = b""

    # macdisk.RawDisk turns this off: its finish unmounts the boot volume and ejects, and macOS leaves a
    # filesystem it cannot read alone rather than offering to format it.
    HIDE_FOREIGN = True
    hidden = ()  # [(offset, type)] commit_head hid; reveal_partitions puts them back
    signature = b""  # the image's MBR disk signature, set by commit_head

    def commit_head(self) -> int:
        """Write the deferred first bytes (partition table) and read them straight back.

        Once this lands Windows will mount the new partitions and start writing its own
        files into the boot partition, so the body must already be verified by now. The partitions
        Windows cannot read (the ext4 root) land marked unused until reveal_partitions, so Explorer
        never sees them and never offers to format them."""
        head = self.deferred_head
        if not head:
            return 0
        if self.HIDE_FOREIGN:
            head, self.hidden = hide_foreign_partitions(head)
            self.signature = bytes(head[440:444])  # reveal_partitions checks it is still the same card
        self.seek(0)
        self.write(head)
        self.flush()
        self.seek(0)
        back = self.read(len(head))
        if back != head:
            raise DiskError("read-back verification failed on the partition table: the card did not "
                            "store what was written (worn or counterfeit card?)")
        self.deferred_head = b""
        return len(head)

    def refresh_partitions(self) -> None:
        # Tell the disk class driver to re-read the partition table we just wrote.
        if _ioctl(self.handle, IOCTL_DISK_UPDATE_PROPERTIES) is None:
            raise _winerr("IOCTL_DISK_UPDATE_PROPERTIES")

    def close(self) -> None:
        # Closing the handles releases the locks; Windows then mounts the new partitions.
        for h in self.volumes:
            _k32.CloseHandle(h)
        self.volumes = []
        if self.handle:
            _k32.CloseHandle(self.handle)
            self.handle = None


def open_physical_drive(number: int, expect_size: int = 0) -> PhysicalDrive:
    return PhysicalDrive(number, expect_size)


def volume_paths(number: int) -> list:
    """'\\\\?\\Volume{guid}\\' access paths of every partition on disk N (what PhysicalDrive.lock needs)."""
    paths = []
    for p in _partitions(number):
        for ap in p.get("AccessPaths") or []:  # @($null) serialises as [null]: a partition with no path
            if ap and ap.startswith("\\\\?\\Volume{"):
                paths.append(ap)
    return paths


# ---------------------------------------------------------------- image streaming

# An image source is a filesystem path or an object with .open() returning a seekable read-only
# file-like (bundle.BundledImage: the image embedded in the exe). Everything below takes either.

def _is_path(src) -> bool:
    return isinstance(src, (str, bytes, os.PathLike))


def open_source(src):
    return open(src, "rb") if _is_path(src) else src.open()


def source_name(src) -> str:
    return os.path.basename(os.fsdecode(src)) if _is_path(src) else src.name


def source_size(src) -> int:
    if _is_path(src):
        return os.path.getsize(src)
    with src.open() as f:
        return f.seek(0, os.SEEK_END)


def _is_xz(f) -> bool:
    f.seek(0)
    head = f.read(len(XZ_MAGIC))
    f.seek(0)
    return head == XZ_MAGIC


def check_image_magic(src) -> None:
    """Reject archives that are not disk images (a .zip or .img.gz written raw never boots)."""
    with open_source(src) as f:
        head = f.read(8)
    for magic, kind in NOT_IMAGE_MAGIC.items():
        if head.startswith(magic):
            raise DiskError(f"{source_name(src)} is a {kind} archive, not a .img or .img.xz disk image; "
                            "extract it first")


def image_size(src) -> int:
    """Decompressed size of a .img or .img.xz without reading the whole file (xz keeps it in the index)."""
    total = 0
    with open_source(src) as f:
        end = f.seek(0, os.SEEK_END)
        if not _is_xz(f):
            return end
        while end > 0:
            # Stream padding (4-byte null groups) may separate concatenated streams.
            f.seek(max(end - 4096, 0))
            tail = f.read(end - max(end - 4096, 0))
            stripped = tail.rstrip(b"\0")
            end -= len(tail) - len(stripped)
            if not stripped:
                continue
            f.seek(end - 12)
            footer = f.read(12)
            if footer[10:] != b"YZ":
                raise DiskError("not a valid xz file (bad stream footer)")
            index_size = (struct.unpack("<I", footer[4:8])[0] + 1) * 4
            f.seek(end - 12 - index_size)
            idx = f.read(index_size)
            if idx[:1] != b"\0":
                raise DiskError("not a valid xz file (bad index)")
            pos = 1
            count, pos = _varint(idx, pos)
            blocks = 0
            for _ in range(count):
                unpadded, pos = _varint(idx, pos)
                uncompressed, pos = _varint(idx, pos)
                blocks += unpadded + (-unpadded) % 4
                total += uncompressed
            end -= 12 + index_size + blocks + 12  # footer, index, blocks, stream header
            if end < 0:
                raise DiskError("not a valid xz file (stream sizes do not add up)")
    return total


def _varint(buf: bytes, pos: int):
    value, shift = 0, 0
    while True:
        b = buf[pos]
        pos += 1
        value |= (b & 0x7F) << shift
        if not b & 0x80:
            return value, pos
        shift += 7


def iter_image(src, chunk: int = CHUNK, hasher=None):
    """Yield (data, compressed_bytes_consumed) chunks of the decompressed image (xz or raw .img).

    hasher, when given, is updated with the source bytes as they are read.
    """
    with open_source(src) as f:
        if not _is_xz(f):
            while True:
                data = f.read(chunk)
                if not data:
                    return
                if hasher:
                    hasher.update(data)
                yield data, f.tell()
            return
        dec = lzma.LZMADecompressor(format=lzma.FORMAT_XZ)
        buf = b""
        while True:
            if not buf:
                buf = f.read(1024 * 1024)
                if hasher:
                    hasher.update(buf)
            if not buf:
                if dec.eof:
                    return
                raise DiskError("xz stream ended early (truncated image?)")
            if dec.eof:
                # Between concatenated streams: skip padding, then start on the next stream.
                buf = buf.lstrip(b"\0")
                if not buf:
                    continue
                if len(buf) < len(XZ_MAGIC):  # the next header straddles the read boundary
                    more = f.read(1024 * 1024)
                    if hasher:
                        hasher.update(more)
                    buf += more
                if not buf.startswith(XZ_MAGIC):
                    raise DiskError("trailing data after the xz stream (corrupt image?)")
                dec = lzma.LZMADecompressor(format=lzma.FORMAT_XZ)
            out = dec.decompress(buf, max_length=chunk)
            buf = b""
            while True:
                if out:
                    yield out, f.tell()
                if dec.eof:
                    buf = dec.unused_data
                    break
                if dec.needs_input:
                    break
                out = dec.decompress(b"", max_length=chunk)


def _open_target(target, mode: str):
    if isinstance(target, (str, bytes, os.PathLike)):
        return open(target, mode), True
    return target, False


# MBR partition types Windows can read: FAT12/16/32 in their CHS and LBA forms. Anything else on a
# Raspberry Pi OS card (its ext4 root, type 0x83) gets a drive letter on removable media too, and
# Explorer then offers to format it while the flasher is still writing the first-boot files.
FAT_TYPES = frozenset({0x01, 0x04, 0x06, 0x0B, 0x0C, 0x0E})
MBR_TABLE = 446  # offset of the four 16-byte partition entries in sector 0


def placeholder_mbr(sector: int = SECTOR) -> bytes:
    """A valid MBR with no partitions: what sector 0 holds while the rest of the card is written.
    A blank sector 0 would make the card a RAW volume under the reader's drive letter (see clear_disk)."""
    s = bytearray(sector)
    s[510:512] = b"\x55\xaa"
    return bytes(s)


def hide_foreign_partitions(head: bytes) -> tuple:
    """head with every partition after the first that Windows cannot read marked unused (type 0), and the
    [(offset, type)] reveal_partitions needs to put them back. Partition 1 (the FAT boot partition the
    flasher writes into) is never touched; a GPT card (protective 0xEE) or no MBR at all is left as is."""
    if len(head) < 512 or head[510:512] != b"\x55\xaa" or head[MBR_TABLE + 4] == 0xEE:
        return head, []
    out, hidden = bytearray(head), []
    for i in range(1, 4):
        off = MBR_TABLE + 16 * i + 4
        if head[off] and head[off] not in FAT_TYPES:
            hidden.append((off, head[off]))
            out[off] = 0
    return bytes(out), hidden


def reveal_partitions(number: int, hidden, sector: int = SECTOR, expect_size: int = 0, signature: bytes = b"") -> None:
    """Put back the partition types commit_head hid, once the first-boot files are on the card and just
    before it is ejected, and read sector 0 back: a card left with its root partition marked unused is not
    the image that was written (Pi OS's first-boot resize would skip it), so a mismatch fails the flash
    rather than handing over a card that only looks finished. Sector 0 lies outside the mounted boot
    partition, so Windows allows the raw write while the boot partition is still mounted; the flasher asks
    Windows for no rescan between here and the eject.

    Before writing, sector 0 must still be the table commit_head wrote (the image's disk signature, the
    boot signature, the hidden entries still unused): the disk is opened again by number, and a card
    re-plugged in the meantime could have handed that number to another disk."""
    if not hidden:
        return
    with open_physical_drive(number, expect_size=expect_size) as drive:
        drive.seek(0)
        s = bytearray(drive.read(sector))
        if (s[510:512] != b"\x55\xaa" or (signature and bytes(s[440:444]) != signature)
                or any(s[off] for off, _ in hidden)):
            raise DiskError(f"disk {number} no longer holds the partition table that was just written; "
                            "the card or reader changed")
        for off, typ in hidden:
            s[off] = typ
        drive.seek(0)
        drive.write(bytes(s))
        drive.flush()
        drive.seek(0)
        if drive.read(sector) != bytes(s):
            raise DiskError("read-back verification failed on the partition table: the card did not store "
                            "what was written (worn or counterfeit card?)")


# The first MiB (MBR/GPT and the start of the boot partition) is written LAST when the target is a
# physical drive. As soon as a valid partition table lands, Windows mounts the new volumes and refuses
# raw writes inside them (ERROR_ACCESS_DENIED 5); Rufus and rpi-imager defer the first sectors for the
# same reason. Until then sector 0 holds an empty but valid table (placeholder_mbr): nothing to mount.
DEFER_FIRST_BYTES = 1024 * 1024


def write_image(src, target, progress_cb=None, cancel_event=None, chunk: int = CHUNK, limit: int = 0,
                sector: int = SECTOR, expected_sha256: str = "") -> int:
    """Stream src (.img or .img.xz path, or a BundledImage) to target (file path or PhysicalDrive).

    The final chunk is zero-padded to a sector multiple. progress_cb(written, consumed, total)
    is called per chunk. limit (bytes) refuses to write past the card's capacity; expected_sha256
    is checked against the source bytes as they are read. Returns bytes written (including padding).
    Raises Cancelled.
    """
    total = source_size(src)
    out, own = _open_target(target, "wb")
    hasher = hashlib.sha256() if expected_sha256 else None
    written = 0
    pending = b""

    defer = isinstance(target, PhysicalDrive)
    held: list = []  # the deferred first DEFER_FIRST_BYTES, written after everything else
    if defer:
        # An empty but valid partition table while the body goes on: no volume, no drive letter, no
        # "format this disk?" from Explorer halfway through the write.
        out.seek(0)
        out.write(placeholder_mbr(sector))
        out.flush()
        try:  # Windows caches the partition layout: ask it to re-read, or it keeps the RAW volume it had
            out.refresh_partitions()
        except DiskError:
            pass  # best effort; clear_disk's Initialize-Disk is the first line
        out.seek(0)

    def emit(data: bytes):
        nonlocal written
        if limit and written + len(data) > limit:
            raise DiskError(f"image is larger than the card ({human_size(written + len(data))}+ > "
                            f"{human_size(limit)})")
        if defer and written < DEFER_FIRST_BYTES:
            take = min(DEFER_FIRST_BYTES - written, len(data))
            held.append(data[:take])
            written += take
            out.seek(written)  # leave the region blank for now: nothing can mount while it is
            data = data[take:]
            if not data:
                return
        out.write(data)
        written += len(data)

    try:
        for data, consumed in iter_image(src, chunk, hasher):
            if cancel_event is not None and cancel_event.is_set():
                raise Cancelled()
            data = pending + data
            cut = len(data) - len(data) % sector
            pending = data[cut:]
            if cut:
                emit(data[:cut])
            if progress_cb:
                progress_cb(written, consumed, total)
        if pending:
            emit(pending + b"\0" * (sector - len(pending) % sector))
            if progress_cb:
                progress_cb(written, total, total)
        if held:
            # Not written yet: the caller verifies the body first, then commit_head() lands the
            # partition table and checks it, all before Windows can mount anything.
            out.deferred_head = b"".join(held)
        out.flush()
    finally:
        if own:
            out.close()
    if hasher and hasher.hexdigest() != expected_sha256.strip().lower():
        raise DiskError("the image file changed while it was being written (sha256 mismatch); "
                        "delete the cached image and flash again")
    return written


def verify_image(src, target, progress_cb=None, cancel_event=None, nbytes: int = 0, skip: int = 0) -> bool:
    """Read target back and compare it with the whole image (or its first nbytes). Raises Cancelled.

    skip: bytes at the start that are not compared (the deferred partition table, see write_image)."""
    inp, own = _open_target(target, "rb")
    try:
        inp.seek(0)
        total = source_size(src)
        # Raw disk reads must be whole sectors while xz chunks have arbitrary lengths, so the card is
        # read in CHUNK pieces and the image walked against that buffer at a running offset.
        buf = b""
        checked = 0
        for data, consumed in iter_image(src):
            if cancel_event is not None and cancel_event.is_set():
                raise Cancelled()
            if nbytes:
                if checked >= nbytes:
                    break
                data = data[:nbytes - checked]
            while len(buf) < len(data):
                piece = inp.read(CHUNK)
                if not piece:
                    break
                buf += piece
            off = max(0, min(len(data), skip - checked))
            if buf[off:len(data)] != data[off:]:
                return False
            buf = buf[len(data):]
            checked += len(data)
            if progress_cb:
                progress_cb(checked, consumed, total)
        return True
    finally:
        if own:
            inp.close()


def verify_head(src, target, nbytes: int = VERIFY_BYTES) -> bool:
    """Compare only the first nbytes (cheap check that the write landed)."""
    return verify_image(src, target, nbytes=nbytes)
