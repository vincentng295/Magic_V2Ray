; makensis -DSRC=dist/windows-amd64 -DOUT=dist/MagicV2Ray-Setup.exe installer.nsi
Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
!define NAME "Magic V2Ray"
!ifndef VERSION
  !define VERSION "0.1"
!endif
!define EXE "magicv2ray-pc.exe"
!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\MagicV2Ray"
!define MUI_ICON "app.ico"
!define MUI_UNICON "app.ico"

Name "${NAME}"
OutFile "${OUT}"
InstallDir "$PROGRAMFILES64\${NAME}"
RequestExecutionLevel admin
SetCompressor /SOLID lzma

!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE}"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "Vietnamese"

; only our own process tree: other apps may ship an xray.exe too
!macro StopApp
  nsExec::Exec 'taskkill /F /T /IM ${EXE}'
  Pop $0
  Sleep 1000
!macroend

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "64-bit Windows is required." /SD IDOK
    Abort
  ${EndIf}
  SetRegView 64
  ReadRegStr $0 HKLM "${UNKEY}" "InstallLocation"
  StrCmp $0 "" +2
  StrCpy $INSTDIR $0
FunctionEnd

Section "${NAME}" SecMain
  SectionIn RO
  !insertmacro StopApp
  SetShellVarContext all
  SetOutPath "$INSTDIR"
  File /r "${SRC}/*"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  CreateShortcut "$SMPROGRAMS\${NAME}.lnk" "$INSTDIR\${EXE}"
  WriteRegStr HKLM "${UNKEY}" "DisplayName" "${NAME}"
  WriteRegStr HKLM "${UNKEY}" "DisplayIcon" "$INSTDIR\${EXE}"
  WriteRegStr HKLM "${UNKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${UNKEY}" "Publisher" "HuskyDG"
  WriteRegStr HKLM "${UNKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UNKEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegDWORD HKLM "${UNKEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNKEY}" "NoRepair" 1
SectionEnd

Section "Desktop shortcut" SecDesktop
  SetShellVarContext all
  CreateShortcut "$DESKTOP\${NAME}.lnk" "$INSTDIR\${EXE}"
SectionEnd

Function un.onInit
  SetRegView 64
FunctionEnd

Section "Uninstall"
  !insertmacro StopApp
  nsExec::Exec 'schtasks /delete /tn MagicV2Ray /f'
  Pop $0
  SetShellVarContext all
  Delete "$SMPROGRAMS\${NAME}.lnk"
  Delete "$DESKTOP\${NAME}.lnk"
  ; delete only what was installed, never the whole folder: the user may have picked a shared one
  Delete "$INSTDIR\${EXE}"
  Delete "$INSTDIR\xray.exe"
  Delete "$INSTDIR\wintun.dll"
  Delete "$INSTDIR\geoip.dat"
  Delete "$INSTDIR\geosite.dat"
  RMDir /r "$INSTDIR\webroot"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKLM "${UNKEY}"
  SetShellVarContext current
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Delete saved nodes and settings too?$\n$APPDATA\magic_v2ray" /SD IDNO IDNO keep
  RMDir /r "$APPDATA\magic_v2ray"
  keep:
SectionEnd
