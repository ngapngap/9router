// Package ipcv1 implements the authenticated Go/Node IPC wire format.
// Authentication, transport authorization and retry policy are outside this package.
package ipcv1

import (
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	ResolvePath         = "/internal/resolve"
	AttemptErrorPath    = "/internal/attempt-error"
	CommitPath          = "/internal/commit"
	PeekPath            = "/internal/peek" // Reserved; not routed by GĐ2.
	UsagePath           = "/internal/usage"
	MaxMetaBytes        = 64 << 10
	MaxFrameBodyBytes   = 8 << 20
	MaxControlBytes     = 16 << 10
	MaxUsageBatchBytes  = 512 << 10
	MaxUsageBatchEvents = 64
	MaxUsageLineBytes   = 8 << 10
	MaxTargetPathBytes  = 4096
	MaxTargetQueryBytes = 8192
	maxSafeInteger      = 1<<53 - 1
)

var (
	ErrInvalid   = errors.New("invalid_ipc_message")
	ErrOversize  = errors.New("oversize_ipc_message")
	ErrPartial   = errors.New("partial_ipc_message")
	ErrRetention = errors.New("invalid_ipc_body_retention")
	ErrTarget    = errors.New("invalid_ipc_target")
)

type ResolveTarget struct {
	Method, Path, Query string
	BodyRetained        bool
}

type PipeSpec struct {
	V                    int            `json:"v"`
	Kind                 string         `json:"kind"`
	RequestID            string         `json:"requestId"`
	AttemptID            string         `json:"attemptId"`
	Upstream             Upstream       `json:"upstream"`
	BodyAction           string         `json:"bodyAction"`
	EstimatedInputTokens int64          `json:"estimatedInputTokens"`
	UpstreamFormat       string         `json:"upstreamFormat"`
	ClientFormat         string         `json:"clientFormat"`
	StreamMode           string         `json:"streamMode"`
	Timeouts             Timeouts       `json:"timeouts"`
	Normalization        Normalization  `json:"normalization"`
	ResponsePolicy       ResponsePolicy `json:"responsePolicy"`
	PeekPolicy           PeekPolicy     `json:"peekPolicy"`
	UsageMeta            UsageMeta      `json:"usageMeta"`
}

type Upstream struct {
	URL     string            `json:"url"`
	Method  string            `json:"method"`
	Headers map[string]string `json:"headers"`
}

type Timeouts struct {
	DialMS           int `json:"dialMs"`
	ResponseHeaderMS int `json:"responseHeaderMs"`
	FirstBodyChunkMS int `json:"firstBodyChunkMs"`
	StallMS          int `json:"stallMs"`
}

type Normalization struct {
	ToolNameMap            map[string]string `json:"toolNameMap"`
	CustomToolNames        []string          `json:"customToolNames"`
	LiftReasoningAliases   bool              `json:"liftReasoningAliases"`
	SanitizeClaudeReadArgs bool              `json:"sanitizeClaudeReadArgs"`
	StripLegacyProxyPrefix bool              `json:"stripLegacyProxyPrefix"`
	UsageWireBufferTokens  int64             `json:"usageWireBufferTokens"`
	EmitDoneSentinel       bool              `json:"emitDoneSentinel"`
}

type ResponsePolicy struct {
	BlockNonSseStatus200 bool     `json:"blockNonSseStatus200"`
	ForwardHeaders       []string `json:"forwardHeaders"`
	AbortTerminalFormat  string   `json:"abortTerminalFormat"`
	TruncationCheck      bool     `json:"truncationCheck"`
	DeferredCompletionMS int      `json:"deferredCompletionMs"`
	HeadHoldMS           int      `json:"headHoldMs"`
}

type PeekPolicy struct {
	Mode       string `json:"mode"`
	MaxBytes   int    `json:"maxBytes"`
	DeadlineMS int    `json:"deadlineMs"`
}

type UsageMeta struct {
	Provider     string  `json:"provider"`
	Model        string  `json:"model"`
	ConnectionID string  `json:"connectionId"`
	APIKeyID     *string `json:"apiKeyId"`
	Endpoint     string  `json:"endpoint"`
	StartedAtMS  int64   `json:"startedAtMs"`
}

