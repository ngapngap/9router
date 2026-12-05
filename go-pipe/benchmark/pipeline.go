// Package pipe is a standalone response-stream replay prototype. It has no
// production routes, upstream dialer, authentication, persistence or credentials.
package pipe

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	RouteAutoClaw    = "autoclaw-direct"
	RouteResponses   = "chat-responses"
	HeadWindow       = 2500 * time.Millisecond
	CompletionWindow = 3 * time.Second
	maxLine          = 2 * 1024 * 1024
	done             = "data: [DONE]\n\n"
)

// Options describes a single synthetic or approved offline SSE replay.
// ToolNames maps upstream aliases back to client names; immutable during Run.
type Options struct {
	Route             string
	Coalesce          time.Duration
	RequestBytes      int
	RequestUTF16Units int
	CustomTools       []string
	ToolNames         map[string]string
	LiftAliases       bool
	Created           time.Time
	// Profile applies the edge contract without changing default replay behavior.
	// For this profile the caller must explicitly opt in to, and run, the queue peek.
	Profile *EdgeProfile
}

// EdgeProfile supplies Node-approved options on the two implemented lanes.
// Wire buffer, done sentinel and abort framing are fixed by those lanes.
type EdgeProfile struct {
	EstimatedInputTokens         int64
	HeadHold, DeferredCompletion time.Duration
	// StallError selects the fixed stall-specific abort message.
	StallError error
}

// Stats separates observed accounting facts from the client-facing terminal.
// Queue refusals are outcomes, not I/O errors, and emit no SSE.
type Stats struct {
	Queue       *QueueRefusal  `json:"queue,omitempty"`
	RawUsage    map[string]any `json:"rawUsage,omitempty"`
	WireUsage   map[string]any `json:"wireUsage,omitempty"`
	UsageSource string         `json:"usageSource"`
	Terminal    string         `json:"terminal"`
	Truncated   bool           `json:"truncated"`

	// Edge-only observations, not serialized into benchmark evidence.
	ReportedUsage    TokenFacts `json:"-"`
	ContentUnits     int        `json:"-"`
	UpstreamTerminal bool       `json:"-"`
	Aborted          bool       `json:"-"`
	WireFailed       bool       `json:"-"`
}

// TokenFacts contains distinct nullable, unbuffered upstream token counts.
// Input uses Chat's cache-inclusive prompt count; cache counts are subsets.
type TokenFacts struct {
	Input, Output, CachedInput, CacheCreation, ReasoningOutput *int64
}

var ErrLineTooLong = errors.New("replay SSE line exceeds 2 MiB")

type clocks struct{ peek, head, completion time.Duration }

var baselineClocks = clocks{PeekWindow, HeadWindow, CompletionWindow}

// Run owns src for the lifetime of the replay, including on failure. src.Close
// must interrupt a pending Read. A blocking destination remains caller-owned and
// must be unblocked by the caller on cancellation (as with the private UDS CLI).
func Run(ctx context.Context, src io.ReadCloser, dst io.Writer, options Options) (Stats, error) {
	return run(ctx, src, dst, options, baselineClocks)
}

type readLine struct {
	bytes []byte
	err   error
}

// The reader owns its mutable bufio reader; only a bounded line is handed off.
// No writes or timer callbacks run on this goroutine.
func readLines(ctx context.Context, r io.Reader) <-chan readLine {
	out := make(chan readLine)
	go func() {
		defer close(out)
		b := bufio.NewReaderSize(r, 32*1024)
		var first = true
		for {
			var line []byte
			var err error
			for {
				var part []byte
				part, err = b.ReadSlice('\n')
				if len(line)+len(part) > maxLine {
					line = nil
					err = ErrLineTooLong
					break
				}
				line = append(line, part...)
				if !errors.Is(err, bufio.ErrBufferFull) {
					break
				}
			}
			if first && len(line) > 0 {
				line = bytes.TrimPrefix(line, []byte("\ufeff"))
				first = false
			}
			select {
			case out <- readLine{line, err}:
			case <-ctx.Done():
				return
			}
			if err != nil {
				return
			}
		}
	}()
	return out
}

