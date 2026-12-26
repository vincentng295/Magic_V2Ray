package main

import (
	"encoding/json"
	"fmt"
	"net"
	"strings"
)

const tunName = "xraytun0"

// physicalIface is the interface that reaches the internet. Only meaningful while the TUN is down.
func physicalIface() string {
	c, err := net.Dial("udp4", "8.8.8.8:53") // no packet is sent
	if err != nil {
		return ""
	}
	defer c.Close()
	local := c.LocalAddr().(*net.UDPAddr).IP
	list, _ := net.Interfaces()
	for _, i := range list {
		addrs, _ := i.Addrs()
		for _, a := range addrs {
			if n, ok := a.(*net.IPNet); ok && n.IP.Equal(local) && i.Name != tunName {
				return i.Name
			}
		}
	}
	return ""
}

// bindOutbounds makes a probe Xray dial through the real interface, so the running TUN does not
// capture it and send the test through the current node.
func bindOutbounds(raw []byte, iface string) []byte {
	var cfg map[string]any
	if iface == "" || json.Unmarshal(raw, &cfg) != nil {
		return raw
	}
	outs, _ := cfg["outbounds"].([]any)
	for _, v := range outs {
		o, _ := v.(map[string]any)
		if o == nil || o["protocol"] == "blackhole" || o["protocol"] == "loopback" || o["protocol"] == "dns" {
			continue
		}
		ss, _ := o["streamSettings"].(map[string]any)
		if ss == nil {
			ss = map[string]any{}
			o["streamSettings"] = ss
		}
		so, _ := ss["sockopt"].(map[string]any)
		if so == nil {
			so = map[string]any{}
			ss["sockopt"] = so
		}
		if so["dialerProxy"] == nil || so["dialerProxy"] == "" {
			so["interface"] = iface
		}
	}
	out, err := json.Marshal(cfg)
	if err != nil {
		return raw
	}
	return out
}

// ifaceNames lists the interfaces that can be chosen as the upstream: up, not loopback or
// our TUN, and holding an address other than a link-local one.
func ifaceNames() []string {
	names := []string{}
	list, _ := net.Interfaces()
	for _, i := range list {
		if i.Flags&net.FlagUp == 0 || i.Flags&net.FlagLoopback != 0 || i.Name == tunName {
			continue
		}
		addrs, _ := i.Addrs()
		for _, a := range addrs {
			if n, ok := a.(*net.IPNet); ok && n.IP.IsGlobalUnicast() {
				names = append(names, i.Name)
				break
			}
		}
	}
	return names
}

// addrText lists addresses the way `ip -o addr` does, for the latency tab.
func addrText() string {
	var b strings.Builder
	list, _ := net.Interfaces()
	for _, i := range list {
		if i.Flags&net.FlagUp == 0 {
			continue
		}
		addrs, _ := i.Addrs()
		for _, a := range addrs {
			ip, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			family, scope := "inet", "global"
			if ip.IP.To4() == nil {
				family = "inet6"
			}
			if ip.IP.IsLoopback() {
				scope = "host"
			} else if ip.IP.IsLinkLocalUnicast() {
				scope = "link"
			}
			fmt.Fprintf(&b, "%d: %s    %s %s scope %s\n", i.Index, strings.ReplaceAll(i.Name, " ", "_"), family, ip, scope)
		}
	}
	return b.String()
}
