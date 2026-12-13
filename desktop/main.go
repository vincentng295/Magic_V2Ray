// Magic V2Ray for PC: serves the Android WebUI (remote mode) and runs Xray with its own TUN.
package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"flag"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

var (
	webroot, dataDir, xrayBin string
	token, csrf, hostPort     string
)

func randHex() string {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		log.Fatal(err)
	}
	return hex.EncodeToString(b)
}

func reply(w http.ResponseWriter, code int, v map[string]any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

// guard: used by the browser mode. The backend runs elevated, so every request needs the right Host (DNS rebinding),
// the session cookie, and for anything but GET the CSRF header.
func guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != hostPort {
			http.Error(w, "bad host", http.StatusForbidden)
			return
		}
		if r.URL.Path == "/" && r.URL.Query().Get("token") == token {
			http.SetCookie(w, &http.Cookie{Name: "mv", Value: token, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode})
			http.Redirect(w, r, "/index.html", http.StatusFound)
			return
		}
		if c, err := r.Cookie("mv"); err != nil || c.Value != token {
			http.Error(w, "open the URL printed by magicv2ray-pc", http.StatusUnauthorized)
			return
		}
		if r.Method != http.MethodGet && r.Header.Get("X-MV-CSRF") != csrf {
			http.Error(w, "csrf", http.StatusForbidden)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 8<<20)
		next.ServeHTTP(w, r)
	})
}

// index.html with the remote shim and overrides injected, like RemoteWebServer.injectShim.
func serveIndex(w http.ResponseWriter) {
	b, err := os.ReadFile(filepath.Join(webroot, "index.html"))
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	s := string(b)
	if i := strings.Index(s, "<script"); i >= 0 {
		s = s[:i] + "<script src=\"remote-shim.js\"></script>\n    " + s[i:]
	}
	s = strings.Replace(s, `<script src="main.js"></script>`,
		"<script src=\"main.js\"></script>\n    <script src=\"remote-override.js\"></script>", 1)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	io.WriteString(w, s)
}

func openBrowser(url string) {
	var c *exec.Cmd
	switch runtime.GOOS {
	case "windows": // explorer drops the Administrator token
		c = exec.Command("explorer.exe", url)
	default:
		c = exec.Command("xdg-open", url)
	}
	_ = c.Start()
}

// appHandler serves the WebUI and the API, without any authentication of its own.
func appHandler() http.Handler {
	mux := http.NewServeMux()
	routes(mux)
	files := http.FileServer(http.Dir(webroot))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/index.html" || r.URL.Path == "/" {
			serveIndex(w)
			return
		}
		files.ServeHTTP(w, r)
	})
	return mux
}

func main() {
	exe, _ := os.Executable()
	base := filepath.Dir(exe)
	cfgDir, _ := os.UserConfigDir()
	xn := "xray"
	if runtime.GOOS == "windows" {
		xn = "xray.exe"
	}
	flag.StringVar(&webroot, "webroot", filepath.Join(base, "webroot"), "WebUI directory")
	flag.StringVar(&dataDir, "data", filepath.Join(cfgDir, "magic_v2ray"), "data directory")
	flag.StringVar(&xrayBin, "xray", filepath.Join(base, xn), "Xray binary (wintun.dll next to it on Windows)")
	frontFlags()
	flag.Parse()
	if err := os.MkdirAll(filepath.Join(dataDir, "location_assets"), 0700); err != nil {
		fatal(err)
	}
	csrf = randHex()
	seedGeo()
	go subLoop()
	run()
}
