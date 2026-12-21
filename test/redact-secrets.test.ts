import { describe, expect, it } from "vitest";
import { redactPayload, redactSecrets } from "../src/helpers/redact-secrets.js";

describe("redactSecrets", () => {
  it.each([
    ["Loaded tzu_live_demoOnly123.", "Loaded [redacted]."],
    ["Lookup `tzu_ancestor_synthetic.1_~--` and banner `tzu_banner_synthetic.2_~--`", "Lookup `[redacted]` and banner `[redacted]`"],
    ["https://example.test/?lookup=tzu_ancestor_demo.one&banner=tzu_banner_demo.two", "https://example.test/?lookup=[redacted]&banner=[redacted]"],
    ["Bearer demo+/token== and bearer demo~token.", "Bearer [redacted] and bearer [redacted]."],
    ["Using Bearer `demo-credential`", "Using Bearer `[redacted]`"],
    ['Using Bearer "demo-credential"', 'Using Bearer "[redacted]"'],
    ["Using Basic ZGVtbzpub3RyZWFs", "Using Basic [redacted]"],
    ["sk-fictional00000000 sk-ant-fictional00000000 sk-proj-fictional00000000", "[redacted] [redacted] [redacted]"],
    ["ghp_fakeExample1234567890 gho_fakeExample1234567890 ghu_fakeExample1234567890", "[redacted] [redacted] [redacted]"],
    ["ghs_fakeExample1234567890 ghr_fakeExample1234567890 github_pat_fakeExample1234567890", "[redacted] [redacted] [redacted]"],
    ["Slack `xoxb-00000000-fictional` and xoxp-00000000-fictional", "Slack `[redacted]` and [redacted]"],
    ["xoxe.xoxp-00000000-fictional", "[redacted]"],
    ["AWS IDs AKIA0000000000000000 and ASIA1111111111111111", "AWS IDs [redacted] and [redacted]"],
    ["Google key AIza01234567890123456789012345678901234", "Google key [redacted]"],
    ["JWT eyJhbGciOiJub25lIn0.eyJzdWIiOiJkZW1vIn0.fake-signature.", "JWT [redacted]."],
    ["JWT eyJhbGciOiJub25lIn0.eyJzdWIiOiJkZW1vIn0.", "JWT [redacted]"],
    ["Before\n-----BEGIN RSA PRIVATE KEY-----\nfictional\n-----END RSA PRIVATE KEY-----\nAfter", "Before\n[redacted]\nAfter"],
    ["Before\n-----BEGIN OPENSSH PRIVATE KEY-----\nfictional", "Before\n[redacted]"],
    ["key=fictional TOKEN: fictional; client_secret = 'two words'", "key=fictional TOKEN: [redacted]; client_secret = [redacted]"],
    ['{"apiKey":"escaped \\"quote\\"","password":"two words"}', '{"apiKey":[redacted],"password":[redacted]}'],
    ["`DB_PASSWORD=fictional` and password=`two words`", "`DB_PASSWORD=[redacted]` and password=[redacted]"],
    ["password='unfinished fictional value", "password=[redacted]"],
    ["Authorization: Bearer demo-credential", "Authorization: [redacted]"],
    ["Authorization: Bearer\r\n demo-credential", "Authorization: [redacted]"],
    ["password=fictional&more", "password=[redacted]"],
    ["https://example.test/?token=fictional&task=12", "https://example.test/?token=[redacted]&task=12"],
    ["https://demo:fictional@example.test/", "https://[redacted]@example.test/"],
    ["mytoken=ordinary; source=reply\nkey=\nBuild complete.", "mytoken=ordinary; source=reply\nkey=\nBuild complete."],
    ["Key: the six flagged URLs need review.", "Key: the six flagged URLs need review."],
    ["postgres://app:fictional@db.internal/app and redis://:fictional@cache:6379", "postgres://[redacted]@db.internal/app and redis://[redacted]@cache:6379"],
    [`Notion ntn_${"a1".repeat(23)} and secret_${"b".repeat(43)}`, "Notion [redacted] and [redacted]"],
    [`Figma figd_${"c-".repeat(20)} npm npm_${"d".repeat(36)} GitLab glpat-${"e".repeat(20)}`, "Figma [redacted] npm [redacted] GitLab [redacted]"],
    [`HF hf_${"f".repeat(34)} Stripe sk_live_${"g".repeat(24)}`, "HF [redacted] Stripe [redacted]"],
    ["npm_config_cache and secret_manager_key stay readable.", "npm_config_cache and secret_manager_key stay readable."],
  ])("redacts secrets in case %#", (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
  });
});

describe("redactPayload", () => {
  it("redacts every string in a nested payload and keeps TMatrix's conversation marker intact", () => {
    const marker = `<!-- tmatrix-conversation:v1:eyJ2ZXJzaW9uIjoxfQ.${"a".repeat(64)} -->`;
    expect(redactPayload({
      ticket_id: "ticket-1", input_revision: 3, close_task: false,
      user_message: "Done. The key was tzu_live_fictional1.",
      context_summary: `Used password=fictional\n\n${marker}`,
      error: { message: "Bearer fictional-token rejected" },
      action: { type: "add_comment", tags: ["ghp_fakeExample1234567890"] }
    })).toEqual({
      ticket_id: "ticket-1", input_revision: 3, close_task: false,
      user_message: "Done. The key was [redacted].",
      context_summary: `Used password=[redacted]\n\n${marker}`,
      error: { message: "Bearer [redacted] rejected" },
      action: { type: "add_comment", tags: ["[redacted]"] }
    });
  });
});
