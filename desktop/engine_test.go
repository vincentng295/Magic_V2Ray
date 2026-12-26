package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestPatchConfig(t *testing.T) {
	in := `{"inbounds":[{"tag":"tun-in","protocol":"tun","settings":{"mtu":1350}}],
	"routing":{"rules":[{"port":"53","outboundTag":"dns-out"},{"outboundTag":"proxy"}]}}`
	out, err := patchConfig([]byte(in), []string{"game.exe"}, true)
	if err != nil {
		t.Fatal(err)
	}
	var c struct {
		Inbounds []struct{ Settings map[string]any }
		Routing  struct{ Rules []map[string]any }
	}
	json.Unmarshal(out, &c)
	if c.Inbounds[0].Settings["autoOutboundsInterface"] != "auto" || c.Inbounds[0].Settings["mtu"] != float64(1350) {
		t.Fatal(c.Inbounds[0].Settings)
	}
	if len(c.Routing.Rules) != 3 || c.Routing.Rules[1]["outboundTag"] != "direct" {
		t.Fatal(c.Routing.Rules)
	}
}

func TestPatchConfigIPv6(t *testing.T) {
	in := []byte(`{"inbounds":[{"tag":"tun-in","protocol":"tun"}]}`)
	for _, on := range []bool{false, true} {
		out, err := patchConfig(in, nil, on)
		if err != nil {
			t.Fatal(err)
		}
		s := string(out)
		if strings.Contains(s, "2001:db8:7872:6179::1/64") != (on && hasIPv6()) ||
			strings.Contains(s, "fdfe:dcba:9876::1/64") != (on && hasIPv6()) ||
			strings.Contains(s, `"outboundTag": "drop"`) == on ||
			strings.Contains(s, "8000::/1") != hasIPv6() {
			t.Fatal(on, s)
		}
	}
}