func run(ctx context.Context, src io.ReadCloser, dst io.Writer, opts Options, windows clocks) (stats Stats, err error) {
	stats.UsageSource = "none"
	if src == nil || dst == nil {
		return stats, errors.New("replay requires source and destination")
	}
	var once sync.Once
	closeSource := func() { once.Do(func() { _ = src.Close() }) }
	stopClose := context.AfterFunc(ctx, closeSource)
	defer func() { stopClose(); closeSource() }()
	if opts.Route != RouteAutoClaw && opts.Route != RouteResponses {
		return stats, fmt.Errorf("unsupported replay route %q", opts.Route)
	}
	if opts.Coalesce < 0 || opts.Coalesce > MaxCoalesce {
		return stats, fmt.Errorf("coalescing must be between 0 and %s", MaxCoalesce)
	}
	if opts.RequestBytes < 0 || opts.RequestUTF16Units < 0 {
		return stats, errors.New("negative request size")
	}
	if opts.Created.IsZero() {
		opts.Created = time.Now()
	}
	if err = ctx.Err(); err != nil {
		return stats, err
	}
	var upstream io.Reader = src
	if opts.Profile != nil {
		p := opts.Profile
		if p.EstimatedInputTokens < 0 || p.EstimatedInputTokens > maxExactTokenCount || (opts.Route == RouteResponses && (p.HeadHold <= 0 || p.HeadHold > HeadWindow || p.DeferredCompletion <= 0 || p.DeferredCompletion > CompletionWindow)) {
			return stats, errors.New("invalid edge replay profile")
		}
		windows.head, windows.completion = p.HeadHold, p.DeferredCompletion
	} else if opts.Route == RouteAutoClaw {
		var queue *QueueRefusal
		upstream, queue = peek(ctx, src, windows.peek)
		if queue != nil {
			stats.Queue = queue
			stats.Terminal = "queue"
			return stats, nil
		}
	}
	readCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	s := stream{opts: opts, windows: windows, stats: &stats, out: output{ctx: ctx, dst: dst, window: opts.Coalesce}}
	defer s.out.close()
	defer func() { release(s.head) }()
	if opts.Route == RouteAutoClaw {
		s.normalize = newNormalizer(opts, opts.Created)
	} else {
		s.responses = newResponses(opts.Created, opts.CustomTools)
	}
	defer func() {
		if opts.Profile != nil {
			stats.ContentUnits, stats.UpstreamTerminal = s.seenOutput, s.upstreamFinish
			stats.UsageSource = "missing"
			if stats.ReportedUsage.present() {
				stats.RawUsage = stats.ReportedUsage.raw()
				stats.UsageSource = "reported"
			} else if s.seenOutput > 0 {
				stats.RawUsage = s.estimate()
				stats.UsageSource = "estimated"
			}
			if stats.UsageSource != "reported" {
				stats.ReportedUsage = TokenFacts{}
			}
		} else {
			stats.RawUsage = s.raw
			if !validUsage(stats.RawUsage) {
				if s.seenOutput > 0 {
					stats.RawUsage = estimateUsage(s.requestUnits(), s.seenOutput)
					stats.UsageSource = "estimated"
				}
			} else {
				stats.UsageSource = "reported"
			}
		}
		if ctx.Err() != nil && stats.Terminal == "" {
			stats.Terminal = "cancelled"
		}
	}()
	lines := readLines(readCtx, upstream)
	timer := time.NewTimer(time.Hour)
	stopTimer := func() {
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
	}
	stopTimer()
	defer stopTimer()
	var armed time.Time
	for {
		if e := ctx.Err(); e != nil {
			return stats, e
		}
		now := time.Now()
		if !s.out.deadline.IsZero() && !now.Before(s.out.deadline) {
			if e := s.out.flush(); e != nil {
				return stats, e
			}
		}
		if !s.headDeadline.IsZero() && !now.Before(s.headDeadline) {
			if e := s.releaseHead(); e != nil {
				return stats, e
			}
		}
		if !s.completionDeadline.IsZero() && !now.Before(s.completionDeadline) {
			err = s.finish("watchdog")
			return stats, err
		}
		deadline := earliest(s.out.deadline, s.headDeadline, s.completionDeadline)
		if deadline != armed {
			stopTimer()
			if !deadline.IsZero() {
				timer.Reset(time.Until(deadline))
			}
			armed = deadline
		}
		var tick <-chan time.Time
		if !armed.IsZero() {
			tick = timer.C
		}
		select {
		case <-ctx.Done():
			return stats, ctx.Err()
		case <-tick:
			armed = time.Time{}
		case result, ok := <-lines:
			if !ok {
				err = s.finish("eof")
				return stats, err
			}
			// Never commit a residual line on a failing transport read.
			if len(result.bytes) > 0 && (opts.Profile == nil || result.err == nil || errors.Is(result.err, io.EOF)) {
				finished, e := s.line(string(result.bytes), result.err != nil)
				if e != nil || finished {
					return stats, e
				}
			}
			if errors.Is(result.err, io.EOF) {
				err = s.finish("eof")
				return stats, err
			}
			if result.err != nil {
				if ctx.Err() != nil {
					return stats, ctx.Err()
				}
				if e := s.abort(result.err); e != nil {
					return stats, errors.Join(result.err, e)
				}
				return stats, result.err // retain original failure for diagnostics
			}
		}
	}
}

