package main

import (
	"os"
	"strings"
	"syscall"
	"unsafe"
)

// elevate relaunches the program through UAC when it is not running as Administrator (TUN needs it).
func elevate() {
	shell32 := syscall.NewLazyDLL("shell32.dll")
	if r, _, _ := shell32.NewProc("IsUserAnAdmin").Call(); r != 0 {
		return
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	var args []string
	for _, a := range os.Args[1:] {
		args = append(args, syscall.EscapeArg(a))
	}
	verb, _ := syscall.UTF16PtrFromString("runas")
	file, _ := syscall.UTF16PtrFromString(exe)
	params, _ := syscall.UTF16PtrFromString(strings.Join(args, " "))
	r, _, _ := shell32.NewProc("ShellExecuteW").Call(0, uintptr(unsafe.Pointer(verb)),
		uintptr(unsafe.Pointer(file)), uintptr(unsafe.Pointer(params)), 0, 1)
	if r > 32 { // the elevated copy took over; if UAC was refused, carry on without TUN
		os.Exit(0)
	}
}
