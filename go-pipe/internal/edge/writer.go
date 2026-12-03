package edge

import (
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
)

var errNoCommit = errors.New("request no longer eligible to commit")

type deadlineSink struct {
	w           http.ResponseWriter
	status      int
	beforeWrite func() bool
	afterStart  func()
	started     bool
	err         error
}

func (s *deadlineSink) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	return s.send(p)
}

func (s *deadlineSink) send(p []byte) (int, error) {
	if s.err != nil {
		return 0, s.err
	}
	c := http.NewResponseController(s.w)
	if err := c.SetWriteDeadline(time.Now().Add(slowWriteTimeout)); err != nil && !errors.Is(err, http.ErrNotSupported) {
		s.err = err
		return 0, err
	}
	defer c.SetWriteDeadline(time.Time{})
	if !s.started {
		if s.beforeWrite != nil && !s.beforeWrite() {
			s.err = errNoCommit
			return 0, s.err
		}
		s.started = true
		s.w.WriteHeader(s.status)
		if s.afterStart != nil {
			s.afterStart()
		}
	}
	var n int
	var err error
	if len(p) > 0 {
		n, err = s.w.Write(p)
		if err == nil && n != len(p) {
			err = io.ErrShortWrite
		}
	}
	if err == nil {
		err = c.Flush()
		if errors.Is(err, http.ErrNotSupported) {
			err = nil
		}
	}
	if err != nil {
		s.err = err
	}
	return n, err
}

func relayHeaders(source http.Header) http.Header {
	// In contrast to request headers, Content-Length is safe from Node's
	// authenticated inline responder and is needed for HEAD/static replies.
	clean := cleanHeaders(source)
	if !connectionHeaders(source)["content-length"] {
		for _, v := range source.Values("Content-Length") {
			clean.Add("Content-Length", v)
		}
	}
	return clean
}

func copyHeaders(dst, src http.Header) {
	for k, values := range src {
		for _, value := range values {
			dst.Add(k, value)
		}
	}
}

func writeRelay(w http.ResponseWriter, r *http.Request, res *http.Response) {
	if res.StatusCode < 200 || res.StatusCode > 599 {
		publicError(w, http.StatusBadGateway, "invalid router response")
		return
	}
	copyHeaders(w.Header(), relayHeaders(res.Header))
	sink := &deadlineSink{w: w, status: res.StatusCode}
	if _, err := sink.send(nil); err != nil {
		panic(http.ErrAbortHandler)
	}
	if r.Method == http.MethodHead {
		return
	}
	// Do not buffer the Node-owned response: each available chunk reaches the
	// client immediately, with its own deadline and no trailers/control headers.
	buf := make([]byte, 32<<10)
	for {
		n, err := res.Body.Read(buf)
		if n > 0 {
			if _, writeErr := sink.Write(buf[:n]); writeErr != nil {
				panic(http.ErrAbortHandler)
			}
		}
		if err == io.EOF {
			return
		}
		if err != nil {
			panic(http.ErrAbortHandler)
		}
	}
}

func forwardPipeHeaders(dst, src http.Header, patterns []string) {
	forbidden := connectionHeaders(src)
	for k, values := range src {
		key := strings.ToLower(k)
		if forbidden[key] {
			continue
		}
		if key != "retry-after" && key != "x-should-retry" && !strings.HasPrefix(key, "anthropic-ratelimit-") {
			continue
		}
		for _, pattern := range patterns {
			if pattern == key || pattern == "anthropic-ratelimit-*" && strings.HasPrefix(key, "anthropic-ratelimit-") {
				for _, v := range values {
					dst.Add(k, v)
				}
				break
			}
		}
	}
}
