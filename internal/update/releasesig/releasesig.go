// Package releasesig verifies the Ed25519 signature on a release's
// checksums.txt. The checksums cover every archive and install.sh, so one
// signature authenticates everything the updater downloads.
package releasesig

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// PublicKey is the release signing public key, base64-encoded. The private
// key never enters the repository; see cmd/tmatrix-sign.
const PublicKey = "ENW+On2OTdEpZ8xKEwmDjlHFrJ/NxA6CR6OYY1cb5zA="

// SignatureSuffix names the detached signature asset: checksums.txt.sig.
const SignatureSuffix = ".sig"

// Official decodes PublicKey.
func Official() ed25519.PublicKey {
	key, err := ParsePublicKey(PublicKey)
	if err != nil {
		panic("embedded release public key is invalid: " + err.Error())
	}
	return key
}

func ParsePublicKey(encoded string) (ed25519.PublicKey, error) {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(encoded))
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return nil, errors.New("release public key must be 32 base64-encoded bytes")
	}
	return ed25519.PublicKey(raw), nil
}

// Encode renders a signature as the single base64 line stored in the .sig asset.
func Encode(signature []byte) []byte {
	return []byte(base64.StdEncoding.EncodeToString(signature) + "\n")
}

// Verify checks a .sig asset against the exact checksums bytes.
func Verify(key ed25519.PublicKey, checksums, signatureFile []byte) error {
	if len(key) != ed25519.PublicKeySize {
		return errors.New("release public key is missing")
	}
	signature, err := base64.StdEncoding.DecodeString(string(bytes.TrimSpace(signatureFile)))
	if err != nil || len(signature) != ed25519.SignatureSize {
		return errors.New("release signature is malformed")
	}
	if !ed25519.Verify(key, checksums, signature) {
		return errors.New("release signature does not match the checksums")
	}
	return nil
}

var checksumLine = regexp.MustCompile(`^([a-f0-9]{64})\s+\*?(\S+)$`)

// VerifyFile requires exactly one checksums entry for name, matching content.
func VerifyFile(checksums []byte, name string, content []byte) error {
	var expected []string
	for _, line := range strings.Split(string(checksums), "\n") {
		match := checksumLine.FindStringSubmatch(strings.TrimSpace(line))
		if match != nil && match[2] == name {
			expected = append(expected, match[1])
		}
	}
	if len(expected) != 1 {
		return fmt.Errorf("signed checksums have no single entry for %s", name)
	}
	actual := sha256.Sum256(content)
	if hex.EncodeToString(actual[:]) != expected[0] {
		return fmt.Errorf("%s does not match its signed checksum", name)
	}
	return nil
}
