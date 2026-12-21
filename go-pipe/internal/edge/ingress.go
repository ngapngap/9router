// Package edge implements the opt-in public ingress. Node remains the policy owner.
package edge

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"nine-router/go-pipe/internal/ipcv1"
)

const (
	defaultBodyBytes = 128 << 20
	retainPerRequest = 4 << 20
	retainGlobal     = 64 << 20
	resolveSlots     = 48 // bounds frame bytes/decoder memory; 8 failed on the 2026-12-05 17:58 burst, 16 on the 19:07 spike (18 concurrent), 24 on the 2026-12-20/21 agentic load (83 ipc-timeout + 307 capacity-503 in 2h at 2272 req).
	maxTarget        = 12 << 10
	ipToken          = "X-9R-IPC-Token"
	bodyReadTimeout  = 2 * time.Minute
	slowWriteTimeout = 45 * time.Second
)

type Config struct {
	SocketPath, IPCToken string
	TrustedProxyCIDRs    []netip.Prefix
	MaxBodyBytes         int64
	Ready                func() bool
	MarkCommitted        func(context.Context) bool
	SubmitUsage          func(context.Context, ipcv1.PipeUsage) error
	// ReportUsageFailure signals that a committed terminal event could not be persisted.
	// It must not log request metadata or otherwise block the response.
	ReportUsageFailure func()
}

type Server struct {
	cfg             Config
	ipc             *http.Client
	direct          *directTransport
	retained        atomic.Int64
	slots           chan struct{}
	callbacks       chan struct{}
	decisionTimeout time.Duration
	probeMu         sync.Mutex
	probeOK         bool
	probeAt         time.Time
	probeInFlight   chan struct{}
}

func New(cfg Config) (*Server, error) {
	if len(cfg.IPCToken) != 48 || strings.ToLower(cfg.IPCToken) != cfg.IPCToken {
		return nil, errors.New("invalid private IPC token")
	}
	if _, err := hex.DecodeString(cfg.IPCToken); err != nil {
		return nil, errors.New("invalid private IPC token")
	}
	if cfg.SocketPath == "" || !isAbsoluteSocket(cfg.SocketPath) {
		return nil, errors.New("invalid private IPC socket")
	}
	if cfg.SubmitUsage == nil || cfg.MarkCommitted == nil {
		return nil, errors.New("missing direct lifecycle hooks")
	}
	if cfg.MaxBodyBytes == 0 {
		var err error
		cfg.MaxBodyBytes, err = parseBodyLimit(os.Getenv("NINEROUTER_PROXY_CLIENT_MAX_BODY_SIZE"))
		if err != nil {
			return nil, err
		}
	}
	if cfg.MaxBodyBytes < 1 {
		return nil, errors.New("invalid client body limit")
	}
	cfg.TrustedProxyCIDRs = append([]netip.Prefix(nil), cfg.TrustedProxyCIDRs...)
	for i, prefix := range cfg.TrustedProxyCIDRs {
		if !prefix.IsValid() || prefix.Addr().Zone() != "" {
			return nil, errors.New("invalid trusted proxy CIDR")
		}
		if prefix.Addr().Is4In6() {
			if prefix.Bits() < 96 {
				return nil, errors.New("invalid mapped proxy prefix")
			}
			prefix = netip.PrefixFrom(prefix.Addr().Unmap(), prefix.Bits()-96)
		}
		cfg.TrustedProxyCIDRs[i] = prefix.Masked()
	}
	return &Server{cfg: cfg, ipc: newIPC(cfg.SocketPath), direct: newDirect(), slots: make(chan struct{}, resolveSlots), callbacks: make(chan struct{}, 64), decisionTimeout: controlTimeout}, nil
}

func parseBodyLimit(text string) (int64, error) {
	text = strings.ToLower(strings.TrimSpace(text))
	if text == "" {
		return defaultBodyBytes, nil
	}
	n := strings.IndexFunc(text, func(c rune) bool { return c < '0' || c > '9' })
	if n < 0 {
		n = len(text)
	}
	value, err := strconv.ParseInt(text[:n], 10, 64)
	scale := map[string]int64{"": 1, "b": 1, "k": 1 << 10, "kb": 1 << 10, "m": 1 << 20, "mb": 1 << 20, "g": 1 << 30, "gb": 1 << 30}[strings.TrimSpace(text[n:])]
	if err != nil || scale == 0 || value <= 0 || value > (1<<63-1)/scale {
		return 0, errors.New("invalid client body limit")
	}
	return value * scale, nil
}

func HTTPServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{Addr: addr, Handler: handler, ReadHeaderTimeout: 20 * time.Second, IdleTimeout: 75 * time.Second, MaxHeaderBytes: 60 << 10}
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !safePublicTarget(r) {
		publicError(w, http.StatusBadRequest, "invalid request target")
		return
	}
	if reservedPath(r.URL.EscapedPath()) {
		publicError(w, http.StatusNotFound, "not found")
		return
	}
	if r.URL.Path == "/api/health" && r.URL.EscapedPath() == r.URL.Path && (r.Method == "GET" || r.Method == "OPTIONS") {
		s.health(w, r)
		return
	}
	if s.cfg.Ready != nil && !s.cfg.Ready() {
		publicError(w, http.StatusServiceUnavailable, "router not ready")
		return
	}
	ip, viaProxy, proto, err := s.peer(r)
	if err != nil {
		publicError(w, http.StatusBadRequest, "invalid client address")
		return
	}
	if r.ContentLength > s.cfg.MaxBodyBytes {
		publicError(w, http.StatusRequestEntityTooLarge, "request body too large")
		return
	}
	controller := http.NewResponseController(w)
	if r.Body != nil && r.Body != http.NoBody {
		if err := controller.SetReadDeadline(time.Now().Add(bodyReadTimeout)); err != nil && !errors.Is(err, http.ErrNotSupported) {
			publicError(w, http.StatusBadRequest, "could not start request body read")
			return
		}
		defer controller.SetReadDeadline(time.Time{})
		_ = controller.EnableFullDuplex() // keep the proxy's upload and inline response independent.
		r.Body = &trackingBody{ReadCloser: http.MaxBytesReader(w, r.Body, s.cfg.MaxBodyBytes), clear: func() { _ = controller.SetReadDeadline(time.Time{}) }}
	}
	nominated := connectionHeaders(r.Header)
	if nominated["host"] || nominated["origin"] {
		publicError(w, http.StatusBadRequest, "invalid connection header")
		return
	}
	h := cleanHeaders(r.Header)
	h.Set(ipToken, s.cfg.IPCToken)
	h.Set("X-9R-Real-IP", ip.String())
	if viaProxy {
		h.Set("X-9R-Via-Proxy", "1")
	} else {
		h.Set("X-9R-Via-Proxy", "0")
	}
	if proto != "" {
		h.Set("X-Forwarded-Proto", proto)
	}
	if r.Method != http.MethodPost || r.URL.EscapedPath() != r.URL.Path || !candidate(r.URL.Path) {
		s.relay(w, r, h)
		return
	}
	select {
	case s.slots <- struct{}{}:
	default:
		// Still delegate through the exact authenticated resolve path. Do not treat
		// concurrency exhaustion as permission to run a protected lane inline.
		publicError(w, http.StatusServiceUnavailable, "request capacity exhausted")
		return
	}
	var slotOnce sync.Once
	releaseSlot := func() { slotOnce.Do(func() { <-s.slots }) }
	defer releaseSlot()
	s.resolve(w, r, h, releaseSlot)
}

func safePublicTarget(r *http.Request) bool {
	if r.URL == nil || len(r.RequestURI) == 0 || len(r.RequestURI) > maxTarget || r.URL.IsAbs() || r.URL.Host != "" || r.URL.User != nil || r.URL.Opaque != "" || r.URL.Fragment != "" {
		return false
	}
	if !strings.HasPrefix(r.RequestURI, "/") || strings.HasPrefix(r.RequestURI, "//") || strings.HasPrefix(r.URL.Path, "//") {
		return false
	}
	if r.URL.RequestURI() != r.RequestURI || strings.ContainsAny(r.URL.Path, "\\\x00\r\n") || strings.ContainsAny(r.URL.RawQuery, "\x00\r\n#") {
		return false
	}
	// Parse even untouched query escapes so invalid encodings are never split
	// differently by the Go and Node parsers. Do not otherwise normalize query.
	_, err := url.QueryUnescape(r.URL.RawQuery)
	return err == nil
}

func reservedPath(escaped string) bool {
	for i := 0; i < 8; i++ {
		target := strings.ReplaceAll(escaped, "\\", "/")
		// Node WHATWG URL handling strips these bytes; guard before and after decoding.
		target = strings.NewReplacer("\t", "", "\r", "", "\n", "").Replace(target)
		target = strings.ToLower(path.Clean("/" + strings.TrimLeft(target, "/")))
		if target == "/internal" || strings.HasPrefix(target, "/internal/") || strings.HasPrefix(target, "/internal;") {
			return true
		}
		if !strings.Contains(escaped, "%") {
			return false
		}
		next, err := url.PathUnescape(escaped)
		if err != nil {
			return false
		} // valid literal % (the original request parsed successfully)
		escaped = next
	}
	return true // deeply nested encoding is not a public alias.
}

func candidate(p string) bool {
	switch p {
	case "/v1/chat/completions", "/api/v1/chat/completions", "/v1/responses", "/api/v1/responses":
		return true
	}
	return false
}

func (s *Server) claimRetention(n int64) bool {
	for {
		size := s.retained.Load()
		if n < 0 || n > retainPerRequest || size > retainGlobal-n {
			return false
		}
		if s.retained.CompareAndSwap(size, size+n) {
			return true
		}
	}
}

