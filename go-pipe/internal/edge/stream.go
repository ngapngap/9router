package edge

import (
	"context"
	"errors"
	"io"
	"sync"
	"time"

	benchmark "nine-router/go-pipe/benchmark"
	"nine-router/go-pipe/internal/ipcv1"
)

var (
	errUnsupportedStreamProfile = errors.New("unsupported stream profile")
	errFirstBodyTimeout         = errors.New("upstream first body chunk timeout")
	errUpstreamStall            = errors.New("upstream stream stalled")
	errStreamBodyLimit          = errors.New("upstream stream exceeded body limit")
)

// Responses retains text/tool fragments for its final output array, and Chat
// retains tool IDs. Bound even a valid but never-ending response.
const maxDirectStreamBytes = 16 * 1024 * 1024

// validateStreamProfile must run before dispatch as well as inside runStream.
// A v1-valid PipeSpec can name profiles the direct canary does not implement.
func validateStreamProfile(spec ipcv1.PipeSpec) error {
	n, p, q, t := spec.Normalization, spec.ResponsePolicy, spec.PeekPolicy, spec.Timeouts
	if spec.UsageMeta.Provider != "autoclaw" || spec.UpstreamFormat != "openai" || spec.EstimatedInputTokens < 0 || spec.EstimatedInputTokens > 1<<53-1 ||
		n.SanitizeClaudeReadArgs || n.StripLegacyProxyPrefix || !n.EmitDoneSentinel || !p.TruncationCheck || !p.BlockNonSseStatus200 ||
		t.FirstBodyChunkMS <= 0 || t.FirstBodyChunkMS > 240_000 || t.StallMS <= 0 || t.StallMS > 600_000 {
		return errUnsupportedStreamProfile
	}
	switch q.Mode {
	case "none":
		if q.MaxBytes != 0 || q.DeadlineMS != 0 {
			return errUnsupportedStreamProfile
		}
	case "autoclaw_queue":
		if q.MaxBytes <= 0 || q.MaxBytes > benchmark.PeekBytes || q.DeadlineMS <= 0 || q.DeadlineMS > int(benchmark.PeekWindow/time.Millisecond) {
			return errUnsupportedStreamProfile
		}
	default:
		return errUnsupportedStreamProfile
	}
	switch spec.StreamMode {
	case "passthrough":
		if spec.ClientFormat != "openai" || n.UsageWireBufferTokens != 2000 || len(n.CustomToolNames) != 0 || p.AbortTerminalFormat != "chat_error" || p.HeadHoldMS != 0 || p.DeferredCompletionMS != 0 {
			return errUnsupportedStreamProfile
		}
	case "translate":
		if spec.ClientFormat != "openai-responses" || n.UsageWireBufferTokens != 0 || n.LiftReasoningAliases || len(n.ToolNameMap) != 0 || p.AbortTerminalFormat != "responses_error" ||
			p.HeadHoldMS <= 0 || p.HeadHoldMS > int(benchmark.HeadWindow/time.Millisecond) ||
			p.DeferredCompletionMS <= 0 || p.DeferredCompletionMS > int(benchmark.CompletionWindow/time.Millisecond) {
			return errUnsupportedStreamProfile
		}
	default:
		return errUnsupportedStreamProfile
	}
	return nil
}

