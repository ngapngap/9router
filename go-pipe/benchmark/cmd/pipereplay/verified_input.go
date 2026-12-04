package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	pipe "nine-router/go-pipe/benchmark"
)

const (
	maxArtifact       = 16 << 20
	maxMetadata       = 4 << 20
	maxSegments       = 65536
	oracleRef         = "15e4e8d74f571d433b42c2b8ce4c128e43235f31"
	oracleScope       = "in-memory post-P1 Node stream oracle; not quota, DB, policy, HTTP, or timed benchmark evidence"
	oracleClock int64 = 1796200000000
)

var (
	hexPin    = regexp.MustCompile(`^[a-f0-9]{64}$`)
	caseName  = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,119}$`)
	localName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]*$`)
)

type verifiedConfig struct {
	manifest, manifestSHA, golden, goldenSHA, caseID, evidence string
	jobSHA, requestID                                          string
}

func (c *verifiedConfig) flags(fs *flag.FlagSet) {
	fs.StringVar(&c.manifest, "manifest", "", "local fixture manifest (verified mode)")
	fs.StringVar(&c.manifestSHA, "manifest-sha256", "", "exact v1 manifest SHA-256")
	fs.StringVar(&c.golden, "golden", "", "local Node golden report (verified mode)")
	fs.StringVar(&c.goldenSHA, "golden-sha256", "", "exact Node golden report SHA-256")
	fs.StringVar(&c.caseID, "case", "", "selected manifest case")
	fs.StringVar(&c.evidence, "replay-evidence", "", "new local JSON file for verified replay evidence")
	fs.StringVar(&c.jobSHA, "replay-job-sha256", "", "optional exact gate job.json SHA-256 (requires request ID)")
	fs.StringVar(&c.requestID, "replay-request-id", "", "optional caller-assigned request ID (requires job SHA-256)")
}

func (c verifiedConfig) requested() bool { return c != (verifiedConfig{}) }

func (c verifiedConfig) validate() error {
	if c.evidence == "" {
		return errors.New("verified replay requires -replay-evidence")
	}
	if err := c.validatePins(); err != nil {
		return err
	}
	if (c.jobSHA != "" || c.requestID != "") && (!hexPin.MatchString(c.jobSHA) || !caseName.MatchString(c.requestID)) {
		return errors.New("verified job evidence requires a SHA-256 and a unique request ID")
	}
	return nil
}

func (c verifiedConfig) validatePins() error {
	if c.manifest == "" || c.golden == "" || !hexPin.MatchString(c.manifestSHA) || !hexPin.MatchString(c.goldenSHA) || !caseName.MatchString(c.caseID) {
		return errors.New("verified replay requires -manifest, -manifest-sha256, -golden, -golden-sha256, and -case")
	}
	return nil
}

type descriptor struct {
	File  string `json:"file"`
	SHA   string `json:"sha256"`
	Bytes int    `json:"bytes"`
}

type fixtureCase struct {
	ID             string            `json:"id"`
	Route          string            `json:"route"`
	Origin         string            `json:"origin"`
	UsageSource    string            `json:"usageSource"`
	OutputTokens   *int64            `json:"outputTokens"`
	ExpectedStatus int               `json:"expectedStatus"`
	UpstreamChunks int               `json:"upstreamChunks"`
	Tools          []string          `json:"customToolNames"`
	Aliases        map[string]string `json:"toolNameMap"`
	LiftAliases    bool              `json:"liftReasoningAliases"`
	Request        descriptor        `json:"request"`
	Upstream       descriptor        `json:"upstream"`
	Chunks         descriptor        `json:"chunks"`
	Comparison     json.RawMessage   `json:"comparison"`
}

type goldenCase struct {
	CaseID      string          `json:"caseId"`
	Status      int             `json:"status"`
	Wire        descriptor      `json:"wire"`
	RawUsage    map[string]any  `json:"rawUsage"`
	ContentType string          `json:"contentType"`
	Truncations []*bool         `json:"truncations"`
	Comparison  json.RawMessage `json:"comparison"`
}

type verifiedFixture struct {
	fixtureCase
	golden         goldenCase
	wire, upstream []byte
	segments       []int
	opts           pipe.Options
}

