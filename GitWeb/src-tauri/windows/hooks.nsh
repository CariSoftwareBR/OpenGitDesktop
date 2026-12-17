; Removes the Electron build this app replaces (0.1.95 and earlier). It was
; registered under a GUID derived from its appId and lived in another folder,
; so without this both apps would stay installed side by side. Its uninstaller
; keeps settings and logins: they live in the app-data folder both builds share.
!define OGD_ELECTRON_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\6dd8692c-37f7-51d5-afc8-1d4ff61aaa99"

!macro OGD_REMOVE_ELECTRON ROOT
  ReadRegStr $R0 ${ROOT} "${OGD_ELECTRON_KEY}" "QuietUninstallString"
  ${If} $R0 != ""
    DetailPrint "Removing the previous (Electron) version"
    ClearErrors
    ExecWait '$R0'
    ${IfNot} ${Errors}
      ; An NSIS uninstaller copies itself to %TEMP% and returns at once, and it
      ; removes shortcuts with the same names as ours: wait until it is done
      ; (its key is gone), for a minute at most.
      StrCpy $R1 0
      ${Do}
        Sleep 500
        IntOp $R1 $R1 + 1
        ReadRegStr $R0 ${ROOT} "${OGD_ELECTRON_KEY}" "QuietUninstallString"
        ${If} $R1 >= 120
          ${ExitDo}
        ${EndIf}
      ${LoopUntil} $R0 == ""
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  Push $R0
  Push $R1
  ; The Electron installer wrote its key to the 64-bit view.
  SetRegView 64
  !insertmacro OGD_REMOVE_ELECTRON HKCU
  !insertmacro OGD_REMOVE_ELECTRON HKLM
  SetRegView default
  Pop $R1
  Pop $R0
!macroend
