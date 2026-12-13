package main

import (
	"crypto/md5"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const socksAddr = "127.17.1.3:808" // the config's local SOCKS inbound

// subNodes returns the share links of a subscription body (plain or base64).
func subNodes(body string) string {
	if !strings.Contains(body, "://") {
		s := strings.Map(func(r rune) rune {
			switch r {
			case '\r', '\n', ' ', '\t', '=':
				return -1
			case '-':
				return '+'
			case '_':
				return '/'
			}
			return r
		}, body)
		b, err := base64.RawStdEncoding.DecodeString(s)
		if err != nil {
			return ""
		}
		body = string(b)
	}
	out := ""
	for _, l := range strings.Split(body, "\n") {
		if l = strings.TrimSpace(l); strings.Contains(l, "://") {
			out += l + "\n"
		}
	}
	return out
}

func fetchSub(u string) (string, error) {
	var last error
	for _, proxy := range []*url.URL{nil, {Scheme: "socks5", Host: socksAddr}} {
		tr := &http.Transport{Proxy: http.ProxyURL(proxy)}
		req, err := http.NewRequest("GET", u, nil)
		if err != nil {
			return "", err
		}
		req.Header.Set("User-Agent", "v2rayNG/2.2.3")
		res, err := (&http.Client{Transport: tr, Timeout: 40 * time.Second}).Do(req)
		if err != nil {
			last = err
			continue
		}
		b, err := io.ReadAll(io.LimitReader(res.Body, 16<<20))
		res.Body.Close()
		if err == nil && res.StatusCode == 200 {
			return string(b), nil
		}
		last = fmt.Errorf("HTTP %d %v", res.StatusCode, err)
	}
	return "", last
}

func sumHex(s string) string { h := md5.Sum([]byte(s)); return hex.EncodeToString(h[:]) }

// updateSubs is subupdate.c: download every registered subscription and leave the changed ones
// in pending_sublist.txt, which the WebUI imports the next time it is opened.
func updateSubs() {
	list, err := os.ReadFile(filepath.Join(dataDir, "autocheck_sublist.txt"))
	if err != nil {
		return
	}
	cache := filepath.Join(dataDir, "sublist_cache")
	os.MkdirAll(cache, 0700)
	pending := filepath.Join(dataDir, "pending_sublist.txt")
	if _, err := os.Stat(pending); err != nil { // the WebUI took the last one
		old, _ := filepath.Glob(filepath.Join(cache, "*.line"))
		for _, p := range old {
			os.Remove(p)
		}
	}
	for _, entry := range strings.Split(string(list), "\n") {
		entry = strings.TrimSpace(entry)
		i := strings.LastIndex(entry, "#")
		if i < 0 || !strings.HasPrefix(entry, "http") {
			continue
		}
		link, cat := entry[:i], entry[i+1:]
		if cat == "" || strings.Contains(cat, ":") {
			continue
		}
		body, err := fetchSub(link)
		nodes := subNodes(body)
		if err != nil || nodes == "" {
			log.Printf("subscription %q: no nodes (%v)", cat, err != nil)
			core.log.Write([]byte("[magicv2ray] subscription update failed: " + cat + "\n"))
			continue
		}
		key := filepath.Join(cache, sumHex(entry))
		if old, _ := os.ReadFile(key + ".sum"); string(old) == sumHex(nodes) {
			continue
		}
		line := cat + ":" + base64.StdEncoding.EncodeToString([]byte(nodes)) + "\n"
		if os.WriteFile(key+".line", []byte(line), 0600) == nil {
			os.WriteFile(key+".sum", []byte(sumHex(nodes)), 0600)
		}
	}
	all := ""
	lines, _ := filepath.Glob(filepath.Join(cache, "*.line"))
	for _, p := range lines {
		b, _ := os.ReadFile(p)
		all += string(b)
	}
	if all != "" {
		os.WriteFile(pending, []byte(all), 0600)
	}
}

func subLoop() {
	time.Sleep(90 * time.Second)
	for {
		updateSubs()
		time.Sleep(time.Hour)
	}
}
