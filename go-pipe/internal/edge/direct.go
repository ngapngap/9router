package edge

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"os"
	"strings"
	"sync"
	"time"

	"nine-router/go-pipe/internal/ipcv1"
)

const (
	directGlobalHost = "autoglm-api.autoglm.ai"
	directCNHost     = "autoglm-api.zhipuai.cn"
	directChatPath   = "/autoclaw-proxy/proxy/autoclaw/v1/chat/completions"
	directGlobalURL  = "https://" + directGlobalHost + directChatPath
	directCNURL      = "https://" + directCNHost + directChatPath

	directTLSBudget = 15 * time.Second
	// Guard a stalled request upload, including one on a reused connection.
	directWriteBudget = 15 * time.Second
	directMaxAnswers  = 32
	directMaxDialMS   = 30_000
	directMaxHeaderMS = 120_000
)

var (
	errDirectPolicy  = errors.New("direct upstream policy rejected")
	errDirectRoots   = errors.New("direct upstream CA configuration invalid")
	errDirectDNS     = errors.New("direct upstream DNS rejected")
	errDirectDial    = errors.New("direct upstream dial failed")
	errDirectHeader  = errors.New("direct upstream response header deadline")
	errDirectPrepare = errors.New("direct upstream pre-header deadline")
	errDirectRequest = errors.New("direct upstream request failed")
)

type directTransport struct {
	transport *http.Transport
	initErr   error
}

type directDialBudgetKey struct{}

type directDialBudget struct {
	parent context.Context
	dial   time.Duration
}

type directLookupFunc func(context.Context, string, string) ([]netip.Addr, error)

type directDialFunc func(context.Context, string, string) (net.Conn, error)

func newDirect() *directTransport {
	roots, err := directRoots()
	if err != nil {
		return &directTransport{initErr: err}
	}
	resolver := &net.Resolver{PreferGo: true, StrictErrors: true}
	dialer := &net.Dialer{KeepAlive: 30 * time.Second}
	lookup := func(ctx context.Context, network, name string) ([]netip.Addr, error) {
		answers, err := resolver.LookupNetIP(ctx, network, name)
		if err != nil {
			return nil, errDirectDNS
		}
		// A locally assigned public address is still local. Check before any
		// connection, in addition to the static ranges in allowedDirectIP.
		local, err := net.InterfaceAddrs()
		if err != nil || containsDirectLocal(answers, local) {
			return nil, errDirectDNS
		}
		return answers, nil
	}
	return &directTransport{transport: newDirectHTTP(roots, lookup, dialer.DialContext)}
}

func newDirectHTTP(roots *x509.CertPool, lookup directLookupFunc, dial directDialFunc) *http.Transport {
	return &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			budget, ok := ctx.Value(directDialBudgetKey{}).(directDialBudget)
			if !ok || budget.dial <= 0 {
				return nil, errDirectPolicy
			}
			ctx, cancel := context.WithTimeout(ctx, budget.dial)
			defer cancel()
			// RoundTrip may detach dial work from cancellation to reuse a completed
			// dial. Preserve bounded DNS/TCP work and honor the initiating attempt.
			stop := context.AfterFunc(budget.parent, cancel)
			defer stop()
			if budget.parent.Err() != nil {
				return nil, errDirectDial
			}
			return dialDirectTCP(ctx, network, addr, lookup, dial)
		},
		TLSClientConfig: &tls.Config{
			RootCAs: roots, MinVersion: tls.VersionTLS12, NextProtos: []string{"http/1.1"},
		},
		ForceAttemptHTTP2:      false,
		TLSNextProto:           map[string]func(string, *tls.Conn) http.RoundTripper{},
		TLSHandshakeTimeout:    directTLSBudget,
		MaxIdleConns:           128,
		MaxIdleConnsPerHost:    128,
		MaxConnsPerHost:        128,
		IdleConnTimeout:        90 * time.Second,
		MaxResponseHeaderBytes: 64 << 10,
		DisableCompression:     true,
	}
}

// Let Go use its native system trust when no custom file is configured. On Unix
// SystemCertPool itself honors SSL_CERT_FILE; explicitly reading and appending
// also supports Windows and makes an unreadable/invalid configured file fail closed.
func directRoots() (*x509.CertPool, error) {
	file := os.Getenv("SSL_CERT_FILE")
	if file == "" {
		return nil, nil
	}
	pem, err := os.ReadFile(file)
	if err != nil {
		return nil, errDirectRoots
	}
	roots, err := x509.SystemCertPool()
	if err != nil || roots == nil || !roots.AppendCertsFromPEM(pem) {
		return nil, errDirectRoots
	}
	return roots, nil
}

