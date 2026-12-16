Unicode true
!define APP_VERSION "@version@"
VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey /LANG=1033 "ProductName" "Glidebridge"
VIAddVersionKey /LANG=1033 "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=1033 "FileDescription" "Glidebridge Setup"
VIAddVersionKey /LANG=1033 "FileVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=1033 "LegalCopyright" "See included license notices."
RequestExecutionLevel user
Name "Glidebridge"
OutFile "Glidebridge-${APP_VERSION}-Setup-x64.exe"
Icon "..\ui\glidebridge.ico"
UninstallIcon "..\ui\glidebridge.ico"
InstallDir "$LOCALAPPDATA\Programs\Glidebridge"
SetCompressor /SOLID zlib
!include "x64.nsh"
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Glidebridge"
Page license
LicenseText "Personal noncommercial preview. Read the Sign in with ChatGPT DevKit license before installing."
LicenseData "..\vendor\siwc\LICENSE"
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "Glidebridge requires 64-bit Windows."
    Abort
  ${EndIf}
FunctionEnd

Section "Glidebridge"
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /r "win-unpacked\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateDirectory "$SMPROGRAMS\Glidebridge"
  CreateShortcut "$SMPROGRAMS\Glidebridge\Glidebridge.lnk" "$INSTDIR\Glidebridge.exe"
  CreateShortcut "$SMPROGRAMS\Glidebridge\Glidebridge Offline Demo.lnk" "$INSTDIR\Glidebridge.exe" "--demo"
  WriteRegStr HKCU "${KEY}" "DisplayName" "Glidebridge"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\Glidebridge.exe"
  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$SMPROGRAMS\Glidebridge\Glidebridge.lnk"
  Delete "$SMPROGRAMS\Glidebridge\Glidebridge Offline Demo.lnk"
  RMDir "$SMPROGRAMS\Glidebridge"
  DeleteRegKey HKCU "${KEY}"
  ; Remove installed files only. Never remove user work or chat history.
; @files
; @dirs
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
