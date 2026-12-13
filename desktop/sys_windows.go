package main

import (
	"net"
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

// hideWindow keeps console programs started by the GUI from flashing a window.
func hideWindow(c *exec.Cmd) {
	c.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000} // CREATE_NO_WINDOW
}

func tunCounters() (tx, rx uint64, ok bool) {
	i, err := net.InterfaceByName(tunName)
	if err != nil {
		return
	}
	row := windows.MibIfRow2{InterfaceIndex: uint32(i.Index)}
	if windows.GetIfEntry2Ex(0, &row) != nil {
		return
	}
	return row.OutOctets, row.InOctets, true
}
