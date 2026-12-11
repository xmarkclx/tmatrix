package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"tmatrix/internal/backend"
)

func TestServiceStartWaitsForIdleEngineExit(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "bridge.json")
	shutdown := make(chan struct{}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/shutdown" {
			var request map[string]bool
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil || !request["only_if_idle"] {
				t.Error("service setup requested an unguarded shutdown")
			}
			shutdown <- struct{}{}
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"status":"shutting_down"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"version":1,"max_workers":1,"running_workers":0}`))
	}))
	defer server.Close()
	record, _ := json.Marshal(map[string]any{"version": 1, "pid": os.Getpid(), "url": server.URL, "token": "test-token-for-local-engine"})
	if err := os.WriteFile(path, record, 0600); err != nil {
		t.Fatal(err)
	}
	calls := make(chan string, 4)
	control := func(args ...string) error {
		calls <- args[0]
		if args[0] == "start" {
			return os.WriteFile(path, record, 0600)
		}
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- startInstalledService(ctx, dir, control) }()
	select {
	case <-shutdown:
	case <-ctx.Done():
		t.Fatal("shutdown not requested")
	}
	select {
	case got := <-calls:
		t.Fatalf("changed the service before engine exited: %s", got)
	case err := <-done:
		t.Fatalf("returned before engine exited: %v", err)
	case <-time.After(150 * time.Millisecond):
	}
	if release, err := lockEngineStartup(dir); err == nil {
		release()
		t.Fatal("a new engine could start during service replacement")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("start never completed")
	}
	if stop, start := <-calls, <-calls; stop != "stop" || start != "start" {
		t.Fatalf("actions = %s, %s", stop, start)
	}
}

func TestServiceStartFailsClosed(t *testing.T) {
	for _, scenario := range []string{"stop fails", "invalid discovery", "busy engine", "start fails", "not ready"} {
		t.Run(scenario, func(t *testing.T) {
			dir := t.TempDir()
			if scenario == "invalid discovery" {
				if err := os.WriteFile(filepath.Join(dir, "bridge.json"), []byte("invalid"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if scenario == "busy engine" {
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.Method != http.MethodGet {
						t.Error("service setup tried to stop the busy engine")
					}
					_, _ = w.Write([]byte(`{"version":1,"max_workers":1,"running_workers":1}`))
				}))
				defer server.Close()
				record, _ := json.Marshal(map[string]any{"version": 1, "pid": os.Getpid(), "url": server.URL, "token": "test-token-for-local-engine"})
				if err := os.WriteFile(filepath.Join(dir, "bridge.json"), record, 0600); err != nil {
					t.Fatal(err)
				}
			}
			var calls []string
			control := func(args ...string) error {
				calls = append(calls, args[0])
				if (scenario == "stop fails" && args[0] == "stop") || (scenario == "start fails" && args[0] == "start") {
					return errors.New("systemd failure")
				}
				return nil
			}
			ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
			defer cancel()
			err := startInstalledService(ctx, dir, control)
			if err == nil {
				t.Fatal("reported success")
			}
			if scenario == "busy engine" && !errors.Is(err, backend.ErrUpgradeBusy) {
				t.Fatalf("busy service setup returned %v", err)
			}
			want := []string{"stop"}
			if scenario == "invalid discovery" || scenario == "busy engine" {
				want = nil
			}
			if scenario == "start fails" || scenario == "not ready" {
				want = append(want, "start")
			}
			if !reflect.DeepEqual(calls, want) {
				t.Fatalf("commands = %v, want %v", calls, want)
			}
		})
	}
}
