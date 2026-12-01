# Release notes for the SD Flasher

## v0.7.10 · Capybara

A new card no longer changes a Pi's own start-up firmware. Raspberry Pi OS rewrites the firmware chip of an
older Pi 4 by itself after a card's first start; cards made by the flasher now switch that off, and write the
Pi's firmware version into firstrun.log on the card.

The Wi-Fi list leaves out the networks a Raspberry Pi can't join, and FLASH refuses one that is typed in or
remembered: a WPA3-only network (many new routers have one, often on 5 or 6 GHz), a 6 GHz-only network, an
enterprise sign-in network, an old WEP network, and for a Zero 2 W a 5 GHz-only one. A card made for one of
those never got online and waited at step 2 for good. The log names each network left out and why. FLASH asks
first when a name's capitals differ from a network in range, or when a Pi 3 or Zero is given a 5 GHz-only
network. Refresh scans again instead of showing the old list. The Mac list is not filtered.

While a card is being written, Windows no longer pops up "You need to format the disk".

## v0.7.9 · Bunny

New SD cards point projectors at the console's new address, https://projection5000.com. Projectors
set up before keep working: the old address still answers them.

Every release now has a name, shown next to its version in the window and in "Updated to 0.7.9 (Bunny).".
FLASH stays off while an update is being installed: a flash started then was closed by the installer halfway
through writing the card. An update that fails to install is tried once more, not downloaded again (about
530 MB) at every start. When the log file cannot be written, the details box says so once instead of saying
nothing. A line with an unusual character in it (from an odd file name) is now written to the log file instead
of going missing with an "Internal error", and lines keep going to the log while another program has it open.

## v0.7.8 · Axolotl

Cards always carry the Wi-Fi password. The flasher remembers the network name between runs but not its
password, so after a restart (an update, for one) the password box was empty and FLASH made a card for an open
network: the Pi saw the network, never joined it, and waited at step 2 for good. The flasher now fills the
password this computer has saved for that network when it opens (Windows), drops a filled-in password when
another network is named, will not flash a network the scan saw secured without its password, and asks
whether a network is open before flashing it without one.

On the Pi: when the Wi-Fi chip does not wake up at power-on (it happens on some Pi 4 boards) setup restarts the
Pi to wake it, twice at most. While step 2 is slow the screen now says what is wrong: the Wi-Fi is not working
(plug in a cable), the network is not found, it is found but the Pi cannot join (the password), or the Pi joined
but cannot reach the internet. setup-waiting.log also lists the Wi-Fi profile, rfkill and the Wi-Fi driver's
kernel messages.

## v0.7.7