type AttemptError struct {
	V              int     `json:"v"`
	Kind           string  `json:"kind"`
	RequestID      string  `json:"requestId"`
	AttemptID      string  `json:"attemptId"`
	ConnectionID   string  `json:"connectionId"`
	Seq            int     `json:"seq"`
	Status         *int    `json:"status"`
	ErrorClass     string  `json:"errorClass"`
	Queued         bool    `json:"queued"`
	UpstreamCode   *int64  `json:"upstreamCode,omitempty"`
	MessageSnippet *string `json:"messageSnippet,omitempty"`
}

type Commit struct {
	V            int    `json:"v"`
	Kind         string `json:"kind"`
	RequestID    string `json:"requestId"`
	AttemptID    string `json:"attemptId"`
	ConnectionID string `json:"connectionId"`
	Outcome      string `json:"outcome"`
}

type UsageTokens struct {
	Input           *int64 `json:"input"`
	Output          *int64 `json:"output"`
	CachedInput     *int64 `json:"cachedInput"`
	CacheCreation   *int64 `json:"cacheCreation"`
	ReasoningOutput *int64 `json:"reasoningOutput"`
}

type PipeUsage struct {
	V           int         `json:"v"`
	Kind        string      `json:"kind"`
	EventID     string      `json:"eventId"`
	RequestID   string      `json:"requestId"`
	AttemptID   string      `json:"attemptId"`
	Outcome     string      `json:"outcome"`
	UsageSource string      `json:"usageSource"`
	Committed   bool        `json:"committed"`
	Truncated   bool        `json:"truncated"`
	Tokens      UsageTokens `json:"tokens"`
	UsageMeta   UsageMeta   `json:"usageMeta"`
}

type UsageEvent = PipeUsage

type UsageAck struct {
	V       int    `json:"v"`
	Kind    string `json:"kind"`
	EventID string `json:"eventId"`
}

var (
	idPattern         = regexp.MustCompile(`^[A-Za-z0-9._:/-]+$`)
	headerNamePattern = regexp.MustCompile("^[!#$%&'*+.^_`|~0-9a-z-]+$")
	absoluteHTTPS     = regexp.MustCompile(`^https://([A-Za-z0-9.-]+)(:([0-9]{1,5}))?([/?][^#\\\s]*)?$`)
)

func text(s string, max int) bool {
	if len(s) == 0 || len(s) > max || !utf8.ValidString(s) {
		return false
	}
	for _, b := range []byte(s) {
		if b < 0x20 || b == 0x7f {
			return false
		}
	}
	return true
}
func id(s string, max int) bool { return text(s, max) && idPattern.MatchString(s) }
func member(v string, allowed ...string) bool {
	for _, candidate := range allowed {
		if v == candidate {
			return true
		}
	}
	return false
}
func between(n, min, max int) bool { return n >= min && n <= max }
func nonnegative(n int64) bool     { return n >= 0 && n <= maxSafeInteger }
func format(v string) bool {
	return member(v, "openai", "openai-responses", "openai-response", "claude", "gemini", "gemini-cli", "vertex", "codex", "antigravity", "kiro", "cursor", "ollama", "commandcode")
}
func stringList(list []string, max int, valid func(string) bool) bool {
	if list == nil || len(list) > max {
		return false
	}
	seen := make(map[string]struct{}, len(list))
	for _, item := range list {
		if _, exists := seen[item]; exists || !valid(item) {
			return false
		}
		seen[item] = struct{}{}
	}
	return true
}

func hexValue(b byte) int {
	switch {
	case b >= '0' && b <= '9':
		return int(b - '0')
	case b >= 'A' && b <= 'F':
		return int(b-'A') + 10
	case b >= 'a' && b <= 'f':
		return int(b-'a') + 10
	default:
		return -1
	}
}

func originPart(s string, isPath bool, max int) bool {
	if len(s) > max || isPath && (!strings.HasPrefix(s, "/") || strings.HasPrefix(s, "//")) {
		return false
	}
	for i := 0; i < len(s); i++ {
		b := s[i]
		switch {
		case b == '%':
			if i+2 >= len(s) {
				return false
			}
			a, c := hexValue(s[i+1]), hexValue(s[i+2])
			if a < 0 || c < 0 {
				return false
			}
			decoded := a<<4 | c
			if isPath && (decoded < 0x20 || decoded == 0x7f || decoded == '/' || decoded == '\\') {
				return false
			}
			i += 2
		case b >= '0' && b <= '9', b >= 'A' && b <= 'Z', b >= 'a' && b <= 'z', strings.ContainsRune("._~!$&'()*+,;=:@/-", rune(b)), !isPath && b == '?':
		default:
			return false
		}
	}
	if isPath {
		for _, segment := range strings.Split(s, "/") {
			dots := strings.ReplaceAll(strings.ToLower(segment), "%2e", ".")
			if dots == "." || dots == ".." {
				return false
			}
		}
	}
	return true
}

