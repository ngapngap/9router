package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"hash"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"time"

	pipe "nine-router/go-pipe/benchmark"
)

// Read never crosses a fixture segment boundary. Larger fixture segments can
// still require multiple pipeline reads; these are recorded, not concealed.
type segmentReader struct {
	mu                       sync.Mutex
	data                     []byte
	segments                 []int
	offset, index, remaining int
	closed                   bool
}

func (r *segmentReader) Read(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return 0, os.ErrClosed
	}
	if len(p) == 0 {
		return 0, nil
	}
	if r.remaining == 0 {
		if r.index == len(r.segments) {
			return 0, io.EOF
		}
		r.remaining = r.segments[r.index]
		r.index++
	}
	n := copy(p, r.data[r.offset:r.offset+r.remaining])
	r.offset += n
	r.remaining -= n
	return n, nil
}

func (r *segmentReader) Close() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closed = true
	return nil
}

type transfer struct {
	Bytes    int    `json:"bytes"`
	SHA      string `json:"sha256"`
	Sizes    []int  `json:"callSizes"`
	Segments int    `json:"completeSegments"`
	EOF      bool   `json:"eof"`
}

type transferLog struct {
	mu        sync.Mutex
	hash      hash.Hash
	segments  []int
	remaining int
	t         transfer
}

func newTransfer(segments []int) *transferLog {
	return &transferLog{hash: sha256.New(), segments: segments}
}

func (o *transferLog) limit(n int) int {
	if o.t.Segments >= len(o.segments) {
		return n
	}
	if o.remaining == 0 {
		o.remaining = o.segments[o.t.Segments]
	}
	return min(n, o.remaining)
}

func (o *transferLog) record(p []byte, err error) error {
	if len(p) > 0 {
		if len(o.t.Sizes) >= 4*maxSegments || len(p) > maxArtifact-o.t.Bytes {
			return errors.New("read/write evidence limit exceeded")
		}
		if o.t.Segments >= len(o.segments) || len(p) > o.limit(len(p)) {
			return errors.New("transfer crossed declared segmentation")
		}
		o.t.Sizes = append(o.t.Sizes, len(p))
		o.t.Bytes += len(p)
		_, _ = o.hash.Write(p)
		o.remaining -= len(p)
		if o.remaining == 0 {
			o.t.Segments++
		}
	}
	if err == io.EOF {
		o.t.EOF = true
	}
	return err
}

func (o *transferLog) snapshot() transfer {
	o.mu.Lock()
	defer o.mu.Unlock()
	t := o.t
	t.Sizes = append([]int{}, t.Sizes...)
	t.SHA = hex.EncodeToString(o.hash.Sum(nil))
	return t
}

type observedReader struct {
	io.ReadCloser
	log *transferLog
}

func (r observedReader) Read(p []byte) (int, error) {
	// A peek read can still be unwinding when the pipeline returns. Protect
	// observation and do not hold this lock in Close (which interrupts reads).
	r.log.mu.Lock()
	defer r.log.mu.Unlock()
	p = p[:r.log.limit(len(p))]
	n, err := r.ReadCloser.Read(p)
	return n, r.log.record(p[:n], err)
}

type observedWriter struct {
	io.Writer
	log *transferLog
}

func (w observedWriter) Write(p []byte) (int, error) {
	w.log.mu.Lock()
	defer w.log.mu.Unlock()
	if len(p) > w.log.limit(len(p)) {
		return 0, errors.New("writer input crossed segment")
	}
	n, err := w.Writer.Write(p)
	return n, w.log.record(p[:n], err)
}

type semanticFrame struct {
	Event string
	Data  any
}

