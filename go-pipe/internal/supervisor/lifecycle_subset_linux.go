//go:build linux

package supervisor

import (
"context"
"errors"
"net"
"net/http"
"net/netip"
"strings"
"sync"
"sync/atomic"
"time"
)

const (
	probeTimeout        = 2 * time.Second
	probeEvery          = time.Second
	probeFreshness      = 3 * time.Second
	bootTimeout         = 60 * time.Second
	ackTimeout          = 5 * time.Second
	internalHealthURL   = "http://ipc/internal/health"
	ipcTokenHeader      = "X-9R-IPC-Token"
)

type readiness struct {
	stop atomic.Bool
	mu   sync.Mutex
	last time.Time
}

func (r *readiness) ready() bool {
	if r.stop.Load() {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return !r.last.IsZero() && time.Since(r.last) <= probeFreshness && !r.stop.Load()
}

func (r *readiness) probe(ctx context.Context, client *http.Client, socketPath, token string) bool {
	good := false
	defer func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.last = time.Time{}
		if good && !r.stop.Load() && ctx.Err() == nil {
			r.last = time.Now()
		}
	}()
	if checkSocket(socketPath) != nil {
		return false
	}
	probe, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(probe, http.MethodGet, internalHealthURL, nil)
	if err != nil {
		return false
	}
	req.Header.Set(ipcTokenHeader, token)
	res, err := client.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	good = res.StatusCode == http.StatusNoContent && probe.Err() == nil
	return good
}

func monitorReadiness(ctx context.Context, state *readiness, client *http.Client, socketPath, token string) <-chan struct{} {
	first := make(chan struct{})
	go func() {
		ticker := time.NewTicker(probeEvery)
		defer ticker.Stop()
		var started bool
		for {
			if state.probe(ctx, client, socketPath, token) && !started {
				started = true
				close(first)
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	return first
}

func privateClient(socketPath string) *http.Client {
	dialer := &net.Dialer{Timeout: probeTimeout}
	return &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			if err := checkSocket(socketPath); err != nil {
				return nil, err
			}
			return dialer.DialContext(ctx, "unix", socketPath)
		},
		MaxIdleConns: 2, MaxIdleConnsPerHost: 2, MaxConnsPerHost: 3,
		IdleConnTimeout: 10 * time.Second, DisableCompression: true,
		MaxResponseHeaderBytes: 16 * 1024, ResponseHeaderTimeout: probeTimeout,
	}, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
}

func trustedProxies(raw string) ([]netip.Prefix, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	entries := strings.Split(raw, ",")
	if len(entries) > 128 {
		return nil, errors.New("too many trusted proxy CIDRs")
	}
	cidrs := make([]netip.Prefix, 0, len(entries))
	for _, entry := range entries {
		cidr, err := netip.ParsePrefix(strings.TrimSpace(entry))
		if err != nil || cidr.Bits() == 0 || cidr.Addr().Is4In6() {
			return nil, errors.New("invalid trusted proxy CIDR; use explicit native IPv4/IPv6 ranges")
		}
		cidrs = append(cidrs, cidr.Masked())
	}
	return cidrs, nil
}

func waitClosed(ch <-chan struct{}, timeout time.Duration) bool {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-ch:
		return true
	case <-timer.C:
		return false
	}
}

func closed(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

func awaitStop(ctx context.Context, c *child, exited, first, serveError <-chan struct{}) (bool, string) {
	boot := time.NewTimer(bootTimeout)
	defer boot.Stop()
	deadline := boot.C
	for {
		select {
		case <-exited:
			return false, "unexpected Node exit"
		case <-c.badControl:
			return false, "invalid child lifecycle control"
		case <-serveError:
			return false, "public listener failed"
		case <-deadline:
			return false, "Node startup readiness timed out"
		case <-first:
			first, deadline = nil, nil
		case <-ctx.Done():
			return true, "operator signal"
		case <-c.intent:
			return true, "authorized Node admin intent"
		}
	}
}
