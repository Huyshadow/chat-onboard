package queue

import (
	"fmt"
	"testing"
)

func TestPartitionOfStable(t *testing.T) {
	a, b := PartitionOf("alice", "pc"), PartitionOf("alice", "pc")
	if a != b {
		t.Fatalf("PartitionOf changed between calls: %d, %d", a, b)
	}
	if a < 0 || a >= Partitions {
		t.Fatalf("PartitionOf = %d, want [0,%d)", a, Partitions)
	}
}

// The separator keeps ("ab","c") and ("a","bc") apart.
func TestPartitionOfSeparatesFields(t *testing.T) {
	same := 0
	for i := 0; i < 200; i++ {
		u := fmt.Sprintf("u%d", i)
		if PartitionOf(u+"x", "y") == PartitionOf(u, "xy") {
			same++
		}
	}
	if same > 40 { // 1/16 expected by chance
		t.Fatalf("%d of 200 split pairs collide: user and device are not separated", same)
	}
}

func TestPartitionSpread(t *testing.T) {
	var hit [Partitions]int
	for i := 0; i < 10_000; i++ {
		hit[PartitionOf(fmt.Sprintf("user%d", i), "pc")]++
	}
	for p, n := range hit {
		if n == 0 {
			t.Fatalf("partition %d got no device of 10k", p)
		}
	}
}
