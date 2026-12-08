; Windows installer for the looper (Inno Setup 6): build.ps1 compiles this after the app is packaged and
; smoke-tested, producing dist\Projection5000-Looper-Setup.exe. It installs for the one user who runs it
; (PrivilegesRequired=lowest: {autopf} is then %LOCALAPPDATA%\Programs), so Windows asks for no administrator.
; Version comes from build.ps1 (/DAppVersion=..., read from package.json).

#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif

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

[Registry]
; Start at login is the app's own doing (main.js, setLoginItemSettings: a Run value named after its
; AppUserModelId). Setup writes nothing here; uninstalling takes the value away with the app.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "com.mattbrown.projection5000.looper"; Flags: uninsdeletevalue