// Like the existing golden parity harness, compare ordered event and JSON data
// records (not map key order, comments, SSE newline padding, or write count).
func semanticFrames(wire []byte) ([]semanticFrame, error) {
	var frames []semanticFrame
	var event string
	for len(wire) > 0 {
		line, rest, _ := bytes.Cut(wire, []byte{'\n'})
		wire = rest
		line = bytes.TrimSpace(line)
		if v, ok := bytes.CutPrefix(line, []byte("event:")); ok {
			event = string(bytes.TrimSpace(v))
			continue
		}
		v, ok := bytes.CutPrefix(line, []byte("data:"))
		if !ok {
			continue
		}
		v = bytes.TrimSpace(v)
		var data any
		if bytes.Equal(v, []byte("[DONE]")) {
			data = "[DONE]"
		} else if err := decodeBoundedJSON(v, &data); err != nil {
			return nil, err
		}
		frames = append(frames, semanticFrame{event, data})
		event = ""
	}
	return frames, nil
}

func obj(v any) map[string]any { m, _ := v.(map[string]any); return m }
func arr(v any) []any          { a, _ := v.([]any); return a }
func nonempty(v any) bool      { s, _ := v.(string); return s != "" }

func hasToken(route string, token []byte) bool {
	line := bytes.TrimSpace(token)
	v, ok := bytes.CutPrefix(line, []byte("data:"))
	if !ok {
		return false
	}
	var m map[string]any
	if json.Unmarshal(v, &m) != nil {
		return false
	}
	if route == pipe.RouteResponses {
		switch m["type"] {
		case "response.output_text.delta", "response.reasoning_summary_text.delta", "response.function_call_arguments.delta", "response.custom_tool_call_input.delta", "response.refusal.delta":
			return nonempty(m["delta"])
		}
		return false
	}
	for _, choice := range arr(m["choices"]) {
		delta := obj(obj(choice)["delta"])
		if nonempty(delta["content"]) || nonempty(delta["reasoning_content"]) || nonempty(delta["refusal"]) || nonempty(obj(delta["function_call"])["arguments"]) {
			return true
		}
		for _, tc := range arr(delta["tool_calls"]) {
			fn := obj(obj(tc)["function"])
			if nonempty(fn["arguments"]) {
				return true
			}
		}
	}
	return false
}

type replayOutput struct {
	data         []byte
	start        time.Time
	ttft         *int64
	next         int
	pendingToken bool
	route        string
	writes       []int
}

func (o *replayOutput) Write(p []byte) (int, error) {
	if len(p) > maxArtifact-len(o.data) || len(o.writes) >= 4*maxSegments {
		return 0, errors.New("replay output limit exceeded")
	}
	observed := elapsedMicros(o.start)
	o.data = append(o.data, p...)
	o.writes = append(o.writes, len(p))
	for o.ttft == nil {
		i := bytes.IndexByte(o.data[o.next:], '\n')
		if i < 0 {
			break
		}
		line := o.data[o.next : o.next+i]
		o.next += i + 1
		if len(bytes.TrimSpace(line)) == 0 {
			if o.pendingToken {
				o.ttft = &observed
			}
			o.pendingToken = false
		} else if !o.pendingToken {
			o.pendingToken = hasToken(o.route, line)
		}
	}
	return len(p), nil
}

func elapsedMicros(start time.Time) int64 { return max(1, time.Since(start).Microseconds()) }

type replaySample struct {
	ID             string `json:"id,omitempty"`
	Case           string `json:"case"`
	Success        bool   `json:"success"`
	SemanticMatch  bool   `json:"semanticMatch"`
	Status         int    `json:"status"`
	UsageSource    string `json:"usageSource"`
	OutputTokens   *int64 `json:"outputTokens"`
	UpstreamChunks int    `json:"upstreamChunks"`
	E2EUs          int64  `json:"e2eUs"`
	TTFTUs         *int64 `json:"ttftUs"`
}

type replayReport struct {
	JobSHA              string         `json:"jobSha256,omitempty"`
	WorkerSHA           string         `json:"workerExecutableSha256,omitempty"`
	SchemaVersion       int            `json:"schemaVersion"`
	Kind                string         `json:"kind"`
	Case                string         `json:"case"`
	Mode                string         `json:"mode"`
	Transport           string         `json:"transport"`
	ManifestSHA         string         `json:"fixtureManifestSha256"`
	GoldenSHA           string         `json:"goldenReportSha256"`
	RequestSHA          string         `json:"requestSha256"`
	UpstreamSHA         string         `json:"upstreamSha256"`
	ChunksSHA           string         `json:"chunksSha256"`
	GoldenWireSHA       string         `json:"goldenWireSha256"`
	ActualWireSHA       string         `json:"actualSseSha256"`
	ActualWireBytes     int            `json:"actualSseBytes"`
	CoalesceUs          int64          `json:"coalesceUs"`
	PipelineReads       transfer       `json:"pipelineReads"`
	SocketIngressWrites *transfer      `json:"socketIngressWrites,omitempty"`
	SocketClientReads   []int          `json:"socketClientReadSizes,omitempty"`
	Sample              replaySample   `json:"sample"`
	Stats               pipe.Stats     `json:"stats"`
	Split               *splitEvidence `json:"split,omitempty"`
}

