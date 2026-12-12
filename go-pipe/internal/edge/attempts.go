package edge

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"regexp"
	"strings"
	"time"

	benchmark "nine-router/go-pipe/benchmark"
	"nine-router/go-pipe/internal/ipcv1"
)

const (
	maxAttempts      = 3
	precommitTimeout = 6 * time.Minute
	controlTimeout   = 90 * time.Second
	frameType        = "application/octet-stream"
)

var errInvalidPrivateAction = errors.New("invalid private action")

type decision struct {
	spec   ipcv1.PipeSpec
	body   []byte
	inline *http.Response
}

func parseDecision(res *http.Response, retained bool) (decision, error) {
	action := res.Header.Values("X-9R-Action")
	if len(action) == 1 && action[0] == "passthrough" {
		return decision{inline: res}, nil
	}
	defer res.Body.Close()
	if len(action) != 1 || action[0] != "pipe" || res.StatusCode != http.StatusOK || res.Header.Get("Content-Encoding") != "" ||
		len(res.Header.Values("Content-Type")) != 1 || res.Header.Get("Content-Type") != frameType {
		return decision{}, errInvalidPrivateAction
	}
	// The Node side streams the PIPE frame through its HTTP handler, which
	// commits chunked transfer encoding for every streamed chat (no
	// Content-Length). Accept both a bounded explicit length and chunked
	// framing; DecodePipeFrame still bounds meta and body bytes itself.
	if len(res.TransferEncoding) == 0 {
		if res.ContentLength < 4 || res.ContentLength > 4+ipcv1.MaxMetaBytes+ipcv1.MaxFrameBodyBytes {
			return decision{}, errInvalidPrivateAction
		}
	} else if len(res.TransferEncoding) != 1 || res.TransferEncoding[0] != "chunked" {
		return decision{}, errInvalidPrivateAction
	}
	spec, body, err := ipcv1.DecodePipeFrame(res.Body, retained)
	return decision{spec: spec, body: body}, err
}

