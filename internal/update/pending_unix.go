//go:build linux || darwin

package update

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"tmatrix/internal/config"
)

var errAttemptRunning = errors.New("an update attempt is already running")

func withStateLock(dir string, run func() error) error {
	return withLock(dir, "pending-update.lock", syscall.LOCK_EX, run)
}

func withAttemptLock(dir string, run func() error) error {
	return withLock(dir, "pending-update-attempt.lock", syscall.LOCK_EX|syscall.LOCK_NB, run)
}

func withLock(dir, name string, mode int, run func() error) error {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	file, err := os.OpenFile(filepath.Join(dir, name), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer file.Close()
	for {
		err := syscall.Flock(int(file.Fd()), mode)
		switch {
		case err == nil:
			return run()
		case errors.Is(err, syscall.EWOULDBLOCK):
			return errAttemptRunning
		case !errors.Is(err, syscall.EINTR):
			return err
		}
	}
}

func launchPending(ctx context.Context, dir string) error {
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	env := []string{}
	if runtime.GOOS == "linux" && filepath.Base(dir) == "tmatrix" {
		// The installed unit passes --config-dir even if its manager lacks XDG_CONFIG_HOME.
		env = append(env, "XDG_CONFIG_HOME="+filepath.Dir(dir))
	} else if defaultDir, err := config.DefaultDir(); err != nil || filepath.Clean(defaultDir) != dir {
		return errors.New("the installer requires the default TMatrix configuration directory")
	}
	if runtime.GOOS == "linux" && os.Getenv("INVOCATION_ID") != "" {
		// A new session alone cannot escape systemd's service cgroup.
		ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		args := []string{"--user", "--collect", "--quiet", "--service-type=exec", "--property=UMask=0077", "--property=SyslogIdentifier=tmatrix-pending-update"}
		for _, key := range []string{"HOME", "PATH", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "TMATRIX_CLAUDE_PATH", "TMATRIX_AGY_PATH", "TMATRIX_USAGE_SOURCE_ID", "XDG_STATE_HOME"} {
			if value, ok := os.LookupEnv(key); ok {
				env = append(env, key+"="+value)
			}
		}
		for _, value := range env {
			args = append(args, "--setenv="+value)
		}
		args = append(args, "--", executable, "upgrade", "apply-pending")
		output, err := exec.CommandContext(ctx, "systemd-run", args...).CombinedOutput()
		if err != nil {
			return fmt.Errorf("systemd-run: %w: %s", err, strings.TrimSpace(string(output)))
		}
		return nil
	}

	log, err := os.OpenFile(filepath.Join(dir, "pending-update.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer log.Close()
	cmd := exec.Command(executable, "upgrade", "apply-pending")
	cmd.Env = append(os.Environ(), env...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	cmd.Stderr = log
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
