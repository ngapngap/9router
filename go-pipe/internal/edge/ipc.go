package edge

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"time"

	"nine-router/go-pipe/internal/ipcv1"
)

const ipcHost = "ipc"
const privateHealth = "/internal/health"

func isAbsoluteSocket(name string) bool { return filepath.IsAbs(name) }

func newIPC(socket string) *http.Client {
	dial := &net.Dialer{Timeout: 2 * time.Second, KeepAlive: 30 * time.Second}
	tr := &http.Transport{
		Proxy: nil, ForceAttemptHTTP2: false, DisableCompression: true,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if network != "tcp" || addr != ipcHost+":80" {
				return nil, errors.New("invalid IPC destination")
			}
			return dial.DialContext(ctx, "unix", socket)
		},
		MaxIdleConns: 32, MaxIdleConnsPerHost: 32, IdleConnTimeout: 75 * time.Second,
		ResponseHeaderTimeout: 2 * time.Minute, MaxResponseHeaderBytes: 64 << 10,
	}
	return &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func (s *Server) call(ctx context.Context, method, target, host string, h http.Header, body io.ReadCloser, length int64) (*http.Response, error) {
	u, err := url.ParseRequestURI(target)
	if err != nil || u.IsAbs() || u.Host != "" || u.Fragment != "" {
		return nil, errors.New("invalid IPC target")
	}
	if body == nil {
		body = http.NoBody
		length = 0
	}
	// Never build requests from the original absolute URL or let the client Host
	// select the Unix destination. Host here is application input for Node guards.
	u.Scheme = "http"
	u.Host = ipcHost
	req := (&http.Request{Method: method, URL: u, Host: host, Header: h, Body: body, ContentLength: length}).WithContext(ctx)
	return s.ipc.Do(req)
}

func (s *Server) cachedProbe(ctx context.Context) bool {
	s.probeMu.Lock()
	if !s.probeAt.IsZero() && time.Since(s.probeAt) < time.Second {
		ok := s.probeOK
		s.probeMu.Unlock()
		return ok
	}
	if s.probeInFlight != nil {
		ch := s.probeInFlight
		s.probeMu.Unlock()
		select {
		case <-ch:
			s.probeMu.Lock()
			ok := s.probeOK
			s.probeMu.Unlock()
			return ok
		case <-ctx.Done():
			return false
		}
	}
	ch := make(chan struct{})
	s.probeInFlight = ch
	s.probeMu.Unlock()
	ok := s.Probe(ctx)
	s.probeMu.Lock()
	s.probeOK, s.probeAt, s.probeInFlight = ok, time.Now(), nil
	close(ch)
	s.probeMu.Unlock()
	return ok
}

func (s *Server) Probe(parent context.Context) bool {
	ctx, cancel := context.WithTimeout(parent, 2*time.Second)
	defer cancel()
	h := http.Header{ipToken: []string{s.cfg.IPCToken}}
	res, err := s.call(ctx, http.MethodGet, privateHealth, ipcHost, h, nil, 0)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	return res.StatusCode == http.StatusNoContent
}

func (s *Server) control(ctx context.Context, endpoint string, payload []byte) (*http.Response, error) {
	h := make(http.Header)
	h.Set(ipToken, s.cfg.IPCToken)
	h.Set("Content-Type", "application/json")
	return s.call(ctx, http.MethodPost, endpoint, ipcHost, h, bytesBody(payload), int64(len(payload)))
}

func (s *Server) notify(spec ipcv1.PipeSpec, outcome string) <-chan struct{} {
	done := make(chan struct{})
	// Best effort and bounded. Node's hard lease is the safety net if the child is
	// unavailable; never make client first byte wait for commit/account clearing.
	select {
	case s.callbacks <- struct{}{}:
	default:
		close(done)
		return done
	}
	go func() {
		defer close(done)
		defer func() { <-s.callbacks }()
		payload, err := ipcv1.EncodeCommit(ipcv1.Commit{V: 1, Kind: "commit", RequestID: spec.RequestID, AttemptID: spec.AttemptID, ConnectionID: spec.UsageMeta.ConnectionID, Outcome: outcome})
		if err != nil {
			return
		}
		// A lost result is never retried by transport. The RPC itself is idempotent.
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		res, err := s.control(ctx, ipcv1.CommitPath, payload)
		if err != nil {
			return
		}
		defer res.Body.Close()
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 1024))
	}()
	return done
}