func (s *Server) resolve(w http.ResponseWriter, r *http.Request, h http.Header, releaseSlot func()) {
	body, tracked := requestBody(r)
	length := r.ContentLength
	retained := tracked == nil && length == 0 && len(r.TransferEncoding) == 0
	var original []byte
	var held int64
	release := func() {
		original = nil
		if held > 0 {
			s.retained.Add(-held)
			held = 0
		}
	}
	defer release()
	if tracked != nil && r.ContentLength >= 0 && len(r.TransferEncoding) == 0 && s.claimRetention(r.ContentLength) {
		held = r.ContentLength
		var err error
		original, err = retainBody(tracked, r.ContentLength)
		_ = tracked.Close()
		if err != nil {
			if tracked.over.Load() {
				publicError(w, http.StatusRequestEntityTooLarge, "request body too large")
			} else if r.Context().Err() == nil {
				publicError(w, http.StatusBadRequest, "invalid request body")
			}
			return
		}
		body = bytesBody(original)
		retained = true
	}
	if err := ipcv1.StampResolveHeaders(h, ipcv1.ResolveTarget{Method: r.Method, Path: r.URL.EscapedPath(), Query: r.URL.RawQuery, BodyRetained: retained}); err != nil {
		publicError(w, http.StatusBadRequest, "invalid request target")
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	precommit := time.AfterFunc(precommitTimeout, cancel)
	defer precommit.Stop()
	res, err := s.call(ctx, http.MethodPost, ipcv1.ResolvePath, r.Host, h, body, length)
	body = nil
	if err != nil {
		requestError(w, r, tracked, "resolve", err)
		return
	}
	if tracked != nil && tracked.over.Load() {
		res.Body.Close()
		publicError(w, http.StatusRequestEntityTooLarge, "request body too large")
		return
	}
	next, err := parseDecision(res, retained)
	if err != nil {
		requestError(w, r, tracked, "resolve_decision", err)
		return
	}
	if next.inline != nil {
		defer next.inline.Body.Close()
		release()
		if releaseSlot != nil {
			releaseSlot()
		}
		if !precommit.Stop() || ctx.Err() != nil {
			uncommittedError(w)
			return
		}
		writeRelay(w, r, next.inline)
		return
	}
	if !retained && tracked != nil && (length < 0 && !tracked.cleanEOF.Load() || length >= 0 && tracked.read.Load() != length) {
		s.notify(next.spec, "terminal")
		if r.Context().Err() == nil {
			publicError(w, http.StatusBadRequest, "request body not fully read")
		}
		return
	}
	s.runAttempts(ctx, w, r, next, precommit, retained, &original, release, releaseSlot)
}

func (s *Server) runAttempts(ctx context.Context, w http.ResponseWriter, r *http.Request, next decision, precommit *time.Timer, retained bool, original *[]byte, release, releaseSlot func()) {
	requestID := next.spec.RequestID
	attempts := make(map[string]bool, maxAttempts)
	for seq := 1; seq <= maxAttempts; seq++ {
		spec := next.spec
		stop := func(outcome string) { s.notify(spec, outcome) }
		if ctx.Err() != nil {
			stop("cancelled")
			uncommittedError(w)
			return
		}
		if spec.RequestID != requestID || attempts[spec.AttemptID] {
			stop("terminal")
			publicError(w, http.StatusBadGateway, "invalid router attempt")
			return
		}
		attempts[spec.AttemptID] = true
		if err := validateStreamProfile(spec); err != nil || spec.UsageMeta.Provider != "autoclaw" || !spec.ResponsePolicy.BlockNonSseStatus200 {
			stop("terminal")
			publicError(w, http.StatusBadGateway, "unsupported router profile")
			return
		}
		body := next.body
		if spec.BodyAction == "keep_client_body" {
			if !retained {
				stop("terminal")
				publicError(w, http.StatusBadGateway, "request body not retained")
				return
			}
			body = *original
		}
		res, err := s.direct.do(ctx, spec, body)
		next.body = nil
		body = nil
		if err != nil {
			if ctx.Err() != nil {
				stop("cancelled")
				uncommittedError(w)
				return
			}
			// Any send without an authenticated explicit HTTP/refusal decision is
			// ambiguous: no new attempt, no refresh and no account penalty.
			stop("terminal")
			publicError(w, http.StatusBadGateway, "upstream unavailable")
			return
		}
		var failure *ipcv1.AttemptError
		finalStatus := http.StatusBadGateway
		if res.StatusCode == http.StatusOK {
			typ, _, err := mime.ParseMediaType(res.Header.Get("Content-Type"))
			if err != nil || typ != "text/event-stream" || len(res.Header.Values("Content-Type")) != 1 || res.Header.Get("Content-Encoding") != "" && !strings.EqualFold(res.Header.Get("Content-Encoding"), "identity") {
				res.Body.Close()
				stop("terminal")
				publicError(w, http.StatusBadGateway, "unexpected upstream response")
				return
			}
			sink := &deadlineSink{w: w, status: http.StatusOK}
			sink.beforeWrite = func() bool {
				if !precommit.Stop() || ctx.Err() != nil || !s.cfg.MarkCommitted(ctx) {
					return false
				}
				release()
				if releaseSlot != nil {
					releaseSlot()
				}
				h := w.Header()
				h.Set("Content-Type", "text/event-stream")
				h.Set("Cache-Control", "no-cache")
				cors(h)
				forwardPipeHeaders(h, res.Header, spec.ResponsePolicy.ForwardHeaders)
				return true
			}
			sink.afterStart = func() { s.notify(spec, "committed") }
			stats, streamErr := runStream(ctx, spec, res.Body, sink)
			if sink.started {
				s.terminalUsage(spec, stats, streamErr, sink.err, r.Context(), ctx)
				if sink.err != nil {
					panic(http.ErrAbortHandler)
				}
				return
			}
			if ctx.Err() != nil || sink.err != nil {
				stop("cancelled")
				uncommittedError(w)
				return
			}
			if stats.Queue != nil {
				status := http.StatusTooManyRequests
				code := int64(810003)
				finalStatus = status
				failure = &ipcv1.AttemptError{Status: &status, ErrorClass: "paywall_queue", Queued: true, UpstreamCode: &code}
			} else {
				stop("terminal")
				publicError(w, http.StatusBadGateway, "upstream stream unavailable")
				return
			}
		} else {
			failure, finalStatus = asAttemptError(res)
		}
		if failure == nil || ctx.Err() != nil {
			outcome := "terminal"
			if ctx.Err() != nil {
				outcome = "cancelled"
			}
			stop(outcome)
			if r.Context().Err() == nil {
				forwardPipeHeaders(w.Header(), res.Header, spec.ResponsePolicy.ForwardHeaders)
				publicError(w, finalStatus, "upstream request failed")
			}
			return
		}
		failure.V, failure.Kind = 1, "attemptError"
		failure.RequestID, failure.AttemptID, failure.ConnectionID = spec.RequestID, spec.AttemptID, spec.UsageMeta.ConnectionID
		failure.Seq = seq
		payload, err := ipcv1.EncodeAttemptError(*failure)
		if err != nil {
			stop("terminal")
			publicError(w, http.StatusBadGateway, "invalid router decision")
			return
		}
		retryCtx, cancel := context.WithCancel(ctx)
		controlTimer := time.AfterFunc(s.decisionTimeout, cancel)
		decisionRes, err := s.control(retryCtx, ipcv1.AttemptErrorPath, payload)
		if err != nil {
			controlTimer.Stop()
			cancel()
			stop("terminal")
			requestError(w, r, nil, "attempt_error", err)
			return
		}
		next, err = parseDecision(decisionRes, retained)
		controlStopped := controlTimer.Stop()
		if err != nil {
			cancel()
			stop("terminal")
			requestError(w, r, nil, "attempt_error_decision", err)
			return
		}
		if !controlStopped || retryCtx.Err() != nil {
			if next.inline != nil {
				next.inline.Body.Close()
			} else {
				s.notify(next.spec, "terminal")
			}
			cancel()
			stop("terminal")
			uncommittedError(w)
			return
		}
		if next.inline != nil {
			release()
			if releaseSlot != nil {
				releaseSlot()
			}
			// Node owns the inline response. Neither precommit timer may
			// cut its stream once the validated transfer starts; client and
			// supervisor cancellation still propagate through retryCtx.
			func() {
				defer cancel()
				defer next.inline.Body.Close()
				if precommit.Stop() && ctx.Err() == nil {
					writeRelay(w, r, next.inline)
				} else {
					uncommittedError(w)
				}
			}()
			return
		}
		cancel()
		if seq == maxAttempts {
			s.notify(next.spec, "terminal")
			publicError(w, http.StatusBadGateway, "upstream attempt limit exhausted")
			return
		}
	}
}

func uncommittedError(w http.ResponseWriter) {
	publicError(w, http.StatusServiceUnavailable, "request ended before upstream committed")
}

func (s *Server) terminalUsage(spec ipcv1.PipeSpec, stats benchmark.Stats, streamErr, writeErr error, client, attempt context.Context) {
	outcome := "completed"
	if writeErr != nil || client.Err() != nil || attempt.Err() != nil {
		outcome = "cancelled"
	} else if streamErr != nil || stats.Aborted || stats.WireFailed || stats.Truncated {
		outcome = "failed"
	}
	source := "missing"
	var tokens ipcv1.UsageTokens
	facts := stats.ReportedUsage
	if facts.Input != nil || facts.Output != nil || facts.CachedInput != nil || facts.CacheCreation != nil || facts.ReasoningOutput != nil {
		source = "reported"
		tokens = ipcv1.UsageTokens{Input: facts.Input, Output: facts.Output, CachedInput: facts.CachedInput, CacheCreation: facts.CacheCreation, ReasoningOutput: facts.ReasoningOutput}
	} else if stats.ContentUnits > 0 {
		// An admission estimate is not evidence of upstream usage on its own.
		input := spec.EstimatedInputTokens
		tokens.Input = &input
		output := int64(stats.ContentUnits / 4)
		if output < 1 {
			output = 1
		}
		tokens.Output = &output
		source = "estimated"
	}
	event := ipcv1.PipeUsage{V: 1, Kind: "pipeUsage", EventID: spec.RequestID + "/" + spec.AttemptID + "/final", RequestID: spec.RequestID, AttemptID: spec.AttemptID, Outcome: outcome, UsageSource: source, Committed: true, Truncated: stats.Truncated, Tokens: tokens, UsageMeta: spec.UsageMeta}
	// Persist synchronously, without waiting for the best-effort commit RPC.
	// Its account-clear side effect is independent of terminal accounting.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := s.cfg.SubmitUsage(ctx, event); err != nil && s.cfg.ReportUsageFailure != nil {
		s.cfg.ReportUsageFailure()
	}
}

