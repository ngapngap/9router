package pipe

import (
	"encoding/hex"
	"os"
	"regexp"
	"strings"
	"testing"
)

// The earlier f8e2f106 oracle predates same-format [DONE] dedup and is historical only.
const pinnedOracleRef = "15e4e8d74f571d433b42c2b8ce4c128e43235f31"
const oracleScope = "in-memory post-P1 Node stream oracle; not quota, DB, policy, HTTP, or timed benchmark evidence"

var goldenApprovalPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,120}$`)
var goldenCasePattern = regexp.MustCompile(`^[a-z][a-z0-9-]{0,79}$`)
var goldenArtifactPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)

type oracleRegression struct {
	ApprovalRef string `json:"approvalRef"`
	ReceiptSHA  string `json:"receiptSha256"`
	ReportSHA   string `json:"vitestReportSha256"`
}

type parityInput struct {
	fixtures, goldens, evidence, oracle, integration string
	fixturesSHA, goldensSHA, receiptSHA              string
}

func isHexPin(s string, bytes int) bool {
	if len(s) != 2*bytes || strings.ToLower(s) != s {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func parityEnvironment(t *testing.T) parityInput {
	t.Helper()
	p := parityInput{
		fixtures: os.Getenv("PIPE_FIXTURES_DIR"), goldens: os.Getenv("PIPE_GOLDENS_DIR"), evidence: os.Getenv("PIPE_ORACLE_EVIDENCE_DIR"),
		oracle: os.Getenv("PIPE_ORACLE_REF"), integration: os.Getenv("PIPE_INTEGRATION_REF"), fixturesSHA: os.Getenv("PIPE_FIXTURES_SHA256"),
		goldensSHA: os.Getenv("PIPE_GOLDENS_SHA256"), receiptSHA: os.Getenv("PIPE_ORACLE_RECEIPT_SHA256"),
	}
	if p == (parityInput{}) {
		t.Skip("set the approved fixture/golden/evidence directories and pins for Node parity")
	}
	if p.fixtures == "" || p.goldens == "" || p.evidence == "" || p.oracle != pinnedOracleRef || !isHexPin(p.integration, 20) || !isHexPin(p.fixturesSHA, 32) || !isHexPin(p.goldensSHA, 32) || !isHexPin(p.receiptSHA, 32) {
		t.Fatal("all approved Node parity inputs and full lowercase pins are required")
	}
	return p
}

// Repeat the oracle's assertion-level checks so the parity command cannot use
// a digest-like string in place of the actual passing, reviewed Vitest report.
func verifyOracleRegressions(t *testing.T, p parityInput, r oracleRegression) {
	t.Helper()
	if r.ReceiptSHA != p.receiptSHA || !isHexPin(r.ReportSHA, 32) || !goldenApprovalPattern.MatchString(r.ApprovalRef) {
		t.Fatal("golden report does not bind reviewed P1 evidence")
	}
	var receipt struct {
		SchemaVersion int        `json:"schemaVersion"`
		SourceRef     string     `json:"sourceRef"`
		ExitCode      *int       `json:"exitCode"`
		ApprovalRef   string     `json:"approvalRef"`
		Report        goldenFile `json:"vitestReport"`
	}
	b := goldenPinned(t, p.evidence, "regression-receipt.json", p.receiptSHA)
	goldenJSON(t, b, &receipt)
	if receipt.SchemaVersion != 1 || receipt.SourceRef != p.oracle || receipt.ExitCode == nil || *receipt.ExitCode != 0 || receipt.ApprovalRef != r.ApprovalRef || receipt.Report.SHA256 != r.ReportSHA {
		t.Fatal("invalid reviewed P1 receipt")
	}
	var report struct {
		Success      bool `json:"success"`
		FailedTests  *int `json:"numFailedTests"`
		FailedSuites *int `json:"numFailedTestSuites"`
		Results      []struct {
			Name       string                           `json:"name"`
			Status     string                           `json:"status"`
			Assertions []struct{ Title, Status string } `json:"assertionResults"`
		} `json:"testResults"`
	}
	goldenJSON(t, goldenHashed(t, p.evidence, receipt.Report), &report)
	if !report.Success || report.FailedTests == nil || *report.FailedTests != 0 || report.FailedSuites == nil || *report.FailedSuites != 0 {
		t.Fatal("P1 Vitest evidence is missing or failed")
	}
	for path, titles := range requiredOracleAssertions {
		matches := 0
		for _, test := range report.Results {
			name := strings.ReplaceAll(test.Name, "\\", "/")
			if name != path && !strings.HasSuffix(name, "/"+path) {
				continue
			}
			matches++
			if test.Status != "passed" {
				t.Fatalf("missing passing oracle suite: %s", path)
			}
			for _, title := range titles {
				count := 0
				for _, test := range test.Assertions {
					if test.Title == title {
						if test.Status != "passed" {
							t.Fatalf("oracle assertion did not pass: %s", path)
						}
						count++
					}
				}
				if count != 1 {
					t.Fatalf("expected one passing oracle assertion: %s", path)
				}
			}
		}
		if matches != 1 {
			t.Fatalf("expected one passing oracle suite: %s", path)
		}
	}
}

var requiredOracleAssertions = map[string][]string{
	"tests/unit/passthrough-single-done.test.js": {
		"drops a duplicate [DONE] in the same upstream chunk",
		"drops a duplicate [DONE] split across upstream chunks",
		"keeps trailing usage and other frames in order after duplicate [DONE]",
		"drops a duplicate [DONE] left in the EOF buffer",
		"emits the sentinel itself when upstream never sent one",
	},
	"tests/unit/autoclaw-queue-refusal.test.js": {
		"turns a 200 queue stream into a 429 rate limit",
		"replays the outstanding first read exactly once when it resolves just after the deadline",
		"inspects only 16 KiB, replaying a UTF-8 code point across the cap and every suffix byte",
		"replays the prefix and surfaces a peek read failure instead of successful EOF",
	},
	"tests/unit/autoclaw-attempt-refresh.test.js": {
		"refreshes B's 401 exactly once even when concurrent account A is queued",
		"does not refresh a pay-view 403 on the current attempt",
	},
	"tests/unit/stream-raw-accounting-53.test.js": {
		"reports provider counts, bills raw cache-inclusive counts, and buffers only the finish frame",
		"stores and bills a labelled raw estimate while the wire carries its own buffered copy",
		"uses a late reported trailer rather than folding it into an earlier wire estimate",
	},
}
