package edge

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"nine-router/go-pipe/internal/ipcv1"
)

func testDirectSpec() ipcv1.PipeSpec {
	var spec ipcv1.PipeSpec
	spec.UsageMeta.Provider = "autoclaw"
	spec.Upstream.URL = directGlobalURL
	spec.Upstream.Method = http.MethodPost
	spec.Timeouts.DialMS = 1000
	spec.Timeouts.ResponseHeaderMS = 2000
	return spec
}

func TestDirectRejectsUnapprovedRequestBeforeDial(t *testing.T) {
	for _, url := range []string{
		"http://" + directGlobalHost + directChatPath,
		"https://" + directGlobalHost + ":443" + directChatPath,
		"https://user@" + directGlobalHost + directChatPath,
		"https://" + directGlobalHost + "." + directChatPath,
		"https://" + directGlobalHost + ".example" + directChatPath,
		directGlobalURL + "?", directGlobalURL + "#", directGlobalURL + "/",
		strings.Replace(directGlobalURL, "/v1/", "/%761/", 1),
	} {
		spec := testDirectSpec()
		spec.Upstream.URL = url
		// No underlying transport makes an accidental dispatch fail the test.
		if _, err := (&directTransport{}).do(context.Background(), spec, []byte("{}")); !errors.Is(err, errDirectPolicy) {
			t.Errorf("%q: got %v", url, err)
		}
	}
	for _, header := range []string{"Host", "Connection", "Proxy-Connection", "Proxy-Authorization", "Content-Length", "Transfer-Encoding", "X-Forwarded-Host", "X-9R-IPC-Token", "Idempotency-Key", "Expect", "Upgrade"} {
		spec := testDirectSpec()
		spec.Upstream.Headers = map[string]string{header: "test"}
		if _, err := (&directTransport{}).do(context.Background(), spec, []byte("{}")); !errors.Is(err, errDirectPolicy) {
			t.Errorf("%q: got %v", header, err)
		}
	}
	for _, invalid := range []func(*ipcv1.PipeSpec){
		func(s *ipcv1.PipeSpec) { s.Upstream.Method = http.MethodGet },
		func(s *ipcv1.PipeSpec) { s.UsageMeta.Provider = "other" },
		func(s *ipcv1.PipeSpec) { s.Timeouts.DialMS = 30_001 },
		func(s *ipcv1.PipeSpec) { s.Timeouts.ResponseHeaderMS = 0 },
	} {
		spec := testDirectSpec()
		invalid(&spec)
		if _, err := (&directTransport{}).do(context.Background(), spec, []byte("{}")); !errors.Is(err, errDirectPolicy) {
			t.Errorf("invalid spec: got %v", err)
		}
	}
}

func TestDirectIPPolicies(t *testing.T) {
	for _, ip := range []string{
		"0.0.0.0", "10.0.0.1", "100.100.100.200", "127.0.0.2", "168.63.129.16", "169.254.169.254",
		"172.16.0.1", "192.0.0.9", "192.0.2.1", "192.168.0.1", "198.18.0.2", "203.0.113.4", "224.1.2.3", "240.0.0.1",
		"::", "::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "64:ff9b::a9fe:a9fe", "fd00:ec2::254",
		"fe80::1%eth0", "ff02::1", "2001:db8::1", "2002:7f00:1::1", "3fff::1",
	} {
		if allowedDirectIP(netip.MustParseAddr(ip)) {
			t.Errorf("accepted special address %s", ip)
		}
	}
	for _, ip := range []string{"8.8.8.8", "::ffff:8.8.4.4", "2606:4700:4700::1111"} {
		if !allowedDirectIP(netip.MustParseAddr(ip)) {
			t.Errorf("rejected ordinary public address %s", ip)
		}
	}
	local := []net.Addr{&net.IPNet{IP: net.ParseIP("8.8.4.4"), Mask: net.CIDRMask(32, 32)}}
	if !containsDirectLocal([]netip.Addr{netip.MustParseAddr("::ffff:8.8.4.4")}, local) ||
		containsDirectLocal([]netip.Addr{netip.MustParseAddr("8.8.8.8")}, local) {
		t.Fatal("local interface check does not handle mapped addresses")
	}
}

type testPinnedConn struct {
	net.Conn
	address string
}

func (c *testPinnedConn) RemoteAddr() net.Addr {
	addr, _ := net.ResolveTCPAddr("tcp", c.address)
	return addr
}