const errorBodyCap = 16 << 10

var quotaWords = regexp.MustCompile(`(?i)额度|余额|积分|用完|用尽|quota|insufficient[_ ]?(balance|credit|point|fund)|exhausted`)
var bannedWords = regexp.MustCompile(`(?i)\bbanned\b|封禁|封号|账号异常|账户异常|account (has been |is |was )?(suspended|frozen|disabled|blocked|restricted)`)

type errorPayload struct {
	Code    json.RawMessage `json:"code"`
	Message string          `json:"message"`
	Msg     string          `json:"msg"`
	Action  struct {
		Kind string `json:"kind"`
	} `json:"action"`
	Error *errorPayload `json:"error"`
}

func asAttemptError(res *http.Response) (*ipcv1.AttemptError, int) {
	defer res.Body.Close()
	timer := time.AfterFunc(2*time.Second, func() { res.Body.Close() })
	defer timer.Stop()
	body, err := io.ReadAll(io.LimitReader(res.Body, errorBodyCap+1))
	status := res.StatusCode
	finalStatus := status
	if status < 400 || status > 599 {
		finalStatus = http.StatusBadGateway
	}
	if err != nil || len(body) > errorBodyCap {
		return nil, finalStatus
	}
	var d errorPayload
	_ = json.Unmarshal(body, &d) // status-only fallback for documented opaque errors; see auth check below.
	valid := len(body) == 0 || json.Valid(body)
	if !valid {
		d = errorPayload{}
	}
	code, message, action := d.Code, d.Message, d.Action.Kind
	if message == "" {
		message = d.Msg
	}
	if d.Error != nil {
		if len(code) == 0 {
			code = d.Error.Code
		}
		if message == "" {
			message = d.Error.Message
		}
		if action == "" {
			action = d.Error.Action.Kind
		}
	}
	c := strings.Trim(string(code), `"`)
	e := &ipcv1.AttemptError{Status: &status}
	// Send only known fixed provider codes; error text is never relayed/logged.
	setCode := func(value int64) { e.UpstreamCode = &value }
	payStatus := status == 401 || status == 402 || status == 403
	payAction := action == "pay-view" || action == "pay-cn" || action == "upgrade" || action == "subscribe"
	switch {
	case status == 429 && c == "810003":
		e.ErrorClass, e.Queued = "paywall_queue", true
		setCode(810003)
		finalStatus = 429
	case c == "810000" || quotaWords.MatchString(message):
		if status < 400 || status > 599 {
			return nil, finalStatus
		}
		e.ErrorClass = "quota_exhausted"
		setCode(810000)
		finalStatus = 429
	case payStatus && (c == "810001" || payAction):
		e.ErrorClass = "paywall_queue"
		setCode(810001)
		finalStatus = 429
	case status == 401 || status == 403:
		if !valid {
			return nil, finalStatus
		}
		e.ErrorClass = "auth_401"
		if c == "410004" || bannedWords.MatchString(message) {
			setCode(410004)
		}
	case status == 429:
		e.ErrorClass = "rate_limit"
	case status >= 500 && status <= 599:
		e.ErrorClass = "upstream_5xx"
	default:
		return nil, finalStatus
	}
	return e, finalStatus
}
