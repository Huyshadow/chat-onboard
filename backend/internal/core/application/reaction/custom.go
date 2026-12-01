package reaction

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image/gif"
	"image/png"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/domain/reaction"
)

// Custom react limits (spec §8.14; the wire twins are proto.MaxReactBytes / MaxReactStillBytes).
const (
	// MaxCustomBytes caps one custom react file: the user decided 10 MB on 26 Nov.
	MaxCustomBytes = 10 << 20
	// MaxStillBytes caps a client-rendered Lottie still (Ruling R4).
	MaxStillBytes = 1 << 20
	// MaxCustomName caps the picker label, in bytes.
	MaxCustomName = 64
)

// Rejection reasons of a custom react (CustomResult.Rejected).
const (
	RejectBadFormat = "bad_format"
	RejectTooBig    = "too_big"
)

// Custom react renderers (reacts.renderer).
const (
	RendererPNG    = "png"
	RendererGIF    = "gif"
	RendererLottie = "lottie"
)

var (
	// ErrNoUpload means the media id is not a finished upload of the caller's.
	ErrNoUpload = errors.New("reaction: no such upload of yours")
	// ErrDuplicateReact is the store's answer when the owner already has a published react with
	// these bytes (reacts_owner_sha): two uploads raced, and the service returns the winner.
	ErrDuplicateReact = errors.New("reaction: owner already has a react with these bytes")
)

// CustomMedia is what the custom react flow needs to know about an uploaded file.
type CustomMedia struct {
	ID, Owner, SHA256 string
	Size              int64
	Complete          bool
	// Rejected: the media saga quarantined it; it is never served, so it can't be a react.
	Rejected bool
}

// CustomMediaStore is the media side of a custom react: the uploads, their bytes, and a place for
// a derived still image.
type CustomMediaStore interface {
	// CustomMedia loads an upload by id (ErrNoUpload when there is none).
	CustomMedia(ctx context.Context, id string) (CustomMedia, error)
	// ReadMedia reads a finished upload's bytes, at most limit of them.
	ReadMedia(ctx context.Context, id string, limit int64) ([]byte, error)
	// PutStill stores png as a new finished upload of owner and returns its id.
	PutStill(ctx context.Context, owner string, png []byte) (string, error)
}

// NewCustom is one custom react version to write.
type NewCustom struct {
	Key, Owner, Name, Renderer        string
	StaticPath, AnimationPath, SHA256 string
	MediaID, StillMediaID             string
}

// CustomStore writes custom reacts (one row per version, like the builtins).
type CustomStore interface {
	// PublishedBySHA finds the owner's published react with these bytes (per-owner dedupe,
	// Ruling R10).
	PublishedBySHA(ctx context.Context, owner, sha256 string) (React, bool, error)
	// CreateCustom writes version 1 of a new key. ErrDuplicateReact when the bytes are taken.
	CreateCustom(ctx context.Context, n NewCustom) (React, error)
	// ReplaceCustom retires the owner's published version of n.Key and writes version + 1 in one
	// tx. ErrNotOwner / ErrNoReact when the key is not the owner's published react;
	// ErrDuplicateReact when the bytes are taken.
	ReplaceCustom(ctx context.Context, n NewCustom) (React, error)
	// DeleteCustom marks the owner's react deleted (still served by key for old messages).
	DeleteCustom(ctx context.Context, owner, key string) error
}

// CustomInput is POST /reacts/custom.
type CustomInput struct {
	MediaID, Name, ReplacesKey, StillMediaID string
}

// CustomResult is a ready react, or Rejected set to a reason (the client keeps its upload row
// with that error).
type CustomResult struct {
	React    React
	Rejected string
}

// CustomService turns an uploaded file into a custom react (spec §6.5, §8.14). Processing is
// synchronous (Ruling R3): the format check and the still happen inside the request.
type CustomService struct {
	reacts CustomStore
	media  CustomMediaStore
	newKey func() string
}

// NewCustomService builds the use case over its stores.
func NewCustomService(reacts CustomStore, media CustomMediaStore) *CustomService {
	return &CustomService{reacts: reacts, media: media, newKey: func() string {
		return "c" + strings.ReplaceAll(uuid.Must(uuid.NewV7()).String(), "-", "")
	}}
}