// trackingBody lets us distinguish chunked-size violations from upstream IPC
// failures and verify the upload completed before dispatching any Go attempt.
// It never buffers or rereads a streamed original.
type trackingBody struct {
	io.ReadCloser
	over, cleanEOF atomic.Bool
	read           atomic.Int64
	clear          func()
}

func (b *trackingBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	b.read.Add(int64(n))
	var limit *http.MaxBytesError
	if errors.As(err, &limit) {
		b.over.Store(true)
	}
	if errors.Is(err, io.EOF) {
		b.cleanEOF.Store(true)
		if b.clear != nil {
			b.clear()
		}
	}
	return n, err
}

func (s *Server) relay(w http.ResponseWriter, r *http.Request, h http.Header) {
	body, tracked := requestBody(r)
	res, err := s.call(r.Context(), r.Method, r.URL.RequestURI(), r.Host, h, body, r.ContentLength)
	if err != nil {
		requestError(w, r, tracked, "relay", err)
		return
	}
	defer res.Body.Close()
	if tracked != nil && tracked.over.Load() {
		publicError(w, http.StatusRequestEntityTooLarge, "request body too large")
		return
	}
	writeRelay(w, r, res)
}

func requestBody(r *http.Request) (io.ReadCloser, *trackingBody) {
	if r.Body == nil || r.Body == http.NoBody {
		return nil, nil
	}
	tracked, ok := r.Body.(*trackingBody)
	if !ok {
		tracked = &trackingBody{ReadCloser: r.Body}
	}
	return tracked, tracked
}

// classifyIPCError maps IPC transport/framing errors to fixed, secret-free labels.
func classifyIPCError(err error) string {
	switch {
	case errors.Is(err, errInvalidPrivateAction):
		return "invalid_private_action"
	case errors.Is(err, context.Canceled):
		return "context_canceled"
	case errors.Is(err, context.DeadlineExceeded):
		return "ipc_timeout"
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return "ipc_eof"
	case errors.Is(err, syscall.EPIPE), errors.Is(err, syscall.ECONNRESET):
		return "ipc_reset"
	case errors.Is(err, syscall.ECONNREFUSED), errors.Is(err, os.ErrNotExist):
		return "ipc_dial_failed"
	case errors.Is(err, ipcv1.ErrPartial), errors.Is(err, ipcv1.ErrInvalid), errors.Is(err, ipcv1.ErrOversize), errors.Is(err, ipcv1.ErrRetention):
		return "ipc_frame_error"
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return "ipc_timeout"
	}
	return "ipc_transport_error"
}

func requestError(w http.ResponseWriter, r *http.Request, body *trackingBody, phase string, err error) {
	var limit *http.MaxBytesError
	if body != nil && body.over.Load() || errors.As(err, &limit) {
		publicError(w, http.StatusRequestEntityTooLarge, "request body too large")
		return
	}
	if r.Context().Err() == nil {
		log.Printf("go-pipe 502 phase=%s reason=%s", phase, classifyIPCError(err))
		publicError(w, http.StatusBadGateway, "router backend unavailable")
	}
}

func cors(h http.Header) { h.Set("Access-Control-Allow-Origin", "*") }
func publicError(w http.ResponseWriter, status int, message string) {
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("Cache-Control", "no-store")
	cors(h)
	h.Set("Access-Control-Allow-Headers", "*")
	sink := &deadlineSink{w: w, status: status}
	_ = json.NewEncoder(sink).Encode(map[string]any{"error": map[string]string{"message": message, "type": "router_error", "code": fmt.Sprintf("router_%d", status)}})
}

func (s *Server) health(w http.ResponseWriter, r *http.Request) {
	cors(w.Header())
	w.Header().Set("Access-Control-Allow-Methods", "GET, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "*")
	if r.Method == "OPTIONS" {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	ok := s.cfg.Ready == nil || s.cfg.Ready()
	if s.cfg.Ready == nil {
		ok = s.cachedProbe(r.Context())
	}
	if s.cfg.Ready != nil && !s.cfg.Ready() {
		ok = false
	}
	status := http.StatusOK
	if !ok {
		status = http.StatusServiceUnavailable
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(&deadlineSink{w: w, status: status}).Encode(struct {
		OK bool `json:"ok"`
	}{ok})
}

func retainBody(reader io.Reader, n int64) ([]byte, error) {
	data := make([]byte, int(n))
	if _, err := io.ReadFull(reader, data); err != nil {
		return nil, err
	}
	// Full Content-Length bytes read is not itself a proof of EOF (e.g. tests and
	// middleware-injected readers). Verify EOF and don't promote a shorter prefix.
	var extra [1]byte
	if count, err := io.ReadFull(reader, extra[:]); count != 0 || err != io.EOF {
		return nil, errors.New("request body length mismatch")
	}
	return data, nil
}

func bytesBody(b []byte) io.ReadCloser {
	if len(b) == 0 {
		return nil
	}
	return io.NopCloser(bytes.NewReader(b))
}
