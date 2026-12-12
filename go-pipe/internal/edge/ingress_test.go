package edge

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"nine-router/go-pipe/internal/ipcv1"
)

type fakeIPC func(*http.Request) (*http.Response, error)

func (f fakeIPC) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func testIngress(t *testing.T, max int64, transport fakeIPC) *Server {
	t.Helper()
	s, err := New(Config{SocketPath: t.TempDir() + "/socket", IPCToken: strings.Repeat("a", 48), TrustedProxyCIDRs: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}, MaxBodyBytes: max, Ready: func() bool { return true }, MarkCommitted: func(context.Context) bool { return true }, SubmitUsage: func(context.Context, ipcv1.PipeUsage) error { return nil }})
	if err != nil {
		t.Fatal(err)
	}
	s.ipc = &http.Client{Transport: transport}
	return s
}

func TestAuthenticatedResolveRetainsCompleteBodyOrStreamsOnce(t *testing.T) {
	for _, target := range []string{"/v1/chat/completions", "/api/v1/responses"} {
		for _, chunked := range []bool{false, true} {
			t.Run(target+map[bool]string{true: "/chunked", false: "/known"}[chunked], func(t *testing.T) {
				const body = `{"messages":[{"content":"original"}]}`
				var calls int
				srv := testIngress(t, 128, func(req *http.Request) (*http.Response, error) {
					calls++
					got, err := io.ReadAll(req.Body)
					req.Body.Close()
					if err != nil {
						return nil, err
					}
					retained := "1"
					if chunked {
						retained = "0"
					}
					if string(got) != body || req.URL.Host != ipcHost || req.URL.Path != ipcv1.ResolvePath || req.Host != "guard.example" || req.Header.Get("Origin") != "https://guard.example" || req.Header.Get("X-9R-Real-IP") != "198.51.100.2" || req.Header.Get(ipToken) != strings.Repeat("a", 48) || req.Header.Get("X-9R-Orig-Path") != target || req.Header.Get("X-9R-Orig-Query") != "raw=a%2Fb" || req.Header.Get("X-9R-Body-Retained") != retained || req.Header.Get("Upgrade") != "" || req.Header.Get("HTTP2-Settings") != "" || req.Header.Get("X-Test") != "" {
						t.Errorf("invalid authenticated resolve headers/request: %+v", req)
					}
					return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("inline")), Header: http.Header{"X-9r-Action": []string{"passthrough"}, "X-9r-Internal": []string{"secret"}, "Connection": []string{"X-Hop"}, "X-Hop": []string{"no"}}}, nil
				})
				request := httptest.NewRequest("POST", target+"?raw=a%2Fb", strings.NewReader(body))
				request.RemoteAddr = "[::ffff:198.51.100.2]:5000"
				request.Host = "guard.example"
				request.Header.Set("Origin", "https://guard.example")
				request.Header.Set("X-9R-Orig-Path", "/internal/usage")
				request.Header.Set("X-9R-Real-IP", "127.0.0.1")
				request.Header.Set(ipToken, "spoof")
				request.Header.Set("X-Test", "no")
				request.Header.Set("Connection", "Upgrade, HTTP2-Settings, X-Test")
				request.Header.Set("Upgrade", "h2c")
				request.Header.Set("HTTP2-Settings", "binary")
				if chunked {
					request.ContentLength = -1
					request.TransferEncoding = []string{"chunked"}
				}
				response := httptest.NewRecorder()
				srv.ServeHTTP(response, request)
				if calls != 1 || response.Code != 200 || response.Body.String() != "inline" || response.Header().Get("X-9R-Internal") != "" || response.Header().Get("X-Hop") != "" || !response.Flushed {
					t.Fatalf("calls=%d status=%d headers=%v body=%s", calls, response.Code, response.Header(), response.Body.String())
				}
			})
		}
	}
}

