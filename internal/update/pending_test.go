//go:build linux || darwin

package update

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"tmatrix/internal/backend"
)

func TestWhenIdle(t *testing.T) {
	for _, tc := range []struct {
		name       string
		idleErr    error
		installErr error
		wantCalls  int
		wantQueued bool
	}{
		{name: "busy", idleErr: backend.ErrUpgradeBusy, wantQueued: true},
		{name: "idle", wantCalls: 1},
		{name: "became busy during install", installErr: backend.ErrUpgradeBusy, wantCalls: 1, wantQueued: true},
		{name: "installer failure", installErr: errors.New("offline"), wantCalls: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			prefix := filepath.Join(dir, "custom prefix")
			idle := func(context.Context, string) error { return tc.idleErr }
			calls := 0
			install := func(got string) error {
				if got != prefix {
					t.Fatalf("install prefix = %q, want %q", got, prefix)
				}
				calls++
				return tc.installErr
			}
			var output bytes.Buffer
			err := runWhenIdle(dir, prefix, idle, install, &output)
			if calls != tc.wantCalls || (err != nil) != (tc.installErr != nil && !tc.wantQueued) {
				t.Fatalf("install calls = %d, error = %v", calls, err)
			}
			path := filepath.Join(dir, pendingFilename)
			if !tc.wantQueued {
				if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("unexpected request: %v", err)
				}
				return
			}
			request := loadRequest(t, dir)
			if request.ID == "" || request.Prefix != prefix || !request.RetryAfter.IsZero() {
				t.Fatalf("unexpected request: %+v", request)
			}
			info, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			if info.Mode().Perm() != 0600 || !strings.Contains(output.String(), "Update scheduled") {
				t.Fatalf("mode = %o, output = %q", info.Mode().Perm(), output.String())
			}
			busy := func(context.Context, string) error { return backend.ErrUpgradeBusy }
			if err := runWhenIdle(dir, "/", busy, install, io.Discard); err != nil {
				t.Fatal(err)
			}
			if got := loadRequest(t, dir); got != request || calls != tc.wantCalls {
				t.Fatalf("second scheduling changed request or started installer: %+v, %d calls", got, calls)
			}
		})
	}
}

func TestDaemonUpdateTick(t *testing.T) {
	for _, tc := range []struct {
		name       string
		busy       bool
		installErr error
	}{
		{name: "idle"},
		{name: "busy", busy: true},
		{name: "atomic idle check busy", installErr: backend.ErrUpgradeBusy},
		{name: "installer failure", installErr: errors.New("offline")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			prefix := filepath.Join(dir, "custom")
			now := time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC)
			clock := func() time.Time { return now }
			probes, attempts := 0, 0
			idle := func(context.Context, string) error {
				probes++
				if tc.busy {
					return backend.ErrUpgradeBusy
				}
				return nil
			}
			var installResult error
			launch := func(_ context.Context, dir string) error {
				installResult = applyPending(dir, clock, idle, func(got string) error {
					if got != prefix {
						t.Fatalf("install prefix = %q, want %q", got, prefix)
					}
					attempts++
					return tc.installErr
				})
				return nil
			}
			runTick := func() {
				t.Helper()
				if err := tick(context.Background(), dir, now, idle, launch); err != nil {
					t.Fatal(err)
				}
			}
			runTick()
			if probes != 0 {
				t.Fatal("daemon probed engine without a pending request")
			}
			request := pendingRequest{ID: "request", Prefix: prefix}
			if err := writePending(dir, request); err != nil {
				t.Fatal(err)
			}
			runTick()
			switch {
			case tc.busy:
				if attempts != 0 || loadRequest(t, dir) != request {
					t.Fatal("busy tick started installer or changed request")
				}
			case tc.installErr == nil:
				if attempts != 1 || loadRequest(t, dir).ID != "" {
					t.Fatal("successful installer did not clear request")
				}
			case errors.Is(tc.installErr, backend.ErrUpgradeBusy):
				if attempts != 1 || installResult != nil || loadRequest(t, dir) != request {
					t.Fatal("atomic busy result lost or delayed the request")
				}
				now = now.Add(checkInterval)
				runTick()
				if attempts != 2 {
					t.Fatal("atomic busy result prevented retry on next tick")
				}
			default:
				request.RetryAfter = now.Add(30 * time.Minute)
				if attempts != 1 || !errors.Is(installResult, tc.installErr) || loadRequest(t, dir) != request {
					t.Fatal("installer failure did not save retry deadline and return an error to log")
				}
				previousProbes := probes
				now = request.RetryAfter.Add(-time.Second)
				runTick()
				if attempts != 1 || probes != previousProbes {
					t.Fatal("backoff still probed the engine or ran the installer")
				}
				now = request.RetryAfter
				runTick()
				if attempts != 2 {
					t.Fatal("installer did not retry after backoff")
				}
			}
		})
	}
}

