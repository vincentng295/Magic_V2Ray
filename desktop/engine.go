package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// ring keeps the tail of Xray's output in memory.
type ring struct {
	mu sync.Mutex
	b  []byte
}

func (r *ring) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.b = append(r.b, p...)
	if len(r.b) > 512<<10 {
		r.b = append([]byte(nil), r.b[len(r.b)-256<<10:]...)
	}
	return len(p), nil
}

func (r *ring) tail(n int) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	l := strings.SplitAfter(string(r.b), "\n")
	if len(l) > n+1 {
		l = l[len(l)-n-1:]
	}
	return strings.Join(l, "")
}

func (r *ring) clear() { r.mu.Lock(); r.b = nil; r.mu.Unlock() }

type engine struct {
	mu    sync.Mutex
	iface string // real interface, noted before the TUN takes the default route
	cmd   *exec.Cmd
	done  chan struct{}
	state string
	log   ring
}

var core = &engine{state: "stopped"}

func xrayCmd(config string) *exec.Cmd {
	c := exec.Command(xrayBin, "run", "-c", config)
	c.Env = append(os.Environ(), "XRAY_LOCATION_ASSET="+geoDir())
	hideWindow(c)
	return c
}

func (e *engine) physical() string { e.mu.Lock(); defer e.mu.Unlock(); return e.iface }

func (e *engine) status() string { e.mu.Lock(); defer e.mu.Unlock(); return e.state }

func (e *engine) start() error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.state == "running" {
		return nil
	}
	cfg, err := buildRunConfig()
	if err != nil {
		return err
	}
	if e.iface = upstreamIface(); e.iface == "" {
		e.iface = physicalIface()
	}
	if err := protectOn(); err != nil {
		return err
	}
	c := xrayCmd(cfg)
	c.Stdout, c.Stderr = &e.log, &e.log
	if err := c.Start(); err != nil {
		return err
	}
	done := make(chan struct{})
	e.cmd, e.done, e.state = c, done, "running"
	go func() {
		c.Wait()
		e.mu.Lock()
		if e.cmd == c && e.state == "running" {
			e.state = "crashed"
		}
		e.mu.Unlock()
		close(done)
	}()
	select { // catch a config or permission error right away
	case <-done:
		e.state = "crashed"
		return errors.New("xray exited, see the Xray log")
	case <-time.After(700 * time.Millisecond):
		return nil
	}
}

func (e *engine) stop() {
	e.mu.Lock()
	c, done := e.cmd, e.done
	e.cmd, e.state = nil, "stopped"
	e.mu.Unlock()
	if c == nil {
		return
	}
	// Interrupt lets Xray undo routes and DNS; Windows cannot signal it, so it is killed there.
	if c.Process.Signal(os.Interrupt) != nil {
		c.Process.Kill()
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		c.Process.Kill()
		<-done
	}
	protectOff()
}

func readSettings() map[string]any {
	out := map[string]any{}
	raw, err := os.ReadFile(filepath.Join(dataDir, "settings.base64"))
	if err != nil {
		return out
	}
	if dec, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(raw))); err == nil {
		json.Unmarshal(dec, &out)
	}
	return out
}

// upstreamIface is the interface chosen on the Network tab, or "" for automatic. A saved
// interface that is not up right now also means automatic, as on Android.
func upstreamIface() string {
	name, _ := readSettings()["upstreamIface"].(string)
	if name == "" || name == "auto" || name == tunName {
		return ""
	}
	if i, err := net.InterfaceByName(name); err != nil || i.Flags&net.FlagUp == 0 {
		return ""
	}
	return name
}

// buildRunConfig turns the WebUI's config (written for a TUN whose routes Android sets up)
// into one where Xray manages the routes itself. config.v3.json is left untouched.
func buildRunConfig() (string, error) {
	raw, err := os.ReadFile(filepath.Join(dataDir, "config.v3.json"))
	if err != nil {
		return "", errors.New("no config yet: select a node first")
	}
	var excluded []string
	if on, _ := readSettings()["excludeApps"].(bool); on {
		list, _ := os.ReadFile(filepath.Join(dataDir, "excludelist.txt"))
		excluded = strings.Fields(strings.ReplaceAll(string(list), "\r", ""))
	}
	ipv6, _ := readSettings()["enableIPv6"].(bool)
	out, err := patchConfig(raw, excluded, ipv6)
	if err != nil {
		return "", err
	}
	p := filepath.Join(dataDir, "config.run.json")
	return p, os.WriteFile(p, out, 0600)
}