func TestDirectValidatesAllAnswersBeforePinnedDial(t *testing.T) {
	public := netip.MustParseAddr("::ffff:8.8.4.4")
	server, client := net.Pipe()
	defer server.Close()
	defer client.Close()
	pinned := &testPinnedConn{Conn: client, address: "8.8.4.4:443"}
	for _, tt := range []struct {
		name      string
		answers   []netip.Addr
		lookupErr error
		wantDial  bool
	}{
		{name: "mixed", answers: []netip.Addr{public, netip.MustParseAddr("fd00:ec2::254")}},
		{name: "partial resolver result", answers: []netip.Addr{public}, lookupErr: errors.New("temporary resolver failure")},
		{name: "empty"},
		{name: "too many", answers: make([]netip.Addr, directMaxAnswers+1)},
		{name: "mapped public", answers: []netip.Addr{public}, wantDial: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var lookups, dials int
			conn, err := dialDirectTCP(context.Background(), "tcp", directCNHost+":443",
				func(_ context.Context, network, name string) ([]netip.Addr, error) {
					lookups++
					if network != "ip" || name != directCNHost+"." {
						t.Fatalf("unexpected lookup: %s %s", network, name)
					}
					return tt.answers, tt.lookupErr
				}, func(_ context.Context, network, addr string) (net.Conn, error) {
					dials++
					if network != "tcp" || addr != "8.8.4.4:443" {
						t.Fatalf("unexpected numeric dial: %s %s", network, addr)
					}
					return pinned, nil
				})
			if lookups != 1 || (tt.wantDial && (dials != 1 || conn != pinned || err != nil)) ||
				(!tt.wantDial && (dials != 0 || conn != nil || !errors.Is(err, errDirectDNS))) {
				t.Fatalf("lookup=%d dial=%d conn=%v err=%v", lookups, dials, conn, err)
			}
		})
	}
}

// Unit-only injection maps the validated, numeric address into a test listener;
// production keeps net.Dialer.DialContext and never dials loopback.
func testDirectServer(t *testing.T, handler http.Handler) (*directTransport, *atomic.Int32) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	cert := &x509.Certificate{
		SerialNumber: big.NewInt(1), NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour),
		DNSNames: []string{directGlobalHost}, KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		BasicConstraintsValid: true, IsCA: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(leaf)
	server := httptest.NewUnstartedServer(handler)
	server.EnableHTTP2 = true
	server.TLS = &tls.Config{
		NextProtos:   []string{"h2", "http/1.1"},
		Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}},
	}
	server.StartTLS()
	t.Cleanup(server.Close)
	var dials atomic.Int32
	dialer := &net.Dialer{}
	transport := newDirectHTTP(roots,
		func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("8.8.4.4")}, nil
		}, func(ctx context.Context, network, addr string) (net.Conn, error) {
			dials.Add(1)
			if addr != "8.8.4.4:443" {
				return nil, errors.New("nonpinned test dial")
			}
			conn, err := dialer.DialContext(ctx, network, server.Listener.Addr().String())
			if err != nil {
				return nil, err
			}
			return &testPinnedConn{Conn: conn, address: addr}, nil
		})
	t.Cleanup(transport.CloseIdleConnections)
	return &directTransport{transport: transport}, &dials
}

func TestDirectHTTP1PoolsWithoutProxyRedirectOrReplay(t *testing.T) {
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	var requests atomic.Int32
	d, dials := testDirectServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ProtoMajor != 1 || r.TLS.NegotiatedProtocol != "http/1.1" || r.TLS.ServerName != directGlobalHost ||
			r.Host != directGlobalHost || r.URL.Path != directChatPath || r.Header.Get("Accept-Encoding") != "identity" {
			t.Error("HTTP/1.1, TLS authority, or wire request policy not enforced")
		}
		body, err := io.ReadAll(r.Body)
		if err != nil || string(body) != "{}" {
			t.Error("invalid upstream request body")
		}
		switch requests.Add(1) {
		case 1:
			w.Header().Set("Location", directCNURL)
			w.WriteHeader(http.StatusTemporaryRedirect)
			_, _ = io.WriteString(w, "redirect")
		case 2:
			conn, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			_ = conn.Close()
		default:
			t.Error("request was replayed")
		}
	}))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	spec := testDirectSpec()
	resp, err := d.do(ctx, spec, []byte("{}"))
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil || string(body) != "redirect" || resp.StatusCode != http.StatusTemporaryRedirect {
		t.Fatalf("unexpected redirect response: status=%d err=%v", resp.StatusCode, err)
	}
	if resp, err = d.do(ctx, spec, []byte("{}")); resp != nil || err == nil || requests.Load() != 2 || dials.Load() != 1 {
		t.Fatalf("expected ambiguous failure on pooled socket, got response=%v err=%v requests=%d dials=%d", resp != nil, err, requests.Load(), dials.Load())
	}
	spec.Upstream.URL = directCNURL
	if resp, err = d.do(ctx, spec, []byte("{}")); resp != nil || err == nil || requests.Load() != 2 || dials.Load() != 2 {
		t.Fatalf("TLS wrong hostname not rejected, got response=%v err=%v requests=%d dials=%d", resp != nil, err, requests.Load(), dials.Load())
	}
}