func ValidateResolveTarget(target ResolveTarget) error {
	if target.Method != "POST" || !originPart(target.Path, true, MaxTargetPathBytes) || !originPart(target.Query, false, MaxTargetQueryBytes) {
		return ErrTarget
	}
	return nil
}

func StampResolveHeaders(headers http.Header, target ResolveTarget) error {
	if headers == nil {
		return ErrTarget
	}
	if err := ValidateResolveTarget(target); err != nil {
		return err
	}
	for name := range headers {
		switch strings.ToLower(name) {
		case "x-9r-orig-method", "x-9r-orig-path", "x-9r-orig-query", "x-9r-body-retained":
			delete(headers, name)
		}
	}
	headers.Set("X-9R-Orig-Method", target.Method)
	headers.Set("X-9R-Orig-Path", target.Path)
	headers.Set("X-9R-Orig-Query", target.Query)
	if target.BodyRetained {
		headers.Set("X-9R-Body-Retained", "1")
	} else {
		headers.Set("X-9R-Body-Retained", "0")
	}
	return nil
}

func ParseResolveHeaders(headers http.Header) (ResolveTarget, error) {
	var result ResolveTarget
	values := map[string]*string{"x-9r-orig-method": &result.Method, "x-9r-orig-path": &result.Path, "x-9r-orig-query": &result.Query}
	var retained string
	values["x-9r-body-retained"] = &retained
	seen := make(map[string]bool, 4)
	for name, items := range headers {
		key := strings.ToLower(name)
		if dest, exists := values[key]; exists {
			if seen[key] || len(items) != 1 {
				return ResolveTarget{}, ErrTarget
			}
			seen[key] = true
			*dest = items[0]
		}
	}
	if len(seen) != len(values) || !member(retained, "0", "1") || ValidateResolveTarget(result) != nil {
		return ResolveTarget{}, ErrTarget
	}
	result.BodyRetained = retained == "1"
	return result, nil
}

func upstreamHeader(name, value string) bool {
	if len(name) > 64 || !headerNamePattern.MatchString(name) || strings.HasPrefix(name, "x-9r-") || strings.HasPrefix(name, "x-forwarded-") || member(name, "connection", "proxy-connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "http2-settings", "host", "content-length", "forwarded", "x-real-ip") || len(value) > 8192 {
		return false
	}
	for _, b := range []byte(value) {
		if b < 0x20 || b > 0x7e {
			return false
		}
	}
	return true
}

func upstreamURL(s string) bool {
	if !text(s, 4096) {
		return false
	}
	m := absoluteHTTPS.FindStringSubmatch(s)
	if m == nil || strings.Trim(m[1], ".-") == "" {
		return false
	}
	if m[3] != "" {
		port, err := strconv.Atoi(m[3])
		if err != nil || port > 65535 {
			return false
		}
	}
	if m[4] == "" {
		return true
	}
	target := strings.SplitN(m[4], "?", 2)
	return (target[0] == "" || originPart(target[0], true, 4096)) && (len(target) == 1 || originPart(target[1], false, 4096))
}

func validUsageMeta(v UsageMeta) bool {
	return id(v.Provider, 64) && text(v.Model, 256) && id(v.ConnectionID, 128) && (v.APIKeyID == nil || id(*v.APIKeyID, 128)) && originPart(v.Endpoint, true, MaxTargetPathBytes) && v.StartedAtMS >= 1 && v.StartedAtMS <= maxSafeInteger
}

