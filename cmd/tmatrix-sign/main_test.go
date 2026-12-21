package main

import (
	"crypto/ed25519"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"tmatrix/internal/update/releasesig"
)

func TestSignVerifyAndKeyPermissions(t *testing.T) {
	dir := t.TempDir()
	keyPath := filepath.Join(dir, "keys", "release-signing.key")
	public, err := keygen(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(keyPath); err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("key mode = %v, %v", info.Mode(), err)
	}
	if _, err := keygen(keyPath); err == nil {
		t.Fatal("keygen overwrote an existing key")
	}
	checksums := filepath.Join(dir, "checksums.txt")
	if err := os.WriteFile(checksums, []byte(strings.Repeat("a", 64)+"  install.sh\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := sign(keyPath, checksums, public); err != nil {
		t.Fatal(err)
	}
	if err := verify(checksums, public); err != nil {
		t.Fatal(err)
	}
	if err := checkKey(keyPath, public); err != nil {
		t.Fatal(err)
	}
	installer := filepath.Join(dir, "install.sh")
	if err := os.WriteFile(installer, []byte("tampered installer\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := verify(checksums, public, "install.sh="+installer); err == nil || !strings.Contains(err.Error(), "does not match its signed checksum") {
		t.Fatalf("tampered installer verified: %v", err)
	}
	if err := verify(checksums, public, "missing="+installer); err == nil || !strings.Contains(err.Error(), "no single entry") {
		t.Fatalf("unlisted file verified: %v", err)
	}

	other, _, _ := ed25519.GenerateKey(nil)
	if err := checkKey(keyPath, other); err == nil {
		t.Fatal("check accepted a key that does not match the embedded public key")
	}
	if err := sign(keyPath, checksums, other); err == nil || !strings.Contains(err.Error(), "does not match the public key embedded") {
		t.Fatalf("signed with a key the updater would reject: %v", err)
	}
	if err := verify(checksums, other); err == nil {
		t.Fatal("verified against the wrong public key")
	}
	if err := os.WriteFile(checksums, []byte("tampered\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := verify(checksums, public); err == nil {
		t.Fatal("tampered checksums verified")
	}

	if err := os.Chmod(keyPath, 0644); err != nil {
		t.Fatal(err)
	}
	if err := sign(keyPath, checksums, public); err == nil || !strings.Contains(err.Error(), "mode 0600") {
		t.Fatalf("group/world-readable key accepted: %v", err)
	}
}

func TestEmbeddedPublicKeyIsValid(t *testing.T) {
	if len(releasesig.Official()) != ed25519.PublicKeySize {
		t.Fatal("embedded public key has the wrong size")
	}
}