func patchConfig(raw []byte, excluded []string, ipv6 bool) ([]byte, error) {
	var cfg map[string]any
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	if err := d.Decode(&cfg); err != nil {
		return nil, err
	}
	inbounds, _ := cfg["inbounds"].([]any)
	var tunTag string
	for _, v := range inbounds {
		in, _ := v.(map[string]any)
		if in == nil || in["protocol"] != "tun" {
			continue
		}
		s, _ := in["settings"].(map[string]any)
		if s == nil {
			s = map[string]any{}
			in["settings"] = s
		}
		tunTag, _ = in["tag"].(string)
		s["name"] = tunName
		// Two halves instead of /0: they win over an existing default route whatever its metric.
		gateway, routes := []string{"198.18.0.1/16"}, []string{"0.0.0.0/1", "128.0.0.0/1"}
		if hasIPv6() { // v6 addresses and routes fail on hosts with IPv6 disabled
			// Routed into the TUN even with IPv6 off, so that it is dropped there instead of leaking.
			routes = append(routes, "::/1", "8000::/1")
			if ipv6 { // same addresses as on Android; the global-looking one makes apps willing to use IPv6
				gateway = append(gateway, "fdfe:dcba:9876::1/64", "2001:db8:7872:6179::1/64")
			}
		}
		s["gateway"] = gateway
		s["dns"] = []string{"1.1.1.1"} // hijacked by the config's port-53 rule
		s["autoSystemRoutingTable"] = routes
		s["autoOutboundsInterface"] = "auto"
		if iface := upstreamIface(); iface != "" {
			s["autoOutboundsInterface"] = iface
		}
		s["autoSystemWfpBlockLeak"] = []string{"dns", "misconfigtun"} // Windows only
	}
	if tunTag == "" {
		return nil, errors.New("the config has no tun inbound")
	}
	if len(excluded) > 0 {
		rt, _ := cfg["routing"].(map[string]any)
		if rt == nil {
			rt = map[string]any{}
			cfg["routing"] = rt
		}
		rules, _ := rt["rules"].([]any)
		rule := map[string]any{"type": "field", "inboundTag": []string{tunTag}, "process": excluded, "outboundTag": "direct"}
		// after the DNS hijack rules, so excluded apps still resolve
		i := 0
		for i < len(rules) {
			if m, _ := rules[i].(map[string]any); m == nil || m["port"] == nil || !isPort53(m["port"]) {
				break
			}
			i++
		}
		rt["rules"] = append(rules[:i:i], append([]any{rule}, rules[i:]...)...)
	}
	if !ipv6 {
		dropIPv6(cfg, tunTag)
	}
	return json.MarshalIndent(cfg, "", "  ")
}

// dropIPv6 makes "drop all IPv6 from the TUN" the first rule, like NonRootEnv.dropIpv6.
func dropIPv6(cfg map[string]any, tunTag string) {
	// A Professional-mode config may lack the outbound; the traffic would then take the default one.
	outs, _ := cfg["outbounds"].([]any)
	if !slices.ContainsFunc(outs, func(v any) bool { o, _ := v.(map[string]any); return o["tag"] == "drop" }) {
		block := map[string]any{"action": "block", "delay": 0, "logLevel": "none"}
		cfg["outbounds"] = append(outs, map[string]any{"tag": "drop", "protocol": "freedom",
			"settings": map[string]any{"firewall": []any{block}}})
	}
	rt, _ := cfg["routing"].(map[string]any)
	if rt == nil {
		rt = map[string]any{}
		cfg["routing"] = rt
	}
	rules, _ := rt["rules"].([]any)
	rule := map[string]any{"type": "field", "inboundTag": []string{tunTag}, "ip": []string{"::/0"}, "outboundTag": "drop"}
	rt["rules"] = append([]any{rule}, rules...)
}

func hasIPv6() bool {
	l, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		return false
	}
	l.Close()
	return true
}

func isPort53(v any) bool {
	s, _ := json.Marshal(v)
	return strings.Trim(string(s), `"`) == "53"
}

// The marker makes a start with Windows (-tray) reconnect only if the user had not stopped the proxy.
func marker() string { return filepath.Join(dataDir, "autoconnect") }

func startByUser() error {
	err := core.start()
	if err == nil {
		os.WriteFile(marker(), nil, 0600)
	}
	return err
}

func stopByUser() {
	os.Remove(marker())
	core.stop()
}
