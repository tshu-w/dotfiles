import assert from "node:assert/strict";
import { isConfigLikePath, scrubOutput } from "../core/redact.ts";

const envOptions = { envAssignments: true };
const configOptions = { envAssignments: true, genericFields: true };

const knownToken = "sk-" + "a".repeat(24);
const projectToken = "sk-proj-" + "p_".repeat(16);
const serviceAccountToken = "sk-svcacct-" + "s-".repeat(16);
const bearerToken = "b".repeat(24);
const privateKey = [
  "-----BEGIN " + "PRIVATE KEY-----",
  "example-private-key-material",
  "-----END " + "PRIVATE KEY-----",
].join("\n");
const urlWithPassword = `postgres://alice:${"example-" + "password"}@example.com/db`;

const fixtures = [
  {
    name: "source constants remain intact in shell and program output",
    actual: scrubOutput('const SETTINGS_DOCUMENT_KEY = "pi-custom";', envOptions),
    expected: 'const SETTINGS_DOCUMENT_KEY = "pi-custom";',
  },
  {
    name: "exported and indented shell assignments are redacted",
    actual: scrubOutput('export API_TOKEN="example-value"\n  API_PASSWORD=example-password\nSAFE=visible', envOptions),
    expected: 'export API_TOKEN="[REDACTED]"\n  API_PASSWORD=[REDACTED]\nSAFE=visible',
  },
  {
    name: "empty assignments do not consume the next line",
    actual: scrubOutput('API_TOKEN=\nconst PACKAGE_UPDATE_STATUS_KEY = "pkg-update";', envOptions),
    expected: 'API_TOKEN=\nconst PACKAGE_UPDATE_STATUS_KEY = "pkg-update";',
  },
  {
    name: "known token prefix is always redacted",
    actual: scrubOutput(`token=${knownToken}`),
    expected: "token=[REDACTED]",
  },
  {
    name: "project token is always redacted",
    actual: scrubOutput(`OPENAI_API_KEY=${projectToken}`),
    expected: "OPENAI_API_KEY=[REDACTED]",
  },
  {
    name: "service account token is always redacted",
    actual: scrubOutput(`token=${serviceAccountToken}`),
    expected: "token=[REDACTED]",
  },
  {
    name: "bearer token is always redacted",
    actual: scrubOutput(`Authorization: Bearer ${bearerToken}`),
    expected: "Authorization: Bearer [REDACTED]",
  },
  {
    name: "private key block is always redacted",
    actual: scrubOutput(`before\n${privateKey}\nafter`),
    expected: "before\n[REDACTED:private-key]\nafter",
  },
  {
    name: "URL password is always redacted",
    actual: scrubOutput(urlWithPassword),
    expected: "postgres://alice:[REDACTED]@example.com/db",
  },
  {
    name: "environment references stay visible",
    actual: scrubOutput(
      ['OPENAI_API_KEY=${OPENAI_API_KEY}', 'api_key: ${MATRIX_API_KEY}', '"client_secret": "${CLIENT_SECRET}"'].join("\n"),
      configOptions,
    ),
    expected: ['OPENAI_API_KEY=${OPENAI_API_KEY}', 'api_key: ${MATRIX_API_KEY}', '"client_secret": "${CLIENT_SECRET}"'].join("\n"),
  },
  {
    name: "derived environment values are redacted",
    actual: scrubOutput("api_key: ${MATRIX_API_KEY}-suffix", configOptions),
    expected: "api_key: [REDACTED]",
  },
  {
    name: "env assignment remains intact for source reads",
    actual: scrubOutput('OPENAI_API_KEY = os.getenv("OPENAI_API_KEY")'),
    expected: 'OPENAI_API_KEY = os.getenv("OPENAI_API_KEY")',
  },
  {
    name: "JSON secret field is redacted for config reads",
    actual: scrubOutput('{"client_secret":"example-value","safe":"ok"}', configOptions),
    expected: '{"client_secret":"[REDACTED]","safe":"ok"}',
  },
  {
    name: "embedded JSON secret inside a quoted line field is still redacted",
    actual: scrubOutput('password = "prefix{"token": "abcdef123456"}"', configOptions),
    expected: 'password = "[REDACTED]"token": "[REDACTED]"}"',
  },
  {
    name: "quoted line secret after U+2028 line separator is redacted before bare ${...} scanning",
    actual: scrubOutput('password: ${foo\u2028token: "abc}secretvalue"', configOptions),
    expected: 'password: ${foo\u2028token: "[REDACTED]"',
  },
  {
    name: "YAML secret field is redacted for config reads",
    actual: scrubOutput("password: example-value", configOptions),
    expected: "password: [REDACTED]",
  },
  {
    name: "short generic config value stays visible",
    actual: scrubOutput("token: local", configOptions),
    expected: "token: local",
  },
  {
    name: "quoted config value holding the other quote kind is redacted",
    actual: scrubOutput(`{"password": "it's-a-pass"}\npassword: 'say "hi" 123'`, configOptions),
    expected: `{"password": "[REDACTED]"}\npassword: '[REDACTED]'`,
  },
  {
    name: "an escaped quote stays inside a loosely quoted value",
    actual: scrubOutput(JSON.stringify({ password: `it's "quoted" too` }), configOptions),
    expected: `{"password":"[REDACTED]"}`,
  },
  {
    name: "unquoted env value with spaces is redacted whole, a trailing comment kept",
    actual: scrubOutput("API_PASSWORD=correct horse battery\r\nDB_PASSWORD=two words # note\nSAFE=a b", envOptions),
    expected: "API_PASSWORD=[REDACTED]\r\nDB_PASSWORD=[REDACTED] # note\nSAFE=a b",
  },
  {
    name: "a quoted value ends at its line, U+2028 included",
    actual: scrubOutput('password: "it\'s\u2028token: "abcdef123456"', configOptions),
    expected: 'password: "it\'s\u2028token: "[REDACTED]"',
  },
  {
    name: "a field nested in a loosely quoted value is redacted",
    actual: scrubOutput(`'password': 'x"token": 'abcdef123456'`, configOptions).includes("abcdef123456"),
    expected: false,
  },
  {
    name: "an env value's other spaces count as spaces",
    actual: scrubOutput("API_PASSWORD=correct\u00a0horse\u3000battery", envOptions),
    expected: "API_PASSWORD=[REDACTED]",
  },
  {
    name: "an env reference before a command stays visible",
    actual: scrubOutput("API_TOKEN=${API_TOKEN} npm run check\nAPI_KEY=${API_KEY}# note", envOptions),
    expected: "API_TOKEN=${API_TOKEN} npm run check\nAPI_KEY=${API_KEY}# note",
  },
  {
    name: "Python annotations remain intact",
    actual: scrubOutput("def login(token: str, password: Optional[str], api_key: SecretStr) -> bool:"),
    expected: "def login(token: str, password: Optional[str], api_key: SecretStr) -> bool:",
  },
  {
    name: "TypeScript annotations remain intact",
    actual: scrubOutput("type Credentials = { token: string; client_secret: SecretString }"),
    expected: "type Credentials = { token: string; client_secret: SecretString }",
  },
];