func TestCancelDoesNotLetRunningAttemptClearNewRequest(t *testing.T) {
	dir := t.TempDir()
	request := pendingRequest{ID: "first", Prefix: dir}
	if err := writePending(dir, request); err != nil {
		t.Fatal(err)
	}
	if status, err := PendingStatus(dir); err != nil || status != "Update pending: installs when workers are idle" {
		t.Fatalf("status = %q, error = %v", status, err)
	}
	idle := func(context.Context, string) error { return nil }
	busy := func(context.Context, string) error { return backend.ErrUpgradeBusy }
	err := applyPending(dir, time.Now, idle, func(string) error {
		if err := CancelPending(dir); err != nil {
			t.Fatal(err)
		}
		if status, err := PendingStatus(dir); err != nil || status != "" {
			t.Fatalf("canceled status = %q, error = %v", status, err)
		}
		return runWhenIdle(dir, dir, busy, nil, io.Discard)
	})
	if err != nil {
		t.Fatal(err)
	}
	if next := loadRequest(t, dir); next.ID == "" || next.ID == request.ID {
		t.Fatalf("new request did not survive earlier attempt: %+v", next)
	}
	for range 2 {
		if err := CancelPending(dir); err != nil {
			t.Fatal(err)
		}
	}
	if got := loadRequest(t, dir); got.ID != "" {
		t.Fatalf("cancel retained request: %+v", got)
	}
}

func TestInstallerBusyExitCanRetryNextTick(t *testing.T) {
	if err := runInstaller(verifiedRelease{tag: "v1.2.3", installer: []byte("exit 75\n")}, t.TempDir(), nil, io.Discard, io.Discard); !errors.Is(err, backend.ErrUpgradeBusy) {
		t.Fatalf("exit 75 mapped to %v", err)
	}
}

func TestServiceLaunchUsesTransientUnitAndSavedConfigDir(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("systemd is Linux only")
	}
	root := t.TempDir()
	dir := filepath.Join(root, "other config", "tmatrix")
	output := filepath.Join(root, "systemd-run-args")
	t.Setenv("PATH", root)
	t.Setenv("INVOCATION_ID", "test-invocation")
	t.Setenv("TMATRIX_TEST_SYSTEMD_ARGS", output)
	if err := os.WriteFile(filepath.Join(root, "systemd-run"), []byte("#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$TMATRIX_TEST_SYSTEMD_ARGS\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := launchPending(context.Background(), dir); err != nil {
		t.Fatal(err)
	}
	args, err := os.ReadFile(output)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"--user", "--service-type=exec", "--setenv=XDG_CONFIG_HOME=" + filepath.Dir(dir), "upgrade\napply-pending"} {
		if !strings.Contains("\n"+string(args), "\n"+want+"\n") {
			t.Fatalf("transient launch is missing %q", want)
		}
	}
	if strings.Contains(string(args), "--scope\n") || strings.Contains(string(args), "--wait\n") || strings.Contains(string(args), "--pipe\n") {
		t.Fatal("installer launch depends on the original daemon")
	}
}

func loadRequest(t *testing.T, dir string) pendingRequest {
	t.Helper()
	request, err := readPending(dir)
	if err != nil {
		t.Fatal(err)
	}
	return request
}
