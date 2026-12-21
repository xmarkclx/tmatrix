// Package update delegates release installation to the published installer so
// checksum verification, immutable bundles and idle-only upgrades share one path.
// The installer runs only after the release's signed checksums authenticate it.
package update

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"time"

	"tmatrix/internal/app"
	"tmatrix/internal/backend"
	"tmatrix/internal/config"
	"tmatrix/internal/update/releasesig"
)

const releaseRepo = "xmarkclx/tmatrix"
const maxInstallerSize = 1024 * 1024
const maxChecksumsSize = 64 * 1024
const maxSignatureSize = 1024
const maxReleaseInfoSize = 4 * 1024 * 1024

var releaseTag = regexp.MustCompile(`^v?[0-9]+\.[0-9]+\.[0-9]+(?:[-.][A-Za-z0-9.-]+)?$`)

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
	release, err := installerFetch(stdout)
	if err != nil {
		return err
	}
	announceInstall(stdout, prefix, release.tag)
	return runInstaller(release, prefix, stdin, stdout, stderr)
}

func announceInstall(stdout io.Writer, prefix, tag string) {
	fmt.Fprintf(stdout, "Installing release %s into %s. Downloading the release and its dependencies can take a minute; keep this command open.\n", tag, prefix)
}

func installerFetch(stdout io.Writer) (verifiedRelease, error) {
	fmt.Fprintln(stdout, "Downloading and verifying the TMatrix installer…")
	return officialSource().fetch()
}

// releaseSource names where releases come from and which key signs them.
// Tests substitute a local server and a test key.
type releaseSource struct {
	client       *http.Client
	latestURL    string // GitHub API document naming the latest published tag
	downloadBase string // assets are at <downloadBase>/<tag>/<name>
	publicKey    ed25519.PublicKey
}

func officialSource() releaseSource {
	return releaseSource{
		client:       installerClient(),
		latestURL:    "https://api.github.com/repos/" + releaseRepo + "/releases/latest",
		downloadBase: "https://github.com/" + releaseRepo + "/releases/download",
		publicKey:    releasesig.Official(),
	}
}

// verifiedRelease holds one tag's installer and the signed checksums that
// authenticate it. install.sh reuses these checksums instead of refetching.
type verifiedRelease struct {
	tag       string
	installer []byte
	checksums []byte
	signature []byte
}

// fetch resolves "latest" once, then downloads every asset from that tag, so a
// release published mid-update cannot mix files from two versions.
func (s releaseSource) fetch() (verifiedRelease, error) {
	info, err := downloadAccepting(s.client, s.latestURL, "application/vnd.github+json", maxReleaseInfoSize, "latest release information")
	if err != nil {
		return verifiedRelease{}, err
	}
	var latest struct {
		TagName string `json:"tag_name"`
	}
	if err := json.Unmarshal(info, &latest); err != nil || !releaseTag.MatchString(latest.TagName) {
		return verifiedRelease{}, errors.New("latest release has no valid version tag")
	}
	release := verifiedRelease{tag: latest.TagName}
	base := s.downloadBase + "/" + release.tag + "/"
	if release.installer, err = download(s.client, base+"install.sh", maxInstallerSize, "update installer"); err != nil {
		return verifiedRelease{}, err
	}
	if release.checksums, err = download(s.client, base+"checksums.txt", maxChecksumsSize, "release checksums"); err != nil {
		return verifiedRelease{}, err
	}
	if release.signature, err = download(s.client, base+"checksums.txt"+releasesig.SignatureSuffix, maxSignatureSize, "release signature"); err != nil {
		return verifiedRelease{}, err
	}
	if err := releasesig.Verify(s.publicKey, release.checksums, release.signature); err != nil {
		return verifiedRelease{}, fmt.Errorf("release %s failed verification; refusing to run its installer: %w", release.tag, err)
	}
	if err := releasesig.VerifyFile(release.checksums, "install.sh", release.installer); err != nil {
		return verifiedRelease{}, fmt.Errorf("release %s failed verification; refusing to run its installer: %w", release.tag, err)
	}
	return release, nil
}

func forceStop(dir string, stdout io.Writer) error {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	return app.ForceStop(ctx, dir, stdout)
}

// runForce downloads the installer before stopping anything, so a network
// failure leaves workers running. A failed install restarts the old service.
func runForce(dir, prefix string, stop func(string, io.Writer) error, fetch func(io.Writer) (verifiedRelease, error), stdin io.Reader, stdout, stderr io.Writer) error {
	if _, err := exec.LookPath("sh"); err != nil {
		return errors.New("tmatrix update requires sh on PATH")
	}
	release, err := fetch(stdout)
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
	announceInstall(stdout, prefix, release.tag)
	err = runInstaller(release, prefix, stdin, stdout, stderr)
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

func download(client *http.Client, url string, limit int64, what string) ([]byte, error) {
	return downloadAccepting(client, url, "", limit, what)
}

func downloadAccepting(client *http.Client, url, accept string, limit int64, what string) ([]byte, error) {
	request, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return nil, fmt.Errorf("download %s: %w", what, err)
	}
	if accept != "" {
		request.Header.Set("Accept", accept)
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, fmt.Errorf("download %s: %w", what, err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("download %s: HTTP %d", what, response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", what, err)
	}
	if len(body) == 0 || int64(len(body)) > limit {
		return nil, fmt.Errorf("%s is empty or exceeds %d bytes", what, limit)
	}
	return body, nil
}

func runInstaller(release verifiedRelease, prefix string, stdin io.Reader, stdout, stderr io.Writer) error {
	dir, err := os.MkdirTemp("", "tmatrix-update-")
	if err != nil {
		return fmt.Errorf("create update directory: %w", err)
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "install.sh")
	checksums := filepath.Join(dir, "checksums.txt")
	for name, content := range map[string][]byte{
		path:                                   release.installer,
		checksums:                              release.checksums,
		checksums + releasesig.SignatureSuffix: release.signature,
	} {
		if err := os.WriteFile(name, content, 0600); err != nil {
			return fmt.Errorf("save update installer: %w", err)
		}
	}
	// Pass literal arguments rather than interpolating paths into shell source.
	// The installer verifies the archive against these signed checksums and
	// rechecks idle state before replacing the installation.
	command := exec.Command("sh", path, "--repo", releaseRepo, "--version", release.tag, "--checksums", checksums, "--prefix", prefix)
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
