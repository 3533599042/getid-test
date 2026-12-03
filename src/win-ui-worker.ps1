$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$csharpSource = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class QqWinUiInterop {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct POINT {
    public int X;
    public int Y;
  }

  public class WinRow {
    public long Hwnd;
    public int Pid;
    public string ClassName;
    public string Title;
    public int Left;
    public int Top;
    public int Width;
    public int Height;
  }

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hWndParent, EnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr hWnd, ref POINT pt);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT pt);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);

  private const uint WM_MOUSEMOVE = 0x0200;
  private const uint WM_LBUTTONDOWN = 0x0201;
  private const uint WM_LBUTTONUP = 0x0202;
  private const uint WM_MOUSEWHEEL = 0x020A;
  private const uint MK_LBUTTON = 0x0001;
  private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  private const uint MOUSEEVENTF_LEFTUP = 0x0004;
  private const uint MOUSEEVENTF_WHEEL = 0x0800;

  private static IntPtr MakeLParam(int lo, int hi) {
    return new IntPtr(((hi & 0xffff) << 16) | (lo & 0xffff));
  }

  public static List<WinRow> ListWindowsByPids(int[] pidArray) {
    HashSet<int> pids = new HashSet<int>();
    if (pidArray != null) {
      foreach (int p in pidArray) pids.Add(p);
    }
    List<WinRow> result = new List<WinRow>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint pid = 0;
      GetWindowThreadProcessId(h, out pid);
      if (pids.Contains((int)pid) && IsWindowVisible(h) && !IsIconic(h)) {
        RECT r;
        if (GetWindowRect(h, out r)) {
          int w = r.Right - r.Left;
          int ht = r.Bottom - r.Top;
          if (w >= 260 && ht >= 220) {
            StringBuilder t = new StringBuilder(256);
            StringBuilder c = new StringBuilder(256);
            GetWindowText(h, t, 256);
            GetClassName(h, c, 256);
            WinRow row = new WinRow();
            row.Hwnd = h.ToInt64();
            row.Pid = (int)pid;
            row.ClassName = c.ToString();
            row.Title = t.ToString();
            row.Left = r.Left;
            row.Top = r.Top;
            row.Width = w;
            row.Height = ht;
            result.Add(row);
          }
        }
      }
      return true;
    }, IntPtr.Zero);
    return result;
  }

  public static RECT GetRect(long hwnd64) {
    RECT r;
    GetWindowRect(new IntPtr(hwnd64), out r);
    return r;
  }

  public static IntPtr FindRenderChild(IntPtr hwnd) {
    IntPtr found = IntPtr.Zero;
    EnumChildWindows(hwnd, delegate(IntPtr child, IntPtr l) {
      StringBuilder c = new StringBuilder(128);
      GetClassName(child, c, 128);
      if (c.ToString() == "Chrome_RenderWidgetHostHWND" && IsWindowVisible(child)) {
        found = child;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return found != IntPtr.Zero ? found : hwnd;
  }

  public static long GetFgHwnd() {
    return GetForegroundWindow().ToInt64();
  }

  public static void SendWindowToBottom(long hwnd64) {
    IntPtr hwnd = new IntPtr(hwnd64);
    IntPtr HWND_BOTTOM = new IntPtr(1);
    SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, 0x0010 | 0x0002 | 0x0001);
  }

  public static void PostClick(long hwnd64, int screenX, int screenY) {
    IntPtr target = FindRenderChild(new IntPtr(hwnd64));
    POINT pt = new POINT();
    pt.X = screenX;
    pt.Y = screenY;
    ScreenToClient(target, ref pt);
    IntPtr lp = MakeLParam(pt.X, pt.Y);
    PostMessage(target, WM_MOUSEMOVE, IntPtr.Zero, lp);
    Thread.Sleep(20);
    PostMessage(target, WM_LBUTTONDOWN, new IntPtr((int)MK_LBUTTON), lp);
    Thread.Sleep(35);
    PostMessage(target, WM_LBUTTONUP, IntPtr.Zero, lp);
  }

  public static void PostWheel(long hwnd64, int screenX, int screenY, int delta) {
    IntPtr target = FindRenderChild(new IntPtr(hwnd64));
    IntPtr lp = MakeLParam(screenX, screenY);
    int steps = Math.Max(2, Math.Min(6, Math.Abs(delta) / 240));
    int step = delta / steps;
    if (step == 0) step = delta;
    IntPtr wp = new IntPtr(unchecked((int)((uint)(ushort)(short)step << 16)));
    for (int i = 0; i < steps; i++) {
      PostMessage(target, WM_MOUSEWHEEL, wp, lp);
      Thread.Sleep(40);
    }
  }

  public static void ForegroundClick(long hwnd64, int screenX, int screenY) {
    IntPtr hwnd = new IntPtr(hwnd64);
    POINT orig;
    GetCursorPos(out orig);
    SetForegroundWindow(hwnd);
    Thread.Sleep(45);
    SetCursorPos(screenX, screenY);
    Thread.Sleep(25);
    mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    Thread.Sleep(35);
    mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
    Thread.Sleep(20);
    SetCursorPos(orig.X, orig.Y);
  }

  public static void ForegroundWheel(long hwnd64, int screenX, int screenY, int delta) {
    IntPtr hwnd = new IntPtr(hwnd64);
    POINT orig;
    GetCursorPos(out orig);
    SetForegroundWindow(hwnd);
    Thread.Sleep(45);
    SetCursorPos(screenX, screenY);
    Thread.Sleep(20);
    int steps = Math.Max(2, Math.Min(6, Math.Abs(delta) / 240));
    int step = delta / steps;
    if (step == 0) step = delta;
    for (int i = 0; i < steps; i++) {
      mouse_event(MOUSEEVENTF_WHEEL, 0, 0, unchecked((uint)step), UIntPtr.Zero);
      Thread.Sleep(40);
    }
    SetCursorPos(orig.X, orig.Y);
  }
}
'@

Add-Type -TypeDefinition $csharpSource

function Write-JsonLine([object]$obj) {
  $json = $obj | ConvertTo-Json -Compress -Depth 6
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

function Get-CardInvokePattern([System.Windows.Automation.AutomationElement]$el) {
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $cur = $el
  for ($depth = 0; $depth -lt 4 -and $null -ne $cur; $depth++) {
    $pat = $null
    if ($cur.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) {
      return [System.Windows.Automation.InvokePattern]$pat
    }
    try {
      $cur = $walker.GetParent($cur)
    } catch {
      break
    }
  }
  return $null
}

function Handle-ListWindows {
  $qqPids = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^QQ($|Guild)' } | ForEach-Object { [int]$_.Id })
  $rows = @()
  if ($qqPids.Count -gt 0) {
    $rows = @([QqWinUiInterop]::ListWindowsByPids([int[]]$qqPids))
  }

  $windows = @()
  $gameWindow = $null
  foreach ($r in $rows) {
    $isGame = ($r.Title -match '经典农场|QQ经典农场')
    if ($isGame -and $null -eq $gameWindow) {
      $gameWindow = [ordered]@{
        hwnd = $r.Hwnd
        pid = $r.Pid
        title = $r.Title
        className = $r.ClassName
        width = $r.Width
        height = $r.Height
      }
      continue
    }

    $score = 0
    if ($r.Title -match '频道|牧场|QQ') { $score += 1 }
    if ($r.ClassName -match 'Chrome_WidgetWin') { $score += 2 }
    if ($r.Width -ge 500 -and $r.Height -ge 400) { $score += 1 }

    try {
      $el = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$r.Hwnd)
      $all = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      $limit = [Math]::Min($all.Count, 350)
      for ($i = 0; $i -lt $limit; $i++) {
        $nm = $all[$i].Current.Name
        if ($nm -and ($nm -match '蜜薯售卖|QQ经典牧场|QQ小程序·QQ经典农场|【🔥')) {
          $score += 10
          break
        }
      }
    } catch {
      # Ignore UIA probe errors for non-accessible windows
    }

    $windows += [ordered]@{
      hwnd = $r.Hwnd
      pid = $r.Pid
      title = if ($r.Title) { $r.Title } else { "QQ 窗口 ($($r.Width)x$($r.Height))" }
      className = $r.ClassName
      width = $r.Width
      height = $r.Height
      score = $score
    }
  }

  $sorted = @($windows | Sort-Object -Property @{ Expression = 'score'; Descending = $true }, @{ Expression = 'width'; Descending = $true })
  return [ordered]@{ ok = $true; windows = $sorted; gameWindow = $gameWindow }
}

function Handle-ScanCards([Int64]$hwnd) {
  if ($hwnd -le 0) {
    return [ordered]@{ ok = $false; error = '无效窗口句柄' }
  }
  $rect = [QqWinUiInterop]::GetRect($hwnd)
  $winTop = $rect.Top
  $winBottom = $rect.Bottom
  $winLeft = $rect.Left
  $winRight = $rect.Right
  if ($winRight -le $winLeft -or $winBottom -le $winTop) {
    return [ordered]@{ ok = $false; error = '目标窗口已最小化或不可见，请保持 QQ 频道窗口打开（不要最小化）' }
  }

  $safeTop = $winTop + 95
  $safeBottom = $winBottom - 55
  $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)
  $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $limit = [Math]::Min($all.Count, 2800)

  $taggedCards = @()
  $fallbackCards = @()

  for ($i = 0; $i -lt $limit; $i++) {
    $item = $all[$i]
    $cur = $item.Current
    $nm = $cur.Name
    if ([string]::IsNullOrWhiteSpace($nm)) { continue }

    $b = $cur.BoundingRectangle
    if ([double]::IsInfinity($b.X) -or [double]::IsNaN($b.X) -or $b.Width -lt 20 -or $b.Height -lt 8) { continue }
    $cx = [int]($b.X + $b.Width / 2)
    $cy = [int]($b.Y + $b.Height / 2)
    if ($cy -lt $safeTop -or $cy -gt $safeBottom -or $cx -lt $winLeft + 10 -or $cx -gt $winRight - 10) { continue }

    if ($nm -match '【🔥(\d+)币(?:·余(\d+))?】\s*#([0-9a-fA-F]{4})') {
      $price = [int]$matches[1]
      $knownQuota = if ($matches[2]) { [int]$matches[2] } else { $null }
      $tag = $matches[3].ToLower()
      $pat = Get-CardInvokePattern $item
      $taggedCards += [ordered]@{
        key = "tag:$tag"
        tag = $tag
        price = $price
        knownQuota = $knownQuota
        title = $nm.Substring(0, [Math]::Min($nm.Length, 80))
        x = $cx
        y = $cy
        canInvoke = ($null -ne $pat)
      }
    } elseif ($taggedCards.Count -eq 0 -and $nm -match 'QQ小程序·QQ经典农场') {
      $fallbackCards += [ordered]@{
        key = "pos:$($cx - ($cx % 40))_$($cy - ($cy % 24))"
        tag = ''
        price = $null
        knownQuota = $null
        title = $nm
        x = $cx
        y = [Math]::Max($safeTop, $cy - 32)
        canInvoke = $false
      }
    }
  }

  $rawList = if ($taggedCards.Count -gt 0) { $taggedCards } else { $fallbackCards }
  $ordered = @($rawList | Sort-Object -Property @{ Expression = { $_.y } })
  $deduped = @()
  $seenKeys = @{}
  foreach ($c in $ordered) {
    if ($seenKeys.ContainsKey($c.key)) { continue }
    $seenKeys[$c.key] = $true
    $tooClose = $false
    foreach ($prev in $deduped) {
      if ([Math]::Abs($prev.y - $c.y) -lt 24) {
        $tooClose = $true
        break
      }
    }
    if (-not $tooClose) {
      $deduped += $c
    }
  }

  return [ordered]@{
    ok = $true
    cards = $deduped
    winRect = [ordered]@{ left = $winLeft; top = $winTop; right = $winRight; bottom = $winBottom }
  }
}

