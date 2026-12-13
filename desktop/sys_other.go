//go:build !windows

package main

import (
	"os"
	"os/exec"
	"strconv"
	"strings"
)

func hideWindow(*exec.Cmd) {}

// tunCounters returns the bytes sent into and received from the TUN.
func tunCounters() (tx, rx uint64, ok bool) {
	b, err := os.ReadFile("/proc/net/dev")
	if err != nil {
		return
	}
	for _, l := range strings.Split(string(b), "\n") {
		name, rest, found := strings.Cut(l, ":")
		f := strings.Fields(rest)
		if !found || strings.TrimSpace(name) != tunName || len(f) < 9 {
			continue
		}
		rx, _ = strconv.ParseUint(f[0], 10, 64)
		tx, _ = strconv.ParseUint(f[8], 10, 64)
		// The kernel counts from the interface's side: what apps send is its "transmit".
		return tx, rx, true
	}
	return
}
