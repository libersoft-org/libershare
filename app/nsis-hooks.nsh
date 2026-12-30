; The installer asks for its language on every manual run. The stock MUI_LANGDLL_DISPLAY
; can skip that dialog only in silent mode, so an update started by the app (/P, /UPDATE)
; would wait for an answer nobody expects. An unattended run keeps the stored language.
!macroundef MUI_LANGDLL_DISPLAY
!macro MUI_LANGDLL_DISPLAY
  !insertmacro MUI_LANGDLL_VARIABLES
  !insertmacro MUI_DEFAULT MUI_LANGDLL_WINDOWTITLE "Installer Language"
  !insertmacro MUI_DEFAULT MUI_LANGDLL_INFO "Please select a language."
  !ifdef MUI_LANGDLL_REGISTRY_VARIABLES
    ReadRegStr $mui.LangDLL.RegistryLanguage "${MUI_LANGDLL_REGISTRY_ROOT}" "${MUI_LANGDLL_REGISTRY_KEY}" "${MUI_LANGDLL_REGISTRY_VALUENAME}"
    ${If} $mui.LangDLL.RegistryLanguage != ""
      StrCpy $LANGUAGE $mui.LangDLL.RegistryLanguage
    ${EndIf}
  !endif
  ; The switches are read from the command line here, because the installer template
  ; does not parse them before this point in every function that shows the dialog.
  Push $0
  Push $1
  StrCpy $1 "ask"
  ${If} ${Silent}
    StrCpy $1 "keep"
  ${EndIf}
  ${GetOptions} $CMDLINE "/P" $0
  ${IfNot} ${Errors}
    StrCpy $1 "keep"
  ${EndIf}
  ${GetOptions} $CMDLINE "/UPDATE" $0
  ${IfNot} ${Errors}
    StrCpy $1 "keep"
  ${EndIf}
  ${If} $1 == "ask"
    !ifdef MUI_LANGDLL_ALLLANGUAGES
      LangDLL::LangDialog "${MUI_LANGDLL_WINDOWTITLE}" "${MUI_LANGDLL_INFO}" A ${MUI_LANGDLL_LANGUAGES} ""
    !else
      LangDLL::LangDialog "${MUI_LANGDLL_WINDOWTITLE}" "${MUI_LANGDLL_INFO}" AC ${MUI_LANGDLL_LANGUAGES_CP} ""
    !endif
    Pop $LANGUAGE
    ${If} $LANGUAGE == "cancel"
      Abort
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; The installer closes every running copy of the app, but the backend of another copy ends on its own up
  ; to half a minute later. Its file cannot be replaced before that, and an update would stop to ask.
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  Push $0
  Push $1
  StrCpy $1 0
  ${DoWhile} ${FileExists} "$INSTDIR\lish-backend.exe"
    ClearErrors
    FileOpen $0 "$INSTDIR\lish-backend.exe" a
    ${IfNot} ${Errors}
      FileClose $0
      ${ExitDo}
    ${EndIf}
    IntOp $1 $1 + 1
    ${If} $1 > 70
      ${ExitDo}
    ${EndIf}
    Sleep 500
  ${Loop}
  ClearErrors
  Pop $1
  Pop $0
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; An update keeps the shortcuts as the user left them, like the installer template does.
  ${If} $UpdateMode <> 1
    ; Create uninstall shortcut in Start Menu
    CreateShortCut "$SMPROGRAMS\${STARTMENUFOLDER}\Uninstall ${PRODUCTNAME}.lnk" "$INSTDIR\uninstall.exe" "" "$INSTDIR\uninstall.exe" 0
    ; Create debug mode shortcut in Start Menu
    CreateShortCut "$SMPROGRAMS\${STARTMENUFOLDER}\${PRODUCTNAME} - debug.lnk" "$INSTDIR\${MAINBINARYNAME}" "/debug"
    ; Create debug mode shortcut on Desktop
    CreateShortCut "$DESKTOP\${PRODUCTNAME} - debug.lnk" "$INSTDIR\${MAINBINARYNAME}" "/debug"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; Remove uninstall shortcut from Start Menu
  Delete "$SMPROGRAMS\${STARTMENUFOLDER}\Uninstall ${PRODUCTNAME}.lnk"
  ; Remove debug mode shortcut from Start Menu
  Delete "$SMPROGRAMS\${STARTMENUFOLDER}\${PRODUCTNAME} - debug.lnk"
  ; Remove debug mode shortcut from Desktop
  Delete "$DESKTOP\${PRODUCTNAME} - debug.lnk"
!macroend
