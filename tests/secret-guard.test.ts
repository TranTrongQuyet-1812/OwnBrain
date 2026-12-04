import { describe, expect, it } from "vitest";
import {
  assertNoSecret,
  checkSecret,
  SecretDetectedError,
} from "../src/core/secret-guard.js";

// Build synthetic test tokens dynamically so no secret-like literals exist in source files.
const FAKE_SECRET_VAL = ["Zq7", "fakeValue", "9921"].join("");
const FAKE_LONG_SECRET_VAL = [FAKE_SECRET_VAL, FAKE_SECRET_VAL].join("");
const FAKE_NUMERIC_PIN = ["4815", "1623"].join("");
const FAKE_OPENAI_KEY = ["sk", "fake0123456789abcdef0123456789"].join("-");
const FAKE_OPENAI_PROJ_KEY = [
  "sk",
  "proj",
  "fake0123456789abcdef0123456789",
].join("-");
const FAKE_GHP_TOKEN = ["ghp", "FakeToken0123456789abcdef0123456789A"].join("_");
const FAKE_GH_PAT = [
  "github",
  "pat",
  "11FAKE0000000000000000",
  "FakeFineGrainedPatValue0123456789abcdef0123456789abcdef012",
].join("_");
const FAKE_GOOGLE_KEY = [
  "AIza",
  "SyFakeGoogleApiKey0123456789abcdef0",
].join("");
const FAKE_AWS_KEY = ["AKIA", "FAKE0123456789AB"].join("");
const FAKE_STRIPE_KEY = ["sk", "live", "FakeStripeKey0123456789ab"].join("_");
const FAKE_SLACK_TOKEN = ["xoxb", "000000000000", "FakeSlackToken9988"].join(
  "-",
);
const FAKE_OWNBRAIN_TOKEN = [
  "ob",
  "FakeOwnBrainToken0123456789abcdef0123456789",
].join("_");
const FAKE_OWNBRAIN_SHORT_42 = [
  "ob",
  "FakeOwnBrainToken0123456789abcdef012345678",
].join("_");
const FAKE_OWNBRAIN_LONG_44 = [
  "ob",
  "FakeOwnBrainToken0123456789abcdef0123456789X",
].join("_");
const FAKE_BEARER_TOKEN = [
  "Bearer",
  ["Zq7", "FakeBearerToken", "0123456789abcdef"].join(""),
].join(" ");
const FAKE_PRIVATE_KEY = [
  ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" "),
  "MIIEowIBAAKCAQEAFakeKeyBodyData000000000000000000000000",
  ["-----END", "RSA PRIVATE KEY-----"].join(" "),
].join("\n");
const FAKE_OPENSSH_KEY = [
  ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" "),
  "b3BlbnNzaC1rZXktdjEAAAAAFakeKeyData",
  ["-----END", "OPENSSH PRIVATE KEY-----"].join(" "),
].join("\n");
const FAKE_JWT = [
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
  "eyJzdWIiOiJmYWtlLXVzZXIiLCJyb2xlIjoiYWRtaW4ifQ",
  "FakeSignatureSegment0123456789abcdef",
].join(".");

