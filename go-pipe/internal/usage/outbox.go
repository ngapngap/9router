// Package usage retains terminal accounting facts in the single Go supervisor.
// Node remains the SQLite owner and processing is at-least-once until ACK.
package usage

import (
	"bufio"
	"log"
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"nine-router/go-pipe/internal/ipcv1"
)

const (
	fileName       = "go-usage-outbox.ndjson"
	maxBytes       = 16 << 20
	maxRecords     = 8192
	maxRecordBytes = 8 << 10
	maxAge         = 7 * 24 * time.Hour
	clockSkew      = 5 * time.Minute
	ackDeadline    = 5 * time.Second
)

var (
	ErrInvalid  = errors.New("usage outbox invalid event")
	ErrCapacity = errors.New("usage outbox capacity exceeded")
	ErrStorage  = errors.New("usage outbox storage failure")
	ErrDelivery = errors.New("usage outbox delivery failure")
)

// Stats are per-process counters (excluding Backlog/Bytes, which include replay).
// Lost counts locally dropped or not durably accepted records; delivery failures
// alone never increment it. No event payload or credentials enter diagnostics.
type Stats struct {
	Backlog                                  int
	Bytes                                    int64
	Lost, Overflow, Delivered, WriteFailures uint64
}

type record struct {
	id          string
	startedAtMS int64
	line        []byte
}

type Outbox struct {
	path            string
	mu              sync.Mutex
	flushMu         sync.Mutex
	pending         []record
	ids             map[string][]byte
	stats           Stats
	poisoned        bool
	dirSyncRequired bool
}

