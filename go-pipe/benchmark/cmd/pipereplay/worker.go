package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"time"
	"unicode/utf8"

	pipe "nine-router/go-pipe/benchmark"
)

const (
	workerKind      = "persistent-synthetic-replay-not-gate-evidence"
	maxCommandFrame = 1024
	maxReplyFrame   = 8 << 20
	maxPhaseReplays = 8192
	workerTimeout   = 30 * time.Second
)

func (c config) validateWorker() error {
	if c.splitPID && c.mode != "uds" {
		return errors.New("split PID worker requires AF_UNIX")
	}
	if c.mode != "pure" && c.mode != "uds" {
		return errors.New("worker mode must be pure or uds")
	}
	if c.verified.jobSHA != "" || c.verified.requestID != "" || c.verified.evidence != "" {
		return errors.New("worker does not accept job, request-ID, or evidence file flags")
	}
	if c.input != "" || c.output != "" || c.stats != "" || c.request != "" || c.opts.Route != "" {
		return errors.New("worker accepts only pinned manifest inputs")
	}
	if c.opts.Coalesce < 0 || c.opts.Coalesce > pipe.MaxCoalesce || c.opts.Coalesce%time.Microsecond != 0 {
		return errors.New("worker coalescing must be 0–3000 whole microseconds")
	}
	return c.verified.validatePins()
}

type workerCommand struct {
	Seq   uint64 `json:"seq"`
	Op    string `json:"op"`
	Count *int   `json:"count,omitempty"`
}

type workerBinding struct {
	Mode        string          `json:"mode"`
	Transport   string          `json:"transport"`
	Case        string          `json:"case"`
	ManifestSHA string          `json:"fixtureManifestSha256"`
	GoldenSHA   string          `json:"goldenReportSha256"`
	RequestSHA  string          `json:"requestSha256"`
	UpstreamSHA string          `json:"upstreamSha256"`
	ChunksSHA   string          `json:"chunksSha256"`
	WireSHA     string          `json:"goldenWireSha256"`
	CoalesceUs  int64           `json:"coalesceUs"`
	Processes   *splitProcesses `json:"processes,omitempty"`
}

type workerReply struct {
	Version   int            `json:"version"`
	Kind      string         `json:"kind"`
	Seq       uint64         `json:"seq"`
	Op        string         `json:"op"`
	Phase     string         `json:"phase"`
	Completed int            `json:"completed"`
	Expected  int            `json:"expected"`
	Binding   *workerBinding `json:"binding,omitempty"`
	Report    *replayReport  `json:"report,omitempty"`
}

func readWorkerFrame(r io.Reader, max uint32) ([]byte, error) {
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(header[:])
	if n == 0 || n > max {
		return nil, errors.New("worker frame length out of bounds")
	}
	payload := make([]byte, n)
	if _, err := io.ReadFull(r, payload); err != nil {
		return nil, err
	}
	return payload, nil
}

func writeWorkerFrame(w io.Writer, v any, max uint32) error {
	payload, err := json.Marshal(v)
	if err != nil || len(payload) == 0 || uint64(len(payload)) > uint64(max) {
		return errors.New("worker reply exceeds framing bounds")
	}
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], uint32(len(payload)))
	for _, part := range [][]byte{header[:], payload} {
		n, err := w.Write(part)
		if err != nil {
			return err
		}
		if n != len(part) {
			return io.ErrShortWrite
		}
	}
	return nil
}

