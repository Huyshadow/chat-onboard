package chat

import "strings"

func ValidID(s string) bool       { return len(s) <= 64 && !strings.ContainsRune(s, 0) }
func ValidFileName(s string) bool { return len(s) <= 255 && !strings.ContainsRune(s, 0) }
func ValidSend(m NewMessage) bool {
	if m.ConvID <= 0 || m.ClientMsgID == "" || !ValidID(m.ClientMsgID) || len(m.Inc) > 64 || strings.ContainsRune(m.Inc, 0) || len(m.Body) > 4000 || strings.ContainsRune(m.Body, 0) {
		return false
	}
	switch m.Kind {
	case "":
		if m.RefSeq != 0 || (m.Body == "" && m.Attachment == nil && len(m.Sealed) == 0) || (m.Body != "" && len(m.Sealed) > 0) || len(m.Sealed) > 8192 {
			return false
		}
	case "recall":
		if m.RefSeq <= 0 || m.Body != "" || m.Attachment != nil || len(m.Sealed) > 0 {
			return false
		}
	default:
		return false
	}
	return m.Attachment == nil || ValidFileName(m.Attachment.Name)
}
