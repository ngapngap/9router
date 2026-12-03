package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"time"
	"unicode/utf8"
)

const maxMessage = 4 << 20

var fixtureToken = regexp.MustCompile(`^benchmark-fixture-[a-f0-9]{32}$`)
var operations = [...]string{"setup", "drain", "begin-measured", "drain", "end-measured", "collect", "shutdown"}

type envelope struct {
	Version   int             `json:"schemaVersion"`
	Sequence  int             `json:"sequence"`
	Job       json.RawMessage `json:"job"`
	Operation string          `json:"operation"`
	Payload   json.RawMessage `json:"payload"`
}

type setup struct {
	Schedules map[string]map[string]string `json:"schedules"`
	Token     string                       `json:"syntheticToken"`
}

type ready struct {
	Port         int            `json:"port"`
	Workers      map[string]int `json:"workers"`
	ExcludedPIDs []int          `json:"excludedPids"`
}

type window struct {
	Start    int64 `json:"startNs"`
	End      int64 `json:"endNs"`
	Warm     int64 `json:"warmupDrainedNs"`
	Measured int64 `json:"measuredStartNs"`
	Drained  int64 `json:"measuredDrainedNs"`
}

type observations struct {
	Profile       json.RawMessage `json:"observedProfile"`
	Witnesses     json.RawMessage `json:"witnesses"`
	Metrics       json.RawMessage `json:"metrics"`
	Isolation     json.RawMessage `json:"isolation"`
	MockWrites    json.RawMessage `json:"mockWrites"`
	UpstreamReads json.RawMessage `json:"upstreamReads"`
}

type backend interface {
	Setup(context.Context, setup) (ready, error)
	Drain(context.Context, string) error
	Begin(context.Context, int64) error
	End(context.Context, int64) error
	Collect(context.Context, window) (observations, error)
	Shutdown(context.Context) error
	// Close must be idempotent and clean up partially initialized state.
	Close(context.Context) error
}