func TestDirectHeaderTimeoutDoesNotApplyToStreamBody(t *testing.T) {
	var requests atomic.Int32
	release := make(chan struct{})
	d, _ := testDirectServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if requests.Add(1) == 2 {
			<-r.Context().Done()
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.(http.Flusher).Flush()
		select {
		case <-release:
			_, _ = fmt.Fprint(w, "data: ok\n\n")
		case <-r.Context().Done():
		}
	}))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	spec := testDirectSpec()
	spec.Timeouts.ResponseHeaderMS = 400
	resp, err := d.do(ctx, spec, []byte("{}"))
	if err != nil {
		t.Fatal(err)
	}
	timer := time.AfterFunc(500*time.Millisecond, func() { close(release) })
	defer timer.Stop()
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil || string(body) != "data: ok\n\n" {
		t.Fatalf("body interrupted by header budget: %q %v", body, err)
	}
	spec.Timeouts.ResponseHeaderMS = 50
	if resp, err := d.do(ctx, spec, []byte("{}")); resp != nil || !errors.Is(err, errDirectHeader) {
		t.Fatalf("header timeout: response=%v err=%v", resp != nil, err)
	}
}

func TestDirectDNSDeadlineAndCancellation(t *testing.T) {
	for _, cancelParent := range []bool{false, true} {
		t.Run(fmt.Sprint(cancelParent), func(t *testing.T) {
			started := make(chan struct{})
			finished := make(chan error, 1)
			transport := newDirectHTTP(nil, func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
				close(started)
				<-ctx.Done()
				finished <- ctx.Err()
				return nil, ctx.Err()
			}, func(context.Context, string, string) (net.Conn, error) {
				return nil, errors.New("unexpected dial")
			})
			defer transport.CloseIdleConnections()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			spec := testDirectSpec()
			spec.Timeouts.DialMS = 50
			want := context.DeadlineExceeded
			if cancelParent {
				spec.Timeouts.DialMS = 3000
				want = context.Canceled
				go func() { <-started; cancel() }()
			}
			if resp, err := (&directTransport{transport: transport}).do(ctx, spec, []byte("{}")); resp != nil || err == nil {
				t.Fatalf("stalled DNS must fail, response=%v err=%v", resp != nil, err)
			}
			select {
			case actual := <-finished:
				if !errors.Is(actual, want) {
					t.Fatalf("resolver cancellation = %v, want %v", actual, want)
				}
			case <-time.After(time.Second):
				t.Fatal("resolver did not stop promptly")
			}
		})
	}
}

func TestDirectCloseInterruptsStalledBody(t *testing.T) {
	d, _ := testDirectServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	resp, err := d.do(ctx, testDirectSpec(), []byte("{}"))
	if err != nil {
		t.Fatal(err)
	}
	readDone := make(chan error, 1)
	go func() {
		var b [1]byte
		_, err := resp.Body.Read(b[:])
		readDone <- err
	}()
	closeDone := make(chan struct{})
	go func() { _ = resp.Body.Close(); close(closeDone) }()
	select {
	case err := <-readDone:
		if err == nil {
			t.Fatal("stalled read succeeded after closing the response")
		}
	case <-time.After(time.Second):
		t.Fatal("closing response did not interrupt read")
	}
	select {
	case <-closeDone:
	case <-time.After(time.Second):
		t.Fatal("closing response blocked")
	}
}

func TestDirectCustomRootsFailClosed(t *testing.T) {
	file := filepath.Join(t.TempDir(), "roots.pem")
	t.Setenv("SSL_CERT_FILE", file)
	for _, makeInvalid := range []bool{false, true} {
		if makeInvalid {
			if err := os.WriteFile(file, []byte("not a certificate"), 0600); err != nil {
				t.Fatal(err)
			}
		}
		d := newDirect()
		if d.transport != nil || !errors.Is(d.initErr, errDirectRoots) {
			t.Fatal("invalid custom CA did not fail closed")
		}
	}
}
