package main

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var geoName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,60}\.dat$`)

func geoDir() string { return filepath.Join(dataDir, "location_assets") }

// seedGeo copies the databases shipped next to Xray into the user's folder when they are missing.
func seedGeo() {
	for _, n := range []string{"geoip.dat", "geosite.dat"} {
		dst := filepath.Join(geoDir(), n)
		if _, err := os.Stat(dst); err == nil {
			continue
		}
		if b, err := os.ReadFile(filepath.Join(filepath.Dir(xrayBin), n)); err == nil {
			os.WriteFile(dst, b, 0600)
		}
	}
}

func geoRoutes(mux *http.ServeMux) {
	done := func(w http.ResponseWriter, result string) {
		reply(w, 200, map[string]any{"ok": result == "OK", "result": result})
	}
	mux.HandleFunc("GET /api/geo", func(w http.ResponseWriter, r *http.Request) {
		entries, _ := os.ReadDir(geoDir())
		text := ""
		for _, e := range entries {
			info, err := e.Info()
			if err != nil || e.IsDir() || !geoName.MatchString(e.Name()) {
				continue
			}
			same := 0
			a, _ := os.ReadFile(filepath.Join(geoDir(), e.Name()))
			if b, err := os.ReadFile(filepath.Join(filepath.Dir(xrayBin), e.Name())); err == nil && bytes.Equal(a, b) {
				same = 1
			}
			text += fmt.Sprintf("%s|%d|%d|%d\n", e.Name(), info.Size(), info.ModTime().Unix(), same)
		}
		reply(w, 200, map[string]any{"ok": true, "text": text})
	})
	mux.HandleFunc("POST /api/geo/delete", func(w http.ResponseWriter, r *http.Request) {
		n := str(body(r), "name")
		if !geoName.MatchString(n) {
			done(w, "FAIL")
			return
		}
		os.Remove(filepath.Join(geoDir(), n))
		seedGeo()
		done(w, "OK")
	})
	mux.HandleFunc("POST /api/geo/rename", func(w http.ResponseWriter, r *http.Request) {
		b := body(r)
		from, to := str(b, "from"), str(b, "to")
		if !geoName.MatchString(from) || !geoName.MatchString(to) {
			done(w, "FAIL")
			return
		}
		if _, err := os.Stat(filepath.Join(geoDir(), to)); err == nil && from != to {
			done(w, "EXISTS")
			return
		}
		if os.Rename(filepath.Join(geoDir(), from), filepath.Join(geoDir(), to)) != nil {
			done(w, "FAIL")
			return
		}
		seedGeo()
		done(w, "OK")
	})
	mux.HandleFunc("POST /api/geo/download", func(w http.ResponseWriter, r *http.Request) {
		u, err := url.Parse(str(body(r), "url"))
		var path string
		if err == nil && (u.Scheme == "http" || u.Scheme == "https") {
			path, err = download(u.String())
		} else {
			err = fmt.Errorf("bad URL")
		}
		if err != nil {
			reply(w, 200, map[string]any{"ok": false, "code": 1, "path": "", "meta": fmt.Sprintf(`{"ok":false,"error":%q}`, err)})
			return
		}
		reply(w, 200, map[string]any{"ok": true, "code": 0, "path": path, "meta": `{"ok":true}`})
	})
	mux.HandleFunc("POST /api/geo/install", func(w http.ResponseWriter, r *http.Request) {
		b := body(r)
		src, n := str(b, "src"), str(b, "name")
		stage := filepath.Join(dataDir, "geo_stage")
		if !geoName.MatchString(n) || filepath.Dir(filepath.Clean(src)) != stage || !strings.HasSuffix(src, ".part") {
			done(w, "FAIL_DL")
			return
		}
		if os.Rename(src, filepath.Join(geoDir(), n)) != nil {
			done(w, "FAIL_DL")
			return
		}
		done(w, "OK")
	})
}

// download saves a geo database (at most 256 MB) into the staging folder.
func download(u string) (string, error) {
	res, err := (&http.Client{Timeout: 10 * time.Minute}).Get(u)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return "", fmt.Errorf("HTTP %d", res.StatusCode)
	}
	stage := filepath.Join(dataDir, "geo_stage")
	os.MkdirAll(stage, 0700)
	p := filepath.Join(stage, "dl_"+randHex()[:16]+".part")
	f, err := os.Create(p)
	if err != nil {
		return "", err
	}
	n, err := io.Copy(f, io.LimitReader(res.Body, 256<<20+1))
	f.Close()
	if err == nil && (n == 0 || n > 256<<20) {
		err = fmt.Errorf("bad file size")
	}
	if err != nil {
		os.Remove(p)
		return "", err
	}
	return p, nil
}
