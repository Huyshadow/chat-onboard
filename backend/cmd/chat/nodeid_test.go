package main

import "testing"

func TestParseNodeID(t *testing.T) {
	for _, tc := range []struct {
		v    string
		want int
		ok   bool
	}{{"", 0, false}, {"x", 0, false}, {"16", 0, false}, {"-1", 0, false}, {"0", 0, true}, {"15", 15, true}} {
		got, err := parseNodeID(tc.v)
		if (err == nil) != tc.ok || (tc.ok && got != tc.want) {
			t.Errorf("node id %q → (%d, %v), want (%d, ok=%v)", tc.v, got, err, tc.want, tc.ok)
		}
	}
}