Updates on Windows install for real. Up to 0.7.6 the installer asked Windows to close the running flasher,
Windows could not, and a silent install answers that question with "Abort", so every update cancelled itself
after downloading. The installer now closes the flasher itself (so an older flasher's update gets this too),
a second press of Check for updates no longer starts another download while one is being installed, and the
installer's own log is kept: a start after an update that did not go in says why in the log.

## v0.7.6

The name box starts empty for each card. Before a flash replaces a projector already in your account with
the same name, the erase warning says so. A card stuck on "Step 2 of 4: joining the network" leaves
setup-waiting.log on its boot partition, showing what the Pi sees of the network. A card that set up fine no
longer reports "1 step(s) failed" in firstrun.log.

## v0.7.5

Updates download again. GitHub now hands its release files out from a new address, which 0.7.3 and 0.7.4
refused, so neither could ever fetch an update: a computer on either needs this version installed once by
hand, and updates itself from then on. On Windows the installer now reopens the program after an update
(the silent install used to skip that step). On a Mac the flasher now updates itself too: it puts the new app in place of
the old one and starts it, no dragging. Where it cannot (the app is not in a folder your account can change,
or it is running straight from the disk image), it opens the disk image for you to drag across, as before.
From the next update on, the first start of the new version says "Updated to <version>." on the status line
(0.7.5 itself is installed by hand, so it has nothing to say). A download refused for
coming from an unexpected address now says so in plain words in the details.

## v0.7.4

Should stop "You need to format the disk in drive E:" appearing while a card is being written (not yet
confirmed on a real card reader). The likely causes: Windows saw the card blank while the image was going on,
before its partition table was written, and at the end it saw the Pi's Linux partition, which it cannot read. The card now carries an empty
but valid partition table while it is written, and the Linux partition stays hidden from Windows until the
first-boot files are on and the card is ejected; it is put back and read back before the eject, and a card
that does not keep it fails the flash instead of coming out unable to boot.

## v0.7.3

The flasher updates itself. Once a week it asks the console whether there is a newer version, fetches it in
the background and puts it in the next time nothing is running; a flash is never interrupted. Under Advanced
it now says which version this is, with a Check for updates button next to it that asks straight away and
answers "You are up to date." when there is nothing to fetch. On a Mac the new disk image is opened for you
to drag across, as macOS requires.

## v0.7.2

Two links under the Sign in button: Forgot password and Create an account. Each opens the console in
your browser (the sign-in itself stays in the flasher). Forgot password sends a reset link to the email
address on the account (set at sign-up, or by an admin on the console's Users page).

## v0.7.1

Sign in comes first. The flasher opens on the sign-in box (Username, Password, Sign in, no explanation)
and shows nothing else until you have signed in; the form appears after that, under a line that says whose account the
projectors go to ("Signed in as <you>", with Switch user next to it). Once signed in on a computer the box
does not come back unless you switch user, sign out under Advanced, or the console rejects the stored
sign-in. The Windows installer now calls the program "Matt Brown Projection 5000" (Program Files folder,
Start Menu, Programs and Features), as does the window title. On Windows the title bar and the window
edge are black like the rest of the window (no accent-coloured strip). The window is a fixed size: 700
wide, exactly as tall as what is on it, with no resize handles or maximize button. Under the sign-in box
falls a band of matrix rain (white heads, grey trails) until you are signed in.

## v0.7.0

The flasher signs in with your console username and password, in its own window: no browser, no code to
approve. Every projector you flash belongs to your account.

- The first time you press FLASH the flasher asks for your console username and password (the same as on the
  website) right under the form. After that it remembers the sign-in on this computer; Sign out is under
  Advanced (sign out and sign in again to switch user).
- Each projector is registered in your account when the card is made and appears under Devices there. The card
  no longer carries the console's enrollment key: it carries only that projector's own token. Flashing a card
  again for the same name re-registers the same projector with a fresh token.
- A name that another account already uses is refused in plain words under Device name; pick another name.
- A view-only account cannot flash: the flasher says so and asks you to have an admin make it an editor.
- The flasher downloads moved behind the console sign-in (the Download page in the top bar). The public home
  page now only offers Sign in and Create an account.

Template for the GitHub release body follows.

Copy the block below into the GitHub release body (`gh release create` is done by hand; the macOS workflow
`.github/workflows/flasher-mac.yml` attaches the two DMGs when a release is published, the Windows exe is
uploaded by hand after `build.ps1`). Fill in the bracketed parts; keep the download lines as they are, the
Mac first-open steps included, until the app is notarized.

---

## Matt Brown's Projection5000 SD Flasher v[X.Y.Z]

[One line: what changed for the person flashing cards.]

- [Change, in plain words.]
- [Change.]

Bundled image: [2026-09-15-raspios-trixie-arm64-lite.img.xz] (sha256 [first 8 hex]...). Built from [commit].

**Windows:** download `Projection5000-SD-Flasher-Setup.exe`, run it and click Install (accept the "Run anyway" on SmartScreen and the
administrator prompt), name the Pi, pick the model, pick the card, press FLASH.

**Mac:** download `Projection5000-SD-Flasher-mac-arm64.dmg` (Apple Silicon: M1, M2, M3, M4) or
`Projection5000-SD-Flasher-mac-intel.dmg` (an Intel Mac), open it and drag **Projection5000 SD Flasher** to
Applications. The app is signed but not notarized, so the very first open needs one extra step:

- macOS 14 and earlier: in Applications, **right-click** the app, choose **Open**, then click **Open** again.
- macOS 15 (Sequoia) and newer: double-click the app and click **Done**, then open **System Settings**,
  **Privacy & Security**, scroll down to the line saying the app was blocked, click **Open Anyway**, enter
  your Mac password and click **Open**.

If macOS instead says the app "is damaged and can't be opened", paste this line into Terminal once and open the
app again: `xattr -d com.apple.quarantine "/Applications/Projection5000 SD Flasher.app"`.

After that it opens normally. macOS asks for your Mac password once per flash (the standard prompt) when the
card is written, asks once to "access files on a removable volume" (click **Allow**), and may put up the
keychain prompt (your Mac user name and password, then **Allow**) when the flasher reads a saved Wi-Fi
password; Cancel just leaves the password field for you to type.

(The extra first-open step goes away once releases are notarized, which needs an Apple Developer account,
US$99 a year: a Developer ID certificate in the build, then `notarytool submit` and `stapler`. Everything
else in `build_mac.sh` stays the same.)

`selfcheck.txt` (Windows) and `selfcheck-mac-arm64.txt` / `selfcheck-mac-intel.txt` (Mac) are the build
self-checks: the bundled image and its sha256, the console the build talks to, the generated first-boot
scripts.
