// Package update delegates release installation to the published installer so
// checksum verification, immutable bundles and idle-only upgrades share one path.
package update

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"

	"tmatrix/internal/app"
	"tmatrix/internal/backend"
	"tmatrix/internal/config"
)

const installerURL = "https://github.com/xmarkclx/tmatrix/releases/latest/download/install.sh"
const maxInstallerSize = 1024 * 1024

// BusyExitCode is passed from upgrade prepare through the release installer.
const BusyExitCode = 75
const installerCutoverFailed = 76

func Run(prefix string, stdin io.Reader, stdout, stderr io.Writer) error {
	return run(prefix, modeIdle, stdin, stdout, stderr)
}

func RunWhenIdle(prefix string, stdin io.Reader, stdout, stderr io.Writer) error {
	return run(prefix, modeWhenIdle, stdin, stdout, stderr)
}

// RunForce kills the daemon and every active worker, clears stale engine and
// pending-update state, installs the latest release and restarts the service.
// Interrupted tasks resume through startup conversation recovery.
func RunForce(prefix string, stdin io.Reader, stdout, stderr io.Writer) error {
	return run(prefix, modeForce, stdin, stdout, stderr)
}

type mode int

const (
	modeIdle mode = iota
	modeWhenIdle
	modeForce
)

func run(prefix string, mode mode, stdin io.Reader, stdout, stderr io.Writer) error {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		return errors.New("tmatrix update supports Linux and macOS; for live workers on Windows, run tmatrix update inside WSL")
	}
	if prefix == "" {
		executable, err := os.Executable()
		if err != nil {
			return fmt.Errorf("locate TMatrix executable: %w", err)
		}
		// macOS may report the CLI symlink rather than the immutable bundle.
		if resolved, err := filepath.EvalSymlinks(executable); err == nil {
			executable = resolved
		}
		home, err := os.UserHomeDir()
		if err != nil {
			return fmt.Errorf("locate home directory: %w", err)
		}
		prefix = installPrefix(executable, os.Getenv("TMATRIX_PREFIX"), home)
	}
	if !filepath.IsAbs(prefix) {
		return errors.New("update prefix must be an absolute path")
	}
	dir, err := config.DefaultDir()
	if err != nil {
		return err
	}
	switch mode {
	case modeForce:
		return runForce(dir, prefix, forceStop, installerFetch, stdin, stdout, stderr)
	case modeWhenIdle:
		return runWhenIdle(dir, prefix, checkIdle, func(prefix string) error {
			return installAndRecover(dir, prefix, stdin, stdout, stderr)
		}, stdout)
	}
	if err := checkIdle(context.Background(), dir); err != nil {
		return err
	}
	return installLatest(prefix, stdin, stdout, stderr)
}

func checkIdle(ctx context.Context, dir string) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return app.CheckUpgradeIdle(ctx, dir)
}

func installLatest(prefix string, stdin io.Reader, stdout, stderr io.Writer) error {
	if _, err := exec.LookPath("sh"); err != nil {
		return errors.New("tmatrix update requires sh on PATH")
	}
	script, err := installerFetch(stdout)
	if err != nil {
		return err
	}
	announceInstall(stdout, prefix)
	return runInstaller(script, prefix, stdin, stdout, stderr)
}

func announceInstall(stdout io.Writer, prefix string) {
	fmt.Fprintf(stdout, "Installing the latest release into %s. Downloading the release and its dependencies can take a minute; keep this command open.\n", prefix)
}

func installerFetch(stdout io.Writer) ([]byte, error) {
	fmt.Fprintln(stdout, "Downloading the TMatrix installer…")
	return downloadInstaller(installerClient(), installerURL)
}

func forceStop(dir string, stdout io.Writer) error {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	return app.ForceStop(ctx, dir, stdout)
}

// runForce downloads the installer before stopping anything, so a network
// failure leaves workers running. A failed install restarts the old service.
func runForce(dir, prefix string, stop func(string, io.Writer) error, fetch func(io.Writer) ([]byte, error), stdin io.Reader, stdout, stderr io.Writer) error {
	if _, err := exec.LookPath("sh"); err != nil {
		return errors.New("tmatrix update requires sh on PATH")
	}
	script, err := fetch(stdout)
	if err != nil {
		return err
	}
	if err := CancelPending(dir); err != nil {
		return fmt.Errorf("clear scheduled update: %w", err)
	}
	fmt.Fprintln(stdout, "Force update: stopping the daemon and all active workers…")
	if err := stop(dir, stdout); err != nil {
		return fmt.Errorf("force stop: %w", err)
	}
	announceInstall(stdout, prefix)
	err = runInstaller(script, prefix, stdin, stdout, stderr)
	if err == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	fmt.Fprintln(stdout, "Installation failed; restarting the previous TMatrix service…")
	if startErr := (&app.Service{Dir: dir}).StartConsole(ctx); startErr != nil {
		return errors.Join(err, fmt.Errorf("restart the previous service: %w", startErr))
	}
	return err
}

func installerClient() *http.Client {
	return &http.Client{
		Timeout: time.Minute,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if req.URL.Scheme != "https" {
				return errors.New("installer redirect must use HTTPS")
			}
			if len(via) >= 10 {
				return errors.New("too many installer redirects")
			}
			return nil
		},
	}
}

func installPrefix(executable, override, home string) string {
	if override != "" {
		return override
	}
	// The installer owns <prefix>/lib/tmatrix/releases/<unique-bundle>/tmatrix.
	// Development binaries fall back to ~/.local rather than modifying a checkout.
	bundle := filepath.Dir(executable)
	releases := filepath.Dir(bundle)
	project := filepath.Dir(releases)
	lib := filepath.Dir(project)
	if filepath.Base(executable) == "tmatrix" && filepath.Base(releases) == "releases" && filepath.Base(project) == "tmatrix" && filepath.Base(lib) == "lib" {
		return filepath.Dir(lib)
	}
	return filepath.Join(home, ".local")
}

func downloadInstaller(client *http.Client, url string) ([]byte, error) {
	response, err := client.Get(url)
	if err != nil {
		return nil, fmt.Errorf("download update installer: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("download update installer: HTTP %d", response.StatusCode)
	}
	script, err := io.ReadAll(io.LimitReader(response.Body, maxInstallerSize+1))
	if err != nil {
		return nil, fmt.Errorf("read update installer: %w", err)
	}
	if len(script) == 0 || len(script) > maxInstallerSize {
		return nil, errors.New("update installer is empty or exceeds 1 MiB")
	}
	return script, nil
}

func runInstaller(script []byte, prefix string, stdin io.Reader, stdout, stderr io.Writer) error {
	dir, err := os.MkdirTemp("", "tmatrix-update-")
	if err != nil {
		return fmt.Errorf("create update directory: %w", err)
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "install.sh")
	if err := os.WriteFile(path, script, 0600); err != nil {
		return fmt.Errorf("save update installer: %w", err)
	}
	// Pass literal arguments rather than interpolating paths into shell source.
	// The installer rechecks idle state before replacing the installation.
	command := exec.Command("sh", path, "--repo", "xmarkclx/tmatrix", "--version", "latest", "--prefix", prefix)
	command.Stdin, command.Stdout, command.Stderr = stdin, stdout, stderr
	if err := command.Run(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() == BusyExitCode {
			return backend.ErrUpgradeBusy
		}
		return fmt.Errorf("update installer failed or was deferred; inspect tmatrix status before retrying: %w", err)
	}
	return nil
}
