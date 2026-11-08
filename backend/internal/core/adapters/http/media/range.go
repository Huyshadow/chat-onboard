package media

import (
	"mime"
	"net/http"
	"time"

	appmedia "github.com/huydang/backend/internal/core/application/media"
)

// inline lists the types a client may display in place. Everything else is served as an opaque
// download. It matches DeskFlow's client allowlist. SVG is deliberately absent: it can carry
// script.
var inline = map[string]bool{
	"image/png": true, "image/jpeg": true, "image/webp": true, "image/gif": true,
	"video/mp4": true, "video/webm": true,
}

// serve writes the finished file.
//
// http.ServeContent does the Range work: `Range: bytes=a-b` → 206 + Content-Range, a range
// past the end → 416, plus If-Range against our ETag. That's what lets a video player seek a
// 200 MiB file by fetching only the part it needs.
//
// The headers are the security part. The core's origin must never render a user's file as a
// page: an uploaded text/html or SVG would run script there (stored XSS). So only allowlisted
// image/video types keep their type; everything else is application/octet-stream sent as a
// download, nosniff stops the browser from guessing, and CSP sandbox disables script even if
// something is rendered anyway.
func serve(w http.ResponseWriter, r *http.Request, d appmedia.Download) {
	h := w.Header()
	h.Set("ETag", `"`+d.SHA256+`"`)
	h.Set("Cache-Control", "private, max-age=31536000, immutable")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "sandbox")
	disposition := "attachment"
	if inline[d.Mime] {
		h.Set("Content-Type", d.Mime)
		disposition = "inline"
	} else {
		h.Set("Content-Type", "application/octet-stream")
	}
	if cd := mime.FormatMediaType(disposition, map[string]string{"filename": d.Name}); cd != "" {
		h.Set("Content-Disposition", cd)
	} else {
		h.Set("Content-Disposition", disposition)
	}
	http.ServeContent(w, r, "", time.Time{}, d.Body)
}