// Do one authenticated-policy dispatch. In particular a failure without an HTTP
// response must never cause another dispatch (direct, inline, or otherwise).
func (d *directTransport) do(ctx context.Context, spec ipcv1.PipeSpec, body []byte) (*http.Response, error) {
	if d.initErr != nil {
		return nil, d.initErr
	}
	if spec.UsageMeta.Provider != "autoclaw" || spec.Upstream.Method != http.MethodPost ||
		(spec.Upstream.URL != directGlobalURL && spec.Upstream.URL != directCNURL) || len(body) == 0 {
		return nil, errDirectPolicy
	}
	dialMS, headerMS := spec.Timeouts.DialMS, spec.Timeouts.ResponseHeaderMS
	if dialMS <= 0 || headerMS <= 0 || dialMS > directMaxDialMS || headerMS > directMaxHeaderMS {
		return nil, errDirectPolicy
	}
	dialBudget := time.Duration(dialMS) * time.Millisecond
	headerBudget := time.Duration(headerMS) * time.Millisecond
	ctx, cancel := context.WithCancelCause(ctx)
	ctx = context.WithValue(ctx, directDialBudgetKey{}, directDialBudget{parent: ctx, dial: dialBudget})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, spec.Upstream.URL, bytes.NewReader(body))
	if err != nil {
		cancel(nil)
		return nil, errDirectPolicy
	}
	// Prevent net/http from replaying a POST on a reused connection, including
	// the nothingWritten path. Don't let forwarded headers mark it idempotent.
	req.GetBody = nil
	if err := setDirectHeaders(req.Header, spec.Upstream.Headers); err != nil {
		cancel(nil)
		return nil, err
	}

	// WroteRequest is the HTTP/1 boundary between upload and awaiting headers.
	// Final response headers may arrive sooner (e.g. early refusal); disarming
	// under the same lock prevents a timer from interrupting the response body.
	guard := &directHeaderGuard{cancel: cancel}
	guard.mu.Lock()
	guard.acquire = time.AfterFunc(dialBudget+directTLSBudget, func() {
		guard.expire(directAcquiring, errDirectPrepare)
	})
	guard.mu.Unlock()
	req = req.WithContext(httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		GotConn: func(httptrace.GotConnInfo) { guard.startWrite() },
		WroteRequest: func(info httptrace.WroteRequestInfo) {
			if info.Err == nil {
				guard.startHeader(headerBudget)
			}
		},
	}))
	// RoundTrip exposes 3xx unchanged without processing Location. Unlike a
	// Client.Do call, there is no redirect path to turn this into another request.
	resp, err := d.transport.RoundTrip(req)
	guard.finish()
	if cause := context.Cause(ctx); cause != nil || err != nil {
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		cancel(nil)
		switch cause {
		case context.Canceled, context.DeadlineExceeded, errDirectHeader, errDirectPrepare:
			return nil, cause
		default:
			// Do not propagate transport errors containing URLs, IPs or headers.
			return nil, errDirectRequest
		}
	}
	if resp.StatusCode == http.StatusSwitchingProtocols {
		_ = resp.Body.Close()
		cancel(nil)
		return nil, errDirectPolicy
	}
	resp.Body = &directResponseBody{ReadCloser: resp.Body, cancel: cancel}
	return resp, nil
}

// Header fields which control forwarding, framing, upgrades, or retries are
// not usable upstream even if a future IPC schema accidentally accepts them.
func setDirectHeaders(dst http.Header, src map[string]string) error {
	for name, value := range src {
		key := strings.ToLower(name)
		switch key {
		case "host", "connection", "content-length", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "expect", "forwarded", "idempotency-key", "x-idempotency-key":
			return errDirectPolicy
		case "accept-encoding":
			if value != "identity" {
				return errDirectPolicy
			}
		}
		if strings.HasPrefix(key, "proxy-") || strings.HasPrefix(key, "x-forwarded-") || strings.HasPrefix(key, "x-9r-") {
			return errDirectPolicy
		}
		canonical := http.CanonicalHeaderKey(name)
		if _, duplicate := dst[canonical]; duplicate {
			return errDirectPolicy
		}
		dst.Set(canonical, value)
	}
	dst.Set("Accept-Encoding", "identity")
	return nil
}

