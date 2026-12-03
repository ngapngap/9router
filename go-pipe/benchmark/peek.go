package pipe

import (
	"bytes"
	"context"
	"io"
	"regexp"
	"strings"
	"time"
)

const (
	PeekBytes  = 16 * 1024
	PeekWindow = 10 * time.Second
)

// Match the retained Node text tests rather than requiring a complete parsed SSE frame.
// ECMAScript whitespace differs from Go's regexp \s (including BOM and Unicode separators).
const jsSpace = `[\t\n\v\f\r \x{00a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]`
const jsLineStart = `(?:^|[\r\n\x{2028}\x{2029}])`

var (
	queueEvent    = regexp.MustCompile(jsLineStart + `event:` + jsSpace + `*zwork_queue`)
	queueStatus   = regexp.MustCompile(`"status"` + jsSpace + `*:` + jsSpace + `*"queueing"`)
	queueSubtitle = regexp.MustCompile(`"subtitle"` + jsSpace + `*:` + jsSpace + `*"([^"]*)"`)
	contentFrame  = regexp.MustCompile(jsLineStart + `data:` + jsSpace + `*\{[^\n]*"choices"`)
)

// QueueRefusal is the standalone representation of the retained 429 outcome.
type QueueRefusal struct {
	Status  int    `json:"status"`
	Type    string `json:"type"`
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type prefixReader struct {
	src     io.Reader
	prefix  *bytes.Reader
	pending <-chan readResult
	tail    []byte
	failure error
}

type readResult struct {
	data []byte
	err  error
}

// startRead starts exactly one read and transfers the buffer to its result. The channel
// is buffered so returning from peek or stopping a request never strands its sender.
func startRead(src io.Reader, buf []byte) <-chan readResult {
	result := make(chan readResult, 1)
	go func() {
		n, err := src.Read(buf)
		result <- readResult{buf[:n], err}
	}()
	return result
}

func (r *prefixReader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if r.prefix.Len() > 0 {
		return r.prefix.Read(p)
	}
	if r.pending != nil {
		result := <-r.pending
		r.pending, r.tail, r.failure = nil, result.data, result.err
	}
	if len(r.tail) != 0 {
		n := copy(p, r.tail)
		r.tail = r.tail[n:]
		return n, nil
	}
	if r.failure != nil {
		return 0, r.failure
	}
	return r.src.Read(p)
}

// peek inspects at most PeekBytes and waits at most window. On timeout the replay
// reader adopts the outstanding read; it must not start another read until that
// result has been consumed. Callers own src and close it on cancellation/refusal.
func peek(ctx context.Context, src io.Reader, window time.Duration) (io.Reader, *QueueRefusal) {
	return peekBounded(ctx, src, window, PeekBytes)
}

// PeekAutoClawQueue recognizes the retained HTTP-200 queue event. The caller
// owns src (including cancellation); the returned reader replays its prefix and
// adopts any outstanding read. Invalid limits are rejected by the caller; this
// function does no reading for invalid limits.
func PeekAutoClawQueue(ctx context.Context, src io.Reader, window time.Duration, limit int) (io.Reader, *QueueRefusal) {
	if window <= 0 || window > PeekWindow || limit <= 0 || limit > PeekBytes {
		return src, nil
	}
	return peekBounded(ctx, src, window, limit)
}

func peekBounded(ctx context.Context, src io.Reader, window time.Duration, limit int) (io.Reader, *QueueRefusal) {
	timer := time.NewTimer(window)
	defer timer.Stop()
	storage := make([]byte, limit)
	prefix := storage[:0]
	var pending <-chan readResult
	var failure error
	var emptyReads int

peekLoop:
	for len(prefix) < limit {
		select {
		case <-ctx.Done():
			break peekLoop
		case <-timer.C:
			break peekLoop
		default:
		}
		pending = startRead(src, storage[len(prefix):])
		select {
		case <-ctx.Done():
			break peekLoop
		case <-timer.C:
			break peekLoop
		case result := <-pending:
			pending = nil
			prefix = append(prefix, result.data...)
			failure = result.err
			if len(result.data) == 0 && failure == nil {
				emptyReads++
				if emptyReads == 100 {
					failure = io.ErrNoProgress
					break peekLoop
				}
				continue
			}
			emptyReads = 0
			// Keep original bytes in prefix. Rejoin before decode so a multibyte
			// code point split across reads never becomes two replacement runes.
			text := strings.TrimPrefix(strings.ToValidUTF8(string(prefix), "\ufffd"), "\ufeff")
			if queueEvent.MatchString(text) && queueStatus.MatchString(text) {
				subtitle := "You're in the queue."
				if m := queueSubtitle.FindStringSubmatch(text); len(m) > 1 && m[1] != "" {
					subtitle = m[1]
				}
				return nil, &QueueRefusal{429, "rate_limit_error", 810003, "AutoClaw: " + subtitle + " — upstream answered HTTP 200 with a queue event instead of a completion"}
			}
			if contentFrame.MatchString(text) || failure != nil {
				break peekLoop
			}
		}
	}

	return &prefixReader{src: src, prefix: bytes.NewReader(prefix), pending: pending, failure: failure}, nil
}