function Handle-ClickCard($req) {
  $hwnd = [Int64]$req.hwnd
  $tag = [string]$req.tag
  $x = [int]$req.x
  $y = [int]$req.y
  $mode = [string]$req.mode
  $subMode = [string]$req.subMode
  $keepGameBehind = [bool]$req.keepGameBehind
  $gameHwnd = if ($req.gameHwnd) { [Int64]$req.gameHwnd } else { [Int64]0 }

  $prevFg = [QqWinUiInterop]::GetFgHwnd()
  $method = 'postmessage'
  $invoked = $false

  if ($mode -eq 'foreground') {
    [QqWinUiInterop]::ForegroundClick($hwnd, $x, $y)
    $method = 'foreground'
    $invoked = $true
  } elseif ($subMode -eq 'invoke' -and $tag) {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)
    $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $limit = [Math]::Min($all.Count, 2800)
    for ($i = 0; $i -lt $limit; $i++) {
      $item = $all[$i]
      $nm = $item.Current.Name
      if ($nm -and $nm -match "#$tag\b") {
        $pat = Get-CardInvokePattern $item
        if ($null -ne $pat) {
          $pat.Invoke()
          $invoked = $true
          $method = 'invoke'
          break
        }
      }
    }
  } else {
    [QqWinUiInterop]::PostClick($hwnd, $x, $y)
    $method = 'postmessage'
    $invoked = $true
  }

  if ($keepGameBehind -and $gameHwnd -gt 0 -and $mode -ne 'foreground') {
    Start-Sleep -Milliseconds 140
    $curFg = [QqWinUiInterop]::GetFgHwnd()
    if ($curFg -eq $gameHwnd -and $prevFg -ne $gameHwnd) {
      [QqWinUiInterop]::SendWindowToBottom($gameHwnd)
    }
  }

  return [ordered]@{ ok = $true; method = $method; invoked = $invoked }
}