// runStream owns body. It does not write headers; the caller's sink makes the
// commit decision at the first Write. Queue refusals and upstream read errors
// before any write must leave the sink entirely untouched.
func runStream(ctx context.Context, spec ipcv1.PipeSpec, body io.ReadCloser, sink io.Writer) (benchmark.Stats, error) {
	stats := benchmark.Stats{UsageSource: "missing"}
	if body == nil {
		return stats, errors.New("missing upstream stream body")
	}
	timed := &streamReadTimeout{body: body, first: streamMilliseconds(spec.Timeouts.FirstBodyChunkMS), stall: streamMilliseconds(spec.Timeouts.StallMS)}
	defer timed.Close()
	if err := validateStreamProfile(spec); err != nil {
		return stats, err
	}
	if sink == nil {
		return stats, errors.New("missing stream sink")
	}
	stopClose := context.AfterFunc(ctx, func() { _ = timed.Close() })
	defer stopClose()
	var upstream io.ReadCloser = &bodyReadCap{ReadCloser: timed, remaining: maxDirectStreamBytes}
	route := benchmark.RouteAutoClaw
	if spec.StreamMode == "translate" {
		route = benchmark.RouteResponses
	}
	upstream, stats.Queue = peekStream(ctx, spec.PeekPolicy, upstream)
	if err := ctx.Err(); err != nil {
		stats.Queue, stats.Terminal = nil, "cancelled"
		return stats, err
	}
	if stats.Queue != nil {
		stats.Terminal = "queue"
		return stats, nil
	}
	stats, err := benchmark.Run(ctx, upstream, sink, benchmark.Options{
		Route: route, Coalesce: benchmark.MaxCoalesce,
		CustomTools: spec.Normalization.CustomToolNames, ToolNames: spec.Normalization.ToolNameMap,
		LiftAliases: spec.Normalization.LiftReasoningAliases, Created: time.UnixMilli(spec.UsageMeta.StartedAtMS),
		Profile: &benchmark.EdgeProfile{
			EstimatedInputTokens: spec.EstimatedInputTokens,
			HeadHold:             streamMilliseconds(spec.ResponsePolicy.HeadHoldMS),
			DeferredCompletion:   streamMilliseconds(spec.ResponsePolicy.DeferredCompletionMS),
			StallError:           errUpstreamStall,
		},
	})
	if stats.UsageSource == "none" { // cancellation before the replay loop started
		stats.UsageSource = "missing"
	}
	return stats, err
}

func streamMilliseconds(ms int) time.Duration { return time.Duration(ms) * time.Millisecond }

type replayBody struct {
	io.Reader
	io.Closer
}

func peekStream(ctx context.Context, policy ipcv1.PeekPolicy, body io.ReadCloser) (io.ReadCloser, *benchmark.QueueRefusal) {
	if policy.Mode != "autoclaw_queue" {
		return body, nil
	}
	replay, queue := benchmark.PeekAutoClawQueue(ctx, body, streamMilliseconds(policy.DeadlineMS), policy.MaxBytes)
	if queue != nil {
		// The upstream subtitle is untrusted text. Keep the stable classification,
		// never an upstream-controlled message, in the direct attempt result.
		return nil, &benchmark.QueueRefusal{Status: queue.Status, Type: queue.Type, Code: queue.Code, Message: "AutoClaw: upstream queued the request"}
	}
	return replayBody{Reader: replay, Closer: body}, nil
}

// The watchdog runs only while Read is blocked, so a slow client cannot be
// blamed on the upstream. Peek and replay transfer read ownership serially.
// Close must interrupt a pending Read (net/http response bodies do).
type streamReadTimeout struct {
	body         io.ReadCloser
	first, stall time.Duration
	seen         bool // read goroutine only
	deadline     time.Time
	once         sync.Once
	closeErr     error
}

func (b *streamReadTimeout) Read(p []byte) (int, error) {
	window, failure := b.stall, errUpstreamStall
	if !b.seen {
		window, failure = b.first, errFirstBodyTimeout
	}
	if b.deadline.IsZero() {
		b.deadline = time.Now().Add(window)
	}
	fired := make(chan struct{})
	timer := time.AfterFunc(time.Until(b.deadline), func() {
		_ = b.Close()
		close(fired)
	})
	n, err := b.body.Read(p)
	if !timer.Stop() {
		<-fired
		return 0, failure
	}
	if n > 0 {
		b.seen, b.deadline = true, time.Time{}
	}
	return n, err
}

func (b *streamReadTimeout) Close() error {
	b.once.Do(func() { b.closeErr = b.body.Close() })
	return b.closeErr
}

type bodyReadCap struct {
	io.ReadCloser
	remaining int
}

func (b *bodyReadCap) Read(p []byte) (int, error) {
	if b.remaining == 0 {
		var extra [1]byte
		if n, err := b.ReadCloser.Read(extra[:]); n > 0 {
			return 0, errStreamBodyLimit
		} else {
			return 0, err
		}
	}
	if len(p) > b.remaining {
		p = p[:b.remaining]
	}
	n, err := b.ReadCloser.Read(p)
	b.remaining -= n
	return n, err
}