// Canonicalize JSON objects without accepting duplicate keys, trailing values,
// NaN, unbounded nesting, or lossy conversion of numeric IDs/timestamps.
func canonical(data []byte) ([]byte, error) {
	if len(data) > maxMessage || !utf8.Valid(data) {
		return nil, errors.New("invalid JSON length or encoding")
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	val, err := value(d, 0)
	if err != nil {
		return nil, err
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, errors.New("trailing JSON")
	}
	return json.Marshal(val)
}

func value(d *json.Decoder, depth int) (any, error) {
	if depth > 32 {
		return nil, errors.New("JSON nesting exceeds limit")
	}
	t, err := d.Token()
	if err != nil {
		return nil, err
	}
	switch t {
	case json.Delim('{'):
		m := map[string]any{}
		for d.More() {
			k, err := d.Token()
			if err != nil {
				return nil, err
			}
			key, ok := k.(string)
			if !ok {
				return nil, errors.New("invalid object key")
			}
			if _, ok := m[key]; ok {
				return nil, errors.New("duplicate object key")
			}
			m[key], err = value(d, depth+1)
			if err != nil {
				return nil, err
			}
		}
		if _, err := d.Token(); err != nil {
			return nil, err
		}
		return m, nil
	case json.Delim('['):
		a := []any{}
		for d.More() {
			v, err := value(d, depth+1)
			if err != nil {
				return nil, err
			}
			a = append(a, v)
		}
		if _, err := d.Token(); err != nil {
			return nil, err
		}
		return a, nil
	default:
		return t, nil
	}
}

func exact(data []byte, dst any, keys ...string) error {
	clean, err := canonical(data)
	if err != nil {
		return err
	}
	var m map[string]json.RawMessage
	if json.Unmarshal(clean, &m) != nil || m == nil || len(m) != len(keys) {
		return errors.New("invalid object fields")
	}
	for _, k := range keys {
		v, ok := m[k]
		if !ok || bytes.Equal(v, []byte("null")) {
			return errors.New("missing object field")
		}
	}
	return json.Unmarshal(clean, dst)
}

func readBounded(f *os.File, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err == nil && int64(len(data)) > limit {
		err = errors.New("file exceeds limit")
	}
	return data, err
}

func readControl(path string) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || !controlOwner(info) || info.Size() > maxMessage {
		return nil, errors.New("unsafe control file")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	current, err := f.Stat()
	if err != nil || !os.SameFile(info, current) || !controlOwner(current) {
		return nil, errors.New("control file changed")
	}
	return readBounded(f, maxMessage)
}

func publish(path string, data []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".response-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	return os.Link(f.Name(), path) // exclusive name; reader sees only the complete response
}

type driver struct {
	b              backend
	start, drained int64
}

func (d *driver) execute(ctx context.Context, seq int, payload json.RawMessage) (any, error) {
	var empty struct{}
	invalid := errors.New("invalid lifecycle payload")
	switch seq {
	case 1:
		var p setup
		if exact(payload, &p, "schedules", "syntheticToken") != nil || !fixtureToken.MatchString(p.Token) || len(p.Schedules) != 2 || len(p.Schedules["warmup"]) == 0 || len(p.Schedules["measured"]) == 0 {
			return nil, invalid
		}
		for _, schedule := range p.Schedules {
			for k, v := range schedule {
				if k == "" || v == "" {
					return nil, invalid
				}
			}
		}
		return d.b.Setup(ctx, p)
	case 2, 4:
		var p struct {
			Phase string `json:"phase"`
		}
		phase := "warmup"
		if seq == 4 {
			phase = "measured"
		}
		if exact(payload, &p, "phase") != nil || p.Phase != phase {
			return nil, invalid
		}
		return empty, d.b.Drain(ctx, phase)
	case 3:
		var p struct {
			Start int64 `json:"startNs"`
		}
		if exact(payload, &p, "startNs") != nil || p.Start <= 0 {
			return nil, invalid
		}
		d.start = p.Start
		return empty, d.b.Begin(ctx, p.Start)
	case 5:
		var p struct {
			Drained int64 `json:"measuredDrainedNs"`
		}
		if exact(payload, &p, "measuredDrainedNs") != nil || p.Drained <= d.start {
			return nil, invalid
		}
		d.drained = p.Drained
		return empty, d.b.End(ctx, p.Drained)
	case 6:
		var p window
		if exact(payload, &p, "startNs", "endNs", "warmupDrainedNs", "measuredStartNs", "measuredDrainedNs") != nil || p.Start != d.start || p.Drained != d.drained || !(0 < p.Warm && p.Warm <= p.Start && p.Start <= p.Measured && p.Measured < p.Drained && p.Drained <= p.End) {
			return nil, invalid
		}
		return d.b.Collect(ctx, p)
	case 7:
		if exact(payload, &empty) != nil {
			return nil, invalid
		}
		return empty, d.b.Shutdown(ctx)
	default:
		return nil, invalid
	}
}

func serve(ctx context.Context, dir string, job []byte, b backend) (err error) {
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		defer cancel()
		err = errors.Join(err, b.Close(cleanup))
	}()
	job, err = canonical(job)
	if err != nil {
		return errors.New("invalid job binding")
	}
	d := driver{b: b}
	for i, op := range operations {
		seq := i + 1
		data, err := await(ctx, dir, seq)
		if err != nil {
			return err
		}
		var e envelope
		if exact(data, &e, "schemaVersion", "sequence", "job", "operation", "payload") != nil || e.Version != 1 || e.Sequence != seq || e.Operation != op || !bytes.Equal(e.Job, job) {
			return fmt.Errorf("invalid envelope at %02d", seq)
		}
		result, err := d.execute(ctx, seq, e.Payload)
		if err != nil {
			return fmt.Errorf("%s: %w", op, err)
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		e.Payload, err = json.Marshal(result)
		if err != nil {
			return err
		}
		response, err := json.Marshal(e)
		if err != nil {
			return err
		}
		if len(response) > maxMessage {
			return errors.New("response exceeds limit")
		}
		if err := publish(filepath.Join(dir, fmt.Sprintf("%02d.response.json", seq)), response); err != nil {
			return err
		}
	}
	return nil
}

func await(ctx context.Context, dir string, seq int) ([]byte, error) {
	name := fmt.Sprintf("%02d.request.json", seq)
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			return nil, err
		}
		allowed := make(map[string]bool, seq*2-1)
		for i := 1; i < seq; i++ {
			allowed[fmt.Sprintf("%02d.request.json", i)] = true
			allowed[fmt.Sprintf("%02d.response.json", i)] = true
		}
		for _, e := range entries {
			k := e.Name()
			// Adapter writes a uniquely named dot-temp before its hard-link publication.
			if k == name || allowed[k] || requestTemp.MatchString(k) {
				continue
			}
			return nil, errors.New("unexpected control channel entry")
		}
		data, err := readControl(filepath.Join(dir, name))
		if !errors.Is(err, os.ErrNotExist) {
			return data, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-ticker.C:
		}
	}
}

var requestTemp = regexp.MustCompile(`^\.[0-9]{2}\.request\.json\.[a-f0-9]{24}\.tmp$`)
