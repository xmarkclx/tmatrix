import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Keep MCP configs and upload folders written by tests out of the real TMatrix state directory.
process.env.TMATRIX_RUNTIME_SECRETS_DIR ??= mkdtempSync(join(tmpdir(), "tmatrix-test-secrets-"));
process.env.XDG_STATE_HOME ??= mkdtempSync(join(tmpdir(), "tmatrix-test-state-"));
