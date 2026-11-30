; Installer vom Team-Server heissen "Nexora-Setup--<Adresse>.exe" (server/download.js).
; Hier wird nur der Name gemerkt, lesen und pruefen macht die App (team_preset in team.rs)
!macro NSIS_HOOK_POSTINSTALL
  Push $R0
  Push $R1
  StrCpy $R0 $EXEFILE 14
  ${If} $R0 == "Nexora-Setup--"
    ClearErrors
    FileOpen $R1 "$INSTDIR\team-server.txt" w
    ${IfNot} ${Errors}
      FileWrite $R1 $EXEFILE
      FileClose $R1
    ${EndIf}
    ClearErrors
  ${EndIf}
  Pop $R1
  Pop $R0
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  Delete "$INSTDIR\team-server.txt"
!macroend
