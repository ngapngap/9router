package main

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	pipe "nine-router/go-pipe/benchmark"
)

const (
	splitChildArg = "--internal-synthetic-af-unix-child"
	splitPrefix   = "pps-"
	splitSock     = "s"
	splitWait     = 5 * time.Second
	splitReplay   = byte(1)
	splitStop     = byte(2)
	splitSSE      = byte(3)
	splitResult   = byte(4)
	splitClosed   = byte(5)
	splitMaxSSE   = 32 << 10
)

type splitProcesses struct {
	ClientPID  int `json:"clientPid"`
	ServingPID int `json:"servingPid"`
}

type splitEvidence struct {
	Processes splitProcesses `json:"processes"`
	Sequence  int            `json:"sequence"`
	SSEWrites splitOutput    `json:"servingSseWrites"`
}

type splitOutput struct {
	Bytes int    `json:"bytes"`
	SHA   string `json:"sha256"`
	Sizes []int  `json:"callSizes"`
}

type splitBoot struct {
	Socket   string       `json:"socket"`
	Client   int          `json:"clientPid"`
	Serving  int          `json:"servingPid"`
	Secret   []byte       `json:"secret"`
	Opts     pipe.Options `json:"options"`
	Segments []int        `json:"segments"`
	Upstream string       `json:"upstreamSha256"`
}

type splitTerminal struct {
	PID      int         `json:"pid"`
	Sequence int         `json:"sequence"`
	Reads    transfer    `json:"pipelineReads"`
	Writes   splitOutput `json:"sseWrites"`
	Stats    pipe.Stats  `json:"stats"`
}

type splitSession struct {
	conn *net.UnixConn
	cmd  *exec.Cmd
	dir  string
	pids splitProcesses
	seq  int
	stop func() bool
}

// Each side challenges the other with a fresh nonce and domain-separates its
// proof. The random key is only in the dedicated inherited bootstrap pipe,
// never in argv/env or on the socket. Authentication is not OS isolation.
func splitMAC(secret []byte, role string, nonce ...[]byte) []byte {
	mac := hmac.New(sha256.New, secret)
	_, _ = io.WriteString(mac, "pipereplay/split/v1/"+role)
	for _, n := range nonce {
		_, _ = mac.Write(n)
	}
	return mac.Sum(nil)
}

func splitWrite(w io.Writer, p []byte) error {
	n, err := w.Write(p)
	if err == nil && n != len(p) {
		return io.ErrShortWrite
	}
	return err
}

func splitAuth(conn *net.UnixConn, secret []byte, parent bool) error {
	if err := conn.SetDeadline(time.Now().Add(splitWait)); err != nil {
		return err
	}
	var a, b, proof [sha256.Size]byte
	check := func(v []byte) error {
		if _, err := io.ReadFull(conn, proof[:]); err != nil || !hmac.Equal(proof[:], v) {
			return errors.New("split socket peer authentication failed")
		}
		return nil
	}
	if parent {
		if _, err := rand.Read(a[:]); err != nil {
			return err
		}
		if err := splitWrite(conn, a[:]); err != nil {
			return err
		}
		if _, err := io.ReadFull(conn, b[:]); err != nil {
			return err
		}
		if err := check(splitMAC(secret, "serving", a[:], b[:])); err != nil {
			return err
		}
		if err := splitWrite(conn, splitMAC(secret, "client", a[:], b[:])); err != nil {
			return err
		}
	} else {
		if _, err := rand.Read(b[:]); err != nil {
			return err
		}
		if _, err := io.ReadFull(conn, a[:]); err != nil {
			return err
		}
		if err := splitWrite(conn, b[:]); err != nil {
			return err
		}
		if err := splitWrite(conn, splitMAC(secret, "serving", a[:], b[:])); err != nil {
			return err
		}
		if err := check(splitMAC(secret, "client", a[:], b[:])); err != nil {
			return err
		}
	}
	// A final acknowledgment prevents the client entering ready before the
	// serving side has verified the client's proof.
	if parent {
		if err := check(splitMAC(secret, "ready", a[:], b[:])); err != nil {
			return err
		}
	} else if err := splitWrite(conn, splitMAC(secret, "ready", a[:], b[:])); err != nil {
		return err
	}
	return conn.SetDeadline(time.Time{})
}

