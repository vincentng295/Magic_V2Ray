// Tray icon and "start with Windows".
package main

import (
	"os"
	"os/exec"
	"strings"
	"syscall"
	"unsafe"
)

const (
	wmTray, wmEndSession                          = 0x8001, 0x0016
	taskName                                      = "MagicV2Ray"
	menuOpen, menuToggle, menuAutostart, menuExit = 1, 2, 3, 4
)

var (
	shell32        = syscall.NewLazyDLL("shell32.dll")
	pNotifyIcon    = shell32.NewProc("Shell_NotifyIconW")
	pPopupMenu     = user32.NewProc("CreatePopupMenu")
	pAppendMenu    = user32.NewProc("AppendMenuW")
	pTrackMenu     = user32.NewProc("TrackPopupMenu")
	pDestroyMenu   = user32.NewProc("DestroyMenu")
	pCursorPos     = user32.NewProc("GetCursorPos")
	pRegisterMsg   = user32.NewProc("RegisterWindowMessageW")
	trayIcon       uintptr
	taskbarCreated uintptr
)

type notifyIconData struct {
	size                uint32
	hwnd                uintptr
	id, flags, callback uint32
	icon                uintptr
	tip                 [128]uint16
	state, stateMask    uint32
	info                [256]uint16
	version             uint32
	infoTitle           [64]uint16
	infoFlags           uint32
	guid                [16]byte
	balloonIcon         uintptr
}

func tray(action uintptr) { // 0 add, 2 delete
	d := notifyIconData{hwnd: hwnd, id: 1, flags: 1 | 2 | 4, callback: wmTray, icon: trayIcon}
	d.size = uint32(unsafe.Sizeof(d))
	tip, _ := syscall.UTF16FromString(title)
	copy(d.tip[:], tip)
	pNotifyIcon.Call(action, uintptr(unsafe.Pointer(&d)))
}

func showMainWindow() {
	pShow.Call(hwnd, 5)
	pShow.Call(hwnd, 9)
	pForeground.Call(hwnd)
	if view != nil {
		view.Resize()
	}
}

func command(name string, args ...string) error {
	c := exec.Command(name, args...)
	hideWindow(c)
	return c.Run()
}

func autostartOn() bool { return command("schtasks", "/query", "/tn", taskName) == nil }

// A scheduled task, because a Run registry key cannot start an elevated program without a prompt.
func setAutostart(on bool) {
	var err error
	if on {
		exe, _ := os.Executable()
		script := `$ErrorActionPreference='Stop'; $u="$env:USERDOMAIN\$env:USERNAME"; ` +
			`Register-ScheduledTask -Force -TaskName '` + taskName + `' ` +
			`-Action (New-ScheduledTaskAction -Execute '` + strings.ReplaceAll(exe, "'", "''") + `' -Argument '-tray') ` +
			`-Trigger (New-ScheduledTaskTrigger -AtLogOn -User $u) ` +
			`-Principal (New-ScheduledTaskPrincipal -UserId $u -LogonType Interactive -RunLevel Highest) ` +
			`-Settings (New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0)`
		err = command("powershell", "-NoProfile", "-NonInteractive", "-Command", script)
	} else {
		err = command("schtasks", "/delete", "/tn", taskName, "/f")
	}
	if err != nil {
		messageBox("Could not change the startup task: " + err.Error())
	}
}

func trayMenu() {
	m, _, _ := pPopupMenu.Call()
	defer pDestroyMenu.Call(m)
	add := func(id, flags uintptr, text string) {
		pAppendMenu.Call(m, flags, id, uintptr(unsafe.Pointer(utf16(text))))
	}
	running := core.status() == "running"
	auto := autostartOn()
	toggle, check := "Start proxy", uintptr(0)
	if running {
		toggle = "Stop proxy"
	}
	if auto {
		check = 8 // MF_CHECKED
	}
	add(menuOpen, 0, "Open")
	add(menuToggle, 0, toggle)
	add(menuAutostart, check, "Start with Windows")
	add(menuExit, 0, "Exit")
	var pt struct{ x, y int32 }
	pCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	pForeground.Call(hwnd) // otherwise the menu does not close on an outside click
	id, _, _ := pTrackMenu.Call(m, 0x0102, uintptr(pt.x), uintptr(pt.y), 0, hwnd, 0)
	switch id {
	case menuOpen:
		showMainWindow()
	case menuToggle:
		go func() {
			if running {
				stopByUser()
			} else if err := startByUser(); err != nil {
				messageBox(err.Error())
			}
		}()
	case menuAutostart:
		go setAutostart(!auto)
	case menuExit:
		core.stop()
		tray(2)
		pDestroy.Call(hwnd)
	}
}
