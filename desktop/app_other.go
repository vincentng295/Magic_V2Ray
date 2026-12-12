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
	"syscall"
)

var (
	port      *int
	noBrowser *bool
)

func frontFlags() {
	port = flag.Int("port", 8970, "WebUI port on 127.0.0.1")
	noBrowser = flag.Bool("no-browser", false, "do not open the browser")
}

func fatal(v any) { log.Fatal(v) }

func run() {
	token, hostPort = randHex(), fmt.Sprintf("127.0.0.1:%d", *port)
	ln, err := net.Listen("tcp", hostPort)
	if err != nil {
		fatal(err)
	}
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	go func() { <-sig; core.stop(); os.Exit(0) }()

	url := "http://" + hostPort + "/?token=" + token
	fmt.Println("Magic V2Ray PC:", url)
	fmt.Println("TUN needs root.")
	if !*noBrowser {
		openBrowser(url)
	}
	fatal(http.Serve(ln, guard(appHandler())))
}
