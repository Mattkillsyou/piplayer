; Windows installer for the looper (Inno Setup 6): build.ps1 compiles this after the app is packaged and
; smoke-tested, producing dist\Projection5000-Looper-Setup.exe. It installs for the one user who runs it
; (PrivilegesRequired=lowest: {autopf} is then %LOCALAPPDATA%\Programs), so Windows asks for no administrator.
; Version comes from build.ps1 (/DAppVersion=..., read from package.json).

[Setup]
AppId={{42A1E1D5-EDBE-4BB0-8109-1A58E15C9D92}
AppName=Projection5000 Looper
AppVersion={#AppVersion}
AppVerName=Projection5000 Looper {#AppVersion}
AppPublisher=Matt Brown
AppPublisherURL=https://projection5000.com
DefaultDirName={autopf}\Projection5000 Looper
DisableProgramGroupPage=yes
UninstallDisplayIcon={app}\Projection5000 Looper.exe
OutputDir=dist
OutputBaseFilename=Projection5000-Looper-Setup
SetupIconFile=icon.ico
PrivilegesRequired=lowest
; A running looper is ended by PrepareToInstall, below. Setup's own way of closing programs is switched off:
; it does not close the looper (its log: "Some applications could not be shut down") and then stops.
CloseApplications=no
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
WizardStyle=modern
ShowLanguageDialog=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Files]
Source: "dist\Projection5000 Looper-win32-x64\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs

[Icons]
Name: "{autoprograms}\Projection5000 Looper"; Filename: "{app}\Projection5000 Looper.exe"

[Run]
; Setup ends a running looper (PrepareToInstall, below); this starts it again, after a /SILENT run too, so the
; projector does not sit on the desktop until the next login.
Filename: "{app}\Projection5000 Looper.exe"; Description: "Start Projection5000 Looper"; Flags: nowait postinstall

[Registry]
; Start at login is the app's own doing (main.js, setLoginItemSettings: a Run value named after its
; AppUserModelId). Setup writes nothing here; uninstalling takes the value away with the app.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "com.mattbrown.projection5000.looper"; Flags: uninsdeletevalue

[UninstallRun]
; A looper runs all day, so it is most likely running when someone uninstalls it or runs a newer Setup. It
; is ended first (here, and in PrepareToInstall below), or the files it has open could not be removed or replaced.
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM ""Projection5000 Looper.exe"""; Flags: runhidden; RunOnceId: "EndLooper"

[UninstallDelete]
; What the app kept for this user goes with it: the stored videos (gigabytes of them), the computer's
; device token and looper.json. A newer Setup run over this one does not come this way.
Type: filesandordirs; Name: "{userappdata}\Projection5000 Looper"

[Code]
// As [UninstallRun] does for the uninstaller: a newer Setup run over a looper that is playing ends it first.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ExitCode: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /IM "Projection5000 Looper.exe"', '', SW_HIDE, ewWaitUntilTerminated, ExitCode);
  Result := '';
end;
