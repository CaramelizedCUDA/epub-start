param(
  [Parameter(Mandatory=$true)][string]$FilePath,
  [int]$TimeoutSec = 25
)
# Fill the epub-start native open-file dialog with a full path and confirm it.
# Language-independent: finds the dialog by window class #32770 owned by the
# epub-start process instead of matching a localized window title.
# Self-verifying: after confirming, checks the dialog actually closed and retries.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class Win32 {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, System.UIntPtr dwExtraInfo);
}
'@
$VK_MENU = 0x12
$KEYEVENTF_KEYUP = 0x0002
function Enter-Foreground($hwnd) {
  # Windows foreground lockout (SPI_GETFOREGROUNDLOCKTIMEOUT) rejects SetForegroundWindow
  # from processes without recent user input. Holding ALT lifts the restriction — this is
  # the documented AutoIt-style workaround.
  [Win32]::keybd_event($VK_MENU, 0, 0, [System.UIntPtr]::Zero)
  Start-Sleep -Milliseconds 60
  [void][Win32]::SetForegroundWindow($hwnd)
  Start-Sleep -Milliseconds 60
  [Win32]::keybd_event($VK_MENU, 0, $KEYEVENTF_KEYUP, [System.UIntPtr]::Zero)
}
function Find-Dialog {
  $script:found = [IntPtr]::Zero
  $cb = [Win32+EnumWindowsProc]{
    param($h, $l)
    if ([Win32]::IsWindowVisible($h)) {
      $c = New-Object System.Text.StringBuilder 64
      [void][Win32]::GetClassName($h, $c, 64)
      if ($c.ToString() -eq '#32770') {
        $procId = 0
        [void][Win32]::GetWindowThreadProcessId($h, [ref]$procId)
        $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
        if ($proc -and $proc.ProcessName -eq 'epub-start') { $script:found = $h; return $false }
      }
    }
    return $true
  }
  [void][Win32]::EnumWindows($cb, [IntPtr]::Zero)
  return $script:found
}
Set-Clipboard -Value $FilePath
$wshell = New-Object -ComObject WScript.Shell
$deadline = (Get-Date).AddSeconds($TimeoutSec)
$hwnd = [IntPtr]::Zero
while ((Get-Date) -lt $deadline) {
  $hwnd = Find-Dialog
  if ($hwnd -ne [IntPtr]::Zero) { break }
  Start-Sleep -Milliseconds 300
}
if ($hwnd -eq [IntPtr]::Zero) { Write-Error 'file dialog not found'; exit 1 }

# Wiggle the foreground chain: attach thread input is overkill; a cheap trick that
# works around the Windows foreground lock is to send no keys to other windows and
# simply retry SetForegroundWindow, which succeeds more often right after input events.
for ($attempt = 1; $attempt -le 3; $attempt++) {
  Enter-Foreground $hwnd
  Start-Sleep -Milliseconds 600
  $fg = [Win32]::GetForegroundWindow()
  Write-Output "attempt ${attempt}: foreground-after-set=$([int64]$fg) dialog=$([int64]$hwnd)"
  $wshell.SendKeys('%n')
  Start-Sleep -Milliseconds 400
  $wshell.SendKeys('^a')
  Start-Sleep -Milliseconds 200
  $wshell.SendKeys('^v')
  Start-Sleep -Milliseconds 500
  $wshell.SendKeys('{ENTER}')
  Start-Sleep -Milliseconds 1500
  $still = Find-Dialog
  if ($still -eq [IntPtr]::Zero) {
    Write-Output "attempt ${attempt}: dialog closed, fill accepted"
    exit 0
  }
  Write-Output "attempt ${attempt}: dialog still open, retrying"
}
Write-Error 'dialog did not close after 3 fill attempts'
exit 1
