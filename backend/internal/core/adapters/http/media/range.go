package media

import (
	"compress/gzip"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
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

// compressible lists the stored types worth encoding on the wire: a react's Lottie part is JSON
// and shrinks about 8x with gzip. Images and video are compressed already.
var compressible = map[string]bool{"application/json": true}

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
	if compressible[d.Mime] {
		h.Add("Vary", "Accept-Encoding")
		// A range is of the stored bytes, and HEAD has no body: both keep the plain answer below.
		if r.Method == http.MethodGet && r.Header.Get("Range") == "" && acceptsGzip(r.Header.Get("Accept-Encoding")) {
			serveGzip(w, r, d)
			return
		}
	}
	http.ServeContent(w, r, "", time.Time{}, d.Body)
}

// serveGzip writes the file gzip-encoded. The encoded bytes are another representation, so they
// get their own ETag (a cache must not answer a plain request with them); no Content-Length and
// no ranges, since the encoded size is only known at the end.
func serveGzip(w http.ResponseWriter, r *http.Request, d appmedia.Download) {
	h := w.Header()
	etag := `"` + d.SHA256 + `-gzip"`
	h.Set("ETag", etag)
	if inm := r.Header.Get("If-None-Match"); inm == etag || inm == "*" {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	h.Set("Content-Encoding", "gzip")
	w.WriteHeader(http.StatusOK)
	zw := gzip.NewWriter(w)
	// The status is already sent: a read or write failure can only cut the body short, and the
	// client's sha256 check refuses a part that does not decode to the stored bytes.
	if _, err := io.Copy(zw, d.Body); err == nil {
		_ = zw.Close()
	}
}

// acceptsGzip reads an Accept-Encoding list: true when gzip (or *) is named with a q above 0.
func acceptsGzip(header string) bool {
	for _, item := range strings.Split(header, ",") {
		name, params, _ := strings.Cut(strings.TrimSpace(item), ";")
		name = strings.ToLower(strings.TrimSpace(name))
		if name != "gzip" && name != "*" {
			continue
		}
		q := 1.0
		for _, p := range strings.Split(params, ";") {
			if k, v, ok := strings.Cut(strings.TrimSpace(p), "="); ok && strings.EqualFold(strings.TrimSpace(k), "q") {
				if f, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil {
					q = f
				}
			}
		}
		if q > 0 {
			return true
		}
	}
	return false
}