function Handle-Scroll($req) {
  $hwnd = [Int64]$req.hwnd
  $mode = [string]$req.mode
  $delta = if ($req.delta) { [int]$req.delta } else { -480 }
  $rect = [QqWinUiInterop]::GetRect($hwnd)
  $cx = [int]($rect.Left + ($rect.Right - $rect.Left) * 0.45)
  $cy = [int]($rect.Top + ($rect.Bottom - $rect.Top) * 0.55)

  if ($mode -eq 'foreground') {
    [QqWinUiInterop]::ForegroundWheel($hwnd, $cx, $cy, $delta)
    return [ordered]@{ ok = $true; method = 'foreground_wheel' }
  }

  $scrolled = $false
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)
    $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $limit = [Math]::Min($all.Count, 1200)
    $bestPat = $null
    $bestArea = 0
    for ($i = 0; $i -lt $limit; $i++) {
      $pat = $null
      if ($all[$i].TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$pat)) {
        $sp = [System.Windows.Automation.ScrollPattern]$pat
        if ($sp.Current.VerticallyScrollable) {
          $b = $all[$i].Current.BoundingRectangle
          if (-not [double]::IsInfinity($b.Width) -and $b.Width -gt 200 -and $b.Height -gt 200) {
            $area = $b.Width * $b.Height
            if ($area -gt $bestArea) {
              $bestArea = $area
              $bestPat = $sp
            }
          }
        }
      }
    }
    if ($null -ne $bestPat) {
      $beforePct = -1.0
      try { $beforePct = [double]$bestPat.Current.VerticalScrollPercent } catch { $beforePct = -1.0 }
      $bestPat.Scroll([System.Windows.Automation.ScrollAmount]::NoAmount, [System.Windows.Automation.ScrollAmount]::LargeIncrement)
      $scrolled = $true
      Start-Sleep -Milliseconds 30
      $afterPct = $beforePct
      try { $afterPct = [double]$bestPat.Current.VerticalScrollPercent } catch { $afterPct = $beforePct }
      if ($beforePct -ge 99 -or [Math]::Abs($afterPct - $beforePct) -lt 0.1) {
        [QqWinUiInterop]::PostWheel($hwnd, $cx, $cy, $delta)
        return [ordered]@{ ok = $true; method = 'uia_scroll+wheel' }
      }
    }
  } catch {
    # Fallback to WM_MOUSEWHEEL below
  }

  if (-not $scrolled) {
    [QqWinUiInterop]::PostWheel($hwnd, $cx, $cy, $delta)
    return [ordered]@{ ok = $true; method = 'postmessage_wheel' }
  }
  return [ordered]@{ ok = $true; method = 'uia_scroll' }
}