func shaHex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// The verifier expects a private, read-only input tree. Do not follow links
// within descriptor paths. Compare the opened file's identity and hash bytes
// from that handle, not a later open. No file names or data enter diagnostics.
func resolvedLocal(path string, existing bool) (string, error) {
	if strings.Contains(path, "://") || strings.HasPrefix(strings.ReplaceAll(path, `\`, "/"), "//") {
		return "", errors.New("require local artifact paths")
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", errors.New("resolve local artifact path")
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(absolute))
	if err != nil || strings.HasPrefix(strings.ReplaceAll(parent, `\`, "/"), "//") || (existing && !localName.MatchString(filepath.Base(absolute))) {
		return "", errors.New("invalid local artifact path")
	}
	return filepath.Join(parent, filepath.Base(absolute)), nil
}

func readPinned(path, pin string, expected, limit int) ([]byte, error) {
	if !hexPin.MatchString(pin) || expected > limit {
		return nil, errors.New("invalid artifact descriptor")
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > int64(limit) || (expected >= 0 && info.Size() != int64(expected)) {
		return nil, errors.New("artifact is missing, nonregular, or wrongly sized")
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, errors.New("open bounded artifact")
	}
	defer file.Close()
	actual, err := file.Stat()
	if err != nil || !os.SameFile(info, actual) {
		return nil, errors.New("artifact identity changed")
	}
	b, err := io.ReadAll(io.LimitReader(file, info.Size()+1))
	if err != nil || int64(len(b)) != info.Size() || shaHex(b) != pin {
		return nil, errors.New("artifact bytes or SHA-256 mismatch")
	}
	return b, nil
}

func readDescriptor(root string, d descriptor, limit int) ([]byte, error) {
	if d.Bytes < 1 || len(d.File) > 512 {
		return nil, errors.New("invalid descriptor length")
	}
	parts := strings.Split(d.File, "/")
	if len(parts) > 12 {
		return nil, errors.New("invalid descriptor nesting")
	}
	for i, p := range parts {
		if !localName.MatchString(p) || strings.HasSuffix(p, ".") {
			return nil, errors.New("descriptor must be a contained relative path")
		}
		root = filepath.Join(root, p)
		if i+1 < len(parts) {
			info, err := os.Lstat(root)
			if err != nil || !info.IsDir() {
				return nil, errors.New("descriptor parent must be a local directory, not a link")
			}
		}
	}
	return readPinned(root, d.SHA, d.Bytes, limit)
}

// Forbid duplicate object keys (including case variants, because encoding/json
// matches struct fields case-insensitively) and deep nesting in all pinned JSON.
func decodeBoundedJSON(data []byte, dst any) error {
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	var visit func(int) error
	visit = func(depth int) error {
		if depth > 64 {
			return errors.New("excessive JSON nesting")
		}
		t, err := d.Token()
		if err != nil {
			return err
		}
		if t != json.Delim('{') && t != json.Delim('[') {
			return nil
		}
		seen := map[string]bool{}
		for d.More() {
			if t == json.Delim('{') {
				k, err := d.Token()
				if err != nil {
					return err
				}
				key, ok := k.(string)
				if !ok || seen[strings.ToLower(key)] {
					return errors.New("duplicate JSON key")
				}
				seen[strings.ToLower(key)] = true
			}
			if err := visit(depth + 1); err != nil {
				return err
			}
		}
		_, err = d.Token()
		return err
	}
	if err := visit(0); err != nil {
		return errors.New("invalid or ambiguous JSON artifact")
	}
	if _, err := d.Token(); err != io.EOF {
		return errors.New("trailing JSON artifact data")
	}
	d = json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	if err := d.Decode(dst); err != nil {
		return errors.New("invalid JSON artifact schema")
	}
	return nil
}

func loadVerified(c config) (f verifiedFixture, err error) {
	manifestPath, err := resolvedLocal(c.verified.manifest, true)
	if err != nil {
		return f, err
	}
	goldenPath, err := resolvedLocal(c.verified.golden, true)
	if err != nil {
		return f, err
	}
	manifest, err := readPinned(manifestPath, c.verified.manifestSHA, -1, maxMetadata)
	if err != nil {
		return f, fmt.Errorf("manifest: %w", err)
	}
	var m struct {
		SchemaVersion int           `json:"schemaVersion"`
		Cases         []fixtureCase `json:"cases"`
	}
	if err := decodeBoundedJSON(manifest, &m); err != nil || m.SchemaVersion != 1 || len(m.Cases) == 0 || len(m.Cases) > 1024 {
		return f, errors.New("invalid v1 fixture manifest")
	}
	ids := make(map[string]bool, len(m.Cases))
	for _, row := range m.Cases {
		if !caseName.MatchString(row.ID) || ids[row.ID] {
			return f, errors.New("invalid or duplicate manifest case")
		}
		ids[row.ID] = true
		if row.ID == c.verified.caseID {
			f.fixtureCase = row
		}
	}
	if f.ID == "" || f.Comparison != nil || (f.Route != pipe.RouteAutoClaw && f.Route != pipe.RouteResponses) || (f.ExpectedStatus != 200 && (f.ExpectedStatus != 429 || f.Route != pipe.RouteAutoClaw)) || f.UpstreamChunks < 1 || f.UpstreamChunks > maxSegments {
		return f, errors.New("missing or unsupported manifest case")
	}
	if c.worker && (f.Origin != "synthetic" || f.ExpectedStatus != 200) {
		// This declares scope, not provenance. Reject non-synthetic labels
		// before opening the referenced input and golden wire descriptors.
		return f, errors.New("worker accepts only synthetic HTTP-200 fixtures")
	}
	switch f.UsageSource {
	case "reported":
		if f.ExpectedStatus != 200 || f.OutputTokens == nil || *f.OutputTokens <= 0 || *f.OutputTokens > 1<<53-1 {
			return f, errors.New("invalid reported token binding")
		}
	case "estimated", "none":
		if f.OutputTokens != nil || (f.ExpectedStatus == 429 && f.UsageSource != "none") {
			return f, errors.New("invalid nonreported token binding")
		}
	default:
		return f, errors.New("unsupported usage source")
	}
	report, err := readPinned(goldenPath, c.verified.goldenSHA, -1, maxMetadata)
	if err != nil {
		return f, fmt.Errorf("golden report: %w", err)
	}
	var g struct {
		SchemaVersion int          `json:"schemaVersion"`
		SourceRef     string       `json:"sourceRef"`
		Scope         string       `json:"scope"`
		ManifestSHA   string       `json:"fixtureManifestSha256"`
		Clock         int64        `json:"captureClockMs"`
		Cases         []goldenCase `json:"cases"`
	}
	if err := decodeBoundedJSON(report, &g); err != nil || g.SchemaVersion != 1 || g.SourceRef != oracleRef || g.Scope != oracleScope || g.Clock != oracleClock || g.ManifestSHA != c.verified.manifestSHA || len(g.Cases) != len(ids) {
		return f, errors.New("invalid golden or manifest/oracle binding")
	}
	for _, row := range g.Cases {
		if !ids[row.CaseID] || row.Comparison != nil {
			return f, errors.New("golden case missing, duplicate, or overridden")
		}
		delete(ids, row.CaseID)
		if row.CaseID == f.ID {
			f.golden = row
		}
	}
	if f.golden.Status != f.ExpectedStatus {
		return f, errors.New("golden outcome mismatch")
	}
	kind := strings.ToLower(strings.TrimSpace(strings.SplitN(f.golden.ContentType, ";", 2)[0]))
	if (f.ExpectedStatus == 429 && (kind != "application/json" || len(f.golden.Truncations) != 0 || f.golden.RawUsage != nil)) || (f.ExpectedStatus == 200 && (kind != "text/event-stream" || len(f.golden.Truncations) != 1 || f.golden.Truncations[0] == nil)) {
		return f, errors.New("invalid golden content type or truncation")
	}
	root := filepath.Dir(manifestPath)
	request, err := readDescriptor(root, f.Request, maxMetadata)
	if err != nil {
		return f, fmt.Errorf("request descriptor: %w", err)
	}
	f.opts = c.opts
	var requestObj map[string]any
	if err := decodeBoundedJSON(request, &requestObj); err != nil || requestObj == nil {
		return f, errors.New("invalid request JSON")
	}
	if err := requestOptions(request, &f.opts); err != nil {
		return f, err
	}
	if len(f.Tools) != 0 {
		f.opts.CustomTools = f.Tools
	}
	f.opts.Route, f.opts.Created, f.opts.ToolNames, f.opts.LiftAliases = f.Route, time.UnixMilli(g.Clock), f.Aliases, f.LiftAliases
	f.upstream, err = readDescriptor(root, f.Upstream, maxArtifact)
	if err != nil {
		return f, fmt.Errorf("upstream descriptor: %w", err)
	}
	sidecar, err := readDescriptor(root, f.Chunks, maxMetadata)
	if err != nil {
		return f, fmt.Errorf("chunks descriptor: %w", err)
	}
	if err := decodeBoundedJSON(sidecar, &f.segments); err != nil || len(f.segments) != f.UpstreamChunks {
		return f, errors.New("invalid chunk sidecar count")
	}
	left := len(f.upstream)
	for _, length := range f.segments {
		if length <= 0 || length > left {
			return f, errors.New("invalid chunk sidecar length")
		}
		left -= length
	}
	if left != 0 {
		return f, errors.New("chunk sidecar does not cover upstream fixture")
	}
	f.wire, err = readDescriptor(filepath.Dir(goldenPath), f.golden.Wire, maxArtifact)
	return f, err
}
