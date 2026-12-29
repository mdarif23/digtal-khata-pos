!include "WordFunc.nsh"
!insertmacro VersionCompare

; Refuse a downgrade before uninstalling the previous build. Preserve the
; current user's app data and all existing pending receipts across upgrades.
!macro customInit
  ReadRegStr $R0 HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
  ${If} $R0 != ""
    ${VersionCompare} "$R0" "${VERSION}" $R1
    ${If} $R1 == 1
      MessageBox MB_OK|MB_ICONSTOP "A newer version of ezPos is installed. Please use the latest installer." /SD IDOK
      SetErrorLevel 1
      Abort
    ${EndIf}
  ${EndIf}
!macroend

; Never let the default NSIS update path force-close an active register.
!macro customCheckAppRunning
  ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
  ${nsProcess::Unload}
  ${If} $R0 != 603
    MessageBox MB_OK|MB_ICONSTOP "Finish checkout, sync pending payments and close ezPos before running setup." /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
!macroend
