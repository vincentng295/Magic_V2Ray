// Keeps incoming connections (SSH, this panel) off the TUN: replies from the machine's own
// addresses are routed by a copy of the physical default route, not by Xray's /1 routes.
package main

import (
	"encoding/json"
	"fmt"
	"os/exec"
	"strconv"
	"sync"
	"time"
)

const (
	prefLocal   = "8970"
	prefDefault = "8971"
	prefFwdLAN  = "8972"
	prefFwd     = "8973"
)

var (
	protMu   sync.Mutex
	protSig  string
	protStop chan struct{}
)

type ipRoute struct {
	Dev, Gateway string
	Flags        []string
}

type ipLink struct {
	Ifindex  int
	Ifname   string
	AddrInfo []struct{ Local, Scope string } `json:"addr_info"`
}

func ipJSON(v any, args ...string) error {
	b, err := exec.Command("ip", append([]string{"-j"}, args...)...).Output()
	if err != nil {
		return fmt.Errorf("ip %v: %w", args, err)
	}
	return json.Unmarshal(b, v)
}

func ipRun(args ...string) error {
	if out, err := exec.Command("ip", args...).CombinedOutput(); err != nil {
		return fmt.Errorf("ip %v: %s", args, out)
	}
	return nil
}

// forwardBypass keeps traffic this machine only routes (hotspot clients, containers, VMs) off
// the TUN: connected and specific routes first, then the physical default route.
func forwardBypass(fam, table string) [][]string {
	return [][]string{
		{fam, "rule", "add", "not", "iif", "lo", "lookup", "main", "suppress_prefixlength", "1", "pref", prefFwdLAN},
		{fam, "rule", "add", "not", "iif", "lo", "lookup", table, "pref", prefFwd},
	}
}

// plan lists the ip commands needed for the current addresses and default routes.
func plan(allowTether bool) ([][]string, error) {
	var cmds [][]string
	for _, fam := range []string{"-4", "-6"} {
		var routes []ipRoute
		var links []ipLink
		if err := ipJSON(&routes, fam, "route", "show", "default", "table", "main"); err != nil {
			return nil, err
		}
		if err := ipJSON(&links, fam, "addr", "show"); err != nil {
			return nil, err
		}
		index := map[string]int{}
		for _, l := range links {
			index[l.Ifname] = l.Ifindex
		}
		tables := map[string]string{} // device -> table, first (best metric) route wins
		first := ""
		for _, r := range routes {
			if r.Dev == tunName || tables[r.Dev] != "" {
				continue
			}
			t := strconv.Itoa(8970 + index[r.Dev])
			c := []string{fam, "route", "replace", "default"}
			if r.Gateway != "" {
				c = append(c, "via", r.Gateway)
			}
			c = append(c, "dev", r.Dev, "table", t)
			for _, f := range r.Flags {
				if f == "onlink" {
					c = append(c, "onlink")
				}
			}
			cmds, tables[r.Dev] = append(cmds, c), t
			if first == "" {
				first = t
			}
		}
		if !allowTether && first != "" {
			cmds = append(cmds, forwardBypass(fam, first)...)
		}
		for _, l := range links {
			for _, a := range l.AddrInfo {
				t := tables[l.Ifname]
				if t == "" {
					t = first
				}
				if l.Ifname == tunName || a.Scope != "global" || t == "" {
					continue
				}
				cmds = append(cmds,
					[]string{fam, "rule", "add", "from", a.Local, "lookup", "main", "suppress_prefixlength", "1", "pref", prefLocal},
					[]string{fam, "rule", "add", "from", a.Local, "lookup", t, "pref", prefDefault})
			}
		}
	}
	return cmds, nil
}

func clearRules() {
	for _, fam := range []string{"-4", "-6"} {
		for _, pref := range []string{prefLocal, prefDefault, prefFwdLAN, prefFwd} {
			for i := 0; i < 256 && ipRun(fam, "rule", "del", "pref", pref) == nil; i++ {
			}
		}
	}
}

func applyRules() error {
	protMu.Lock()
	defer protMu.Unlock()
	allow, set := readSettings()["allowTether"].(bool)
	cmds, err := plan(allow || !set) // on by default
	if err != nil {
		return err
	}
	if sig := fmt.Sprint(cmds); sig != protSig {
		clearRules()
		for _, c := range cmds {
			if err := ipRun(c...); err != nil {
				return err
			}
		}
		protSig = sig
	}
	return nil
}

// protectOn must succeed before Xray takes the default route.
func protectOn() error {
	protectOff()
	if err := applyRules(); err != nil {
		protectOff()
		return fmt.Errorf("cannot protect incoming connections: %w", err)
	}
	stop := make(chan struct{})
	protStop = stop
	go func() { // addresses and gateways change (DHCP, reconnect)
		for {
			select {
			case <-stop:
				return
			case <-time.After(5 * time.Second):
				_ = applyRules()
			}
		}
	}()
	return nil
}

func protectOff() {
	if protStop != nil {
		close(protStop)
		protStop = nil
	}
	protMu.Lock()
	defer protMu.Unlock()
	clearRules()
	protSig = ""
}
