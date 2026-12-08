!macro customUnInstall
  ; Best-effort silent revocation of T3 Pet sessions ("T3 Pet (read-only)" and "T3 Pet (actions)")
  ; when T3 Code's bundled CLI is present. Uses $env:USERPROFILE inside PowerShell to avoid path quoting issues.
  IfFileExists "$PROFILE\.t3\bin\t3.cmd" 0 skip_t3_session_cleanup
    nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -Command "try { $$cli = Join-Path $$env:USERPROFILE '.t3\bin\t3.cmd'; if (Test-Path $$cli) { $$raw = & $$cli auth session list --json 2>$$null; if ($$raw) { $$parsed = ($$raw | Out-String) | ConvertFrom-Json; $$list = if ($$null -ne $$parsed.sessions) { @($$parsed.sessions) } else { @($$parsed) }; foreach ($$s in $$list) { $$lbl = if ($$s.client -and $$s.client.label) { $$s.client.label } else { $$s.label }; if (($$lbl -eq 'T3 Pet (read-only)' -or $$lbl -eq 'T3 Pet (actions)') -and $$s.sessionId -match '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$$') { & $$cli auth session revoke $$s.sessionId 2>$$null | Out-Null } } } } } catch {}"`
    Pop $0
  skip_t3_session_cleanup:

  ; During interactive uninstall, ask whether to delete local app data (DPAPI-encrypted settings.json, logs, pet-runs/).
  IfSilent skip_appdata_cleanup
  IfFileExists "$APPDATA\T3 Pet\*.*" 0 skip_appdata_cleanup
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 \
      "Delete T3 Pet settings, encrypted credentials, logs, and pet build data?$\r$\n$\r$\nFolder: $APPDATA\T3 Pet" \
      /SD IDNO IDNO skip_appdata_cleanup
    RMDir /r "$APPDATA\T3 Pet"
  skip_appdata_cleanup:
!macroend