func startSplit(ctx context.Context, f verifiedFixture) (_ *splitSession, err error) {
	if f.Origin != "synthetic" || f.ExpectedStatus != 200 {
		return nil, errors.New("split replay requires a synthetic replay fixture")
	}
	executable, err := os.Executable()
	if err != nil {
		return nil, err
	}
	// No caller-controlled executable, arguments, shell, or inherited env.
	if !filepath.IsAbs(executable) {
		return nil, errors.New("absolute fixed-self executable required")
	}
	temp, err := filepath.EvalSymlinks(os.TempDir())
	if err != nil || !filepath.IsAbs(temp) || strings.HasPrefix(strings.ReplaceAll(temp, `\`, "/"), "//") {
		return nil, errors.New("split replay requires a local absolute temporary root")
	}
	dir, err := os.MkdirTemp(temp, splitPrefix)
	if err != nil {
		return nil, err
	}
	s := &splitSession{dir: dir, pids: splitProcesses{ClientPID: os.Getpid()}}
	defer func() {
		if err != nil {
			s.close()
		}
	}()
	addr := &net.UnixAddr{Name: filepath.Join(dir, splitSock), Net: "unix"}
	listen, err := net.ListenUnix("unix", addr)
	if err != nil {
		return nil, fmt.Errorf("start split AF_UNIX listener (check temporary path length): %w", err)
	}
	defer listen.Close()
	cancelListen := context.AfterFunc(ctx, func() { _ = listen.Close() })
	defer cancelListen()
	if err := listen.SetDeadline(time.Now().Add(splitWait)); err != nil {
		return nil, err
	}
	secret := make([]byte, sha256.Size)
	if _, err := rand.Read(secret); err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, executable, splitChildArg)
	cmd.Env = []string{}
	cmd.WaitDelay = splitWait
	var childDiagnostics limitedChildDiagnostics
	cmd.Stderr = &childDiagnostics
	defer func() {
		if err != nil {
			s.close()
			if childDiagnostics.n > 0 {
				err = fmt.Errorf("%w; serving child: %s", err, strings.TrimSpace(string(childDiagnostics.data[:childDiagnostics.n])))
			}
		}
	}()
	bootstrap, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	defer bootstrap.Close()
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	s.cmd, s.pids.ServingPID = cmd, cmd.Process.Pid
	boot := splitBoot{Socket: addr.Name, Client: s.pids.ClientPID, Serving: s.pids.ServingPID, Secret: secret, Opts: f.opts, Segments: f.segments, Upstream: f.Upstream.SHA}
	// A child stuck before reading bootstrap cannot hold the parent forever.
	killTimer := time.AfterFunc(splitWait, func() { _ = cmd.Process.Kill() })
	defer killTimer.Stop()
	if err := errors.Join(writeWorkerFrame(bootstrap, boot, maxMetadata), bootstrap.Close()); err != nil {
		return nil, fmt.Errorf("write split bootstrap: %w", err)
	}
	conn, err := listen.AcceptUnix()
	if err != nil {
		return nil, fmt.Errorf("accept split serving child: %w", err)
	}
	s.conn = conn
	s.stop = context.AfterFunc(ctx, func() { _ = conn.Close() })
	_ = listen.Close() // One peer; unlink listener before sending authentication.
	if err := splitAuth(conn, secret, true); err != nil {
		return nil, fmt.Errorf("authenticate split serving child: %w", err)
	}
	return s, nil
}

// Capture only a bounded diagnostic from the fixed child. It is read after
// Wait has joined os/exec's stderr copier, never concurrently with Write.
type limitedChildDiagnostics struct {
	data [1024]byte
	n    int
}

func (d *limitedChildDiagnostics) Write(p []byte) (int, error) {
	d.n += copy(d.data[d.n:], p)
	return len(p), nil
}

func (s *splitSession) close() {
	if s.stop != nil {
		s.stop()
	}
	if s.conn != nil {
		_ = s.conn.Close()
	}
	if s.cmd != nil {
		_ = s.cmd.Process.Kill()
		_ = s.cmd.Wait()
		s.cmd = nil
	}
	_ = os.RemoveAll(s.dir)
}

func (s *splitSession) shutdown() error {
	if err := s.conn.SetDeadline(time.Now().Add(splitWait)); err != nil {
		return err
	}
	if err := splitWrite(s.conn, []byte{splitStop}); err != nil {
		return err
	}
	var ack [1]byte
	if _, err := io.ReadFull(s.conn, ack[:]); err != nil || ack[0] != splitClosed {
		return errors.New("split serving process did not acknowledge shutdown")
	}
	// The authenticated acknowledgment already identifies the protocol end.
	// Windows AF_UNIX can leave the peer read blocked after process exit; do
	// not require socket EOF in addition to the independently reaped child.
	cmd := s.cmd
	kill := time.AfterFunc(splitWait, func() { _ = cmd.Process.Kill() })
	defer kill.Stop()
	err := cmd.Wait()
	s.cmd = nil
	return err
}

func (s *splitSession) replay(ctx context.Context, c config, f verifiedFixture) (replayReport, error) {
	var result replayReport
	if err := ctx.Err(); err != nil {
		return result, err
	}
	deadline, ok := ctx.Deadline()
	if !ok {
		deadline = time.Now().Add(workerTimeout)
	}
	if err := s.conn.SetDeadline(deadline); err != nil {
		return result, err
	}
	stop := context.AfterFunc(ctx, func() { _ = s.conn.Close() })
	defer stop()
	out := &replayOutput{route: f.Route, start: time.Now()}
	if err := splitWrite(s.conn, []byte{splitReplay}); err != nil {
		return result, err
	}
	written := newTransfer(f.segments)
	input := &segmentReader{data: f.upstream, segments: f.segments}
	defer input.Close()
	writeDone := make(chan error, 1)
	go func() {
		_, err := io.Copy(observedWriter{s.conn, written}, input)
		writeDone <- err
	}()
	terminal, ioErr := readSplitOutput(s.conn, out)
	if ioErr != nil {
		_ = s.conn.Close()
	}
	if err := errors.Join(ioErr, <-writeDone, ctx.Err()); err != nil {
		return result, err
	}
	s.seq++
	e2e := elapsedMicros(out.start)
	if terminal.PID != s.pids.ServingPID || terminal.Sequence != s.seq {
		return result, errors.New("split serving PID or replay sequence differs")
	}
	writes := written.snapshot()
	if err := validateSplitIngress(f, terminal.Reads, writes); err != nil {
		return result, err
	}
	sha := shaHex(out.data)
	if terminal.Writes.Bytes != len(out.data) || terminal.Writes.SHA != sha || !boundedCallSizes(terminal.Writes.Sizes, len(out.data), splitMaxSSE) {
		return result, errors.New("split serving writes do not bind observed client SSE")
	}
	status, tokens, err := compareReplay(f, terminal.Stats, out)
	if err != nil {
		return result, err
	}
	return replayReport{SchemaVersion: 1, Kind: "split-synthetic-replay-not-gate-observation", Case: f.ID, Mode: c.mode, Transport: "af-unix",
		ManifestSHA: c.verified.manifestSHA, GoldenSHA: c.verified.goldenSHA, RequestSHA: f.Request.SHA, UpstreamSHA: f.Upstream.SHA, ChunksSHA: f.Chunks.SHA,
		GoldenWireSHA: f.golden.Wire.SHA, ActualWireSHA: sha, ActualWireBytes: len(out.data), CoalesceUs: f.opts.Coalesce.Microseconds(), PipelineReads: terminal.Reads,
		SocketIngressWrites: &writes, SocketClientReads: out.writes, Stats: terminal.Stats,
		Sample: replaySample{ID: c.verified.requestID, Case: f.ID, Success: true, SemanticMatch: true, Status: status, UsageSource: terminal.Stats.UsageSource, OutputTokens: tokens, UpstreamChunks: terminal.Reads.Segments, E2EUs: e2e, TTFTUs: out.ttft},
		Split:  &splitEvidence{Processes: s.pids, Sequence: s.seq, SSEWrites: terminal.Writes}}, nil
}

func boundedCallSizes(sizes []int, total, max int) bool {
	if len(sizes) < 1 || len(sizes) > 4*maxSegments {
		return false
	}
	for _, n := range sizes {
		if n < 1 || n > max || n > total {
			return false
		}
		total -= n
	}
	return total == 0
}

func validateSplitIngress(f verifiedFixture, reads, writes transfer) error {
	for _, row := range []transfer{reads, writes} {
		if row.Bytes != len(f.upstream) || row.SHA != f.Upstream.SHA || row.Segments != len(f.segments) || !boundedCallSizes(row.Sizes, len(f.upstream), maxArtifact) {
			return errors.New("split ingress observations disagree with pinned input")
		}
		i, left := 0, f.segments[0]
		for _, n := range row.Sizes {
			if i >= len(f.segments) || n > left {
				return errors.New("split ingress call crossed a segment")
			}
			left -= n
			if left == 0 {
				i++
				if i < len(f.segments) {
					left = f.segments[i]
				}
			}
		}
		if i != len(f.segments) {
			return errors.New("split ingress did not finish segments")
		}
	}
	return nil
}

func readSplitOutput(conn *net.UnixConn, out *replayOutput) (splitTerminal, error) {
	var terminal splitTerminal
	var kind [1]byte
	var segment [splitMaxSSE]byte
	for {
		if _, err := io.ReadFull(conn, kind[:]); err != nil {
			return terminal, err
		}
		switch kind[0] {
		case splitResult:
			b, err := readWorkerFrame(conn, maxReplyFrame)
			if err != nil {
				return terminal, err
			}
			if err := decodeBoundedJSON(b, &terminal); err != nil {
				return terminal, err
			}
			return terminal, nil
		case splitSSE:
			var h [4]byte
			if _, err := io.ReadFull(conn, h[:]); err != nil {
				return terminal, err
			}
			size := int(h[0])<<24 | int(h[1])<<16 | int(h[2])<<8 | int(h[3])
			if size < 1 || size > len(segment) {
				return terminal, errors.New("split SSE frame out of bounds")
			}
			for size != 0 {
				n, err := conn.Read(segment[:size])
				if n > 0 {
					if _, e := out.Write(segment[:n]); e != nil {
						return terminal, e
					}
					size -= n
				}
				if err != nil {
					return terminal, err
				}
				if n == 0 {
					return terminal, io.ErrNoProgress
				}
			}
		default:
			return terminal, errors.New("unknown split output frame")
		}
	}
}

func validateSplitBoot(b splitBoot) error {
	if !filepath.IsAbs(b.Socket) || filepath.Base(b.Socket) != splitSock || !strings.HasPrefix(filepath.Base(filepath.Dir(b.Socket)), splitPrefix) || b.Serving != os.Getpid() || b.Client != os.Getppid() || b.Client < 1 || b.Client == b.Serving || len(b.Secret) != sha256.Size || !hexPin.MatchString(b.Upstream) || len(b.Segments) == 0 || len(b.Segments) > maxSegments {
		return errors.New("invalid split bootstrap")
	}
	if _, err := resolvedLocal(b.Socket, true); err != nil {
		return err
	}
	info, err := os.Lstat(filepath.Dir(b.Socket))
	if err != nil || !info.IsDir() {
		return errors.New("split socket directory must not be a link")
	}
	if b.Opts.Route != pipe.RouteAutoClaw && b.Opts.Route != pipe.RouteResponses {
		return errors.New("unsupported split fixture route")
	}
	if b.Opts.Coalesce < 0 || b.Opts.Coalesce > pipe.MaxCoalesce || b.Opts.Created.UnixMilli() != oracleClock || b.Opts.RequestBytes < 1 || b.Opts.RequestBytes > maxMetadata || b.Opts.RequestUTF16Units < 1 || b.Opts.RequestUTF16Units > maxMetadata {
		return errors.New("invalid split options")
	}
	left := maxArtifact
	for _, n := range b.Segments {
		if n < 1 || n > left {
			return errors.New("invalid split segmentation")
		}
		left -= n
	}
	return nil
}

func runSplitChild() error {
	input := os.Stdin
	timer := time.AfterFunc(splitWait, func() { _ = input.Close() })
	defer timer.Stop()
	return splitChild(input, timer)
}

func splitChild(bootstrap io.Reader, timer *time.Timer) error {
	data, err := readWorkerFrame(bootstrap, maxMetadata)
	if err != nil {
		return fmt.Errorf("read split bootstrap: %w", err)
	}
	if !timer.Stop() {
		return errors.New("split bootstrap deadline exceeded")
	}
	var b splitBoot
	if err := decodeBoundedJSON(data, &b); err != nil {
		return err
	}
	if err := validateSplitBoot(b); err != nil {
		return fmt.Errorf("validate split bootstrap: %w", err)
	}
	conn, err := net.DialTimeout("unix", b.Socket, splitWait)
	if err != nil {
		return fmt.Errorf("dial split socket: %w", err)
	}
	u := conn.(*net.UnixConn)
	defer u.Close()
	if err := splitAuth(u, b.Secret, false); err != nil {
		return err
	}
	var op [1]byte
	for seq := 1; seq <= 2*maxPhaseReplays+1; seq++ {
		if _, err := io.ReadFull(u, op[:]); err != nil {
			return err
		}
		if op[0] == splitStop {
			return splitWrite(u, []byte{splitClosed})
		}
		if op[0] != splitReplay || seq > 2*maxPhaseReplays {
			return errors.New("invalid split command")
		}
		if err := serveSplitReplay(u, b, seq); err != nil {
			return fmt.Errorf("serve split replay: %w", err)
		}
	}
	return errors.New("split replay session exceeded bound")
}

// Do not close the persistent connection on an ordinary pipeline Close. The
// read cap derives EOF from the declared byte count, not from socket shutdown.
// Its read deadline is shortened to interrupt any outstanding peek read.
type splitInput struct {
	conn   *net.UnixConn
	mu     sync.Mutex
	left   int
	closed bool
}

func (i *splitInput) Read(p []byte) (int, error) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.closed {
		return 0, net.ErrClosed
	}
	if i.left == 0 {
		return 0, io.EOF
	}
	n, err := i.conn.Read(p[:min(len(p), i.left)])
	i.left -= n
	if err == io.EOF {
		err = io.ErrUnexpectedEOF
	}
	return n, err
}
func (i *splitInput) Close() error {
	err := i.conn.SetReadDeadline(time.Now())
	i.mu.Lock()
	i.closed = true
	i.mu.Unlock()
	return err
}

func serveSplitReplay(conn *net.UnixConn, b splitBoot, seq int) error {
	ctx, cancel := context.WithTimeout(context.Background(), workerTimeout)
	defer cancel()
	deadline, _ := ctx.Deadline()
	if err := conn.SetDeadline(deadline); err != nil {
		return err
	}
	total := 0
	for _, n := range b.Segments {
		total += n
	}
	reads := newTransfer(b.Segments)
	input := &splitInput{conn: conn, left: total}
	out := newSplitWriter(conn)
	stats, err := pipe.Run(ctx, observedReader{input, reads}, out, b.Opts)
	row := reads.snapshot()
	if err != nil {
		return err
	}
	if row.Bytes != total || row.Segments != len(b.Segments) || row.SHA != b.Upstream {
		return errors.New("split serving input does not match pinned payload")
	}
	if err := splitWrite(conn, []byte{splitResult}); err != nil {
		return err
	}
	terminal := splitTerminal{PID: os.Getpid(), Sequence: seq, Reads: row, Writes: out.evidence(), Stats: stats}
	if err := writeWorkerFrame(conn, terminal, maxReplyFrame); err != nil {
		return err
	}
	return conn.SetDeadline(time.Time{})
}

type splitWriter struct {
	w   io.Writer
	h   hash.Hash
	row splitOutput
}

func newSplitWriter(w io.Writer) *splitWriter {
	h := sha256.New()
	return &splitWriter{w: w, h: h}
}

func (w *splitWriter) Write(p []byte) (int, error) {
	if len(p) > maxArtifact-w.row.Bytes {
		return 0, errors.New("split serving SSE exceeds bound")
	}
	total := 0
	for len(p) > 0 {
		n := min(len(p), splitMaxSSE)
		if len(w.row.Sizes) >= 4*maxSegments {
			return total, errors.New("split serving write count exceeds bound")
		}
		h := [5]byte{splitSSE, byte(n >> 24), byte(n >> 16), byte(n >> 8), byte(n)}
		if err := splitWrite(w.w, h[:]); err != nil {
			return total, err
		}
		if err := splitWrite(w.w, p[:n]); err != nil {
			return total, err
		}
		_, _ = w.h.Write(p[:n])
		w.row.Bytes += n
		w.row.Sizes = append(w.row.Sizes, n)
		total += n
		p = p[n:]
	}
	return total, nil
}
func (w *splitWriter) evidence() splitOutput {
	w.row.SHA = hex.EncodeToString(w.h.Sum(nil))
	return w.row
}