func TestChunkedOverLimitIsPublic413(t *testing.T) {
	for _, target := range []string{"/v1/responses", "/responses", "/other"} {
		t.Run(target, func(t *testing.T) {
			var calls int
			srv := testIngress(t, 8, func(req *http.Request) (*http.Response, error) {
				calls++
				defer req.Body.Close()
				if candidate(target) && req.Header.Get("X-9R-Body-Retained") != "0" {
					t.Error("chunked body was advertised as retained")
				}
				if !candidate(target) && req.URL.Path != target {
					t.Error("alias was changed by Go")
				}
				_, err := io.ReadAll(req.Body)
				return nil, err
			})
			req := httptest.NewRequest("POST", target, strings.NewReader("0123456789"))
			req.ContentLength = -1
			req.TransferEncoding = []string{"chunked"}
			res := httptest.NewRecorder()
			srv.ServeHTTP(res, req)
			if res.Code != http.StatusRequestEntityTooLarge || calls != 1 {
				t.Fatalf("status=%d calls=%d", res.Code, calls)
			}
		})
	}
}

func TestPeerTrustIsNotLoopbackHeuristic(t *testing.T) {
	s := &Server{cfg: Config{TrustedProxyCIDRs: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32"), netip.MustParsePrefix("192.0.2.0/24")}}}
	for _, tc := range []struct {
		socket, xff, real, ip, proto string
		proxy                        bool
	}{
		{"198.51.100.2:123", "127.0.0.1", "127.0.0.1", "198.51.100.2", "", false},
		{"127.0.0.1:123", "", "", "127.0.0.1", "", true},
		{"127.0.0.1:123", "garbage", "", "127.0.0.1", "", true},
		{"127.0.0.1:123", "127.0.0.1, 203.0.113.3, 192.0.2.5", "203.0.113.3", "203.0.113.3", "https", true},
		{"127.0.0.1:123", "203.0.113.3", "127.0.0.1", "127.0.0.1", "", true},
		{"[::ffff:198.51.100.3]:123", "", "", "198.51.100.3", "", false},
	} {
		req := httptest.NewRequest("GET", "/", nil)
		req.RemoteAddr = tc.socket
		if tc.xff != "" {
			req.Header.Set("X-Forwarded-For", tc.xff)
		}
		if tc.real != "" {
			req.Header.Set("X-Real-IP", tc.real)
		}
		req.Header.Set("X-Forwarded-Proto", "https")
		ip, proxy, proto, err := s.peer(req)
		if err != nil || ip.String() != tc.ip || proto != tc.proto || proxy != tc.proxy {
			t.Errorf("socket=%s xff=%q got %v,%v,%v,%v", tc.socket, tc.xff, ip, proxy, proto, err)
		}
	}
}

func TestInternalPathsNeverRelayAndHealthDrain(t *testing.T) {
	s := testIngress(t, 16, func(*http.Request) (*http.Response, error) {
		t.Error("blocked request reached IPC")
		return nil, errors.New("blocked")
	})
	s.cfg.Ready = func() bool { return false }
	for _, target := range []string{"/internal", "/internal/resolve", "/INTERNAL/usage", "/foo/%2e%2e/%2569nternal/commit"} {
		w := httptest.NewRecorder()
		s.ServeHTTP(w, httptest.NewRequest("POST", target, nil))
		if w.Code != 404 {
			t.Errorf("target %s: %d", target, w.Code)
		}
	}
	w := httptest.NewRecorder()
	s.ServeHTTP(w, httptest.NewRequest("GET", "/api/health", nil))
	if w.Code != 503 || !strings.Contains(w.Body.String(), `"ok":false`) {
		t.Fatalf("health drain: %d %s", w.Code, w.Body)
	}
	w = httptest.NewRecorder()
	s.ServeHTTP(w, httptest.NewRequest("OPTIONS", "/api/health", nil))
	if w.Code != 204 || w.Header().Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("preflight during drain: %d %v", w.Code, w.Header())
	}
}

func TestKnownBodyLimitsAndRetainedOnlyOnEOF(t *testing.T) {
	for input, want := range map[string]int64{"": 128 << 20, "1024": 1024, "128mb": 128 << 20, "2 GB": 2 << 30} {
		got, err := parseBodyLimit(input)
		if err != nil || got != want {
			t.Errorf("%q => %d,%v; want %d", input, got, err, want)
		}
	}
	if _, err := parseBodyLimit("9999999999999gb"); err == nil {
		t.Error("integer overflow accepted")
	}
	for _, input := range []string{"short", "too many bytes"} {
		if _, err := retainBody(strings.NewReader(input), 6); err == nil {
			t.Errorf("mismatch accepted: %q", input)
		}
	}
	s := &Server{}
	for i := 0; i < retainGlobal/retainPerRequest; i++ {
		if !s.claimRetention(retainPerRequest) {
			t.Fatal("failed retention under global cap")
		}
	}
	if s.claimRetention(1) || s.claimRetention(retainPerRequest+1) {
		t.Fatal("retention exceeded cap")
	}
	s.retained.Add(-retainPerRequest)
	if !s.claimRetention(retainPerRequest) {
		t.Fatal("retention not recovered")
	}
}

type failedFlush struct {
	*httptest.ResponseRecorder
	deadline time.Time
	clears   int
}

func (w *failedFlush) SetWriteDeadline(d time.Time) error {
	w.deadline = d
	if d.IsZero() {
		w.clears++
	}
	return nil
}
func (w *failedFlush) FlushError() error {
	if w.deadline.IsZero() {
		return errors.New("no write deadline during flush")
	}
	return context.DeadlineExceeded
}

func TestSlowFlushFailureIsTerminalAndClearsDeadline(t *testing.T) {
	w := &failedFlush{ResponseRecorder: httptest.NewRecorder()}
	s := &deadlineSink{w: w, status: 200}
	_, err := s.Write([]byte("data: first\n\n"))
	if !errors.Is(err, context.DeadlineExceeded) || !s.started || w.clears != 1 || !w.deadline.IsZero() {
		t.Fatalf("slow-flush state=%+v sink=%+v err=%v", w, s, err)
	}
	if _, err := s.Write([]byte("no second write")); !errors.Is(err, context.DeadlineExceeded) || strings.Contains(w.Body.String(), "second") {
		t.Fatal("failed writer was reused")
	}
}

func TestAttemptHTTPErrorClassesDoNotLeakPayload(t *testing.T) {
	for _, tc := range []struct {
		status         int
		payload, class string
		code           int64
		queued         bool
	}{
		{429, `{"code":810003,"message":"private"}`, "paywall_queue", 810003, true},
		{403, `{"error":{"action":{"kind":"pay-view"},"message":"private"}}`, "paywall_queue", 810001, false},
		{402, `{"message":"Insufficient points: private"}`, "quota_exhausted", 810000, false},
		{401, `{"error":{"code":410004,"message":"private"}}`, "auth_401", 410004, false},
		{403, `{"message":"invalid token private"}`, "auth_401", 0, false},
		{403, `<html>private`, "", 0, false},
		{503, `<html>private`, "upstream_5xx", 0, false},
		{302, ``, "", 0, false},
	} {
		err, _ := asAttemptError(&http.Response{StatusCode: tc.status, Body: io.NopCloser(strings.NewReader(tc.payload))})
		if tc.class == "" {
			if err != nil {
				t.Errorf("%d unexpected retry class: %v", tc.status, err)
			}
			continue
		}
		if err == nil || err.ErrorClass != tc.class || err.Queued != tc.queued || err.MessageSnippet != nil || tc.code != 0 && (err.UpstreamCode == nil || *err.UpstreamCode != tc.code) {
			t.Errorf("%d classification mismatch: %+v", tc.status, err)
		}
	}
}

func TestRetryOnlyOnExplicitNodeDecisionAndPersistOnce(t *testing.T) {
	for _, mode := range []string{"queue-then-ok", "reset-no-retry", "html-no-retry", "refused-before-write"} {
		t.Run(mode, func(t *testing.T) {
			var dispatches, retries, persisted atomic.Int32
			d, _ := testDirectServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				n := dispatches.Add(1)
				_, _ = io.Copy(io.Discard, r.Body)
				switch mode {
				case "reset-no-retry":
					panic(http.ErrAbortHandler)
				case "html-no-retry":
					w.Header().Set("Content-Type", "text/html")
					io.WriteString(w, "<html>must not leak")
				default:
					w.Header().Set("Content-Type", "text/event-stream")
					w.Header().Set("Retry-After", "1")
					w.Header().Set("X-9R-Internal", "private")
					if n == 1 && mode == "queue-then-ok" {
						io.WriteString(w, "event: zwork_queue\ndata: {\"status\":\"queueing\"}\n\n")
						return
					}
					io.WriteString(w, streamText+streamFinish+streamSentinel)
				}
			}))
			frame := func(attempt string) *http.Response {
				spec := streamTestSpec(false)
				direct := testDirectSpec()
				spec.Upstream = direct.Upstream
				spec.Upstream.Headers = map[string]string{"content-type": "application/json"}
				spec.Timeouts.DialMS, spec.Timeouts.ResponseHeaderMS = direct.Timeouts.DialMS, direct.Timeouts.ResponseHeaderMS
				spec.V, spec.Kind, spec.RequestID, spec.AttemptID, spec.BodyAction = 1, "pipeSpec", "req1", attempt, "replace"
				spec.UsageMeta.Model, spec.UsageMeta.ConnectionID, spec.UsageMeta.Endpoint = "model", "connection1", "/v1/chat/completions"
				spec.Normalization.ToolNameMap = map[string]string{}
				spec.Normalization.CustomToolNames = []string{}
				spec.ResponsePolicy.ForwardHeaders = []string{"retry-after"}
				raw, err := ipcv1.EncodePipeFrame(spec, []byte(`{"stream":true}`), true)
				if err != nil {
					t.Errorf("frame: %v", err)
					return &http.Response{StatusCode: 500, Body: http.NoBody, Header: make(http.Header)}
				}
				h := make(http.Header)
				h.Set("X-9R-Action", "pipe")
				h.Set("Content-Type", frameType)
				return &http.Response{StatusCode: 200, ContentLength: int64(len(raw)), Header: h, Body: io.NopCloser(bytes.NewReader(raw))}
			}
			s := testIngress(t, 4096, func(req *http.Request) (*http.Response, error) {
				defer req.Body.Close()
				switch req.URL.Path {
				case ipcv1.ResolvePath:
					_, _ = io.Copy(io.Discard, req.Body)
					return frame("attempt1"), nil
				case ipcv1.AttemptErrorPath:
					retries.Add(1)
					errPayload, err := ipcv1.DecodeAttemptError(req.Body)
					if err != nil || errPayload.ErrorClass != "paywall_queue" || !errPayload.Queued || errPayload.Seq != 1 || errPayload.AttemptID != "attempt1" {
						t.Errorf("retry payload=%+v err=%v", errPayload, err)
					}
					return frame("attempt2"), nil
				case ipcv1.CommitPath:
					commit, err := ipcv1.DecodeCommit(req.Body)
					if err != nil {
						t.Errorf("commit payload=%+v err=%v", commit, err)
					}
					return &http.Response{StatusCode: 204, Body: http.NoBody, Header: make(http.Header)}, nil
				default:
					return nil, errors.New("unexpected IPC path")
				}
			})
			s.direct = d
			s.cfg.MarkCommitted = func(context.Context) bool { return mode != "refused-before-write" }
			s.cfg.SubmitUsage = func(_ context.Context, event ipcv1.PipeUsage) error {
				persisted.Add(1)
				if event.EventID != "req1/attempt2/final" || event.Outcome != "completed" || event.Tokens.Input == nil || *event.Tokens.Input != 40 || s.retained.Load() != 0 {
					t.Errorf("unexpected durable terminal state: %+v", event)
				}
				return nil
			}
			req := httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(`{"stream":true}`))
			w := httptest.NewRecorder()
			s.ServeHTTP(w, req)
			if mode == "queue-then-ok" {
				if dispatches.Load() != 2 || retries.Load() != 1 || persisted.Load() != 1 || w.Code != 200 || strings.Count(w.Body.String(), streamSentinel) != 1 || w.Header().Get("Retry-After") != "1" || w.Header().Get("X-9R-Internal") != "" {
					t.Errorf("status=%d dispatches=%d retries=%d persisted=%d headers=%v body=%s", w.Code, dispatches.Load(), retries.Load(), persisted.Load(), w.Header(), w.Body.String())
				}
			} else if retries.Load() != 0 || persisted.Load() != 0 || dispatches.Load() != 1 || (w.Code != 502 && w.Code != 503) || strings.Contains(w.Body.String(), "must not leak") {
				t.Errorf("status=%d dispatches=%d retries=%d persisted=%d", w.Code, dispatches.Load(), retries.Load(), persisted.Load())
			}
		})
	}
}

