package replayproto

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"debug/buildinfo"
	"debug/elf"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"time"

	pipe "nine-router/go-pipe/benchmark"
)

const (
	TagChunk byte = iota + 1
	TagEOF
	TagSSE
	TagResult
	TagStop
	TagClosed
	TagError
)
const MaxSSEFrame = 64 << 10

func WriteTagged(w io.Writer, tag byte, payload []byte) error {
	if tag < TagChunk || tag > TagError || len(payload) >= MaxArtifact {
		return errors.New("invalid tag or tagged payload")
	}
	raw := make([]byte, 1+len(payload))
	raw[0] = tag
	copy(raw[1:], payload)
	return writeFrame(w, raw, MaxArtifact)
}
func ReadTagged(r io.Reader, max uint32) (byte, []byte, error) {
	raw, err := ReadFrame(r, max)
	if err != nil {
		return 0, nil, err
	}
	if raw[0] < TagChunk || raw[0] > TagError {
		return 0, nil, errors.New("unknown replay frame tag")
	}
	return raw[0], raw[1:], nil
}

// AuthUnixConn binds both ends to a per-launch shared secret and two fresh nonces.
// It is not a substitute for external isolation or peer review.
func AuthUnixConn(conn *net.UnixConn, secret []byte, client bool, timeout time.Duration) error {
	if len(secret) != sha256.Size || timeout <= 0 {
		return errors.New("invalid replay authentication parameters")
	}
	if err := conn.SetDeadline(time.Now().Add(timeout)); err != nil {
		return err
	}
	var a, b, received [sha256.Size]byte
	proof := func(role string) []byte {
		h := hmac.New(sha256.New, secret)
		_, _ = io.WriteString(h, "gate72-replay/af-unix/v1/"+role)
		_, _ = h.Write(a[:])
		_, _ = h.Write(b[:])
		return h.Sum(nil)
	}
	read := func(dst []byte) error { _, err := io.ReadFull(conn, dst); return err }
	check := func(role string) error {
		if err := read(received[:]); err != nil || !hmac.Equal(received[:], proof(role)) {
			return errors.New("replay peer authentication failed")
		}
		return nil
	}
	if client {
		if _, err := rand.Read(a[:]); err != nil {
			return err
		}
		if err := writeFull(conn, a[:]); err != nil {
			return err
		}
		if err := read(b[:]); err != nil {
			return err
		}
		if err := check("serving"); err != nil {
			return err
		}
		if err := writeFull(conn, proof("client")); err != nil {
			return err
		}
		if err := check("ready"); err != nil {
			return err
		}
	} else {
		if err := read(a[:]); err != nil {
			return err
		}
		if _, err := rand.Read(b[:]); err != nil {
			return err
		}
		if err := writeFull(conn, b[:]); err != nil {
			return err
		}
		if err := writeFull(conn, proof("serving")); err != nil {
			return err
		}
		if err := check("client"); err != nil {
			return err
		}
		if err := writeFull(conn, proof("ready")); err != nil {
			return err
		}
	}
	return conn.SetDeadline(time.Time{})
}

type Descriptor struct {
	File  string `json:"file"`
	SHA   string `json:"sha256"`
	Bytes int    `json:"bytes,omitempty"`
}
type Bootstrap struct {
	Mode          string       `json:"mode"`
	Concurrency   int          `json:"concurrency"`
	Opts          pipe.Options `json:"opts"`
	Segments      []int        `json:"segments"`
	UpstreamPath  string       `json:"upstreamPath,omitempty"`
	UpstreamBytes int          `json:"upstreamBytes"`
	UpstreamSHA   string       `json:"upstreamSha256"`
	SocketPath    string       `json:"socketPath,omitempty"`
	Secret        []byte       `json:"secret,omitempty"`
}
type ControlCmd struct {
	Seq   int        `json:"seq"`
	Op    string     `json:"op"`
	Boot  *Bootstrap `json:"bootstrap,omitempty"`
	IDs   []string   `json:"requestIds,omitempty"`
	Phase string     `json:"phase,omitempty"`
}
type ControlReply struct {
	Seq        int                `json:"seq"`
	Op         string             `json:"op"`
	PID        int                `json:"pid,omitempty"`
	Completed  int                `json:"completed,omitempty"`
	TimeNs     int64              `json:"timeNs,omitempty"`
	TotalAlloc uint64             `json:"totalAlloc,omitempty"`
	SHA        string             `json:"sha256,omitempty"`
	Offset     int                `json:"offset,omitempty"`
	Total      int                `json:"total,omitempty"`
	Data       []byte             `json:"data,omitempty"`
	ID         string             `json:"id,omitempty"`
	Sizes      []int              `json:"sizes,omitempty"`
	Request    *PureRequestResult `json:"request,omitempty"`
}
type PureRequestResult struct {
	ID            string     `json:"id"`
	PipelineReads Transfer   `json:"pipelineReads"`
	Stats         pipe.Stats `json:"stats"`
	E2EUs         int64      `json:"e2eUs"`
	TTFTUs        *int64     `json:"ttftUs"`
	WireSHA       string     `json:"actualSseSha256"`
	WireBytes     int        `json:"actualSseBytes"`
}
type UDSServerTerminal struct {
	PID               int        `json:"pid"`
	PipelineReads     Transfer   `json:"pipelineReads"`
	ServingWriteSizes []int      `json:"servingWriteSizes"`
	Stats             pipe.Stats `json:"stats"`
}
type ELFFacts struct {
	Kind      string   `json:"kind"`
	SHA       string   `json:"sha256"`
	Bytes     int64    `json:"bytes"`
	Class     string   `json:"elfClass"`
	Machine   string   `json:"elfMachine"`
	Type      string   `json:"elfType"`
	GoVersion string   `json:"goVersion"`
	Settings  []string `json:"buildSettings"`
}

func InspectELF(path, kind string) (ELFFacts, error) {
	var facts ELFFacts
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return facts, errors.New("expected absolute canonical ELF path")
	}
	st, err := os.Lstat(path)
	if err != nil || !st.Mode().IsRegular() || st.Size() < 64 || st.Size() > 128<<20 {
		return facts, errors.New("expected bounded regular ELF file")
	}
	f, err := os.Open(path)
	if err != nil {
		return facts, err
	}
	defer f.Close()
	current, err := f.Stat()
	if err != nil || !os.SameFile(st, current) {
		return facts, errors.New("ELF identity changed")
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, st.Size()+1))
	if err != nil || n != st.Size() {
		return facts, errors.New("ELF size changed")
	}
	binary, err := elf.NewFile(f)
	if err != nil {
		return facts, err
	}
	defer binary.Close()
	if binary.Entry == 0 || (binary.Type != elf.ET_EXEC && binary.Type != elf.ET_DYN) {
		return facts, errors.New("ELF is not executable")
	}
	info, err := buildinfo.Read(f)
	if err != nil {
		return facts, err
	}
	facts = ELFFacts{Kind: kind, SHA: hex.EncodeToString(h.Sum(nil)), Bytes: n, Class: binary.Class.String(), Machine: binary.Machine.String(), Type: binary.Type.String(), GoVersion: info.GoVersion, Settings: []string{}}
	for _, kv := range info.Settings {
		facts.Settings = append(facts.Settings, kv.Key+"="+kv.Value)
	}
	return facts, nil
}
