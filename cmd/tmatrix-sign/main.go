// Command tmatrix-sign creates the release signing key, signs a release's
// checksums.txt, and verifies a signature against the embedded public key.
//
//	go run ./cmd/tmatrix-sign keygen [-key PATH]
//	go run ./cmd/tmatrix-sign check [-key PATH]
//	go run ./cmd/tmatrix-sign sign [-key PATH] dist/checksums.txt
//	go run ./cmd/tmatrix-sign verify dist/checksums.txt [NAME=PATH ...]
//
// verify checks checksums.txt.sig against the embedded public key, then that
// each NAME's signed checksum matches the file at PATH.
//
// The key defaults to TMATRIX_RELEASE_SIGNING_KEY, then
// ~/.config/tmatrix-release/release-signing.key. It must not be readable by
// group or others.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"tmatrix/internal/update/releasesig"
)

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "tmatrix-sign:", err)
		os.Exit(1)
	}
}

func run(args []string, stdout io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: tmatrix-sign keygen|check|sign|verify [-key PATH] [FILE]")
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	keyPath := flags.String("key", "", "private key path")
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if *keyPath == "" {
		path, err := defaultKeyPath()
		if err != nil {
			return err
		}
		*keyPath = path
	}
	switch args[0] {
	case "keygen":
		if flags.NArg() != 0 {
			return errors.New("keygen takes no file")
		}
		public, err := keygen(*keyPath)
		if err != nil {
			return err
		}
		fmt.Fprintln(stdout, base64.StdEncoding.EncodeToString(public))
		return nil
	case "check":
		if flags.NArg() != 0 {
			return errors.New("check takes no file")
		}
		return checkKey(*keyPath, releasesig.Official())
	case "sign":
		if flags.NArg() != 1 {
			return errors.New("sign takes one file")
		}
		return sign(*keyPath, flags.Arg(0), releasesig.Official())
	case "verify":
		if flags.NArg() < 1 {
			return errors.New("verify takes a checksums file and optional NAME=PATH entries")
		}
		return verify(flags.Arg(0), releasesig.Official(), flags.Args()[1:]...)
	}
	return fmt.Errorf("unknown command %q", args[0])
}

func defaultKeyPath() (string, error) {
	if path := os.Getenv("TMATRIX_RELEASE_SIGNING_KEY"); path != "" {
		return path, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".config", "tmatrix-release", "release-signing.key"), nil
}

func keygen(path string) (ed25519.PublicKey, error) {
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	der, err := x509.MarshalPKCS8PrivateKey(private)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	// O_EXCL: never overwrite an existing signing key.
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return nil, err
	}
	if err := pem.Encode(file, &pem.Block{Type: "PRIVATE KEY", Bytes: der}); err != nil {
		file.Close()
		return nil, err
	}
	return public, file.Close()
}

func loadKey(path string) (ed25519.PrivateKey, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("release signing key: %w", err)
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 {
		return nil, fmt.Errorf("release signing key %s must be a regular file with mode 0600", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	block, _ := pem.Decode(data)
	if block == nil || block.Type != "PRIVATE KEY" {
		return nil, errors.New("release signing key is not a PEM private key")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	key, ok := parsed.(ed25519.PrivateKey)
	if !ok {
		return nil, errors.New("release signing key is not Ed25519")
	}
	return key, nil
}

// matchingKey refuses a key that does not match the public key the updater
// embeds, since a release it signs could never be installed.
func matchingKey(keyPath string, expected ed25519.PublicKey) (ed25519.PrivateKey, error) {
	key, err := loadKey(keyPath)
	if err != nil {
		return nil, err
	}
	if !key.Public().(ed25519.PublicKey).Equal(expected) {
		return nil, errors.New("release signing key does not match the public key embedded in internal/update/releasesig")
	}
	return key, nil
}

func checkKey(keyPath string, expected ed25519.PublicKey) error {
	_, err := matchingKey(keyPath, expected)
	return err
}

// sign writes FILE.sig.
func sign(keyPath, path string, expected ed25519.PublicKey) error {
	key, err := matchingKey(keyPath, expected)
	if err != nil {
		return err
	}
	content, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	signature := releasesig.Encode(ed25519.Sign(key, content))
	if err := releasesig.Verify(expected, content, signature); err != nil {
		return err
	}
	return os.WriteFile(path+releasesig.SignatureSuffix, signature, 0644)
}

func verify(path string, key ed25519.PublicKey, files ...string) error {
	content, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	signature, err := os.ReadFile(path + releasesig.SignatureSuffix)
	if err != nil {
		return err
	}
	if err := releasesig.Verify(key, content, signature); err != nil {
		return err
	}
	for _, entry := range files {
		name, file, ok := strings.Cut(entry, "=")
		if !ok || name == "" || file == "" {
			return fmt.Errorf("expected NAME=PATH, got %q", entry)
		}
		data, err := os.ReadFile(file)
		if err != nil {
			return err
		}
		if err := releasesig.VerifyFile(content, name, data); err != nil {
			return err
		}
	}
	return nil
}