// The fallback straddles the control timer; its HTTP body must retain client
// cancellation but not the now-complete retry decision's deadline.
func TestRetryInlineStreamOutlivesControlTimerAndCancelsWithClient(t *testing.T) {
	for _, cancelClient := range []bool{false, true} {
		t.Run(strconv.FormatBool(cancelClient), func(t *testing.T) {
			d, _ := testDirectServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(429)
				io.WriteString(w, `{"message":"slow down"}`)
			}))
			bodyReady := make(chan *controlledInline, 1)
			s := testIngress(t, 1024, func(req *http.Request) (*http.Response, error) {
				defer req.Body.Close()
				if req.URL.Path == ipcv1.AttemptErrorPath {
					b := &controlledInline{ctx: req.Context(), reading: make(chan struct{}), release: make(chan struct{})}
					bodyReady <- b
					h := make(http.Header)
					h.Set("X-9R-Action", "passthrough")
					h.Set("Content-Type", "text/event-stream")
					return &http.Response{StatusCode: 200, Body: b, Header: h}, nil
				}
				return &http.Response{StatusCode: 204, Body: http.NoBody, Header: make(http.Header)}, nil
			})
			s.direct = d
			s.decisionTimeout = 50 * time.Millisecond
			s.cfg.MarkCommitted = func(context.Context) bool { t.Error("inline response acquired Go commitment"); return false }
			spec := streamTestSpec(false)
			dc := testDirectSpec()
			spec.Upstream = dc.Upstream
			spec.Timeouts.DialMS, spec.Timeouts.ResponseHeaderMS = dc.Timeouts.DialMS, dc.Timeouts.ResponseHeaderMS
			spec.RequestID, spec.AttemptID, spec.UsageMeta.ConnectionID = "req", "attempt", "connection"
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			req := httptest.NewRequest("POST", "/v1/chat/completions", nil).WithContext(ctx)
			w := httptest.NewRecorder()
			pre := time.AfterFunc(time.Second, cancel)
			defer pre.Stop()
			done := make(chan any, 1)
			go func() {
				defer func() { done <- recover() }()
				s.runAttempts(ctx, w, req, decision{spec: spec, body: []byte(`{"stream":true}`)}, pre, false, nil, func() {}, func() {})
			}()
			var b *controlledInline
			select {
			case b = <-bodyReady:
			case <-time.After(time.Second):
				t.Fatal("no Node retry")
			}
			select {
			case <-b.reading:
			case <-time.After(time.Second):
				t.Fatal("no inline response body read")
			}
			select {
			case <-b.ctx.Done():
				t.Fatal("inline body lost its context to the retry timer")
			case <-time.After(3 * s.decisionTimeout):
			}
			if cancelClient {
				cancel()
			} else {
				close(b.release)
			}
			select {
			case result := <-done:
				if cancelClient && result != http.ErrAbortHandler {
					t.Errorf("inline cancellation returned %v", result)
				}
				if !cancelClient && (result != nil || w.Body.String() != "data: still live\n\n") {
					t.Errorf("late inline body result=%v response=%q", result, w.Body.String())
				}
			case <-time.After(time.Second):
				t.Fatal("inline response did not terminate")
			}
		})
	}
}