func compareReplay(f verifiedFixture, stats pipe.Stats, out *replayOutput) (int, *int64, error) {
	if stats.UsageSource != f.UsageSource {
		return 0, nil, errors.New("observed usage source differs from manifest")
	}
	actualUsage, err := json.Marshal(stats.RawUsage)
	if err != nil {
		return 0, nil, err
	}
	var raw map[string]any
	if err := decodeBoundedJSON(actualUsage, &raw); err != nil || !reflect.DeepEqual(raw, f.golden.RawUsage) {
		return 0, nil, errors.New("unbuffered usage differs from golden")
	}
	var tokens *int64
	if stats.UsageSource == "reported" {
		num, ok := raw["completion_tokens"].(json.Number)
		n, err := num.Int64()
		if !ok || err != nil || f.OutputTokens == nil || n != *f.OutputTokens || out.ttft == nil {
			return 0, nil, errors.New("reported raw completion tokens or TTFT mismatch")
		}
		tokens = &n
	}
	if f.ExpectedStatus == 429 {
		var want struct {
			Error pipe.QueueRefusal `json:"error"`
		}
		if err := decodeBoundedJSON(f.wire, &want); err != nil {
			return 0, nil, err
		}
		want.Error.Status = 429
		if stats.Queue == nil || *stats.Queue != want.Error || stats.Terminal != "queue" || stats.Truncated || len(out.data) != 0 {
			return 0, nil, errors.New("queue refusal differs from golden")
		}
		return 429, nil, nil
	}
	if stats.Queue != nil || (stats.Terminal != "eof" && stats.Terminal != "done" && stats.Terminal != "truncated") || stats.Truncated != *f.golden.Truncations[0] {
		return 0, nil, errors.New("unexpected terminal or truncation")
	}
	got, err := semanticFrames(out.data)
	if err != nil {
		return 0, nil, err
	}
	want, err := semanticFrames(f.wire)
	if err != nil || len(want) == 0 || !reflect.DeepEqual(got, want) {
		return 0, nil, errors.New("ordered SSE semantics differ from golden")
	}
	if f.ID == "autoclaw-duplicate-done-edge" {
		count := 0
		for _, frame := range got {
			if frame.Data == "[DONE]" {
				count++
			}
		}
		if count != 1 || !bytes.HasSuffix(out.data, []byte("data: [DONE]\n\n")) || !bytes.HasSuffix(f.wire, []byte("data: [DONE]\n\n")) {
			return 0, nil, errors.New("duplicate-DONE golden sentinel mismatch")
		}
	}
	return 200, tokens, nil
}