function Handle-RefreshChannel($req) {
  $hwnd = [Int64]$req.hwnd
  if ($hwnd -le 0) {
    return [ordered]@{ ok = $false; error = '无效窗口句柄' }
  }

  $winRect = [QqWinUiInterop]::GetRect($hwnd)
  if ($winRect.Right -le $winRect.Left -or $winRect.Bottom -le $winRect.Top) {
    return [ordered]@{ ok = $false; error = '目标窗口已最小化或不可见，请保持 QQ 频道窗口打开' }
  }

  $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)
  $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $limit = [Math]::Min($all.Count, 2800)
  $minX = $winRect.Left + [Math]::Max(100, ($winRect.Right - $winRect.Left) * 0.1)
  $topMin = $winRect.Top + 80
  $topMax = $winRect.Top + 280
  $candidates = @()

  for ($i = 0; $i -lt $limit; $i++) {
    $item = $all[$i]
    $cur = $item.Current
    if ($cur.Name -ne '全部' -or -not $cur.IsEnabled -or $cur.IsOffscreen) { continue }

    $b = $cur.BoundingRectangle
    if ([double]::IsInfinity($b.X) -or [double]::IsNaN($b.X) -or $b.Width -lt 12 -or $b.Height -lt 8) { continue }
    $cx = [int]($b.X + $b.Width / 2)
    $cy = [int]($b.Y + $b.Height / 2)
    if ($cx -lt $minX -or $cx -gt $winRect.Right - 20 -or $cy -lt $topMin -or $cy -gt $topMax) { continue }

    $candidates += [pscustomobject]@{ Element = $item; X = $cx; Y = $cy }
  }

  $target = $candidates | Sort-Object -Property @{ Expression = { $_.Y } }, @{ Expression = { $_.X } } | Select-Object -First 1
  if ($null -eq $target) {
    return [ordered]@{ ok = $false; error = '未找到频道列表顶部“全部”控件，请确认 QQ 经典牧场频道页面已打开' }
  }

  $invoke = $null
  if ([string]$req.mode -eq 'foreground') {
    [QqWinUiInterop]::ForegroundClick($hwnd, [int]$target.X, [int]$target.Y)
    $method = 'foreground_click_all'
  } elseif ($target.Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
    $invoke.Invoke()
    $method = 'uia_invoke_all'
  } else {
    [QqWinUiInterop]::PostClick($hwnd, [int]$target.X, [int]$target.Y)
    $method = 'postmessage_click_all'
  }

  Start-Sleep -Milliseconds 180
  return [ordered]@{ ok = $true; method = $method; target = '全部'; x = $target.X; y = $target.Y }
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  try {
    $req = $line | ConvertFrom-Json
    $cmd = [string]$req.cmd
    if ($cmd -eq 'quit') {
      Write-JsonLine ([ordered]@{ ok = $true })
      break
    } elseif ($cmd -eq 'ping') {
      Write-JsonLine ([ordered]@{ ok = $true })
    } elseif ($cmd -eq 'list_windows') {
      Write-JsonLine (Handle-ListWindows)
    } elseif ($cmd -eq 'scan_cards') {
      Write-JsonLine (Handle-ScanCards ([Int64]$req.hwnd))
    } elseif ($cmd -eq 'click_card') {
      Write-JsonLine (Handle-ClickCard $req)
    } elseif ($cmd -eq 'scroll') {
      Write-JsonLine (Handle-Scroll $req)
    } elseif ($cmd -eq 'refresh_channel') {
      Write-JsonLine (Handle-RefreshChannel $req)
    } else {
      Write-JsonLine ([ordered]@{ ok = $false; error = "未知指令: $cmd" })
    }
  } catch {
    Write-JsonLine ([ordered]@{ ok = $false; error = $_.Exception.Message })
  }
}