func earliest(ds ...time.Time) time.Time {
	var t time.Time
	for _, d := range ds {
		if !d.IsZero() && (t.IsZero() || d.Before(t)) {
			t = d
		}
	}
	return t
}

type stream struct {
	opts                                                                                          Options
	windows                                                                                       clocks
	stats                                                                                         *Stats
	out                                                                                           output
	normalize                                                                                     *normalizer
	responses                                                                                     *responses
	raw                                                                                           map[string]any
	seenOutput                                                                                    int
	answered, upstreamFinish, firstContent, released, flushSeparator, doneSent, skipDoneSeparator bool
	head                                                                                          []byte
	headDeadline, completionDeadline                                                              time.Time
}

func (s *stream) requestUnits() int {
	if s.opts.RequestUTF16Units > 0 {
		return s.opts.RequestUTF16Units
	}
	return s.opts.RequestBytes
}

func (s *stream) estimate() map[string]any {
	if s.opts.Profile == nil {
		return estimateUsage(s.requestUnits(), s.seenOutput)
	}
	return estimateUsageWithInput(float64(s.opts.Profile.EstimatedInputTokens), s.seenOutput)
}

func (s *stream) line(line string, unterminated bool) (bool, error) {
	// TextDecoder streaming reassembles UTF-8 before processing complete lines.
	line = strings.ToValidUTF8(line, "\ufffd")
	trimmed := strings.TrimSpace(line)
	if s.skipDoneSeparator {
		s.skipDoneSeparator = false
		if trimmed == "" {
			return false, nil
		}
	}
	if !strings.HasPrefix(trimmed, "data:") {
		if s.responses != nil {
			return false, nil
		}
		immediate := trimmed == "" && s.flushSeparator
		s.flushSeparator = false
		return false, s.out.frame([]byte(line), immediate)
	}
	payload := strings.TrimSpace(trimmed[5:])
	if payload == "[DONE]" {
		s.upstreamFinish = true
		if s.responses != nil {
			return true, s.finish("done")
		}
		// Node's same-format lane keeps reading until EOF, including any
		// post-sentinel reported usage. Forward the first sentinel only.
		s.skipDoneSeparator = true
		s.flushSeparator = false
		return false, s.sendDone()
	}
	var chunk map[string]any
	if json.Unmarshal([]byte(payload), &chunk) != nil || chunk == nil {
		return false, nil
	}
	if s.opts.Profile != nil {
		s.stats.ReportedUsage.accumulate(object(chunk["usage"]))
	}
	choice := firstChoice(chunk)
	_, finishType := choice["finish_reason"].(string)
	finish := text(choice["finish_reason"]) != ""
	if s.responses == nil && unterminated {
		if s.opts.Profile != nil {
			s.observe(choice)
			s.upstreamFinish = s.upstreamFinish || finishType
		}
		// The retained passthrough flush relays an unterminated residual without
		// the middle-of-stream transforms. Preserve its JSON but frame it safely.
		return false, s.out.frame([]byte("data: "+payload+"\n\n"), finish)
	}
	if s.responses == nil {
		if finishType {
			s.upstreamFinish = true
		}
		changed, valuable := s.normalize.chunk(chunk)
		if !valuable {
			return false, nil
		}
		choice = firstChoice(chunk)
		s.observe(choice)
		s.raw = accumulateChatUsage(s.raw, chunk)
		if finish {
			raw := s.raw
			if !validUsage(raw) {
				raw = s.estimate()
			}
			s.stats.WireUsage = chatWireUsage(raw)
			chunk["usage"] = s.stats.WireUsage
			changed = true
		}
		if changed {
			b, e := encodeJSON(chunk)
			if e != nil {
				return false, e
			}
			line = "data: " + string(b) + "\n"
		} else if strings.HasPrefix(line, "data:") && !strings.HasPrefix(line, "data: ") {
			line = "data: " + line[5:]
		}
		delta := object(choice["delta"])
		body := len(text(delta["content"])) > 0 || len(items(delta["tool_calls"])) > 0
		immediate := finish || body && !s.firstContent
		s.firstContent = s.firstContent || body
		s.flushSeparator = immediate
		return false, s.out.frame([]byte(line), immediate)
	}
	if normalizeTruthy(chunk["done"]) {
		s.upstreamFinish = true
		return true, s.finish("done")
	}
	s.observe(choice)
	if genuineChatFinish(chunk) {
		s.upstreamFinish = true
	}
	s.raw = accumulateChatUsage(s.raw, chunk)
	if e := s.responses.chunk([]byte(payload), s.emit); e != nil {
		return false, e
	}
	if finish {
		if e := s.releaseHead(); e != nil {
			return false, e
		}
	}
	if s.responses.completed {
		s.completionDeadline = time.Time{}
	} else if s.responses.pending && s.completionDeadline.IsZero() {
		s.completionDeadline = time.Now().Add(s.windows.completion)
	}
	return false, nil
}

