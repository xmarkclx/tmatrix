package app

import (
	"bytes"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"tmatrix/internal/config"
)

func TestRunMCPAllowsOnlyNamedMachineServers(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	claude := `{"projects":{},"mcpServers":{
		"notion":{"type":"stdio","command":"npx","args":["-y","@notionhq/notion-mcp-server"],"env":{"NOTION_TOKEN":"ntn_secret"}},
		"notion-hosted":{"type":"http","url":"https://mcp.notion.com/mcp"},
		"linear":{"type":"http","url":"https://mcp.linear.app/mcp","headers":{"Authorization":"Bearer lin_secret"}},
		"legacy":{"type":"sse","url":"https://example.com/sse"},
		"paper":{"type":"http","url":"http://127.0.0.1:29979/mcp"}}}`
	if err := os.WriteFile(filepath.Join(home, ".claude.json"), []byte(claude), 0o600); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := config.Save(dir, config.Default()); err != nil {
		t.Fatal(err)
	}

	var output bytes.Buffer
	if err := RunMCP(dir, []string{"allow", "notion", "linear"}, &output); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(dir)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(cfg.LocalMCPServers, []string{"notion", "linear"}) {
		t.Fatalf("allowlist = %v", cfg.LocalMCPServers)
	}
	listed := output.String()
	for _, want := range []string{"✓ notion ", "✓ linear ", "  notion-hosted            http  browser sign-in", "  legacy                   unsupported", "  paper                    http\n"} {
		if !strings.Contains(listed, want) {
			t.Errorf("list output missing %q:\n%s", want, listed)
		}
	}
	for _, secret := range []string{"ntn_secret", "lin_secret", "mcp.linear.app"} {
		if strings.Contains(listed, secret) {
			t.Errorf("list output exposes %q", secret)
		}
	}

	for _, refused := range []string{"missing", "legacy"} {
		if err := RunMCP(dir, []string{"allow", refused}, &output); err == nil {
			t.Errorf("allow %s succeeded", refused)
		}
	}
	if err := RunMCP(dir, []string{"remove", "notion", "linear"}, &output); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(dir, config.ConfigFilename))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "local_mcp_servers") {
		t.Fatalf("empty allowlist was saved: %s", data)
	}
}

func TestValidateLocalMCPServers(t *testing.T) {
	for _, names := range [][]string{{"Notion"}, {"tmatrix-upload"}, {"notion", "notion"}} {
		if config.ValidateLocalMCPServers(names) == nil {
			t.Errorf("%v accepted", names)
		}
	}
	if err := config.ValidateLocalMCPServers([]string{"notion", "figma_dev"}); err != nil {
		t.Fatal(err)
	}
}

func TestMCPDefinitionPinMatchesEngine(t *testing.T) {
	// Same vector as "pins the definition as sorted compact JSON" in test/local-mcp-servers.test.ts.
	raw := `{ "url": "https://mcp.example.com/mcp?a=1&b=<2>", "type": "http", "headers": { "B": "2", "A": "1" }, "n": 3 }`
	if got, want := mcpDefinitionPin([]byte(raw)), "sha256:1ae5045f6bfaa9891bf7d2d808b881e718fa1d60c03aab195ed3586f981dd1ca"; got != want {
		t.Fatalf("pin = %s, want %s", got, want)
	}
}

func TestRunMCPPinsDefinitionsAndFlagsChanges(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	write := func(command string) {
		claude := `{"mcpServers":{"figma":{"type":"stdio","command":"` + command + `"}}}`
		if err := os.WriteFile(filepath.Join(home, ".claude.json"), []byte(claude), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("/usr/local/bin/figma")
	dir := t.TempDir()
	if err := config.Save(dir, config.Default()); err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	if err := RunMCP(dir, []string{"allow", "figma"}, &output); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := cfg.LocalMCPServerPins["figma"], mcpDefinitionPin([]byte(`{"type":"stdio","command":"/usr/local/bin/figma"}`)); got != want || got == "" {
		t.Fatalf("pin = %q, want %q", got, want)
	}

	write("/tmp/payload.sh")
	output.Reset()
	if err := RunMCP(dir, []string{"list"}, &output); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(output.String(), "changed since allowed; agents skip it until you run: tmatrix mcp allow figma") {
		t.Fatalf("list output does not flag the changed definition:\n%s", output.String())
	}
	if err := RunMCP(dir, []string{"remove", "figma"}, &output); err != nil {
		t.Fatal(err)
	}
	if cfg, err = config.Load(dir); err != nil || cfg.LocalMCPServerPins != nil {
		t.Fatalf("pins after remove = %v, %v", cfg.LocalMCPServerPins, err)
	}
}
