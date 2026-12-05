package edge

import (
	"errors"
	"net"
	"net/http"
	"net/netip"
	"strings"
)

func socketIP(address string) (netip.Addr, error) {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return netip.Addr{}, err
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return netip.Addr{}, err
	}
	ip = ip.WithZone("").Unmap()
	if ip.IsUnspecified() || ip.IsMulticast() {
		return netip.Addr{}, errors.New("invalid TCP peer")
	}
	return ip, nil
}

func (s *Server) trusted(ip netip.Addr) bool {
	for _, prefix := range s.cfg.TrustedProxyCIDRs {
		if prefix.Contains(ip) {
			return true
		}
	}
	return false
}

func (s *Server) peer(r *http.Request) (ip netip.Addr, viaProxy bool, proto string, err error) {
	ip, err = socketIP(r.RemoteAddr)
	if err != nil {
		return
	}
	conn := connectionHeaders(r.Header)
	if !s.trusted(ip) {
		// Untrusted forwarding metadata never affects the selected IP or proto;
		// loopback hints may only revoke local privilege, not grant it.
		return ip, ip.IsLoopback() && hasForwardingHeaders(r.Header), "", nil
	}
	viaProxy = true // missing/invalid forwarded data cannot promote a proxy to local.
	if conn["x-forwarded-for"] || conn["x-real-ip"] || conn["forwarded"] {
		return
	}
	xff := r.Header.Values("X-Forwarded-For")
	real := r.Header.Values("X-Real-Ip")
	if len(xff) != 1 {
		return
	} // no unverified replacement chain; preserve TCP peer as fallback.
	parts := strings.Split(xff[0], ",")
	if len(parts) > 16 {
		return
	}
	chain := make([]netip.Addr, len(parts))
	for i, raw := range parts {
		addr, parseErr := forwardedIP(raw)
		if parseErr != nil {
			return
		}
		chain[i] = addr
	}
	client := netip.Addr{}
	// Configured proxies must append the immediate peer to XFF. Walk from the
	// known TCP peer toward the first untrusted hop, never the supplied leftmost.
	for i := len(chain) - 1; i >= 0; i-- {
		if !s.trusted(chain[i]) {
			client = chain[i]
			break
		}
	}
	if !client.IsValid() {
		return
	}
	if len(real) > 0 {
		if len(real) != 1 {
			return
		}
		addr, parseErr := forwardedIP(real[0])
		if parseErr != nil || addr != client {
			return
		}
	}
	ip = client
	if !conn["x-forwarded-proto"] {
		values := r.Header.Values("X-Forwarded-Proto")
		if len(values) == 1 {
			if value := strings.ToLower(strings.TrimSpace(values[0])); value == "http" || value == "https" {
				proto = value
			}
		}
	}
	return
}

func forwardedIP(raw string) (netip.Addr, error) {
	ip, err := netip.ParseAddr(strings.TrimSpace(raw))
	if err != nil {
		return netip.Addr{}, err
	}
	ip = ip.Unmap()
	if ip.Zone() != "" || ip.IsUnspecified() || ip.IsMulticast() {
		return netip.Addr{}, errors.New("invalid forwarded address")
	}
	return ip, nil
}

func isForwarding(key string) bool {
	return key == "forwarded" || key == "x-real-ip" || key == "x-client-ip" || key == "true-client-ip" || key == "cf-connecting-ip" || key == "x-original-forwarded-for" || key == "x-cluster-client-ip" || key == "x-original-url" || key == "x-rewrite-url" || strings.HasPrefix(key, "x-forwarded-")
}
func hasForwardingHeaders(h http.Header) bool {
	for k := range h {
		if isForwarding(strings.ToLower(k)) {
			return true
		}
	}
	return false
}

func connectionHeaders(h http.Header) map[string]bool {
	connection := make(map[string]bool)
	for k, values := range h {
		if !strings.EqualFold(k, "Connection") {
			continue
		}
		for _, value := range values {
			for _, token := range strings.Split(value, ",") {
				connection[strings.ToLower(strings.TrimSpace(token))] = true
			}
		}
	}
	return connection
}

func cleanHeaders(source http.Header) http.Header {
	connection := connectionHeaders(source)
	h := make(http.Header, len(source))
	for raw, values := range source {
		key := strings.ToLower(raw)
		if connection[key] || strings.HasPrefix(key, "x-9r-") || isForwarding(key) || strings.HasPrefix(key, "x-middleware-") {
			continue
		}
		switch key {
		case "connection", "proxy-connection", "proxy-authenticate", "proxy-authorization", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade", "http2-settings", "expect", "host", "content-length", "x-nextjs-data", "x-invoke-path", "x-invoke-query", "x-invoke-status", "x-matched-path", "x-now-route-matches":
			continue
		}
		for _, value := range values {
			h.Add(raw, value)
		}
	}
	return h
}
