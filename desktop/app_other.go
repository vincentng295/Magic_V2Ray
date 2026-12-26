//go:build !windows

// Linux (and others): no native window yet, so the WebUI is served on 127.0.0.1.
package main

import (
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"
)

var (
	port                            *int
	noBrowser                       *bool
	listen, certFile, keyFile, user *string
)

func frontFlags() {
	port = flag.Int("port", 8970, "WebUI port")
	listen = flag.String("listen", "127.0.0.1", "WebUI address; anything but loopback needs a password")
	certFile = flag.String("cert", "", "TLS certificate file (plain HTTP without -cert and -key)")
	keyFile = flag.String("key", "", "TLS key file")
	user = flag.String("set-password", "", "set the login `user`, read the password from stdin, and exit")
	noBrowser = flag.Bool("no-browser", false, "do not open the browser")
}

func fatal(v any) { log.Fatal(v) }

func run() {
	if *user != "" {
		if err := setPassword(*user); err != nil {
			fatal(err)
		}
		return
	}
	acc, err := loadAccount()
	if err != nil {
		fatal(err)
	}
	ip := net.ParseIP(*listen)
	if ip == nil {
		fatal("-listen must be an IP address")
	}
	tls := *certFile != "" && *keyFile != ""
	if (*certFile == "") != (*keyFile == "") {
		fatal("-cert and -key go together")
	}
	if !ip.IsLoopback() && acc == nil {
		fatal("refusing to listen on " + *listen + " without -set-password")
	}
	token, hostPort = randHex(), net.JoinHostPort(*listen, strconv.Itoa(*port))
	ln, err := net.Listen("tcp", hostPort)
	if err != nil {
		fatal(err)
	}
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	go func() { <-sig; core.stop(); os.Exit(0) }() // keeps the autoconnect marker

	handler := guard(appHandler())
	if acc != nil {
		passwordMode = true
		handler = passwordGuard(acc, appHandler())
		if _, err := os.Stat(marker()); err == nil {
			go func() { // the network may not be ready right after boot
				for i := 0; i < 10; i++ {
					if err := core.start(); err == nil {
						return
					}
					time.Sleep(3 * time.Second)
					if _, err := os.Stat(marker()); err != nil {
						return
					}
				}
			}()
		}
		fmt.Println("Magic V2Ray panel on", hostPort)
	} else {
		url := "http://" + hostPort + "/?token=" + token
		fmt.Println("Magic V2Ray PC:", url, "(TUN needs root)")
		if !*noBrowser {
			openBrowser(url)
		}
	}
	srv := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	if tls {
		fatal(srv.ServeTLS(ln, *certFile, *keyFile))
	}
	fatal(srv.Serve(ln))
}