type controlledInline struct {
	ctx              context.Context
	reading, release chan struct{}
	sent             bool
}

func (b *controlledInline) Read(p []byte) (int, error) {
	if b.sent {
		return 0, io.EOF
	}
	b.sent = true
	close(b.reading)
	select {
	case <-b.ctx.Done():
		return 0, b.ctx.Err()
	case <-b.release:
		return copy(p, "data: still live\n\n"), nil
	}
}
func (*controlledInline) Close() error { return nil }

func TestIPCTransportTimeoutsPreventKeepAliveRaceAndPrematureHeaderCutoff(t *testing.T) {
	c := newIPC(t.TempDir() + "/node.sock")
	tr, ok := c.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("expected *http.Transport, got %T", c.Transport)
	}
	if tr.IdleConnTimeout >= 75*time.Second || tr.IdleConnTimeout != 30*time.Second {
		t.Fatalf("IdleConnTimeout = %v; want 30s (< Node 75s keepAliveTimeout)", tr.IdleConnTimeout)
	}
	if tr.ResponseHeaderTimeout < precommitTimeout {
		t.Fatalf("ResponseHeaderTimeout = %v; want >= %v", tr.ResponseHeaderTimeout, precommitTimeout)
	}
	if controlTimeout < 60*time.Second {
		t.Fatalf("controlTimeout = %v; want >= 60s", controlTimeout)
	}
}