describe("Secret Guard", () => {
  it("blocks synthetic API keys, private keys, JWTs, connection strings, and secret/password assignments without echoing the secret", () => {
    const blockedCases: Array<{
      label: string;
      content: string;
      secretSnippet: string;
      expectedRule: string;
    }> = [
      {
        label: "sk- key",
        content: `My key is ${FAKE_OPENAI_KEY}`,
        secretSnippet: FAKE_OPENAI_KEY,
        expectedRule: "openai_style_key",
      },
      {
        label: "sk-proj- key",
        content: `Project key: ${FAKE_OPENAI_PROJ_KEY}`,
        secretSnippet: FAKE_OPENAI_PROJ_KEY,
        expectedRule: "openai_style_key",
      },
      {
        label: "ghp_ token",
        content: `GitHub token ${FAKE_GHP_TOKEN} for CI`,
        secretSnippet: FAKE_GHP_TOKEN,
        expectedRule: "github_classic_token",
      },
      {
        label: "github_pat_ token",
        content: `PAT=${FAKE_GH_PAT}`,
        secretSnippet: FAKE_GH_PAT,
        expectedRule: "github_fine_grained_pat",
      },
      {
        label: "AIza Google API key",
        content: `Google key: ${FAKE_GOOGLE_KEY}`,
        secretSnippet: FAKE_GOOGLE_KEY,
        expectedRule: "google_api_key",
      },
      {
        label: "AWS AKIA access key",
        content: `Deploy with ${FAKE_AWS_KEY}`,
        secretSnippet: FAKE_AWS_KEY,
        expectedRule: "aws_access_key",
      },
      {
        label: "Stripe sk_live_ key",
        content: `Stripe billing ${FAKE_STRIPE_KEY}`,
        secretSnippet: FAKE_STRIPE_KEY,
        expectedRule: "stripe_secret_key",
      },
      {
        label: "Slack xoxb- token",
        content: `Bot token ${FAKE_SLACK_TOKEN}`,
        secretSnippet: FAKE_SLACK_TOKEN,
        expectedRule: "slack_token",
      },
      {
        label: "OwnBrain ob_ device token",
        content: `Device header ${FAKE_OWNBRAIN_TOKEN}`,
        secretSnippet: FAKE_OWNBRAIN_TOKEN,
        expectedRule: "ownbrain_token",
      },
      {
        label: "OwnBrain ob_ device token in markdown italics",
        content: `Token is _${FAKE_OWNBRAIN_TOKEN}_ keep safe`,
        secretSnippet: FAKE_OWNBRAIN_TOKEN,
        expectedRule: "ownbrain_token",
      },
      {
        label: "Authorization Bearer random token",
        content: `Authorization: ${FAKE_BEARER_TOKEN}`,
        secretSnippet: FAKE_BEARER_TOKEN.slice(7),
        expectedRule: "bearer_token",
      },
      {
        label: "Postgres connection string with password",
        content: `DATABASE_URL=postgres://admin:${FAKE_SECRET_VAL}@host:5432/app`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "connection_string_password",
      },
      {
        label: "RSA private key block",
        content: FAKE_PRIVATE_KEY,
        secretSnippet: "MIIEowIBAAKCAQEAFakeKeyBodyData",
        expectedRule: "private_key_block",
      },
      {
        label: "OpenSSH private key block",
        content: FAKE_OPENSSH_KEY,
        secretSnippet: "b3BlbnNzaC1rZXktdjEAAAAAFakeKeyData",
        expectedRule: "private_key_block",
      },
      {
        label: "multi-word private key header",
        content: ["-----BEGIN", "SSH2 ENCRYPTED PRIVATE KEY-----"].join(" "),
        secretSnippet: "SSH2 ENCRYPTED",
        expectedRule: "private_key_block",
      },
      {
        label: "JWT token",
        content: `Authorization: Bearer ${FAKE_JWT}`,
        secretSnippet: FAKE_JWT,
        expectedRule: "jwt_token",
      },
      {
        label: "API_KEY= assignment",
        content: `API_KEY=${FAKE_SECRET_VAL}`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "generic_secret_assignment",
      },
      {
        label: "client_secret: assignment",
        content: `client_secret: ${FAKE_SECRET_VAL}`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "generic_secret_assignment",
      },
      {
        label: "JWT_SECRET= assignment",
        content: `JWT_SECRET=${FAKE_SECRET_VAL}`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "generic_secret_assignment",
      },
      {
        label: "access_token= quoted assignment",
        content: `access_token="${FAKE_SECRET_VAL}"`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "generic_secret_assignment",
      },
      {
        label: "password= assignment",
        content: "Connect using password=FakePassWord99!",
        secretSnippet: "FakePassWord99!",
        expectedRule: "password_assignment",
      },
      {
        label: "env DB_PASSWORD assignment",
        content: 'DB_PASSWORD="FakeDbSecretValue42"',
        secretSnippet: "FakeDbSecretValue42",
        expectedRule: "password_assignment",
      },
      {
        label: "JSON password field",
        content: '{"user": "admin", "password": "FakeJsonPassword88"}',
        secretSnippet: "FakeJsonPassword88",
        expectedRule: "password_assignment",
      },
      {
        label: "natural English password is",
        content: `The password is ${FAKE_SECRET_VAL}`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "password_assignment",
      },
      {
        label: "natural English root password",
        content: `root password ${FAKE_SECRET_VAL}`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "password_assignment",
      },
      {
        label: "short pass: assignment",
        content: `pass: ${FAKE_SECRET_VAL}`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "password_assignment",
      },
      {
        label: "fullwidth colon password",
        content: `password\uFF1A${FAKE_SECRET_VAL}`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "password_assignment",
      },
      {
        label: "zero-width obfuscated password",
        content: `pass\u200Bword=${FAKE_SECRET_VAL}`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "password_assignment",
      },
      {
        label: "Vietnamese password with colon (NFC)",
        content: "Tài khoản test có mật khẩu: FakeVnPass2026!",
        secretSnippet: "FakeVnPass2026!",
        expectedRule: "vietnamese_password_assignment",
      },
      {
        label: "Vietnamese password with equals (NFD)",
        content: "Mật khẩu = FakeNfdPass77".normalize("NFD"),
        secretSnippet: "FakeNfdPass77",
        expectedRule: "vietnamese_password_assignment",
      },
      {
        label: "Vietnamese unaccented password assignment",
        content: "mat khau: FakeUnaccented99",
        secretSnippet: "FakeUnaccented99",
        expectedRule: "vietnamese_password_assignment",
      },
      {
        label: "Vietnamese natural mật khẩu là X",
        content: `mật khẩu là ${FAKE_SECRET_VAL}`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "vietnamese_password_assignment",
      },
      {
        label: "Vietnamese natural Mật khẩu wifi nhà: X",
        content: `Mật khẩu wifi nhà: ${FAKE_SECRET_VAL}`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "vietnamese_password_assignment",
      },
      {
        label: "Vietnamese natural mật khẩu đăng nhập server là X",
        content: `mật khẩu đăng nhập server là ${FAKE_SECRET_VAL}`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "vietnamese_password_assignment",
      },
      {
        label: "Vietnamese short mk: X",
        content: `mk: ${FAKE_SECRET_VAL}`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "vietnamese_password_assignment",
      },
      {
        label: "real password after placeholder in same text",
        content: "Template password=*** then actual password=FakeBypass99",
        secretSnippet: "FakeBypass99",
        expectedRule: "password_assignment",
      },
      {
        label: "parenthesized password assignment",
        content: `(password=${FAKE_SECRET_VAL})`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "password_assignment",
      },
      {
        label: "long quoted password (>200 chars)",
        content: `password="${"FakeLongPass9".repeat(20)}"`,
        secretSnippet: "FakeLongPass9",
        expectedRule: "password_assignment",
      },
      // Round 2 regression and new blocked cases (items 1-4 + numeric password)
      {
        label: "PHP/Ruby hashrocket password => 'X'",
        content: `password => '${FAKE_SECRET_VAL}'`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "password_assignment",
      },
      {
        label: "mixed English keyword with Vietnamese là: password là X",
        content: `password là ${FAKE_SECRET_VAL}`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "password_assignment",
      },
      {
        label: "mixed English keyword with Vietnamese là: pass wifi là X",
        content: `pass wifi là ${FAKE_SECRET_VAL}`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "password_assignment",
      },
      {
        label: "spaced API key: XX",
        content: `API key: ${FAKE_LONG_SECRET_VAL}`,
        secretSnippet: FAKE_LONG_SECRET_VAL,
        expectedRule: "generic_secret_assignment",
      },
      {
        label: "Gemini api key là XX",
        content: `Gemini api key là ${FAKE_LONG_SECRET_VAL}`,
        secretSnippet: FAKE_LONG_SECRET_VAL,
        expectedRule: "generic_secret_assignment",
      },
      {
        label: "generic token: XX",
        content: `token: ${FAKE_LONG_SECRET_VAL}`,
        secretSnippet: FAKE_LONG_SECRET_VAL,
        expectedRule: "generic_secret_assignment",
      },
      {
        label: "generic secret: XX",
        content: `secret: ${FAKE_LONG_SECRET_VAL}`,
        secretSnippet: FAKE_LONG_SECRET_VAL,
        expectedRule: "generic_secret_assignment",
      },
      {
        label: "markdown bold **Password**: X",
        content: `**Password**: ${FAKE_SECRET_VAL}`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "password_assignment",
      },
      {
        label: "newline after colon Mật khẩu:\\nX",
        content: `Mật khẩu:\n${FAKE_SECRET_VAL}`,
        secretSnippet: FAKE_SECRET_VAL,
        expectedRule: "vietnamese_password_assignment",
      },
      {
        label: "numeric-only password mật khẩu: 48151623",
        content: `mật khẩu: ${FAKE_NUMERIC_PIN}`,
        secretSnippet: FAKE_NUMERIC_PIN,
        expectedRule: "vietnamese_password_assignment",
      },
    ];

    for (const testCase of blockedCases) {
      // Call twice to confirm stateless regex matching (no lastIndex drift).
      expect(
        checkSecret(testCase.content).allowed,
        `Expected "${testCase.label}" to be blocked`,
      ).toBe(false);
      const result = checkSecret(testCase.content);
      expect(result.allowed, `Expected "${testCase.label}" to be blocked`).toBe(
        false,
      );
      if (!result.allowed) {
        expect(result.rule, `Rule mismatch for "${testCase.label}"`).toBe(
          testCase.expectedRule,
        );
        expect(result.reason.length).toBeGreaterThan(0);
        expect(result.reason).not.toContain(testCase.secretSnippet);
      }

      let thrown: unknown;
      try {
        assertNoSecret(testCase.content);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(SecretDetectedError);
      if (thrown instanceof SecretDetectedError) {
        expect(thrown.code).toBe("SECRET_DETECTED");
        expect(thrown.rule).toBe(testCase.expectedRule);
        expect(thrown.message).not.toContain(testCase.secretSnippet);
      }
    }
  });

  it("allows normal prose, code snippets, types, placeholders, and sk- CSS/library names", () => {
    const allowedSamples = [
      // General security and memory notes
      "Device tokens are hashed with SHA-256 and compared using timingSafeEqual.",
      "Token máy phòng lab tự hủy sau 4 giờ và chỉ truy cập scene TruongHoc.",
      "Không bao giờ lưu mật khẩu, API key hay token thật vào bộ nhớ.",
      "Always hash user passwords with Argon2 before storing them.",
      "Always hash password with Argon2 before storing.",
      "Secret Guard blocks prefixes like sk-..., ghp_..., github_pat_..., and AIza....",
      "OwnBrain tokens use ob_ prefix, and PHP has ob_get_contents().",
      `Short 42-char identifier ${FAKE_OWNBRAIN_SHORT_42} is not a real token`,
      `Long 44-char identifier ${FAKE_OWNBRAIN_LONG_44} is not a real token`,
      `Prefixed identifier my${FAKE_OWNBRAIN_TOKEN} is not a real token`,
      `Snake-case identifier ${FAKE_OWNBRAIN_TOKEN}_suffix is not a real token`,
      "JWT tokens have three dot-separated segments: header.payload.signature.",
      "Keep SSH private keys inside ~/.ssh and never commit them to git.",
      "Use task-management-platform-v2-architecture as the project slug.",
      "Configure DB_PASSWORD=<your-password> or password=$DB_PASS in .env.",
      "Example redacted output: password=*** and mật khẩu: ***",
      "Schema default: password=null when auth is disabled in local tests.",
      'Empty default string in form state: password=""',
      "Database template: postgres://admin:<password>@host:5432/app",
      "Header format: Authorization: Bearer <your-token>",
      // Review false-positive regression cases
      "Quy tắc mật khẩu: tối thiểu 12 ký tự, có số",
      "Chính sách mật khẩu: đổi mỗi 90 ngày",
      "mật khẩu: bắt buộc nhập",
      "Reset password: gửi link qua email",
      "Form login có 2 trường, password: required",
      "Validation rule (password: required) is enforced on the server",
      "interface Login { email: string; password: string }",
      "Zod schema: password: z.string().min(8)",
      "const password = req.body.password;",
      "DB_PASSWORD=process.env.DB_PASS",
      "Dùng sk-learn-random-forest-classifier cho bài phân loại",
      "Spinner dùng class sk-three-bounce-container-large",
      // Round 2 false-positive regression cases (items 5-9)
      "Kết quả test pass: 128/128",
      "CI pass: v1.2.3",
      "Đổi pass: Q3/2026",
      "Build pass: https://ci.example.com/run/42",
      "Forgot password page: https://app.example.com/reset",
      "Mật khẩu được băm bằng: argon2id",
      "Password hashing is bcrypt12 với cost cao",
      "The password is SHA-256 hashed trước khi lưu",
      "api_key = os.getenv('API_KEY')",
      "password = os.environ['DB_PASS']",
      'client_secret: config.get("oauth.secret")',
      "access_token: expires_in=3600",
      // P4-03 Item 2 safe prose checks
      "token hết hạn sau 1 giờ",
      "đặt DB_PASSWORD trong .env",
      "Đặt CLOUDFLARE_TUNNEL_TOKEN=<your-tunnel-token> trong file .env",
      "Tailscale dùng key prefix tskey-auth để nối node vào Tailnet",
      "Tham gia kênh Discord tại https://discord.com/channels/123456789012345678/987654321098765432",
      "Biến môi trường npm_package_version dùng trong script build",
    ];

    for (const sample of allowedSamples) {
      const result = checkSecret(sample);
      expect(result, `Expected sample to pass: ${sample}`).toEqual({
        allowed: true,
      });
      expect(() => assertNoSecret(sample)).not.toThrow();
    }
  });

  it("blocks Tailscale keys, Cloudflare Tunnel tokens (standalone and env assignment), npm tokens, and Discord webhook URLs without echoing them (P4-03 Item 2)", () => {
    const fakeTailscaleAuth = [
      "tskey",
      "auth",
      "kFakeNode1234CNTRL",
      "AbCdEfGhIjKlMnOpQrStUvWxYz012345",
    ].join("-");
    const fakeTailscaleApi = [
      "tskey",
      "api",
      "kFakeApi9876CNTRL",
      "0123456789abcdefghijKLMNOP",
    ].join("-");
    const fakeCfTunnel = [
      "eyJhIjoi",
      "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWYiLCJ0IjoiMDAwMDAwMDAtMDAwMC0wMDAwLTAwMDAtMDAwMDAwMDAwMDAwIiwicyI6IkZha2VTZWNyZXQ5ODc2NTQzMjEwIn0=",
    ].join("");
    const fakeNpmToken = [
      "npm",
      "FakeGranularToken0123456789abcdefXYZ12",
    ].join("_");
    const fakeDiscordWebhook = [
      "https://discord.com/api/webhooks/123456789012345678/",
      "FakeDiscordWebhookSecretToken_0123456789abcdefGHIJKLMNOPQRSTUVWX",
    ].join("");
    const fakeDiscordAppWebhook = [
      "https://discordapp.com/api/v10/webhooks/123456789012345678/",
      "FakeDiscordWebhookSecretToken_0123456789abcdefGHIJKLMNOPQRSTUVWX",
    ].join("");

    const cases: Array<{ label: string; content: string; secret: string; rule: string }> = [
      {
        label: "Tailscale auth key",
        content: `TS_AUTHKEY=${fakeTailscaleAuth}`,
        secret: fakeTailscaleAuth,
        rule: "tailscale_key",
      },
      {
        label: "Tailscale API key",
        content: `Dùng khóa Tailscale ${fakeTailscaleApi} cho máy ảo`,
        secret: fakeTailscaleApi,
        rule: "tailscale_key",
      },
      {
        label: "Cloudflare Tunnel token standalone",
        content: `Run cloudflared --token ${fakeCfTunnel}`,
        secret: fakeCfTunnel,
        rule: "cloudflare_tunnel_token",
      },
      {
        label: "Cloudflare Tunnel token env assignment",
        content: `CLOUDFLARE_TUNNEL_TOKEN=${fakeCfTunnel}`,
        secret: fakeCfTunnel,
        rule: "cloudflare_tunnel_token",
      },
      {
        label: "Generic CLOUDFLARE_TUNNEL_TOKEN assignment",
        content: `CLOUDFLARE_TUNNEL_TOKEN=${FAKE_LONG_SECRET_VAL}`,
        secret: FAKE_LONG_SECRET_VAL,
        rule: "generic_secret_assignment",
      },
      {
        label: "npm token",
        content: `Publish with ${fakeNpmToken}`,
        secret: fakeNpmToken,
        rule: "npm_token",
      },
      {
        label: "Discord webhook URL",
        content: `Alert webhook: ${fakeDiscordWebhook}`,
        secret: fakeDiscordWebhook,
        rule: "discord_webhook_url",
      },
      {
        label: "Discordapp versioned webhook URL",
        content: `Notify ${fakeDiscordAppWebhook}`,
        secret: fakeDiscordAppWebhook,
        rule: "discord_webhook_url",
      },
    ];

    for (const c of cases) {
      const res = checkSecret(c.content);
      expect(res.allowed, `Expected blocked for ${c.label}`).toBe(false);
      if (!res.allowed) {
        expect(res.rule, `Unexpected rule for ${c.label}`).toBe(c.rule);
        expect(res.reason).not.toContain(c.secret);
      }
    }
  });

  it("handles adversarial 10,000-char inputs quickly without ReDoS", () => {
    const adversarialInputs = [
      "a".repeat(5_000) + " password " + "b".repeat(4_990),
      "password ".repeat(1_100),
      "mật khẩu ".repeat(1_100),
      "sk-" + "a-".repeat(4_990),
      "API_KEY=".repeat(1_200),
      "postgres://user:" + "a".repeat(9_900),
      "-----BEGIN " + "A ".repeat(4_900),
      "password=" + ")".repeat(9_900),
    ];

    for (const input of adversarialInputs) {
      const start = Date.now();
      checkSecret(input);
      const elapsedMs = Date.now() - start;
      expect(elapsedMs).toBeLessThan(500);
    }
  });
});
