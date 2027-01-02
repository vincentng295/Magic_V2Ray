package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Same keys as RemoteApi.FILES.
var dataFiles = map[string]string{
	"profiles": "profiles.base64", "active": "active_config.txt", "settings": "settings.base64",
	"config": "config.v3.json", "hosts": "hosts", "excludelist": "excludelist.txt",
	"bypassiface": "bypassIface.txt", "autocheck": "autocheck_sublist.txt",
	"pending": "pending_sublist.txt", "iphunt": "ip_hunt.list",
}

var passwordMode bool // set when the panel has a login

var version = "dev" // build.sh sets it with -X main.version

var (
	probeMu sync.Mutex
	probes  = map[string]*exec.Cmd{}
)

func body(r *http.Request) map[string]any {
	m := map[string]any{}
	json.NewDecoder(r.Body).Decode(&m)
	return m
}

func str(m map[string]any, k string) string  { s, _ := m[k].(string); return s }
func num(m map[string]any, k string) float64 { f, _ := m[k].(float64); return f }

func routes(mux *http.ServeMux) {
	ok := func(w http.ResponseWriter, m map[string]any) { m["ok"] = true; reply(w, 200, m) }

	mux.HandleFunc("GET /api/session", func(w http.ResponseWriter, r *http.Request) { ok(w, map[string]any{"csrf": csrf}) })
	// "nonroot" makes the page take moddir/datadir from here. The paths are virtual: the shim
	// only matches them as text, so real Windows paths (with spaces) never reach it.
	mux.HandleFunc("GET /api/info", func(w http.ResponseWriter, r *http.Request) {
		ok(w, map[string]any{"mode": "nonroot", "platform": "pc", "os": runtime.GOOS, "auth": passwordMode, "version": version,
			"moddir": "/mv/mod", "datadir": "/mv/data", "stubdir": "/mv/stubs", "socks": "127.17.1.3:808"})
	})

	mux.HandleFunc("/api/proxy/{verb}", func(w http.ResponseWriter, r *http.Request) {
		verb := r.PathValue("verb")
		if verb != "status" && r.Method != http.MethodPost {
			reply(w, 405, map[string]any{"ok": false})
			return
		}
		var err error
		switch verb {
		case "start":
			err = startByUser()
		case "stop":
			stopByUser()
		case "restart", "reload":
			core.stop()
			err = startByUser()
		case "reapply":
			if core.status() == "running" {
				core.stop()
				err = core.start()
			}
		}
		s := core.status()
		code, msg := 0, ""
		if verb == "status" {
			code = map[string]int{"running": 0, "stopped": 1, "crashed": 2}[s]
		}
		if err != nil {
			code, msg = 1, err.Error()
			core.log.Write([]byte("[magicv2ray] " + msg + "\n"))
		}
		reply(w, 200, map[string]any{"ok": code == 0, "code": code, "out": s + "\n", "err": msg, "state": s})
	})

	mux.HandleFunc("/api/files/{key}", func(w http.ResponseWriter, r *http.Request) {
		name, found := dataFiles[r.PathValue("key")]
		if !found {
			reply(w, 404, map[string]any{"ok": false, "error": "unknown file"})
			return
		}
		p := filepath.Join(dataDir, name)
		var err error
		switch r.Method {
		case http.MethodGet:
			b, e := os.ReadFile(p)
			if e != nil && !errors.Is(e, os.ErrNotExist) {
				err = e
				break
			}
			ok(w, map[string]any{"exists": e == nil, "content": string(b)})
			return
		case http.MethodPut:
			s, isStr := body(r)["content"].(string)
			if !isStr {
				err = errors.New("content required")
				break
			}
			if err = os.WriteFile(p+".tmp", []byte(s), 0600); err == nil {
				err = os.Rename(p+".tmp", p)
			}
		case http.MethodDelete:
			if e := os.Remove(p); e != nil && !errors.Is(e, os.ErrNotExist) {
				err = e
			}
		}
		if err != nil {
			reply(w, 500, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		ok(w, map[string]any{})
	})

	mux.HandleFunc("/api/log", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete {
			core.log.clear()
			ok(w, map[string]any{})
			return
		}
		n, err := strconv.Atoi(r.URL.Query().Get("lines"))
		if err != nil || n < 1 || n > 5000 {
			n = 200
		}
		ok(w, map[string]any{"text": core.log.tail(n)})
	})

	mux.HandleFunc("POST /api/resolve", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		ips, _ := net.DefaultResolver.LookupHost(ctx, str(body(r), "host"))
		if len(ips) > 8 {
			ips = ips[:8]
		}
		reply(w, 200, map[string]any{"ok": len(ips) > 0, "ips": ips})
	})

	mux.HandleFunc("POST /api/tcping", func(w http.ResponseWriter, r *http.Request) {
		b := body(r)
		ms := int64(-1)
		timeout := time.Duration(max(200, min(10000, num(b, "timeoutMs")))) * time.Millisecond
		for _, h := range strings.Split(str(b, "host"), ",") {
			t := time.Now()
			c, err := net.DialTimeout("tcp", net.JoinHostPort(h, strconv.Itoa(int(num(b, "port")))), timeout)
			if err == nil {
				c.Close()
				ms = max(1, time.Since(t).Milliseconds())
				break
			}
		}
		reply(w, 200, map[string]any{"ok": ms >= 0, "ms": ms})
	})

	mux.HandleFunc("POST /api/http", httpFetch)

	mux.HandleFunc("POST /api/warp/p256", func(w http.ResponseWriter, r *http.Request) {
		private, public, err := newP256Key()
		if err != nil {
			reply(w, 500, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		ok(w, map[string]any{"privateKey": private, "publicKey": public})
	})

	mux.HandleFunc("POST /api/wg/genkey", func(w http.ResponseWriter, r *http.Request) {
		private, public, err := newWGKey()
		if err != nil {
			reply(w, 500, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		ok(w, map[string]any{"privateKey": private, "publicKey": public})
	})

	mux.HandleFunc("POST /api/open", func(w http.ResponseWriter, r *http.Request) {
		u, err := url.Parse(str(body(r), "url"))
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
			reply(w, 400, map[string]any{"ok": false})
			return
		}
		openBrowser(u.String())
		ok(w, map[string]any{})
	})

	mux.HandleFunc("GET /api/apps", func(w http.ResponseWriter, r *http.Request) {
		apps := []map[string]any{}
		for _, n := range processNames() {
			apps = append(apps, map[string]any{"packageName": n, "appLabel": n, "isSystem": false})
		}
		ok(w, map[string]any{"apps": apps})
	})

	// Throw-away Xray used by "Check IP". While the TUN is up its traffic is captured too.
	mux.HandleFunc("POST /api/probe/start", func(w http.ResponseWriter, r *http.Request) {
		b := body(r)
		cfg, err := base64.StdEncoding.DecodeString(str(b, "config"))
		h := "p" + strconv.Itoa(int(num(b, "slot")))
		p := filepath.Join(dataDir, "probe-"+h+".json")
		if err == nil && core.status() == "running" {
			cfg = bindOutbounds(cfg, core.physical())
		}
		if err == nil {
			err = os.WriteFile(p, cfg, 0600)
		}
		var c *exec.Cmd
		if err == nil {
			c = xrayCmd(p)
			err = c.Start()
		}
		if err != nil {
			reply(w, 500, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		probeMu.Lock()
		if old := probes[h]; old != nil {
			old.Process.Kill()
		}
		probes[h] = c
		probeMu.Unlock()
		go func() { c.Wait() }()
		time.Sleep(500 * time.Millisecond)
		ok(w, map[string]any{"handle": h})
	})
	mux.HandleFunc("POST /api/probe/stop", func(w http.ResponseWriter, r *http.Request) {
		h := str(body(r), "handle")
		probeMu.Lock()
		if c := probes[h]; c != nil {
			c.Process.Kill()
			delete(probes, h)
		}
		probeMu.Unlock()
		ok(w, map[string]any{})
	})

	mux.HandleFunc("POST /api/probe/obs", func(w http.ResponseWriter, r *http.Request) {
		b := body(r)
		cfg, err := base64.StdEncoding.DecodeString(str(b, "config"))
		var parsed struct {
			API struct{ Listen string } `json:"api"`
		}
		if err != nil || json.Unmarshal(cfg, &parsed) != nil {
			reply(w, 400, map[string]any{"ok": false, "error": "bad config"})
			return
		}
		host, _, err := net.SplitHostPort(parsed.API.Listen)
		if ip := net.ParseIP(host); err != nil || ip == nil || !ip.IsLoopback() {
			reply(w, 400, map[string]any{"ok": false, "error": "api must listen on loopback"})
			return
		}
		if core.status() == "running" {
			cfg = bindOutbounds(cfg, core.physical())
		}
		p := filepath.Join(dataDir, "obs-"+randHex()[:12]+".json")
		if err := os.WriteFile(p, cfg, 0600); err != nil {
			reply(w, 500, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		defer os.Remove(p)
		c := xrayCmd(p)
		if err := c.Start(); err != nil {
			reply(w, 500, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		defer func() { c.Process.Kill(); c.Wait() }()
		wait := time.Duration(max(1000, min(30000, num(b, "waitMs")))) * time.Millisecond
		ok(w, map[string]any{"out": waitObservatory(r.Context(), parsed.API.Listen, wait)})
	})

	// The latency tab measures through /api/http; this only feeds its interface addresses.
	mux.HandleFunc("GET /api/latency", func(w http.ResponseWriter, r *http.Request) {
		ok(w, map[string]any{"running": false, "time": "", "addr": addrText()})
	})
	mux.HandleFunc("GET /api/net/addr", func(w http.ResponseWriter, r *http.Request) {
		ok(w, map[string]any{"text": addrText()})
	})
	mux.HandleFunc("GET /api/net/ifaces", func(w http.ResponseWriter, r *http.Request) {
		ok(w, map[string]any{"text": strings.Join(ifaceNames(), "\n")})
	})
	mux.HandleFunc("GET /api/traffic/host", func(w http.ResponseWriter, r *http.Request) {
		tx, rx, up := tunCounters()
		reply(w, 200, map[string]any{"ok": up, "iface": tunName, "tx": tx, "rx": rx})
	})
	geoRoutes(mux)

	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		reply(w, 501, map[string]any{"ok": false, "error": "not available on PC yet"})
	})
}

func processNames() []string {
	set := map[string]bool{}
	if runtime.GOOS == "windows" {
		c := exec.Command("tasklist", "/fo", "csv", "/nh")
		hideWindow(c)
		out, _ := c.Output()
		for _, l := range strings.Split(string(out), "\n") {
			if f := strings.SplitN(l, `","`, 2); len(f) == 2 {
				set[strings.TrimPrefix(f[0], `"`)] = true
			}
		}
	} else {
		links, _ := filepath.Glob("/proc/[0-9]*/exe")
		for _, l := range links {
			if t, err := os.Readlink(l); err == nil {
				set[filepath.Base(strings.TrimSuffix(t, " (deleted)"))] = true
			}
		}
	}
	names := []string{}
	for n := range set {
		names = append(names, n)
	}
	sort.Strings(names)
	return names
}

// httpFetch mirrors HttpBridge for the page (subscriptions, IP lookup). Loopback and link-local
// targets are refused; a SOCKS proxy must itself be on loopback.
func httpFetch(w http.ResponseWriter, r *http.Request) {
	o := body(r)
	start := time.Now()
	var ttfb int64
	fail := func(msg string) {
		m, _ := json.Marshal(map[string]any{"ok": false, "error": msg})
		reply(w, 200, map[string]any{"code": 1, "body": "", "meta": string(m)})
	}
	u, err := url.Parse(str(o, "url"))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		fail("bad URL")
		return
	}
	dialer := &net.Dialer{Timeout: 15 * time.Second}
	tr := &http.Transport{}
	defer tr.CloseIdleConnections()
	warpTLS(tr, u.Hostname())
	if socks := str(o, "socks"); socks != "" {
		h, _, err := net.SplitHostPort(socks)
		if ip := net.ParseIP(h); err != nil || ip == nil || !ip.IsLoopback() {
			fail("SOCKS address not allowed")
			return
		}
		tr.Proxy = http.ProxyURL(&url.URL{Scheme: "socks5", Host: socks})
		if ip := net.ParseIP(u.Hostname()); u.Hostname() == "localhost" || ip != nil && (ip.IsLoopback() || ip.IsLinkLocalUnicast()) {
			fail("local address not allowed")
			return
		}
	} else {
		dialer.Control = func(_, addr string, _ syscall.RawConn) error {
			h, _, _ := net.SplitHostPort(addr)
			if ip := net.ParseIP(h); ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsUnspecified() {
				return errors.New("local address not allowed")
			}
			return nil
		}
		tr.DialContext = dialer.DialContext
	}
	limit := int(max(0, min(5, num(o, "maxRedirects"))))
	if _, set := o["maxRedirects"]; !set {
		limit = 3
	}
	timeout := num(o, "timeoutMs")
	if timeout == 0 {
		timeout = 15000
	}
	client := &http.Client{Transport: tr, Timeout: time.Duration(min(60000, timeout)) * time.Millisecond,
		CheckRedirect: func(_ *http.Request, via []*http.Request) error {
			if len(via) > limit {
				return errors.New("too many redirects")
			}
			return nil
		}}
	method := str(o, "method")
	if method == "" {
		method = "GET"
	}
	req, err := http.NewRequestWithContext(r.Context(), method, u.String(), strings.NewReader(str(o, "body")))
	if err != nil {
		fail(err.Error())
		return
	}
	if hs, _ := o["headers"].(map[string]any); hs != nil {
		for k, v := range hs {
			if s, ok := v.(string); ok {
				req.Header.Set(k, s)
			}
		}
	}
	res, err := client.Do(req)
	if err != nil {
		fail(err.Error())
		return
	}
	ttfb = max(1, time.Since(start).Milliseconds())
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 16<<20))
	if err != nil {
		fail(err.Error())
		return
	}
	headers := map[string]string{}
	for k := range res.Header {
		headers[strings.ToLower(k)] = res.Header.Get(k)
	}
	meta, _ := json.Marshal(map[string]any{"ok": true, "status": res.StatusCode, "url": res.Request.URL.String(),
		"finalUrl": res.Request.URL.String(), "userinfo": res.Header.Get("Subscription-Userinfo"), "headers": headers, "size": len(data), "ttfbMs": ttfb, "totalMs": time.Since(start).Milliseconds()})
	text := string(data)
	if str(o, "encoding") == "base64" {
		text = base64.StdEncoding.EncodeToString(data)
	}
	reply(w, 200, map[string]any{"code": 0, "body": text, "meta": string(meta)})
}