func TestResolveSlotReleasedDuringActiveInlineStream(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	inlineBody := &controlledInline{ctx: ctx, reading: make(chan struct{}), release: make(chan struct{})}
	var calls atomic.Int32
	s := testIngress(t, 4096, func(req *http.Request) (*http.Response, error) {
		_, _ = io.Copy(io.Discard, req.Body)
		req.Body.Close()
		h := make(http.Header)
		h.Set("X-9R-Action", "passthrough")
		if calls.Add(1) == 1 {
			h.Set("Content-Type", "text/event-stream")
			return &http.Response{StatusCode: 200, Body: inlineBody, Header: h}, nil
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("ok")), Header: h}, nil
	})
	for i := 0; i < resolveSlots-1; i++ {
		s.slots <- struct{}{}
	}
	defer func() {
		for i := 0; i < resolveSlots-1; i++ {
			<-s.slots
		}
	}()

	firstDone := make(chan int, 1)
	go func() {
		w := httptest.NewRecorder()
		req := httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(`{"stream":true}`)).WithContext(ctx)
		s.ServeHTTP(w, req)
		firstDone <- w.Code
	}()

	select {
	case <-inlineBody.reading:
	case <-time.After(time.Second):
		t.Fatal("first inline stream never started reading")
	}

	w2 := httptest.NewRecorder()
	s.ServeHTTP(w2, httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(`{"stream":false}`)))
	if w2.Code != http.StatusOK || w2.Body.String() != "ok" {
		t.Fatalf("second request blocked or failed while first inline stream open: status=%d body=%q", w2.Code, w2.Body.String())
	}

	close(inlineBody.release)
	select {
	case code := <-firstDone:
		if code != http.StatusOK {
			t.Fatalf("first stream status=%d", code)
		}
	case <-time.After(time.Second):
		t.Fatal("first stream did not finish")
	}
}

func TestClassifyIPCErrorFixedLabels(t *testing.T) {
	cases := []struct {
		err  error
		want string
	}{
		{errInvalidPrivateAction, "invalid_private_action"},
		{context.Canceled, "context_canceled"},
		{context.DeadlineExceeded, "ipc_timeout"},
		{io.EOF, "ipc_eof"},
		{syscall.EPIPE, "ipc_reset"},
		{syscall.ECONNREFUSED, "ipc_dial_failed"},
		{ipcv1.ErrPartial, "ipc_frame_error"},
		{fmt.Errorf("dial tcp 10.0.0.1:443: %w https://secret.example/token=xyz", errors.New("raw")), "ipc_transport_error"},
	}
	for _, tc := range cases {
		got := classifyIPCError(tc.err)
		if got != tc.want {
			t.Errorf("classifyIPCError(%v) = %q, want %q", tc.err, got, tc.want)
		}
		if strings.Contains(got, "secret") {
			t.Errorf("classifyIPCError leaked secret text: %q", got)
		}
	}
}
