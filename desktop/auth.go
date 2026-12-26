// Password login for server mode (browser access).
package main

import (
	"bufio"
	"crypto/pbkdf2"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	authIter   = 600000
	sessionTTL = 24 * time.Hour
)

type account struct{ User, Salt, Hash string }

var (
	authMu   sync.Mutex
	sessions = map[string]time.Time{}
	fails    = map[string]int{}
	lockedTo = map[string]time.Time{}
	hashSlot = make(chan struct{}, 2) // bounds CPU spent on login floods
)

func authFile() string { return filepath.Join(dataDir, "auth.json") }

func hashPassword(pass, salt string) string {
	k, _ := pbkdf2.Key(sha256.New, pass, []byte(salt), authIter, 32)
	return hex.EncodeToString(k)
}

func loadAccount() (*account, error) {
	b, err := os.ReadFile(authFile())
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	a := &account{}
	if err == nil {
		err = json.Unmarshal(b, a)
	}
	return a, err
}

// setPassword reads the password from stdin so it never shows up in "ps".
func setPassword(user string) error {
	pass, _ := bufio.NewReader(os.Stdin).ReadString('\n')
	pass = strings.TrimRight(pass, "\r\n")
	if user == "" || len(pass) < 8 {
		return errors.New("user required, password needs at least 8 characters")
	}
	a := account{User: user, Salt: randHex()}
	a.Hash = hashPassword(pass, a.Salt)
	b, _ := json.Marshal(a)
	return os.WriteFile(authFile(), b, 0600)
}

func validSession(r *http.Request) bool {
	c, err := r.Cookie("mv")
	if err != nil {
		return false
	}
	authMu.Lock()
	defer authMu.Unlock()
	return time.Now().Before(sessions[c.Value])
}

func login(w http.ResponseWriter, r *http.Request, a *account) {
	ip, _, _ := net.SplitHostPort(r.RemoteAddr)
	authMu.Lock()
	wait := time.Until(lockedTo[ip])
	authMu.Unlock()
	if wait > 0 {
		reply(w, 429, map[string]any{"ok": false, "error": "too many attempts, try again later"})
		return
	}
	var in struct{ User, Password string }
	json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&in)
	hashSlot <- struct{}{}
	h := hashPassword(in.Password, a.Salt)
	<-hashSlot
	ok := subtle.ConstantTimeCompare([]byte(h), []byte(a.Hash)) == 1 && in.User == a.User

	authMu.Lock()
	defer authMu.Unlock()
	if !ok {
		if fails[ip]++; fails[ip] >= 5 { // 30s, doubling up to 16 min
			lockedTo[ip] = time.Now().Add(30 * time.Second << min(fails[ip]-5, 5))
		}
		reply(w, 401, map[string]any{"ok": false, "error": "wrong user name or password"})
		return
	}
	delete(fails, ip)
	delete(lockedTo, ip)
	for k, exp := range sessions {
		if time.Now().After(exp) {
			delete(sessions, k)
		}
	}
	t := randHex()
	sessions[t] = time.Now().Add(sessionTTL)
	http.SetCookie(w, &http.Cookie{Name: "mv", Value: t, Path: "/", HttpOnly: true, Secure: r.TLS != nil,
		SameSite: http.SameSiteStrictMode, MaxAge: int(sessionTTL.Seconds())})
	reply(w, 200, map[string]any{"ok": true, "csrf": csrf})
}

var publicFiles = map[string]bool{"/login.html": true, "/remote-login.js": true, "/remote-login.css": true,
	"/favicon.svg": true, "/favicon.png": true, "/apple-touch-icon.png": true}

// passwordGuard replaces the one-time token guard once an account exists. Over plain HTTP the Host
// header is still checked (DNS rebinding); with TLS the certificate already covers that.
func passwordGuard(a *account, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		if r.TLS == nil && r.Host != hostPort && r.Host != "localhost:"+strings.Split(hostPort, ":")[1] {
			http.Error(w, "bad host", http.StatusForbidden)
			return
		}
		switch {
		case r.URL.Path == "/api/login" && r.Method == http.MethodPost:
			login(w, r, a)
		case publicFiles[r.URL.Path]:
			next.ServeHTTP(w, r)
		case !validSession(r):
			if r.URL.Path == "/" || r.URL.Path == "/index.html" {
				http.Redirect(w, r, "/login.html", http.StatusFound)
				return
			}
			reply(w, 401, map[string]any{"ok": false, "error": "login required"})
		case r.Method != http.MethodGet && r.Header.Get("X-MV-CSRF") != csrf:
			http.Error(w, "csrf", http.StatusForbidden)
		case r.URL.Path == "/api/logout":
			c, _ := r.Cookie("mv")
			authMu.Lock()
			delete(sessions, c.Value)
			authMu.Unlock()
			reply(w, 200, map[string]any{"ok": true})
		case r.URL.Path == "/api/open": // would open a browser on the server
			reply(w, 501, map[string]any{"ok": false})
		default:
			r.Body = http.MaxBytesReader(w, r.Body, 8<<20)
			next.ServeHTTP(w, r)
		}
	})
}
