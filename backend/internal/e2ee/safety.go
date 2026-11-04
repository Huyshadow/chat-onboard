package e2ee

import (
	"bytes"
	"crypto/sha512"
	"encoding/binary"
	"fmt"
	"slices"
	"strings"
)

// SafetyIterations is how many times each half of a safety number is re-hashed with SHA-512.
// 5200 is the count commonly cited for Signal's NumericFingerprintGenerator (E2EE.md §6 lists it
// under "double-check before quoting"). The iteration only slows a brute-force search for a key
// whose number collides with yours; it adds no secrecy.
const SafetyIterations = 5200

// safetyVersion is the 2-byte version prefix of the hash input, as in Signal's scheme.
var safetyVersion = []byte{0x00, 0x00}

// safetyKeys canonicalises one user's device identity keys: a sorted copy (so the device list's
// order from the server does not matter), each key length-prefixed (so two different lists can
// never concatenate to the same bytes).
func safetyKeys(keys [][]byte) []byte {
	sorted := slices.Clone(keys)
	slices.SortFunc(sorted, bytes.Compare)
	var b []byte
	for _, k := range sorted {
		b = binary.BigEndian.AppendUint32(b, uint32(len(k)))
		b = append(b, k...)
	}
	return b
}

// safetyHalf is one user's 30 digits, in the style of Signal's NumericFingerprintGenerator:
// hash = version ‖ keys ‖ user; repeat SafetyIterations times: hash = SHA-512(hash ‖ keys); then
// the first 30 bytes as six 5-byte big-endian numbers, each mod 100000, printed as 5 digits.
// Signal hashes ONE identity key per user; this repo has one per device, so "keys" is the sorted
// list of all of the user's device identity keys (IdentityKey.Bytes).
func safetyHalf(user string, keys [][]byte) string {
	k := safetyKeys(keys)
	hash := slices.Concat(safetyVersion, k, []byte(user))
	for range SafetyIterations {
		sum := sha512.Sum512(slices.Concat(hash, k))
		hash = sum[:]
	}
	var sb strings.Builder
	for i := 0; i < 30; i += 5 {
		c := hash[i : i+5]
		v := uint64(c[0])<<32 | uint64(c[1])<<24 | uint64(c[2])<<16 | uint64(c[3])<<8 | uint64(c[4])
		fmt.Fprintf(&sb, "%05d", v%100000)
	}
	return sb.String()
}

// SafetyNumber is the 60-digit number two users compare out of band (`/verify` in zcli, E2EE.md
// §4). It is the two 30-digit halves, smaller first, so both users see the same digits whatever
// the argument order. Because every device's identity key is an input, a device the server
// silently adds (the "ghost device" drill) changes the number.
func SafetyNumber(userA string, keysA [][]byte, userB string, keysB [][]byte) string {
	a, b := safetyHalf(userA, keysA), safetyHalf(userB, keysB)
	if a > b {
		a, b = b, a
	}
	return a + b
}
