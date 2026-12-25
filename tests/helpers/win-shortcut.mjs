// Sends the extension's real keyboard shortcut (Alt+Shift+S) to a specific Chrome
// window on Windows. Chrome only grants activeTab/tabCapture after a genuine user
// invocation, so the end-to-end test uses OS-level input focused on its own
// browser process — never on whatever window happens to be in front.

import { execFileSync } from 'node:child_process';

const PS = String.raw`
$src = @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class CSWin {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  static readonly IntPtr TOPMOST = new IntPtr(-1);
  static readonly IntPtr NOTOPMOST = new IntPtr(-2);
  const uint SWP = 0x0003 | 0x0040; // NOSIZE | NOMOVE | SHOWWINDOW

  public static List<string> List(uint pid) {
    var res = new List<string>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      uint wpid; GetWindowThreadProcessId(h, out wpid);
      if (wpid != pid) return true;
      var t = new StringBuilder(512); GetWindowText(h, t, 512);
      var c = new StringBuilder(256); GetClassName(h, c, 256);
      if (t.Length > 0) res.Add(h.ToInt64() + "|" + c + "|" + t);
      return true;
    }, IntPtr.Zero);
    return res;
  }

  public static bool IsForeground(long hwndVal) {
    return GetForegroundWindow().ToInt64() == hwndVal;
  }

  static bool TryAttachFocus(IntPtr hwnd) {
    IntPtr fg = GetForegroundWindow();
    uint fgPid; uint fgThread = GetWindowThreadProcessId(fg, out fgPid);
    uint cur = GetCurrentThreadId();
    AttachThreadInput(cur, fgThread, true);
    ShowWindow(hwnd, 9);
    BringWindowToTop(hwnd);
    SetForegroundWindow(hwnd);
    AttachThreadInput(cur, fgThread, false);
    System.Threading.Thread.Sleep(300);
    return GetForegroundWindow() == hwnd;
  }

  static bool TryClickFocus(IntPtr hwnd) {
    ShowWindow(hwnd, 9);
    SetWindowPos(hwnd, TOPMOST, 0, 0, 0, 0, SWP);
    System.Threading.Thread.Sleep(200);
    RECT r;
    if (!GetWindowRect(hwnd, out r)) return false;
    // Click an inert patch of page background near the top-left, inside the window.
    int x = r.Left + 80;
    int y = r.Top + 170;
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(80);
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero); // left down
    System.Threading.Thread.Sleep(50);
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero); // left up
    System.Threading.Thread.Sleep(350);
    bool ok = GetForegroundWindow() == hwnd;
    SetWindowPos(hwnd, NOTOPMOST, 0, 0, 0, 0, SWP);
    return ok;
  }

  public static string Focus(long hwndVal) {
    IntPtr hwnd = new IntPtr(hwndVal);
    if (TryAttachFocus(hwnd)) return "attach|True|" + GetForegroundWindow().ToInt64();
    if (IsForeground(hwndVal)) return "already|True|" + GetForegroundWindow().ToInt64();
    if (TryClickFocus(hwnd)) return "click|True|" + GetForegroundWindow().ToInt64();
    return "failed|False|" + GetForegroundWindow().ToInt64();
  }

  public static void ToggleShortcut() {
    keybd_event(0x12, 0, 0, UIntPtr.Zero); // Alt down
    keybd_event(0x10, 0, 0, UIntPtr.Zero); // Shift down
    keybd_event(0x53, 0, 0, UIntPtr.Zero); // S down
    System.Threading.Thread.Sleep(45);
    keybd_event(0x53, 0, 2, UIntPtr.Zero); // S up
    keybd_event(0x10, 0, 2, UIntPtr.Zero);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
  }
}
'@
Add-Type -TypeDefinition $src
$myPid = [uint32]$env:CS_PID
$needle = $env:CS_TITLE
$wins = [CSWin]::List($myPid)
Write-Output ("WINDOWS: " + ($wins -join " || "))
$target = $wins | Where-Object { $_ -like "*$needle*" } | Select-Object -First 1
if (-not $target) { Write-Output 'NO_TARGET'; exit 0 }
$hwnd = [int64]($target.Split('|')[0])
$focus = [CSWin]::Focus($hwnd)
Write-Output ("FOCUS: " + $focus)
if ($focus -like '*|True|*') {
  [CSWin]::ToggleShortcut()
  Write-Output 'KEYS_SENT'
} else {
  Write-Output 'ABORT_NOT_FOREGROUND'
}
`;

/**
 * Focus the Chrome window belonging to `browserPid` whose title contains
 * `titleIncludes`, then send Alt+Shift+S. Returns { ok, focused, sent, output }.
 */
export function sendToggleShortcut({ browserPid, titleIncludes }) {
  if (process.platform !== 'win32') {
    throw new Error('The OS-level shortcut helper currently supports Windows only');
  }
  const output = execFileSync('powershell.exe', ['-NoProfile', '-Command', PS], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CS_PID: String(browserPid),
      CS_TITLE: String(titleIncludes),
    },
    timeout: 15000,
  }).trim();
  return {
    output,
    focused: /FOCUS: [^|\r\n]+\|True\|/.test(output),
    sent: /KEYS_SENT/.test(output),
  };
}
