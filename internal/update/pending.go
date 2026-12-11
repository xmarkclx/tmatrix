package update

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"tmatrix/internal/app"
	"tmatrix/internal/backend"
)

const (
	pendingFilename = "pending-update.json"
	pendingStatus   = "Update pending: installs when workers are idle"
	checkInterval   = 20 * time.Second
	retryDelay      = 30 * time.Minute
)

type pendingRequest struct {
	ID         string    `json:"id"`
	Prefix     string    `json:"prefix"`
	RetryAfter time.Time `json:"retry_after"`
}

type idleCheck func(context.Context, string) error

func PendingStatus(dir string) (string, error) {
	_, err := os.Stat(filepath.Join(dir, pendingFilename))
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return pendingStatus, nil
}

func CancelPending(dir string) error {
	if status, err := PendingStatus(dir); err != nil || status == "" {
		return err
	}
	return withStateLock(dir, func() error { return removePending(dir) })
}

func runWhenIdle(dir, prefix string, idle idleCheck, install func(string) error, output io.Writer) error {
	queue := func() error {
		if err := withStateLock(dir, func() error {
			current, err := readPending(dir)
			if err != nil || current.ID != "" {
				return err
			}
			return writePending(dir, pendingRequest{ID: rand.Text(), Prefix: prefix})
		}); err != nil {
			return err
		}
		fmt.Fprintln(output, "Update scheduled. TMatrix will install it as soon as the workers finish.")
		return nil
	}
	err := idle(context.Background(), dir)
	if errors.Is(err, backend.ErrUpgradeBusy) {
		return queue()
	}
	if err != nil {
		return err
	}
	err = withAttemptLock(dir, func() error {
		request, err := readPending(dir)
		if err != nil {
			return err
		}
		if request.ID != "" {
			if time.Now().Before(request.RetryAfter) {
				fmt.Fprintln(output, "The scheduled update will retry after its current backoff.")
				return nil
			}
			return installPending(dir, request, time.Now, install)
		}
		err = install(prefix)
		if errors.Is(err, backend.ErrUpgradeBusy) {
			return queue()
		}
		return err
	})
	if errors.Is(err, errAttemptRunning) {
		fmt.Fprintln(output, "A TMatrix update is already running.")
		return nil
	}
	return err
}

// WatchPending starts the installer outside the daemon's service lifetime.
func WatchPending(ctx context.Context, dir string, log io.Writer) {
	ticker := time.NewTicker(checkInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := tick(ctx, dir, time.Now(), checkIdle, launchPending); err != nil && ctx.Err() == nil {
				fmt.Fprintf(log, "Pending TMatrix update: %v\n", err)
			}
		}
	}
}

func tick(ctx context.Context, dir string, now time.Time, idle idleCheck, launch func(context.Context, string) error) error {
	request, err := readPending(dir)
	if err != nil || request.ID == "" || now.Before(request.RetryAfter) {
		return err
	}
	if err := idle(ctx, dir); err != nil {
		return nil
	}
	if err := launch(ctx, dir); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		_, saveErr := changePending(dir, request, now.Add(retryDelay), false)
		return errors.Join(fmt.Errorf("cannot start installer, retry in 30 minutes: %w", err), saveErr)
	}
	return nil
}

// ApplyPending is the detached installer's entry point. It owns the request
// through completion, even if setup replaces the daemon that launched it.
func ApplyPending(dir string, stdout, stderr io.Writer) error {
	return applyPending(dir, time.Now, checkIdle, func(prefix string) error {
		return installAndRecover(dir, prefix, nil, stdout, stderr)
	})
}

func installAndRecover(dir, prefix string, stdin io.Reader, stdout, stderr io.Writer) error {
	err := installLatest(prefix, stdin, stdout, stderr)
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != installerCutoverFailed {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if startErr := (&app.Service{Dir: dir}).StartConsole(ctx); startErr != nil {
		return errors.Join(err, fmt.Errorf("restart the service after failed installation: %w", startErr))
	}
	return err
}

func applyPending(dir string, now func() time.Time, idle idleCheck, install func(string) error) error {
	err := withAttemptLock(dir, func() error {
		request, err := readPending(dir)
		if err != nil || request.ID == "" || now().Before(request.RetryAfter) {
			return err
		}
		if err := idle(context.Background(), dir); err != nil {
			return nil
		}
		return installPending(dir, request, now, install)
	})
	if errors.Is(err, errAttemptRunning) {
		return nil
	}
	return err
}

func installPending(dir string, request pendingRequest, now func() time.Time, install func(string) error) error {
	// Record a retry deadline before installing in case the machine reboots mid-install.
	started := now().Add(retryDelay)
	updated, err := changePending(dir, request, started, false)
	if err != nil || !updated {
		return err
	}
	err = install(request.Prefix)
	switch {
	case err == nil:
		_, err = changePending(dir, request, time.Time{}, true)
		return err
	case errors.Is(err, backend.ErrUpgradeBusy):
		_, err = changePending(dir, request, time.Time{}, false)
		return err
	default:
		_, saveErr := changePending(dir, request, now().Add(retryDelay), false)
		return errors.Join(fmt.Errorf("installer failed, retry in 30 minutes: %w", err), saveErr)
	}
}

func changePending(dir string, expected pendingRequest, retryAfter time.Time, remove bool) (bool, error) {
	updated := false
	err := withStateLock(dir, func() error {
		current, err := readPending(dir)
		if err != nil || current.ID != expected.ID {
			return err
		}
		updated = true
		if remove {
			return removePending(dir)
		}
		current.RetryAfter = retryAfter
		return writePending(dir, current)
	})
	return updated, err
}

func readPending(dir string) (pendingRequest, error) {
	var request pendingRequest
	data, err := os.ReadFile(filepath.Join(dir, pendingFilename))
	if errors.Is(err, os.ErrNotExist) {
		return request, nil
	}
	if err != nil {
		return request, err
	}
	if err := json.Unmarshal(data, &request); err != nil || request.ID == "" || !filepath.IsAbs(request.Prefix) {
		return pendingRequest{}, errors.New("invalid pending update request")
	}
	return request, nil
}

func writePending(dir string, request pendingRequest) error {
	file, err := os.CreateTemp(dir, ".pending-update-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	writeErr := json.NewEncoder(file).Encode(request)
	if writeErr == nil {
		writeErr = file.Sync()
	}
	closeErr := file.Close()
	if err := errors.Join(writeErr, closeErr); err != nil {
		return err
	}
	return os.Rename(file.Name(), filepath.Join(dir, pendingFilename))
}

func removePending(dir string) error {
	err := os.Remove(filepath.Join(dir, pendingFilename))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