// Create makes (or, with ReplacesKey, replaces) a custom react of the caller's upload. The same
// owner uploading the same bytes again gets the react they already have, and nothing is written.
func (s *CustomService) Create(ctx context.Context, a reaction.Actor, in CustomInput) (CustomResult, error) {
	name := strings.TrimSpace(in.Name)
	if a.User == "" || in.MediaID == "" || name == "" || len(name) > MaxCustomName || !utf8.ValidString(name) ||
		len(in.ReplacesKey) > 64 {
		return CustomResult{}, ErrBadRequest
	}
	m, err := s.ownUpload(ctx, a.User, in.MediaID)
	if err != nil {
		return CustomResult{}, err
	}
	if m.Rejected {
		return CustomResult{Rejected: RejectBadFormat}, nil
	}
	if m.Size > MaxCustomBytes {
		return CustomResult{Rejected: RejectTooBig}, nil
	}
	if r, ok, err := s.reacts.PublishedBySHA(ctx, a.User, m.SHA256); err != nil || ok {
		return CustomResult{React: r}, err
	}
	data, err := s.media.ReadMedia(ctx, m.ID, MaxCustomBytes)
	if err != nil {
		return CustomResult{}, fmt.Errorf("custom react: read: %w", err)
	}
	n := NewCustom{Owner: a.User, Name: name, SHA256: m.SHA256, MediaID: m.ID}
	switch {
	case isPNG(data):
		if _, err := png.DecodeConfig(bytes.NewReader(data)); err != nil {
			return CustomResult{Rejected: RejectBadFormat}, nil
		}
		n.Renderer, n.StillMediaID = RendererPNG, m.ID
	case isGIF(data):
		frame, err := gif.Decode(bytes.NewReader(data)) // the first frame
		if err != nil {
			return CustomResult{Rejected: RejectBadFormat}, nil
		}
		var still bytes.Buffer
		if err := png.Encode(&still, frame); err != nil {
			return CustomResult{}, fmt.Errorf("custom react: still: %w", err)
		}
		id, err := s.media.PutStill(ctx, a.User, still.Bytes())
		if err != nil {
			return CustomResult{}, fmt.Errorf("custom react: still: %w", err)
		}
		n.Renderer, n.StillMediaID, n.AnimationPath = RendererGIF, id, mediaPath(m.ID)
	case isLottie(data):
		if in.StillMediaID == "" {
			return CustomResult{}, ErrBadRequest // the client renders frame 0 (Ruling R4)
		}
		ok, err := s.validStill(ctx, a.User, in.StillMediaID)
		if err != nil {
			return CustomResult{}, err
		}
		if !ok {
			return CustomResult{Rejected: RejectBadFormat}, nil
		}
		n.Renderer, n.StillMediaID, n.AnimationPath = RendererLottie, in.StillMediaID, mediaPath(m.ID)
	default:
		return CustomResult{Rejected: RejectBadFormat}, nil
	}
	n.StaticPath = mediaPath(n.StillMediaID)
	var r React
	if in.ReplacesKey != "" {
		n.Key = in.ReplacesKey
		r, err = s.reacts.ReplaceCustom(ctx, n)
	} else {
		n.Key = s.newKey()
		r, err = s.reacts.CreateCustom(ctx, n)
	}
	if errors.Is(err, ErrDuplicateReact) {
		// Another request with the same bytes won the race: answer with its react.
		if r, ok, err := s.reacts.PublishedBySHA(ctx, a.User, m.SHA256); err != nil || ok {
			return CustomResult{React: r}, err
		}
	}
	if err != nil {
		return CustomResult{}, err
	}
	return CustomResult{React: r}, nil
}

// Delete marks the caller's react deleted (DELETE /reacts/{key}).
func (s *CustomService) Delete(ctx context.Context, a reaction.Actor, key string) error {
	if a.User == "" || key == "" || len(key) > 64 {
		return ErrBadRequest
	}
	return s.reacts.DeleteCustom(ctx, a.User, key)
}

// ownUpload loads a finished upload of user's; anything else is ErrNoUpload or ErrBadRequest.
func (s *CustomService) ownUpload(ctx context.Context, user, id string) (CustomMedia, error) {
	m, err := s.media.CustomMedia(ctx, id)
	if err != nil {
		return CustomMedia{}, err
	}
	if m.Owner != user {
		return CustomMedia{}, ErrNoUpload
	}
	if !m.Complete {
		return CustomMedia{}, ErrBadRequest
	}
	return m, nil
}

// validStill checks a Lottie still: a finished PNG upload of the caller's, at most 1 MB.
func (s *CustomService) validStill(ctx context.Context, user, id string) (bool, error) {
	m, err := s.ownUpload(ctx, user, id)
	if err != nil {
		return false, err
	}
	if m.Rejected || m.Size > MaxStillBytes {
		return false, nil
	}
	data, err := s.media.ReadMedia(ctx, id, MaxStillBytes)
	if err != nil {
		return false, err
	}
	if !isPNG(data) {
		return false, nil
	}
	_, err = png.DecodeConfig(bytes.NewReader(data))
	return err == nil, nil
}

// mediaPath is a custom react asset's path relative to the client's asset root: GET /media/<id>.
func mediaPath(id string) string { return "media/" + id }

func isPNG(b []byte) bool { return bytes.HasPrefix(b, []byte("\x89PNG\r\n\x1a\n")) }

func isGIF(b []byte) bool {
	return bytes.HasPrefix(b, []byte("GIF87a")) || bytes.HasPrefix(b, []byte("GIF89a"))
}

// isLottie accepts a JSON object with a version string "v", a frame rate "fr" and a "layers" array:
// the fields every Lottie player needs.
func isLottie(b []byte) bool {
	var doc struct {
		V      *string            `json:"v"`
		Fr     *float64           `json:"fr"`
		Layers *[]json.RawMessage `json:"layers"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		return false
	}
	return doc.V != nil && doc.Fr != nil && *doc.Fr > 0 && doc.Layers != nil
}
