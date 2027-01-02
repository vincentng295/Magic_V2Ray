package main

import (
	"crypto/ecdh"
	"encoding/base64"
	"net/http"
	"testing"
)

func TestNewWGKey(t *testing.T) {
	priv, pub, err := newWGKey()
	if err != nil {
		t.Fatal(err)
	}
	k, _ := base64.StdEncoding.DecodeString(priv)
	if len(k) != 32 || k[0]&7 != 0 || k[31]&0xc0 != 0x40 {
		t.Fatalf("private key not clamped: %x", k)
	}
	p, err := ecdh.X25519().NewPrivateKey(k)
	if err != nil || base64.StdEncoding.EncodeToString(p.PublicKey().Bytes()) != pub {
		t.Fatal("public key does not match")
	}
}

func TestWarpTLS(t *testing.T) {
	tr := &http.Transport{}
	warpTLS(tr, "example.com")
	if tr.TLSClientConfig != nil {
		t.Fatal("other hosts must keep the default TLS settings")
	}
	warpTLS(tr, warpAPIHost)
	if tr.TLSClientConfig == nil {
		t.Fatal("WARP host not limited to TLS 1.2")
	}
}
