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