func readWorkerCommand(r io.Reader, next uint64) (workerCommand, error) {
	var cmd workerCommand
	payload, err := readWorkerFrame(r, maxCommandFrame)
	if err != nil {
		return cmd, fmt.Errorf("read worker command (shutdown required): %w", err)
	}
	if !utf8.Valid(payload) {
		return cmd, errors.New("invalid UTF-8 in worker command")
	}
	var fields map[string]json.RawMessage
	if err := decodeBoundedJSON(payload, &fields); err != nil || len(fields) < 2 || len(fields) > 3 || fields["seq"] == nil || fields["op"] == nil {
		return cmd, errors.New("invalid worker command object")
	}
	if json.Unmarshal(payload, &cmd) != nil || cmd.Seq != next || cmd.Op == "" {
		return cmd, errors.New("invalid worker command sequence or operation")
	}
	switch cmd.Op {
	case "warmup-start", "measure-start":
		if len(fields) != 3 || fields["count"] == nil || cmd.Count == nil || *cmd.Count < 1 || *cmd.Count > maxPhaseReplays {
			return cmd, errors.New("worker phase requires a bounded positive exact count")
		}
	case "replay", "warmup-drain", "measure-drain", "shutdown":
		if len(fields) != 2 {
			return cmd, errors.New("unexpected worker command field")
		}
	default:
		return cmd, errors.New("unknown worker operation")
	}
	return cmd, nil
}

// The caller owns both I/O streams and must close them on cancellation if
// either operation can block. The CLI closes its inherited stdio in main.
func runWorker(ctx context.Context, c config, r io.Reader, w io.Writer) error {
	c.worker = true
	if err := c.validateWorker(); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	fixture, err := loadVerified(c)
	if err != nil {
		return err
	}
	transport := "in-process"
	if c.mode == "uds" {
		transport = "af-unix"
	}
	binding := &workerBinding{
		Mode: c.mode, Transport: transport, Case: fixture.ID, ManifestSHA: c.verified.manifestSHA,
		GoldenSHA: c.verified.goldenSHA, RequestSHA: fixture.Request.SHA, UpstreamSHA: fixture.Upstream.SHA,
		ChunksSHA: fixture.Chunks.SHA, WireSHA: fixture.golden.Wire.SHA, CoalesceUs: fixture.opts.Coalesce.Microseconds(),
	}
	var split *splitSession
	if c.splitPID {
		split, err = startSplit(ctx, fixture)
		if err != nil {
			return err
		}
		defer split.close()
		binding.Processes = &split.pids
	}
	phase := "ready"
	completed, expected := 0, 0
	send := func(seq uint64, op string, b *workerBinding, report *replayReport) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		return writeWorkerFrame(w, workerReply{
			Version: 1, Kind: workerKind, Seq: seq, Op: op, Phase: phase, Expected: expected,
			Completed: completed, Binding: b, Report: report,
		}, maxReplyFrame)
	}
	if err := send(0, "ready", binding, nil); err != nil {
		return err
	}
	for next := uint64(1); ; next++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		cmd, err := readWorkerCommand(r, next)
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		badPhase := func() error { return errors.New("worker command not permitted in current phase or count") }
		var report *replayReport
		switch cmd.Op {
		case "warmup-start":
			if phase != "ready" {
				return badPhase()
			}
			phase, completed, expected = "warmup", 0, *cmd.Count
		case "measure-start":
			if phase != "warmup-drained" {
				return badPhase()
			}
			phase, completed, expected = "measure", 0, *cmd.Count
		case "replay":
			if (phase != "warmup" && phase != "measure") || completed >= expected {
				return badPhase()
			}
			request := c
			request.verified.requestID = "seq-" + strconv.FormatUint(next, 10)
			replayCtx, cancel := context.WithTimeout(ctx, workerTimeout)
			var result replayReport
			if split == nil {
				result, err = executeVerified(replayCtx, request, fixture)
			} else {
				result, err = split.replay(replayCtx, request, fixture)
			}
			err = errors.Join(err, replayCtx.Err())
			cancel()
			if err != nil {
				return fmt.Errorf("persistent worker replay failed: %w", err)
			}
			completed++
			report = &result
		case "warmup-drain", "measure-drain":
			if (cmd.Op == "warmup-drain" && phase != "warmup") || (cmd.Op == "measure-drain" && phase != "measure") || completed != expected {
				return badPhase()
			}
			// Synchronous execution has drained each replay before its reply.
			phase += "-drained"
		case "shutdown":
			if phase != "measure-drained" {
				return badPhase()
			}
			if split != nil {
				if err := split.shutdown(); err != nil {
					return err
				}
			}
			phase = "closed"
		}
		if err := send(next, cmd.Op, nil, report); err != nil {
			return err
		}
		if phase == "closed" {
			return nil
		}
	}
}