const (
	directAcquiring = iota
	directWriting
	directAwaitingHeader
	directGotResponse
)

type directHeaderGuard struct {
	mu                      sync.Mutex
	phase                   int
	acquire, upload, header *time.Timer
	cancel                  context.CancelCauseFunc
}

func (g *directHeaderGuard) startWrite() {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.phase == directAcquiring {
		g.phase = directWriting
		g.acquire.Stop()
		g.upload = time.AfterFunc(directWriteBudget, func() { g.expire(directWriting, errDirectPrepare) })
	}
}

func (g *directHeaderGuard) startHeader(budget time.Duration) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.phase == directWriting {
		g.phase = directAwaitingHeader
		g.upload.Stop()
		g.header = time.AfterFunc(budget, func() { g.expire(directAwaitingHeader, errDirectHeader) })
	}
}

func (g *directHeaderGuard) expire(phase int, cause error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.phase == phase {
		g.cancel(cause)
	}
}

func (g *directHeaderGuard) finish() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.phase = directGotResponse
	g.acquire.Stop()
	if g.upload != nil {
		g.upload.Stop()
	}
	if g.header != nil {
		g.header.Stop()
	}
}

type directResponseBody struct {
	io.ReadCloser
	cancel context.CancelCauseFunc
}

func (b *directResponseBody) Close() error {
	// Cancel first to interrupt any concurrently blocked response-body Read.
	// At EOF net/http has already made its idle-reuse decision before returning
	// EOF, so this only tears down unfinished streams.
	b.cancel(nil)
	return b.ReadCloser.Close()
}

func dialDirectTCP(ctx context.Context, network, addr string,
	lookup directLookupFunc, dial directDialFunc,
) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || network != "tcp" || port != "443" || (host != directGlobalHost && host != directCNHost) {
		return nil, errDirectPolicy
	}
	// Make the lookup absolute so a configured DNS search domain cannot
	// substitute a different name. Keep the original authority for TLS SNI.
	answers, err := lookup(ctx, "ip", host+".")
	if err != nil || len(answers) == 0 || len(answers) > directMaxAnswers {
		return nil, errDirectDNS
	}
	for _, answer := range answers {
		if !allowedDirectIP(answer) {
			return nil, errDirectDNS
		}
	}
	seen := make(map[netip.Addr]struct{}, len(answers))
	for _, answer := range answers {
		if ctx.Err() != nil {
			break
		}
		ip := answer.Unmap()
		if _, duplicate := seen[ip]; duplicate {
			continue
		}
		seen[ip] = struct{}{}
		// TCP receives a numeric address only; no independent second lookup.
		conn, err := dial(ctx, "tcp", net.JoinHostPort(ip.String(), port))
		if err == nil {
			if conn == nil {
				return nil, errDirectDial
			}
			remote, ok := conn.RemoteAddr().(*net.TCPAddr)
			if !ok || remote.Port != 443 || remote.AddrPort().Addr().Unmap() != ip || !allowedDirectIP(remote.AddrPort().Addr()) {
				conn.Close()
				return nil, errDirectPolicy
			}
			return conn, nil
		}
	}
	return nil, errDirectDial
}

func containsDirectLocal(answers []netip.Addr, local []net.Addr) bool {
	for _, addr := range local {
		var ip net.IP
		switch addr := addr.(type) {
		case *net.IPAddr:
			ip = addr.IP
		case *net.IPNet:
			ip = addr.IP
		default:
			return true
		}
		parsed, ok := netip.AddrFromSlice(ip)
		if !ok {
			return true
		}
		for _, answer := range answers {
			if answer.Unmap() == parsed.Unmap() {
				return true
			}
		}
	}
	return false
}

var directV6Global = netip.MustParsePrefix("2000::/3")

// Fail closed on special-use and internal platform destinations, even those
// that netip labels global-unicast (e.g. CGNAT and TEST-NET).
var directSpecial = [...]netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("168.63.129.16/32"), // Azure platform IP
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("224.0.0.0/3"),
	netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("3ffe::/16"),
	netip.MustParsePrefix("3fff::/20"),
}

func allowedDirectIP(ip netip.Addr) bool {
	if !ip.IsValid() || ip.Zone() != "" {
		return false
	}
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || (ip.Is6() && !directV6Global.Contains(ip)) {
		return false
	}
	for _, p := range directSpecial {
		if p.Contains(ip) {
			return false
		}
	}
	return true
}
