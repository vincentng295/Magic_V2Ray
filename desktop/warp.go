// Cloudflare WARP support for the "Generate built-in WARP account" button. The page registers the account itself
// through /api/http; what it cannot do without a shell is make the WireGuard key pair (`xray wg genkey` in the APK).
package main

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"net/http"
)

const warpAPIHost = "api.cloudflareclient.com"

// newWGKey returns a clamped X25519 private key and its public key, base64 as WireGuard writes them.
func newWGKey() (private, public string, err error) {
	var k [32]byte
	if _, err = rand.Read(k[:]); err != nil {
		return
	}
	k[0] &= 248
	k[31] = k[31]&127 | 64
	p, err := ecdh.X25519().NewPrivateKey(k[:])
	if err != nil {
		return
	}
	return base64.StdEncoding.EncodeToString(k[:]), base64.StdEncoding.EncodeToString(p.PublicKey().Bytes()), nil
}

// newP256Key returns the MASQUE device key pair as base64 DER: private SEC1, public PKIX.
func newP256Key() (private, public string, err error) {
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return
	}
	priv, err := x509.MarshalECPrivateKey(k)
	if err != nil {
		return
	}
	pub, err := x509.MarshalPKIXPublicKey(&k.PublicKey)
	if err != nil {
		return
	}
	return base64.StdEncoding.EncodeToString(priv), base64.StdEncoding.EncodeToString(pub), nil
}

// warpTLS: the WARP API tends to answer 403 to Go's TLS 1.3 handshake, so it gets TLS 1.2 (as wgcf does).
func warpTLS(tr *http.Transport, host string) {
	if host == warpAPIHost {
		tr.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12, MaxVersion: tls.VersionTLS12}
	}
}