// A bare translate-mode finish_reason is not proof that the upstream stream
// closed; the callback uses the genuine upstream terminal, not the synthetic
// completion subsequently sent on the wire.
func genuineChatFinish(chunk map[string]any) bool {
	choices := items(chunk["choices"])
	if len(choices) == 0 {
		return false
	}
	body := false
	for _, v := range choices {
		choice := object(v)
		if !normalizeTruthy(choice["finish_reason"]) {
			return false
		}
		delta := object(choice["delta"])
		body = body || text(delta["content"]) != "" || text(delta["reasoning_content"]) != "" || len(items(delta["tool_calls"])) > 0
	}
	return body
}

func (s *stream) observe(choice map[string]any) {
	delta := object(choice["delta"])
	content := text(delta["content"])
	s.answered = s.answered || content != ""
	s.seenOutput += utf16Length(content) + utf16Length(text(delta["reasoning_content"]))
}

func encodeJSON(v any) ([]byte, error) {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(b.Bytes(), []byte{'\n'}), nil
}

func (s *stream) emit(event string, payload any) error {
	obj := object(payload)
	cleanUsagePayload(obj)
	b, e := encodeJSON(payload)
	if e != nil {
		return e
	}
	frame := []byte("event: " + event + "\ndata: " + string(b) + "\n\n")
	terminal := event == "response.completed" || event == "response.failed"
	if event == "response.completed" {
		s.stats.WireUsage = copyUsage(object(obj["response"])["usage"])
	}
	itemType := text(object(obj["item"])["type"])
	body := event == "response.output_text.delta" || strings.HasPrefix(event, "response.function_call_") || strings.HasPrefix(event, "response.custom_tool_call_") || itemType == "function_call" || itemType == "custom_tool_call"
	immediate := terminal || body && !s.firstContent
	s.firstContent = s.firstContent || body
	if !s.released {
		releaseNow := terminal || body || bytes.Contains(b, []byte(`"content":`)) || bytes.Contains(b, []byte(`"tool_calls":`))
		if !releaseNow && len(s.head)+len(frame) <= headBytes {
			if s.head == nil {
				s.head = reserve(headBytes)
			}
			if s.head != nil {
				s.head = append(s.head, frame...)
				if s.headDeadline.IsZero() {
					s.headDeadline = time.Now().Add(s.windows.head)
				}
				return nil
			}
		}
		if e = s.releaseHead(); e != nil {
			return e
		}
		immediate = true
	}
	return s.out.frame(frame, immediate)
}

