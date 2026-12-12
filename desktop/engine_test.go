package main

import (
	"encoding/json"
	"testing"
)

func TestPatchConfig(t *testing.T) {
	in := `{"inbounds":[{"tag":"tun-in","protocol":"tun","settings":{"mtu":1350}}],
	"routing":{"rules":[{"port":"53","outboundTag":"dns-out"},{"outboundTag":"proxy"}]}}`
	out, err := patchConfig([]byte(in), []string{"game.exe"})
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
