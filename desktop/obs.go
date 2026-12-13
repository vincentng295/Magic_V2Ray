package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// pbWalk calls fn for every field of a protobuf message (varint and length-delimited only).
func pbWalk(b []byte, fn func(field, v uint64, sub []byte)) {
	for len(b) > 0 {
		key, n := binary.Uvarint(b)
		if n <= 0 {
			return
		}
		b = b[n:]
		v, n := binary.Uvarint(b)
		if n <= 0 {
			return
		}
		b = b[n:]
		var sub []byte
		if key&7 == 2 {
			if v > uint64(len(b)) {
				return
			}
			sub, b = b[:v], b[v:]
		} else if key&7 != 0 {
			return
		}
		fn(key>>3, v, sub)
	}
}

// observatory asks a probe Xray for ObservatoryService.GetOutboundStatus (gRPC over h2c)
// and returns "<tag>\t<alive 0|1>\t<delay ms>" lines, like the Android obsprobe applet.
func observatory(ctx context.Context, addr string) (string, error) {
	p := new(http.Protocols)
	p.SetUnencryptedHTTP2(true)
	tr := &http.Transport{Protocols: p}
	defer tr.CloseIdleConnections()
	req, err := http.NewRequestWithContext(ctx, "POST",
		"http://"+addr+"/xray.core.app.observatory.command.ObservatoryService/GetOutboundStatus",
		strings.NewReader("\x00\x00\x00\x00\x00")) // one empty message
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/grpc")
	req.Header.Set("TE", "trailers")
	res, err := tr.RoundTrip(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil || len(b) < 5 {
		return "", errors.New("no observatory answer")
	}
	out := ""
	pbWalk(b[5:], func(f, _ uint64, result []byte) {
		if f != 1 {
			return
		}
		pbWalk(result, func(f, _ uint64, st []byte) {
			if f != 1 {
				return
			}
			var alive, delay uint64
			tag := ""
			pbWalk(st, func(f, v uint64, s []byte) {
				switch f {
				case 1:
					alive = v
				case 2:
					delay = v
				case 4:
					tag = string(s)
				}
			})
			out += fmt.Sprintf("%s\t%d\t%d\n", tag, alive, delay)
		})
	})
	return out, nil
}

// waitObservatory polls until the outbound "proxy" has a result or the time is up.
func waitObservatory(ctx context.Context, addr string, wait time.Duration) (out string) {
	ctx, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	for ctx.Err() == nil {
		if o, err := observatory(ctx, addr); err == nil {
			out = o
			if strings.HasPrefix(o, "proxy\t") || strings.Contains(o, "\nproxy\t") {
				return
			}
		}
		time.Sleep(300 * time.Millisecond)
	}
	return
}
