package supervisor

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestUnexpectedExitCancelsPrecommitButPreservesCommitted(t *testing.T) {
	a := newAdmission()
	pre, endPre, _ := a.enter(context.Background())
	committed, endCommitted, _ := a.enter(context.Background())
	if !a.commit(committed) {
		t.Fatal("commit before the crash failed")
	}
	a.stop(true)
	if pre.Err() == nil || a.commit(pre) {
		t.Fatal("precommit work survived the crash")
	}
	if committed.Err() != nil {
		t.Fatal("committed work was cancelled before the forced deadline")
	}
	if _, _, admitted := a.enter(context.Background()); admitted {
		t.Fatal("new work admitted during crash drain")
	}
	endPre()
	select {
	case <-a.done:
		t.Fatal("drain completed before the committed handler returned")
	default:
	}
	a.forceCancel()
	if committed.Err() == nil {
		t.Fatal("forced deadline did not cancel a committed stream")
	}
	endCommitted()
	select {
	case <-a.done:
	default:
		t.Fatal("drain did not finish")
	}
}

func TestPlannedDrainKeepsAdmittedRequestsAndReportsUnavailable(t *testing.T) {
	a := newAdmission()
	active, done, _ := a.enter(context.Background())
	defer done()
	a.stop(false)
	if active.Err() != nil || !a.commit(active) {
		t.Fatal("planned drain interrupted previously admitted work")
	}
	handler := a.wrap(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path != "/api/health" {
			t.Error("draining admission let public work reach the handler")
		}
		w.WriteHeader(http.StatusNoContent)
	}), func() bool { return false })
	for _, test := range []struct {
		method, path string
		want         int
	}{
		{http.MethodPost, "/v1/responses", http.StatusServiceUnavailable},
		{http.MethodOptions, "/api/health", http.StatusNoContent},
	} {
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, httptest.NewRequest(test.method, test.path, nil))
		if recorder.Code != test.want {
			t.Errorf("%s %s = %d; want %d", test.method, test.path, recorder.Code, test.want)
		}
	}
}