// Open assumes an existing, operator-controlled DATA_DIR and exactly one Go
// supervisor per directory. It discards only an incomplete trailing record and
// records its loss; a malformed complete record fails closed without mutation.
func Open(dataDir string) (*Outbox, error) {
	if dataDir == "" {
		return nil, ErrStorage
	}
	dir, err := os.Stat(dataDir)
	if err != nil || !dir.IsDir() {
		return nil, ErrStorage
	}
	o := &Outbox{path: filepath.Join(dataDir, fileName), ids: make(map[string][]byte)}
	// The canonical log is always authoritative. At most one compaction temp
	// can be orphaned by SIGKILL, and an interrupted compaction is never read.
	tmpPath := o.path + ".tmp"
	if tmp, err := privateFile(tmpPath, os.O_RDONLY); err == nil {
		if tmp.Close() != nil || os.Remove(tmpPath) != nil || syncDir(dataDir) != nil {
			return nil, ErrStorage
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, ErrStorage
	}
	f, err := privateFile(o.path, os.O_RDONLY)
	if errors.Is(err, os.ErrNotExist) {
		f, err = os.OpenFile(o.path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return nil, ErrStorage
		}
		err = f.Sync()
		closeErr := f.Close()
		if err != nil || closeErr != nil || syncDir(dataDir) != nil {
			return nil, ErrStorage
		}
		return o, nil
	}
	if err != nil {
		return nil, ErrStorage
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.Size() > maxBytes {
		return nil, ErrStorage
	}
	reader := bufio.NewReaderSize(f, maxRecordBytes+1)
	var rewrite bool
	now := time.Now()
	for {
		line, err := reader.ReadSlice('\n')
		if err == io.EOF {
			if len(line) != 0 {
				o.stats.Lost++
				rewrite = true
			}
			break
		}
		if err != nil || len(line) > maxRecordBytes {
			return nil, ErrStorage
		}
		events, decodeErr := ipcv1.DecodeUsageBatch(bytes.NewReader(line))
		if decodeErr != nil || len(events) != 1 {
			return nil, ErrStorage
		}
		e := events[0]
		if !canonicalEventID(e) {
			return nil, ErrStorage
		}
		if _, found := o.ids[e.EventID]; found {
			return nil, ErrStorage
		}
		if len(o.pending) >= maxRecords {
			return nil, ErrStorage
		}
		o.push(record{e.EventID, e.UsageMeta.StartedAtMS, bytes.Clone(line)})
	}
	if f.Close() != nil {
		return nil, ErrStorage
	}
	if rewrite {
		if _, err := o.replace(o.pending); err != nil {
			return nil, ErrStorage
		}
	}
	if err := o.expire(now); err != nil {
		return nil, err
	}
	return o, nil
}

// The directory is controlled by the same UID as the supervisor. Lstat plus
// SameFile rejects a symlink/special file and replacement between check and open
// without chmod'ing an attacker-supplied path. No readers are added by chmod.
func privateFile(path string, flag int) (*os.File, error) {
	initial, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !initial.Mode().IsRegular() || runtime.GOOS != "windows" && initial.Mode().Perm() != 0600 {
		return nil, ErrStorage
	}
	f, err := os.OpenFile(path, flag, 0)
	if err != nil {
		return nil, err
	}
	current, err := f.Stat()
	if err != nil || !os.SameFile(initial, current) || runtime.GOOS != "windows" && current.Mode().Perm() != 0600 {
		f.Close()
		return nil, ErrStorage
	}
	return f, nil
}

func syncDir(path string) error {
	if runtime.GOOS == "windows" { // production supervisor is Linux PID 1
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

func (o *Outbox) push(r record) {
	o.pending = append(o.pending, r)
	o.ids[r.id] = r.line
	o.stats.Bytes += int64(len(r.line))
	o.stats.Backlog++
}

func (o *Outbox) reset(records []record) {
	o.pending = make([]record, 0, len(records))
	clear(o.ids)
	o.stats.Backlog, o.stats.Bytes = 0, 0
	for _, r := range records {
		o.push(r)
	}
}

// Replace publishes a synced file, then fsyncs the directory. Once rename
// succeeds the in-memory view follows the new name even if dir sync fails;
// after power loss the previous file may reappear and is safe to replay.
func (o *Outbox) replace(records []record) (renamed bool, err error) {
	dir := filepath.Dir(o.path)
	f, err := os.OpenFile(o.path+".tmp", os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return false, err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	for _, r := range records {
		if _, err := f.Write(r.line); err != nil {
			return false, err
		}
	}
	if err := f.Sync(); err != nil {
		return false, err
	}
	if err := f.Close(); err != nil {
		return false, err
	}
	if err := os.Rename(f.Name(), o.path); err != nil {
		return false, err
	}
	err = syncDir(dir)
	o.dirSyncRequired = err != nil
	return true, err
}

// expire runs with mu held (or before publication in Open).
func (o *Outbox) dropOldest(n int) error {
	if n <= 0 || n > len(o.pending) {
		n = len(o.pending)
	}
	if n == 0 {
		return nil
	}
	keep := append([]record(nil), o.pending[n:]...)
	lost := n
	renamed, err := o.replace(keep)
	if renamed {
		o.reset(keep)
		o.stats.Lost += uint64(lost)
	}
	if err != nil {
		o.stats.WriteFailures++
		return ErrStorage
	}
	return nil
}

func (o *Outbox) expire(now time.Time) error {
	cutoff := now.Add(-maxAge).UnixMilli()
	keep := make([]record, 0, len(o.pending))
	for _, r := range o.pending {
		if r.startedAtMS >= cutoff {
			keep = append(keep, r)
		}
	}
	lost := len(o.pending) - len(keep)
	if lost == 0 {
		return nil
	}
	renamed, err := o.replace(keep)
	if renamed {
		o.reset(keep)
		o.stats.Lost += uint64(lost)
	}
	if err != nil {
		o.stats.WriteFailures++
		return ErrStorage
	}
	return nil
}

func canonicalEventID(event ipcv1.PipeUsage) bool {
	return !strings.Contains(event.RequestID, "/") && !strings.Contains(event.AttemptID, "/") &&
		event.EventID == event.RequestID+"/"+event.AttemptID+"/final"
}

// Append returns success only after fsync of the new terminal record.
func (o *Outbox) Append(event ipcv1.PipeUsage) error {
	line, encodeErr := ipcv1.EncodeUsageBatch([]ipcv1.PipeUsage{event})
	o.mu.Lock()
	defer o.mu.Unlock()
	now := time.Now()
	if encodeErr != nil || !canonicalEventID(event) || len(line) > maxRecordBytes || event.UsageMeta.StartedAtMS < now.Add(-maxAge).UnixMilli() || event.UsageMeta.StartedAtMS > now.Add(clockSkew).UnixMilli() {
		o.stats.Lost++
		return ErrInvalid
	}
	if prev, found := o.ids[event.EventID]; found {
		if bytes.Equal(prev, line) {
			return nil
		}
		o.stats.Lost++
		return ErrInvalid
	}
	if o.poisoned {
		o.stats.Lost++
		o.stats.WriteFailures++
		return ErrStorage
	}
	if o.stats.Bytes+int64(len(line)) > maxBytes || len(o.pending) >= maxRecords {
		if err := o.expire(now); err != nil {
			o.stats.Lost++
			return err
		}
		// Still full: the delivery loop is stuck (Node unreachable) and the
		// backlog is younger than maxAge. Make room by dropping the OLDEST
		// records — losing stale accounting beats refusing fresh events
		// forever, which silently starves usage accounting entirely.
		for len(o.pending) >= maxRecords || o.stats.Bytes+int64(len(line)) > maxBytes {
			if len(o.pending) == 0 {
				break
			}
			dropN := maxRecords / 8
			if dropN < 1 {
				dropN = 1
			}
			if err := o.dropOldest(dropN); err != nil {
				o.stats.Lost++
				return err
			}
		}
		if o.stats.Bytes+int64(len(line)) > maxBytes || len(o.pending) >= maxRecords {
			o.stats.Lost++
			o.stats.Overflow++
			return ErrCapacity
		}
	}
	if err := o.appendFile(line); err != nil {
		o.stats.Lost++
		o.stats.WriteFailures++
		return ErrStorage
	}
	o.push(record{event.EventID, event.UsageMeta.StartedAtMS, line})
	return nil
}

func (o *Outbox) appendFile(line []byte) error {
	// A previous rename may have succeeded even if directory fsync failed.
	// Never promise durability for a newer record under an uncommitted name.
	if o.dirSyncRequired {
		if err := syncDir(filepath.Dir(o.path)); err != nil {
			return err
		}
		o.dirSyncRequired = false
	}
	f, err := privateFile(o.path, os.O_WRONLY|os.O_APPEND)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.Size() != o.stats.Bytes {
		return ErrStorage
	}
	if _, err = f.Write(line); err == nil {
		err = f.Sync()
	}
	if err != nil {
		if f.Truncate(info.Size()) != nil || f.Sync() != nil {
			o.poisoned = true
		}
		return err
	}
	return nil
}

func (o *Outbox) Stats() Stats {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.stats
}

// Flush delivers a snapshot of pending events through the caller's private UDS
// client. Every batch is removed only after the exact complete ACK set and an
// atomic compaction. Concurrent terminal appends never wait for the HTTP call.
func (o *Outbox) Flush(ctx context.Context, client *http.Client, endpoint, ipcToken string) error {
	if endpoint != "http://ipc"+ipcv1.UsagePath || client == nil || ipcToken == "" {
		return ErrDelivery
	}
	o.flushMu.Lock()
	defer o.flushMu.Unlock()
	o.mu.Lock()
	if o.poisoned {
		o.mu.Unlock()
		return ErrStorage
	}
	if err := o.expire(time.Now()); err != nil {
		o.mu.Unlock()
		return err
	}
	snapshot := append([]record(nil), o.pending...)
	o.mu.Unlock()

	// The IPC token must never travel to a redirect or be reflected in an error.
	local := *client
	local.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	for len(snapshot) > 0 {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		var body bytes.Buffer
		ids := make(map[string]struct{})
		used := 0
		o.mu.Lock()
		for _, r := range snapshot {
			if len(ids) == ipcv1.MaxUsageBatchEvents || body.Len()+len(r.line) > ipcv1.MaxUsageBatchBytes {
				break
			}
			used++
			if _, stillPresent := o.ids[r.id]; !stillPresent {
				continue
			}
			body.Write(r.line)
			ids[r.id] = struct{}{}
		}
		o.mu.Unlock()
		if used == 0 {
			return ErrStorage
		}
		snapshot = snapshot[used:]
		if len(ids) == 0 {
			continue
		}
		if err := sendBatch(ctx, &local, endpoint, ipcToken, &body, ids); err != nil {
			return err
		}
		if err := o.removeAcked(ids); err != nil {
			return err
		}
	}
	return nil
}

func sendBatch(ctx context.Context, client *http.Client, endpoint, token string, body io.Reader, expected map[string]struct{}) error {
	ctx, cancel := context.WithTimeout(ctx, ackDeadline)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, body)
	if err != nil {
		return ErrDelivery
	}
	req.Header.Set("Content-Type", "application/x-ndjson")
	req.Header.Set("X-9R-IPC-Token", token)
	res, err := client.Do(req)
	if err != nil {
		log.Printf("usage delivery transport error: %v", err)
		return ErrDelivery
	}
	defer res.Body.Close()
	log.Printf("usage delivery status=%d ct=%q", res.StatusCode, res.Header.Get("Content-Type"))
	if res.StatusCode != http.StatusOK || !strings.EqualFold(strings.TrimSpace(strings.SplitN(res.Header.Get("Content-Type"), ";", 2)[0]), "application/x-ndjson") {
		return ErrDelivery
	}
	acks, err := ipcv1.DecodeUsageAcks(res.Body)
	if err != nil || len(acks) != len(expected) {
		return ErrDelivery
	}
	seen := make(map[string]struct{}, len(acks))
	for _, ack := range acks {
		if _, ok := expected[ack.EventID]; !ok {
			return ErrDelivery
		}
		if _, ok := seen[ack.EventID]; ok {
			return ErrDelivery
		}
		seen[ack.EventID] = struct{}{}
	}
	return nil
}

func (o *Outbox) removeAcked(ids map[string]struct{}) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.poisoned {
		return ErrStorage
	}
	keep := make([]record, 0, len(o.pending))
	for _, r := range o.pending {
		if _, acked := ids[r.id]; !acked {
			keep = append(keep, r)
		}
	}
	delivered := len(o.pending) - len(keep)
	renamed, err := o.replace(keep)
	if renamed {
		o.reset(keep)
		o.stats.Delivered += uint64(delivered)
	}
	if err != nil {
		o.stats.WriteFailures++
		return ErrStorage
	}
	return nil
}