func (s *stream) releaseHead() error {
	s.released = true
	s.headDeadline = time.Time{}
	b := s.head
	s.head = nil
	defer release(b)
	return s.out.frame(b, true)
}

func (s *stream) finish(cause string) error {
	if s.responses != nil {
		if e := s.responses.finish(s.emit); e != nil {
			return e
		}
		if !s.responses.completed {
			s.stats.WireFailed = s.opts.Profile != nil
			if e := s.emit("response.failed", map[string]any{"type": "response.failed", "response": map[string]any{"id": "resp_" + strconv.FormatInt(s.opts.Created.UnixMilli(), 10), "status": "failed", "error": map[string]any{"type": "stream_error", "code": "stream_disconnected", "message": "stream closed before response.completed"}}}); e != nil {
				return e
			}
		}
		if e := s.releaseHead(); e != nil {
			return e
		}
		s.stats.Truncated = s.answered && !s.upstreamFinish
	} else if cause == "eof" && s.answered && !s.upstreamFinish {
		s.stats.Truncated = true
		s.stats.WireFailed = s.opts.Profile != nil
		if e := s.wireError("bad_gateway", "upstream stream ended before the response completed"); e != nil {
			return e
		}
		cause = "truncated"
	}
	if e := s.sendDone(); e != nil {
		return e
	}
	s.stats.Terminal = cause
	return nil
}

func (s *stream) sendDone() error {
	if s.doneSent {
		return s.out.flush()
	}
	if e := s.out.frame([]byte(done), true); e != nil {
		return e
	}
	s.doneSent = true
	return nil
}

func (s *stream) wireError(code, message string) error {
	b, e := encodeJSON(map[string]any{"error": map[string]any{"type": "server_error", "code": code, "message": message}})
	if e != nil {
		return e
	}
	return s.out.frame([]byte("data: "+string(b)+"\n\n"), true)
}

func (s *stream) abort(cause error) error {
	if s.opts.Profile != nil {
		s.stats.Aborted = true
		s.stats.Truncated = s.answered && !s.upstreamFinish
		s.stats.Terminal = "upstream_error"
		// Without a write, the edge still owns a normal HTTP error. In particular,
		// don't publish a held Responses head or Chat coalescing buffer.
		if !s.out.written {
			return nil
		}
	}
	s.stats.WireFailed = s.opts.Profile != nil
	// The production handler uses a bare 504-style SSE error for Chat→Responses
	// conversion; response.failed is only its same-format Responses relay abort.
	// Flush only already committed output; do not publish a held pre-commit head.
	message := "upstream connection lost"
	if p := s.opts.Profile; p != nil && p.StallError != nil && errors.Is(cause, p.StallError) {
		message = "stream stall timeout"
	}
	if e := s.wireError("gateway_timeout", message); e != nil {
		return e
	}
	if e := s.sendDone(); e != nil {
		return e
	}
	s.stats.Terminal = "upstream_error"
	return nil
}
