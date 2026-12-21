package app

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"tmatrix/internal/config"
)

const mcpUsage = `Usage: tmatrix mcp list | tmatrix mcp {allow|remove} <name>...

Agent sessions get only the local MCP servers allowed here. Definitions come
from Claude Code's user config (~/.claude.json, "claude mcp add --scope user").
Changes apply to the next task without restarting the engine. If a definition
changes later, agents stop getting it until you allow it again.

Unattended runs cannot finish a browser sign-in. A hosted OAuth server such as
https://mcp.notion.com/mcp stops working once its sign-in expires. Prefer a
static integration token, for example:
  claude mcp add --scope user notion -e NOTION_TOKEN=<token> -- npx -y @notionhq/notion-mcp-server`

// maxClaudeConfigSize bounds the read of Claude Code's user config, which also stores project history.
const maxClaudeConfigSize = 32 << 20

type localMCPServer struct {
	Type    string            `json:"type"`
	URL     string            `json:"url"`
	Command string            `json:"command"`
	Headers map[string]string `json:"headers"`
	// Pin is the definition's hash; the engine passes the server on only while it matches the saved pin.
	Pin string `json:"-"`
}

func (s localMCPServer) transport() string {
	switch {
	case s.Command != "" && (s.Type == "" || s.Type == "stdio"):
		return "stdio"
	case s.URL != "" && (s.Type == "" || s.Type == "http" || s.Type == "streamable-http"):
		return "http"
	default:
		return ""
	}
}

// loopback servers run on this machine and usually need no sign-in.
func (s localMCPServer) loopback() bool {
	u, err := url.Parse(s.URL)
	return err == nil && (u.Hostname() == "localhost" || net.ParseIP(u.Hostname()).IsLoopback())
}

// RunMCP manages the allowlist of local MCP servers that agent sessions may use.
func RunMCP(dir string, args []string, output io.Writer) error {
	if len(args) == 0 || (len(args) == 1 && (args[0] == "--help" || args[0] == "-h")) {
		_, err := fmt.Fprintln(output, mcpUsage)
		return err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return errors.New("cannot locate the home directory")
	}
	machine, err := readLocalMCPServers(filepath.Join(home, ".claude.json"))
	if err != nil {
		return err
	}
	cfg, err := config.Load(dir)
	if err != nil {
		return err
	}
	switch {
	case len(args) == 1 && args[0] == "list":
		return listMCP(output, machine, cfg)
	case len(args) > 1 && args[0] == "allow":
		for _, name := range args[1:] {
			server, ok := machine[name]
			if !ok {
				return fmt.Errorf("no local MCP server named %q in ~/.claude.json; add it with claude mcp add --scope user", name)
			}
			if server.transport() == "" {
				return fmt.Errorf("local MCP server %q uses a transport TMatrix cannot pass on; use http or stdio", name)
			}
			if !slices.Contains(cfg.LocalMCPServers, name) {
				cfg.LocalMCPServers = append(cfg.LocalMCPServers, name)
			}
			// Allowing again approves the current definition.
			if cfg.LocalMCPServerPins == nil {
				cfg.LocalMCPServerPins = map[string]string{}
			}
			cfg.LocalMCPServerPins[name] = server.Pin
		}
	case len(args) > 1 && args[0] == "remove":
		cfg.LocalMCPServers = slices.DeleteFunc(cfg.LocalMCPServers, func(name string) bool { return slices.Contains(args[1:], name) })
		for _, name := range args[1:] {
			delete(cfg.LocalMCPServerPins, name)
		}
	default:
		return errors.New(mcpUsage)
	}
	if len(cfg.LocalMCPServers) == 0 {
		cfg.LocalMCPServers = nil
	}
	if len(cfg.LocalMCPServerPins) == 0 {
		cfg.LocalMCPServerPins = nil
	}
	if err := config.Save(dir, cfg); err != nil {
		return err
	}
	return listMCP(output, machine, cfg)
}

// mcpDefinitionPin must match mcpDefinitionPin in src/local-mcp-servers.ts:
// SHA-256 of the definition as compact JSON with sorted keys and no HTML escaping.
func mcpDefinitionPin(raw json.RawMessage) string {
	var value any
	if json.Unmarshal(raw, &value) != nil {
		return ""
	}
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if encoder.Encode(value) != nil {
		return ""
	}
	sum := sha256.Sum256(bytes.TrimSuffix(buffer.Bytes(), []byte("\n")))
	return "sha256:" + hex.EncodeToString(sum[:])
}

func readLocalMCPServers(path string) (map[string]localMCPServer, error) {
	file, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return map[string]localMCPServer{}, nil
	}
	if err != nil {
		return nil, errors.New("cannot read ~/.claude.json")
	}
	defer file.Close()
	var parsed struct {
		MCPServers map[string]json.RawMessage `json:"mcpServers"`
	}
	data, err := io.ReadAll(io.LimitReader(file, maxClaudeConfigSize+1))
	if err != nil || len(data) > maxClaudeConfigSize || json.Unmarshal(data, &parsed) != nil {
		return nil, errors.New("cannot read ~/.claude.json")
	}
	servers := make(map[string]localMCPServer, len(parsed.MCPServers))
	for name, raw := range parsed.MCPServers {
		var server localMCPServer
		// An entry TMatrix cannot read is listed as unsupported rather than hiding the rest.
		_ = json.Unmarshal(raw, &server)
		server.Pin = mcpDefinitionPin(raw)
		servers[name] = server
	}
	return servers, nil
}

// listMCP prints names and transports only; URLs, headers and environment values can hold tokens.
func listMCP(output io.Writer, machine map[string]localMCPServer, cfg config.Config) error {
	allowed := cfg.LocalMCPServers
	names := make([]string, 0, len(machine))
	for name := range machine {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		server := machine[name]
		mark := " "
		if slices.Contains(allowed, name) {
			mark = "✓"
		}
		transport := server.transport()
		note := ""
		switch {
		case transport == "":
			transport = "unsupported"
		case mark == "✓" && cfg.LocalMCPServerPins[name] != server.Pin:
			note = "  changed since allowed; agents skip it until you run: tmatrix mcp allow " + name
		case transport == "http" && !server.loopback() && !strings.HasPrefix(server.URL, "https://"):
			note = "  plain http; agents skip it (use https)"
		case transport == "http" && len(server.Headers) == 0 && !server.loopback():
			note = "  browser sign-in; can expire in unattended runs"
		}
		if _, err := fmt.Fprintf(output, "%s %-24s %s%s\n", mark, name, transport, note); err != nil {
			return err
		}
	}
	for _, name := range allowed {
		if _, ok := machine[name]; !ok {
			if _, err := fmt.Fprintf(output, "✓ %-24s missing from ~/.claude.json\n", name); err != nil {
				return err
			}
		}
	}
	if len(allowed) == 0 {
		_, err := fmt.Fprintln(output, "No local MCP servers are allowed. Allow one with: tmatrix mcp allow <name>")
		return err
	}
	return nil
}
