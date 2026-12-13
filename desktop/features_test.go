package main

import (
	"encoding/base64"
	"strings"
	"testing"
)

func TestSubNodes(t *testing.T) {
	plain := "vless://a@b:1#x\r\njunk\nss://y\n"
	want := "vless://a@b:1#x\nss://y\n"
	if subNodes(plain) != want || subNodes(base64.StdEncoding.EncodeToString([]byte(plain))) != want {
		t.Fatal(subNodes(plain))
	}
}

func TestBindOutbounds(t *testing.T) {
	out := string(bindOutbounds([]byte(`{"outbounds":[{"protocol":"vless"},{"protocol":"vless","streamSettings":{"sockopt":{"dialerProxy":"x"}}}]}`), "eth9"))
	if strings.Count(out, `"interface":"eth9"`) != 1 {
		t.Fatal(out)
	}
}
