// Package replayproto contains local fixture replay transport primitives.
package replayproto

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"unicode/utf8"
)

const (
	MaxControlFrame    = 4 << 20
	ControlFrameBudget = 1 << 20
	MaxWireChunk       = 256 << 10
	MaxSizeChunk       = 16384
	MaxArtifact        = 16 << 20
	MaxSegments        = 65536
	MaxCalls           = 4 * MaxSegments
)

func CanonicalJSON(data []byte, limit int) ([]byte, error) {
	if len(data) == 0 || len(data) > limit || !utf8.Valid(data) {
		return nil, errors.New("invalid JSON size or encoding")
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	v, err := readValue(d, 0)
	if err != nil {
		return nil, err
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, errors.New("trailing JSON")
	}
	return json.Marshal(v)
}

func readValue(d *json.Decoder, depth int) (any, error) {
	if depth > 32 {
		return nil, errors.New("JSON nesting exceeds bound")
	}
	t, err := d.Token()
	if err != nil {
		return nil, err
	}
	switch t {
	case json.Delim('{'):
		m := map[string]any{}
		seen := map[string]bool{}
		for d.More() {
			k, err := d.Token()
			if err != nil {
				return nil, err
			}
			key, ok := k.(string)
			lower := strings.ToLower(key)
			if !ok || seen[lower] {
				return nil, errors.New("ambiguous JSON key")
			}
			seen[lower] = true
			v, err := readValue(d, depth+1)
			if err != nil {
				return nil, err
			}
			m[key] = v
		}
		_, err = d.Token()
		return m, err
	case json.Delim('['):
		a := []any{}
		for d.More() {
			v, err := readValue(d, depth+1)
			if err != nil {
				return nil, err
			}
			a = append(a, v)
		}
		_, err = d.Token()
		return a, err
	default:
		return t, nil
	}
}

func DecodeStrictJSON(data []byte, dst any, limit int) error {
	clean, err := CanonicalJSON(data, limit)
	if err != nil {
		return err
	}
	d := json.NewDecoder(bytes.NewReader(clean))
	d.UseNumber()
	return d.Decode(dst)
}

func ExactJSON(data []byte, dst any, keys ...string) error {
	clean, err := CanonicalJSON(data, MaxControlFrame)
	if err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(clean, &fields) != nil || fields == nil || len(fields) != len(keys) {
		return errors.New("unexpected JSON fields")
	}
	for _, k := range keys {
		if fields[k] == nil || bytes.Equal(fields[k], []byte("null")) {
			return errors.New("missing JSON field")
		}
	}
	d := json.NewDecoder(bytes.NewReader(clean))
	d.UseNumber()
	return d.Decode(dst)
}

func ReadFrame(r io.Reader, max uint32) ([]byte, error) {
	var h [4]byte
	if _, err := io.ReadFull(r, h[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(h[:])
	if n == 0 || n > max {
		return nil, errors.New("frame exceeds bounds")
	}
	data := make([]byte, n)
	_, err := io.ReadFull(r, data)
	if err != nil {
		return nil, err
	}
	return data, nil
}

func writeFull(w io.Writer, p []byte) error {
	n, err := w.Write(p)
	if err == nil && n != len(p) {
		return io.ErrShortWrite
	}
	return err
}

func writeFrame(w io.Writer, raw []byte, max uint32) error {
	if len(raw) == 0 || uint64(len(raw)) > uint64(max) {
		return errors.New("frame exceeds bounds")
	}
	var h [4]byte
	binary.BigEndian.PutUint32(h[:], uint32(len(raw)))
	if err := writeFull(w, h[:]); err != nil {
		return err
	}
	return writeFull(w, raw)
}

func WriteFrame(w io.Writer, v any, max uint32) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return writeFrame(w, b, max)
}

func SHA256Hex(b []byte) string { sum := sha256.Sum256(b); return hex.EncodeToString(sum[:]) }

func ReadBounded(r io.Reader, limit int64) ([]byte, error) {
	if limit < 0 || limit == 1<<63-1 {
		return nil, errors.New("invalid read bound")
	}
	b, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > limit {
		return nil, errors.New("file exceeds bound")
	}
	return b, nil
}
