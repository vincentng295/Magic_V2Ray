// Magic V2Ray for PC: serves the Android WebUI (remote mode) and runs Xray with its own TUN.
package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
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

// guard: the backend runs elevated, so every request needs the right Host (DNS rebinding),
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
	case "windows":
		c = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	default:
		c = exec.Command("xdg-open", url)
	}
	_ = c.Start()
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
	port := flag.Int("port", 8970, "WebUI port on 127.0.0.1")
	noBrowser := flag.Bool("no-browser", false, "do not open the browser")
	flag.Parse()
	elevate()
	if err := os.MkdirAll(filepath.Join(dataDir, "location_assets"), 0700); err != nil {
		log.Fatal(err)
	}
	token, csrf, hostPort = randHex(), randHex(), fmt.Sprintf("127.0.0.1:%d", *port)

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

	ln, err := net.Listen("tcp", hostPort)
	urlFile := filepath.Join(dataDir, "url.txt")
	if err != nil {
		// Most likely already running: reopen its page.
		if old, e := os.ReadFile(urlFile); e == nil && !*noBrowser {
			openBrowser(string(old))
			return
		}
		log.Fatal(err)
	}
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	go func() { <-sig; core.stop(); os.Remove(urlFile); os.Exit(0) }()

	url := "http://" + hostPort + "/?token=" + token
	if err := os.WriteFile(urlFile, []byte(url), 0600); err != nil {
		log.Print(err)
	}
	fmt.Println("Magic V2Ray PC:", url)
	fmt.Println("Closing this window stops the proxy.")
	fmt.Println("TUN needs Administrator / root.")
	if !*noBrowser {
		openBrowser(url)
	}
	log.Fatal(http.Serve(ln, guard(mux)))
}
