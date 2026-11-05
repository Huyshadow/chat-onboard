package conversation

import "testing"

func TestPartitionOfPreservesMapping(t *testing.T) {
	for residue := 0; residue < 16; residue++ {
		for _, base := range []int64{0, 16, 16000000000} {
			if got := PartitionOf(base + int64(residue)); got != residue {
				t.Fatalf("PartitionOf(%d)=%d want %d", base+int64(residue), got, residue)
			}
		}
	}
	for _, tc := range []struct {
		conv int64
		want int
	}{{-1, -1}, {-16, 0}, {9223372036854775807, 15}} {
		if got := PartitionOf(tc.conv); got != tc.want {
			t.Fatalf("PartitionOf(%d)=%d want %d", tc.conv, got, tc.want)
		}
	}
}
