!ifndef APP_PACKAGE_NAME
  !error "APP_PACKAGE_NAME is missing; the updater cache directory cannot be derived."
!endif

; electron-builder copies this installer to %LOCALAPPDATA%\<name>-updater and its template never
; removes that directory; the app name is the same string as the updater cache prefix.
!macro customUnInstall
  RMDir /r "$LOCALAPPDATA\${APP_PACKAGE_NAME}-updater"
!macroend