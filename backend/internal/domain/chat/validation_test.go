package chat

import (
	"strings"
	"testing"
)

func TestIdentifierAndFilenameLimits(t *testing.T) {
	for _, tc := range []struct {
		s        string
		id, file bool
	}{
		{"", true, true}, {strings.Repeat("x", 64), true, true}, {strings.Repeat("x", 65), false, true},
		{strings.Repeat("x", 255), false, true}, {strings.Repeat("x", 256), false, false}, {"a\x00b", false, false},
		{strings.Repeat("é", 128), false, false},
	} {
		if ValidID(tc.s) != tc.id || ValidFileName(tc.s) != tc.file {
			t.Errorf("limits for %q: id=%v file=%v", tc.s, ValidID(tc.s), ValidFileName(tc.s))
		}
	}
}
func TestSendValidationPreservesBoundaryRules(t *testing.T) {
	cases := []struct {
		name  string
		value NewMessage
		want  bool
	}{
		{"text limit", NewMessage{ConvID: 1, ClientMsgID: "id", Body: strings.Repeat("x", 4000)}, true},
		{"text over limit", NewMessage{ConvID: 1, ClientMsgID: "id", Body: strings.Repeat("x", 4001)}, false},
		{"text NUL", NewMessage{ConvID: 1, ClientMsgID: "id", Body: "a\x00b"}, false},
		{"empty", NewMessage{ConvID: 1, ClientMsgID: "id"}, false},
		{"missing id", NewMessage{ConvID: 1, Body: "x"}, false},
		{"missing conversation", NewMessage{ClientMsgID: "id", Body: "x"}, false},
		{"cipher limit", NewMessage{ConvID: 1, ClientMsgID: "id", Sealed: make([]byte, 8192)}, true},
		{"cipher over limit", NewMessage{ConvID: 1, ClientMsgID: "id", Sealed: make([]byte, 8193)}, false},
		{"cipher plus body", NewMessage{ConvID: 1, ClientMsgID: "id", Body: "x", Sealed: []byte{1}}, false},
		{"attachment", NewMessage{ConvID: 1, ClientMsgID: "id", Attachment: &Attachment{}}, true},
		{"bad attachment name", NewMessage{ConvID: 1, ClientMsgID: "id", Attachment: &Attachment{Name: "a\x00b"}}, false},
		{"recall", NewMessage{ConvID: 1, ClientMsgID: "id", Kind: "recall", RefServerID: 1}, true},
		{"recall no target", NewMessage{ConvID: 1, ClientMsgID: "id", Kind: "recall"}, false},
		{"recall with text", NewMessage{ConvID: 1, ClientMsgID: "id", Kind: "recall", RefServerID: 1, Body: "x"}, false},
		{"recall with file", NewMessage{ConvID: 1, ClientMsgID: "id", Kind: "recall", RefServerID: 1, Attachment: &Attachment{}}, false},
		{"recall with cipher", NewMessage{ConvID: 1, ClientMsgID: "id", Kind: "recall", RefServerID: 1, Sealed: []byte{1}}, false},
		{"normal with reference", NewMessage{ConvID: 1, ClientMsgID: "id", Body: "x", RefServerID: 1}, false},
		{"unknown kind", NewMessage{ConvID: 1, ClientMsgID: "id", Body: "x", Kind: "other"}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ValidSend(tc.value); got != tc.want {
				t.Fatalf("ValidSend=%v want %v", got, tc.want)
			}
		})
	}
}