func ValidatePipeSpec(v PipeSpec) error {
	t, n, r, p := v.Timeouts, v.Normalization, v.ResponsePolicy, v.PeekPolicy
	if v.V != 1 || v.Kind != "pipeSpec" || !id(v.RequestID, 128) || !id(v.AttemptID, 128) || !upstreamURL(v.Upstream.URL) || v.Upstream.Method != "POST" || v.Upstream.Headers == nil || len(v.Upstream.Headers) > 48 || !member(v.BodyAction, "replace", "keep_client_body") || !nonnegative(v.EstimatedInputTokens) || !format(v.UpstreamFormat) || !format(v.ClientFormat) || !member(v.StreamMode, "translate", "passthrough", "responses_relay") || !validUsageMeta(v.UsageMeta) {
		return ErrInvalid
	}
	for k, val := range v.Upstream.Headers {
		if !upstreamHeader(k, val) {
			return ErrInvalid
		}
	}
	if !between(t.DialMS, 1, 30000) || !between(t.ResponseHeaderMS, 1, 120000) || !between(t.FirstBodyChunkMS, 1, 240000) || !between(t.StallMS, 1, 600000) || n.ToolNameMap == nil || len(n.ToolNameMap) > 256 || !stringList(n.CustomToolNames, 256, func(s string) bool { return text(s, 128) }) || n.UsageWireBufferTokens < 0 || n.UsageWireBufferTokens > 2000 {
		return ErrInvalid
	}
	for k, val := range n.ToolNameMap {
		if !text(k, 128) || !text(val, 128) || member(k, "__proto__", "prototype", "constructor") {
			return ErrInvalid
		}
	}
	if !stringList(r.ForwardHeaders, 3, func(s string) bool { return member(s, "retry-after", "x-should-retry", "anthropic-ratelimit-*") }) || !member(r.AbortTerminalFormat, "none", "chat_error", "responses_error", "responses_failed") || !between(r.DeferredCompletionMS, 0, 3000) || !between(r.HeadHoldMS, 0, 2500) {
		return ErrInvalid
	}
	if !(p.Mode == "none" && p.MaxBytes == 0 && p.DeadlineMS == 0 || p.Mode == "autoclaw_queue" && between(p.MaxBytes, 1, 16384) && between(p.DeadlineMS, 1, 10000)) {
		return ErrInvalid
	}
	return nil
}

func ValidateAttemptError(v AttemptError) error {
	if v.V != 1 || v.Kind != "attemptError" || !id(v.RequestID, 128) || !id(v.AttemptID, 128) || !id(v.ConnectionID, 128) || !between(v.Seq, 1, 65535) || v.Status != nil && !between(*v.Status, 100, 599) || !member(v.ErrorClass, "auth_401", "paywall_queue", "quota_exhausted", "rate_limit", "upstream_5xx", "network") || (v.Status == nil) != (v.ErrorClass == "network") || v.Queued && v.ErrorClass != "paywall_queue" || v.UpstreamCode != nil && !nonnegative(*v.UpstreamCode) || v.MessageSnippet != nil && !text(*v.MessageSnippet, 256) {
		return ErrInvalid
	}
	return nil
}

func ValidateCommit(v Commit) error {
	if v.V != 1 || v.Kind != "commit" || !id(v.RequestID, 128) || !id(v.AttemptID, 128) || !id(v.ConnectionID, 128) || !member(v.Outcome, "committed", "cancelled", "terminal") {
		return ErrInvalid
	}
	return nil
}

func ValidateUsage(v PipeUsage) error {
	if v.V != 1 || v.Kind != "pipeUsage" || !id(v.EventID, 384) || !id(v.RequestID, 128) || !id(v.AttemptID, 128) || !member(v.Outcome, "completed", "failed", "cancelled") || !member(v.UsageSource, "reported", "estimated", "missing") || !v.Committed || !validUsageMeta(v.UsageMeta) {
		return ErrInvalid
	}
	t := v.Tokens
	missing := true
	for _, x := range []*int64{t.Input, t.Output, t.CachedInput, t.CacheCreation, t.ReasoningOutput} {
		if x != nil {
			if !nonnegative(*x) {
				return ErrInvalid
			}
			missing = false
		}
	}
	if missing != (v.UsageSource == "missing") {
		return ErrInvalid
	}
	return nil
}

func ValidateUsageAck(v UsageAck) error {
	if v.V != 1 || v.Kind != "usageAck" || !id(v.EventID, 384) {
		return ErrInvalid
	}
	return nil
}

func marshalValidated[T any](v T, validate func(T) error, limit int) ([]byte, error) {
	if err := validate(v); err != nil {
		return nil, err
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil, ErrInvalid
	}
	if len(b) > limit {
		return nil, ErrOversize
	}
	return b, nil
}
