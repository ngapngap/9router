package supervisor

import (
	"context"
	"net/http"
	"sync"
)

type admissionKey struct{}

type requestState struct {
	owner     *admission
	cancel    context.CancelFunc
	committed bool
}

// Admission owns the race between public commitment and loss of Node policy.
// Draining denies new work; a crash additionally invalidates every noncommitted
// request, including inline Node responses for which Go cannot finish the wire.
type admission struct {
	mu      sync.Mutex
	stopped bool
	crashed bool
	active  map[*requestState]struct{}
	done    chan struct{}
}

func newAdmission() *admission {
	return &admission{active: make(map[*requestState]struct{}), done: make(chan struct{})}
}

func (a *admission) enter(ctx context.Context) (context.Context, func(), bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.stopped {
		return nil, nil, false
	}
	ctx, cancel := context.WithCancel(ctx)
	state := &requestState{owner: a, cancel: cancel}
	a.active[state] = struct{}{}
	return context.WithValue(ctx, admissionKey{}, state), func() {
		cancel()
		a.mu.Lock()
		defer a.mu.Unlock()
		delete(a.active, state)
		a.finishIfIdle()
	}, true
}

func (a *admission) commit(ctx context.Context) bool {
	state, _ := ctx.Value(admissionKey{}).(*requestState)
	if state == nil || state.owner != a {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if _, active := a.active[state]; !active || a.crashed || ctx.Err() != nil {
		return false
	}
	state.committed = true
	return true
}

func (a *admission) finishIfIdle() {
	if a.stopped && len(a.active) == 0 {
		select {
		case <-a.done:
		default:
			close(a.done)
		}
	}
}

func (a *admission) stop(crashed bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.stopped = true
	if crashed {
		a.crashed = true
		for state := range a.active {
			if !state.committed {
				state.cancel()
			}
		}
	}
	a.finishIfIdle()
}

func (a *admission) forceCancel() {
	a.mu.Lock()
	defer a.mu.Unlock()
	for state := range a.active {
		state.cancel()
	}
}

func (a *admission) wrap(next http.Handler, ready func() bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Keep the health endpoint callable while admission is closed so its
		// composite result can report 503 (and its OPTIONS stays 204).
		if r.URL.Path == "/api/health" && (r.Method == http.MethodGet || r.Method == http.MethodOptions) {
			next.ServeHTTP(w, r)
			return
		}
		if ready() {
			ctx, leave, ok := a.enter(r.Context())
			if ok {
				defer leave()
				next.ServeHTTP(w, r.WithContext(ctx))
				return
			}
		}
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"message":"Service unavailable","type":"server_error","code":"service_unavailable"}}`))
	})
}