func executeVerified(ctx context.Context, c config, f verifiedFixture) (replayReport, error) {
	var report replayReport
	input := &segmentReader{data: f.upstream, segments: f.segments}
	reads := newTransfer(f.segments)
	out := &replayOutput{route: f.Route, start: time.Now()}
	var stats pipe.Stats
	var err error
	transport := "in-process"
	var socketWrites *transfer
	if c.mode == "uds" {
		transport = "af-unix"
		writes := newTransfer(f.segments)
		stats, err = runUDSObserved(ctx, input, out, f.opts, &udsHooks{
			wrapClientWrites: func(w io.Writer) io.Writer { return observedWriter{w, writes} },
			wrapServerInput:  func(r io.ReadCloser) io.ReadCloser { return observedReader{r, reads} },
		})
		w := writes.snapshot()
		socketWrites = &w
	} else {
		stats, err = pipe.Run(ctx, observedReader{input, reads}, out, f.opts)
	}
	e2e := elapsedMicros(out.start)
	if err != nil {
		return report, err
	}
	r := reads.snapshot()
	if r.Bytes > len(f.upstream) || r.SHA != shaHex(f.upstream[:r.Bytes]) {
		return report, errors.New("actual pipeline input differs from fixture bytes")
	}
	if f.ExpectedStatus == 200 && (r.Segments != len(f.segments) || r.Bytes != len(f.upstream)) {
		return report, errors.New("pipeline did not consume all fixture segments")
	}
	if socketWrites != nil && (socketWrites.Bytes < r.Bytes || socketWrites.Bytes > len(f.upstream) || socketWrites.SHA != shaHex(f.upstream[:socketWrites.Bytes])) {
		return report, errors.New("AF_UNIX ingress writes do not bind pipeline reads")
	}
	status, tokens, err := compareReplay(f, stats, out)
	if err != nil {
		return report, err
	}
	report = replayReport{SchemaVersion: 1, Kind: "verified-local-replay-worker-not-gate-observation", Case: f.ID, Mode: c.mode, Transport: transport,
		ManifestSHA: c.verified.manifestSHA, GoldenSHA: c.verified.goldenSHA, RequestSHA: f.Request.SHA, UpstreamSHA: f.Upstream.SHA, ChunksSHA: f.Chunks.SHA,
		GoldenWireSHA: f.golden.Wire.SHA, ActualWireSHA: shaHex(out.data), ActualWireBytes: len(out.data), CoalesceUs: f.opts.Coalesce.Microseconds(), PipelineReads: r, SocketIngressWrites: socketWrites,
		Sample: replaySample{ID: c.verified.requestID, Case: f.ID, Success: true, SemanticMatch: true, Status: status, UsageSource: stats.UsageSource, OutputTokens: tokens, UpstreamChunks: r.Segments, E2EUs: e2e, TTFTUs: out.ttft}, Stats: stats}
	if socketWrites != nil {
		report.SocketClientReads = out.writes
	}
	return report, nil
}

func ownExecutableSHA() (string, error) {
	path, err := os.Executable()
	if err != nil {
		return "", errors.New("identify local replay executable")
	}
	path, err = resolvedLocal(path, true)
	if err != nil {
		return "", err
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > 64<<20 {
		return "", errors.New("replay executable is missing, nonregular or oversized")
	}
	file, err := os.Open(path)
	if err != nil {
		return "", errors.New("open executable for binding")
	}
	defer file.Close()
	actual, err := file.Stat()
	if err != nil || !os.SameFile(info, actual) {
		return "", errors.New("replay executable identity changed")
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(file, info.Size()+1))
	if err != nil || n != info.Size() {
		return "", errors.New("hash bounded replay executable")
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func runVerified(ctx context.Context, c config) error {
	if err := c.verified.validate(); err != nil {
		return err
	}
	f, err := loadVerified(c)
	if err != nil {
		return err
	}
	path, err := resolvedLocal(c.verified.evidence, false)
	if err != nil {
		return err
	}
	if !localName.MatchString(c.verified.evidence[strings.LastIndexAny(c.verified.evidence, `/\`)+1:]) || !strings.HasSuffix(path, ".json") || strings.EqualFold(filepath.Base(path), "observation.json") {
		return errors.New("replay evidence requires a new, non-observation JSON file")
	}
	report, err := executeVerified(ctx, c, f)
	if err != nil {
		return err
	}
	if c.verified.jobSHA != "" {
		workerSHA, err := ownExecutableSHA()
		if err != nil {
			return err
		}
		report.JobSHA, report.WorkerSHA = c.verified.jobSHA, workerSHA
	}
	// Exclusive create cannot overwrite a prior result or an input aliased via
	// hard link or symlink. No success evidence is published on a write error.
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return errors.New("create new replay evidence")
	}
	if err := errors.Join(json.NewEncoder(file).Encode(report), file.Close()); err != nil {
		_ = os.Remove(path)
		return errors.New("publish replay evidence")
	}
	return nil
}