for (const fixture of fixtures) {
  assert.equal(fixture.actual, fixture.expected, fixture.name);
}

// A long run of spaces is scanned once, not again from each of its positions.
const started = performance.now();
assert.equal(scrubOutput(`API_PASSWORD=abc${" ".repeat(50_000)}#`, envOptions), `API_PASSWORD=[REDACTED]${" ".repeat(50_000)}#`);
assert.equal(scrubOutput(`API_PASSWORD=abc${" ".repeat(50_000)}def`, envOptions), "API_PASSWORD=[REDACTED]");
assert.ok(performance.now() - started < 1000, "spaces after an env value take linear time");

// Config keys carry vendor prefixes and suffixes.
for (const line of [
  '"exaApiKey": "exa-abcdef123456"',
  '"ANTHROPIC_API_KEY": "abcdef123456"',
  "aws_secret_access_key = wJalrXUtnFEMIKEXAMPLEKEY",
  "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIKEXAMPLEKEY",
  "refresh_token: abcdef123456",
]) {
  assert.match(scrubOutput(line, configOptions), /\[REDACTED\]/, line);
}
// A lowercase letter right after the keyword continues a different word.
for (const line of ["tokenizer: sentencepiece", "tokenizer_path: /mnt/models/ling", "max_tokens: 128000", "secretariat: geneva-office"]) {
  assert.equal(scrubOutput(line, configOptions), line);
}

for (const path of [".env", ".env.local", "config.json", "values.yaml", "app.toml", ".npmrc"]) {
  assert.equal(isConfigLikePath(path), true, `${path} should be config-like`);
}
for (const path of ["main.py", "types.ts", "README.md", "script.sh", "notes.txt"]) {
  assert.equal(isConfigLikePath(path), false, `${path} should not be config-like`);
}

console.log("secret-guard-redact: redaction and config path cases passed");
