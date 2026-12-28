import { describe, expect, it } from "vitest";
import {
  AccountError,
  AccountPool,
  extractOtpFromBody,
  extractOtpFromMailHog,
  InsufficientFundsError,
  type AccountPoolConfig,
  type AccountPoolDeps,
} from "./account-pool.js";
import {
  ApiError,
  type AuthTokenResponse,
} from "./api-client.js";
import type { WalletSummary } from "./types.js";
import {
  createFakeClock,
  FakeEvalApi,
  type FakeEvalApiOptions,
} from "./test/helpers.js";

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function mailHogFetch(
  emails: string[],
  otp = "123456",
): { fetchImpl: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response(
      JSON.stringify({
        total: emails.length,
        items: emails.map((email) => ({
          Content: {
            Headers: { To: [email] },
            Body: `<div>Your verification code is <b>${otp}</b>.</div>`,
          },
        })),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function baseConfig(overrides: Partial<AccountPoolConfig> = {}): AccountPoolConfig {
  return {
    mailhogUrl: "http://mailhog.test:8025/",
    bootstrapEmailDomain: "eval.test",
    bootstrapPollIntervalMs: 100,
    otpTimeoutMs: 1000,
    accountReadyTimeoutMs: 1000,
    mailhogTimeoutMs: 500,
    ...overrides,
  };
}

function createPool(
  api: FakeEvalApi,
  options: {
    auth?: Partial<AccountPoolDeps["auth"]>;
    config?: Partial<AccountPoolConfig>;
    fetchImpl?: typeof fetch;
    randomSuffix?: () => string;
  } = {},
) {
  const clock = createFakeClock(0);
  const pool = new AccountPool({
    api,
    auth: {
      mode: "bootstrap",
      token: null,
      email: null,
      password: null,
      allowBootstrap: true,
      ...options.auth,
    },
    config: baseConfig(options.config),
    logger: silentLogger,
    fetchImpl: options.fetchImpl,
    now: clock.now,
    sleep: clock.sleep,
    randomSuffix: options.randomSuffix ?? (() => "abcd"),
  });
  return { pool, clock };
}

describe("OTP extraction", () => {
  it("extracts OTPs from plain text, HTML, and quoted-printable bodies", () => {
    expect(extractOtpFromBody("Your verification code is 123456.")).toBe("123456");
    expect(
      extractOtpFromBody("<p>Your verification code is <b>654321</b>.</p>"),
    ).toBe("654321");
    expect(extractOtpFromBody("OTP: 987654")).toBe("987654");
    expect(extractOtpFromBody("Your verification code is 12=\r\n3456.")).toBe(
      "123456",
    );
    expect(extractOtpFromBody("no digits here")).toBeNull();
    expect(extractOtpFromBody("")).toBeNull();
  });

  it("finds the message addressed to the requested email", () => {
    const payload = {
      items: [
        {
          Content: {
            Headers: { To: ["someone@else.test"] },
            Body: "Your verification code is 111111.",
          },
        },
        {
          Content: {
            Headers: { To: [{ Mailbox: "eval-user", Domain: "eval.test" }] },
            Body: "Your verification code is 222222.",
          },
        },
      ],
    };
    expect(extractOtpFromMailHog(payload, "eval-user@eval.test")).toBe("222222");
    expect(extractOtpFromMailHog(payload, "other@eval.test")).toBeNull();
    expect(extractOtpFromMailHog({ items: [] }, "eval@test")).toBeNull();
    expect(extractOtpFromMailHog(null, "eval@test")).toBeNull();
  });
});

describe("AccountPool auth initialization", () => {
  it("uses a configured bearer token without resolving an account", async () => {
    const api = new FakeEvalApi();
    const { pool } = createPool(api, {
      auth: { mode: "token", token: "static-token", allowBootstrap: false },
    });
    await pool.initialize();
    expect(pool.preflightToken()).toBe("static-token");
    expect(pool.listPoolAccounts()).toHaveLength(1);
    expect(pool.accountSummaries()).toEqual([
      { id: "configured-token", mode: "token" },
    ]);
    expect(api.calls).toHaveLength(0);
  });

  it("requires a token in token mode", async () => {
    const { pool } = createPool(new FakeEvalApi(), {
      auth: { mode: "token", token: null, allowBootstrap: false },
    });
    await expect(pool.initialize()).rejects.toThrow(
      /EVAL_AUTH_TOKEN is missing/,
    );
  });

  it("logs in with configured credentials and retains user metadata", async () => {
    const api = new FakeEvalApi({
      login: async () => ({
        token: "login-token",
        user: { id: "user-9", name: "Configured User" },
      }),
    });
    const { pool } = createPool(api, {
      auth: {
        mode: "credentials",
        email: "user@example.com",
        password: "secret",
        allowBootstrap: false,
      },
    });
    await pool.initialize();
    expect(pool.preflightToken()).toBe("login-token");
    const account = pool.getPoolAccount("configured-account");
    expect(account).toMatchObject({
      mode: "credentials",
      token: "login-token",
      email: "user@example.com",
      name: "Configured User",
      userId: "user-9",
    });
    expect(api.callsOf("login")).toHaveLength(1);
  });

  it("wraps credential login failures with context", async () => {
    const api = new FakeEvalApi({
      login: async () => {
        throw new ApiError("Unauthorized", { status: 401 });
      },
    });
    const { pool } = createPool(api, {
      auth: {
        mode: "credentials",
        email: "user@example.com",
        password: "wrong",
        allowBootstrap: false,
      },
    });
    await expect(pool.initialize()).rejects.toThrow(
      /Failed to log in with EVAL_EMAIL\/EVAL_PASSWORD: Unauthorized/,
    );
  });

  it("bootstraps signup, MailHog OTP, verification, and wallet readiness", async () => {
    const email = "eval-0-1-abcd@eval.test";
    const { fetchImpl, calls } = mailHogFetch([email], "246810");
    let walletCalls = 0;
    const api = new FakeEvalApi({
      signup: async (input) => ({ email: input.email, message: "queued" }),
      verifyOtp: async (input): Promise<AuthTokenResponse> => {
        expect(input).toEqual({ email, otp: "246810" });
        return {
          token: "bootstrap-token",
          user: { id: "user-b", name: "Bootstrap User" },
        };
      },
      getWallet: async (token): Promise<WalletSummary> => {
        expect(token).toBe("bootstrap-token");
        walletCalls += 1;
        return {
          balanceCoins: walletCalls === 1 ? 0 : 50,
          reservedCoins: 0,
        };
      },
    });
    const { pool } = createPool(api, { fetchImpl });
    await pool.initialize();
    expect(api.callsOf("signup")[0]?.args[0]).toMatchObject({
      name: "Eval Runner 1",
      email,
    });
    expect(calls).toEqual([
      "http://mailhog.test:8025/api/v2/messages?limit=200",
    ]);
    expect(walletCalls).toBe(2);
    expect(pool.preflightToken()).toBe("bootstrap-token");
    expect(pool.listPoolAccounts()[0]).toMatchObject({
      id: "bootstrap-1",
      mode: "bootstrap",
      email,
      name: "Bootstrap User",
      userId: "user-b",
      wallet: { balanceCoins: 50, reservedCoins: 0 },
    });
  });

  it("times out waiting for the OTP email", async () => {
    const { fetchImpl } = mailHogFetch([], "123456");
    const api = new FakeEvalApi();
    const { pool } = createPool(api, {
      fetchImpl,
      config: { otpTimeoutMs: 250, bootstrapPollIntervalMs: 100 },
    });
    await expect(pool.initialize()).rejects.toThrow(
      /Timed out after 250ms waiting for OTP email/,
    );
    expect(api.callsOf("signup")).toHaveLength(1);
    expect(api.callsOf("verifyOtp")).toHaveLength(0);
  });

  it("wraps signup, verification, and non-transient wallet failures", async () => {
    const email = "eval-0-1-abcd@eval.test";
    const mailhog = mailHogFetch([email]);
    const signupFail = new FakeEvalApi({
      signup: async () => {
        throw new ApiError("Signup disabled", { status: 404 });
      },
    });
    const first = createPool(signupFail, { fetchImpl: mailhog.fetchImpl });
    await expect(first.pool.initialize()).rejects.toThrow(
      /Bootstrap signup failed for bootstrap-1: Signup disabled/,
    );

    const verifyFail = new FakeEvalApi({
      verifyOtp: async () => {
        throw new ApiError("Invalid OTP", { status: 400 });
      },
    });
    const second = createPool(verifyFail, { fetchImpl: mailhog.fetchImpl });
    await expect(second.pool.initialize()).rejects.toThrow(
      /Bootstrap OTP verification failed for bootstrap-1: Invalid OTP/,
    );

    let calls = 0;
    const walletNonTransient = new FakeEvalApi({
      getWallet: async () => {
        calls += 1;
        throw new ApiError("Unauthorized", { status: 401 });
      },
    });
    const third = createPool(walletNonTransient, {
      fetchImpl: mailhog.fetchImpl,
    });
    await expect(third.pool.initialize()).rejects.toThrow(
      /Wallet request failed while preparing bootstrap-1: Unauthorized/,
    );
    expect(calls).toBe(1);
  });

  it("times out when the bootstrap wallet does not reach the required balance", async () => {
    const email = "eval-0-1-abcd@eval.test";
    const mailhog = mailHogFetch([email]);
    const api = new FakeEvalApi({
      getWallet: async () => ({ balanceCoins: 0, reservedCoins: 0 }),
    });
    const { pool } = createPool(api, {
      fetchImpl: mailhog.fetchImpl,
      config: { accountReadyTimeoutMs: 250, bootstrapPollIntervalMs: 100 },
    });
    await expect(pool.initialize()).rejects.toThrow(
      /waiting for bootstrap-1 wallet to reach 1 coins \(last balance: 0\)/,
    );
  });
});

describe("AccountPool allocation and obligations", () => {
  it("selects an account that can cover the root family and records descendant obligations", async () => {
    const api = new FakeEvalApi({
      getWallet: async () => ({ balanceCoins: 50, reservedCoins: 0 }),
    });
    const { pool } = createPool(api, {
      auth: { mode: "token", token: "tok", allowBootstrap: false },
    });
    await pool.initialize();
    const allocation = await pool.selectForRoot({
      rootCaseId: "root",
      familyCaseIds: ["root", "child", "grandchild"],
      coinCost: 5,
    });
    expect(allocation.account.id).toBe("configured-token");
    expect(allocation.wallet.balanceCoins).toBe(50);
    expect([...allocation.account.obligations]).toEqual(["child", "grandchild"]);

    const child = await pool.selectForDependent({
      caseId: "child",
      parentCaseId: "root",
      descendantCaseIds: ["grandchild"],
      coinCost: 5,
    });
    expect(child.account.id).toBe("configured-token");
    expect([...child.account.obligations]).toEqual(["grandchild"]);

    const grandchild = await pool.selectForDependent({
      caseId: "grandchild",
      parentCaseId: "child",
      descendantCaseIds: [],
      coinCost: 5,
    });
    expect(grandchild.account.id).toBe("configured-token");
    expect([...grandchild.account.obligations]).toEqual([]);
  });

  it("requires enough coins for existing obligations plus the root family", async () => {
    let balance = 20;
    const api = new FakeEvalApi({
      getWallet: async () => ({ balanceCoins: balance, reservedCoins: 0 }),
    });
    const { pool } = createPool(api, {
      auth: { mode: "token", token: "tok", allowBootstrap: false },
    });
    await pool.initialize();
    await pool.selectForRoot({
      rootCaseId: "root-1",
      familyCaseIds: ["root-1", "child-1"],
      coinCost: 5,
    });
    expect([...pool.listPoolAccounts()[0]!.obligations]).toEqual(["child-1"]);

    // existing obligation (child-1) + family size 2 => 3 * 5 = 15
    await expect(
      pool.selectForRoot({
        rootCaseId: "root-2",
        familyCaseIds: ["root-2", "child-2"],
        coinCost: 5,
      }),
    ).resolves.toMatchObject({ account: { id: "configured-token" } });
    expect([...pool.listPoolAccounts()[0]!.obligations].sort()).toEqual([
      "child-1",
      "child-2",
    ]);

    balance = 9;
    await expect(
      pool.selectForRoot({
        rootCaseId: "root-3",
        familyCaseIds: ["root-3", "child-3"],
        coinCost: 5,
      }),
    ).rejects.toThrow(InsufficientFundsError);
  });

  it("rejects root selection when funds are insufficient and bootstrap is disabled", async () => {
    const api = new FakeEvalApi({
      getWallet: async () => ({ balanceCoins: 5, reservedCoins: 0 }),
    });
    const { pool } = createPool(api, {
      auth: { mode: "token", token: "tok", allowBootstrap: false },
    });
    await pool.initialize();
    await expect(
      pool.selectForRoot({
        rootCaseId: "root",
        familyCaseIds: ["root", "child"],
        coinCost: 5,
      }),
    ).rejects.toThrow(
      /Insufficient coins for case "root".*configured-token=5\/10.*EVAL_ALLOW_BOOTSTRAP=true/,
    );
  });

  it("creates extra bootstrap accounts when configured account funds are insufficient", async () => {
    const createdEmails: string[] = [];
    const { fetchImpl } = {
      fetchImpl: (async (url: string | URL | Request) => {
        if (String(url).includes("8025")) {
          return new Response(
            JSON.stringify({
              items: createdEmails.map((email) => ({
                Content: {
                  Headers: { To: [email] },
                  Body: "Your verification code is 333333.",
                },
              })),
            }),
            { status: 200 },
          );
        }
        throw new Error("unexpected fetch");
      }) as typeof fetch,
    };
    const api = new FakeEvalApi({
      signup: async (input) => {
        createdEmails.push(input.email);
        return { email: input.email };
      },
      verifyOtp: async () => ({
        token: "second-token",
        user: { id: "user-2", name: "Second" },
      }),
      getWallet: async (token) =>
        token === "primary-token"
          ? { balanceCoins: 2, reservedCoins: 0 }
          : { balanceCoins: 50, reservedCoins: 0 },
    });
    const { pool } = createPool(api, {
      auth: { mode: "token", token: "primary-token", allowBootstrap: true },
      fetchImpl,
    });
    await pool.initialize();
    const allocation = await pool.selectForRoot({
      rootCaseId: "root",
      familyCaseIds: ["root", "child"],
      coinCost: 5,
    });
    expect(allocation.account.id).toBe("bootstrap-1");
    expect(allocation.account.token).toBe("second-token");
    expect(allocation.wallet.balanceCoins).toBe(50);
    expect([...allocation.account.obligations]).toEqual(["child"]);
    expect(createdEmails).toHaveLength(1);
    expect(api.callsOf("signup")[0]?.args[0]).toMatchObject({
      email: "eval-0-1-abcd@eval.test",
    });
  });

  it("requires follow-up cases to run on their parent's account and enough remaining coins", async () => {
    let balance = 10;
    const api = new FakeEvalApi({
      getWallet: async () => ({ balanceCoins: balance, reservedCoins: 0 }),
    });
    const { pool } = createPool(api, {
      auth: { mode: "token", token: "tok", allowBootstrap: false },
    });
    await pool.initialize();
    await expect(
      pool.selectForDependent({
        caseId: "child",
        parentCaseId: "missing-parent",
        descendantCaseIds: [],
        coinCost: 5,
      }),
    ).rejects.toThrow(/No account assignment found for prerequisite case "missing-parent"/);

    await pool.selectForRoot({
      rootCaseId: "root",
      familyCaseIds: ["root", "child"],
      coinCost: 5,
    });
    // Remaining requirement: 2 cases (child + grandchild) * 5 = 10.
    const ok = await pool.selectForDependent({
      caseId: "child",
      parentCaseId: "root",
      descendantCaseIds: ["grandchild"],
      coinCost: 5,
    });
    expect(ok.account.id).toBe("configured-token");
    expect([...ok.account.obligations]).toEqual(["grandchild"]);

    balance = 4;
    await expect(
      pool.selectForDependent({
        caseId: "grandchild",
        parentCaseId: "child",
        descendantCaseIds: [],
        coinCost: 5,
      }),
    ).rejects.toThrow(
      /Insufficient coins for follow-up case "grandchild" on account configured-token: balance=4, required=5/,
    );
  });

  it("releases obligations across accounts and summarizes accounts", async () => {
    const api = new FakeEvalApi({
      getWallet: async () => ({ balanceCoins: 100, reservedCoins: 0 }),
    });
    const { pool } = createPool(api, {
      auth: { mode: "token", token: "tok", allowBootstrap: false },
    });
    await expect(
      pool.selectForRoot({
        rootCaseId: "root",
        familyCaseIds: ["root"],
        coinCost: 5,
      }),
    ).rejects.toThrow(/not initialized/);

    await pool.initialize();
    await pool.selectForRoot({
      rootCaseId: "root",
      familyCaseIds: ["root", "child", "grandchild"],
      coinCost: 5,
    });
    pool.releaseObligation("child");
    expect([...pool.listPoolAccounts()[0]!.obligations]).toEqual(["grandchild"]);
    pool.releaseObligations(["grandchild", "missing"]);
    expect([...pool.listPoolAccounts()[0]!.obligations]).toEqual([]);
    expect(pool.accountSummaries()).toEqual([
      { id: "configured-token", mode: "token" },
    ]);
    expect(pool.getPoolAccount("nope")).toBeNull();
  });

  it("requires bootstrap to be allowed inside bootstrap mode", async () => {
    const api = new FakeEvalApi();
    const { pool } = createPool(api, {
      auth: { mode: "bootstrap", allowBootstrap: false },
    });
    await expect(pool.initialize()).rejects.toThrow(AccountError);
    await expect(pool.initialize()).rejects.toThrow(/EVAL_ALLOW_BOOTSTRAP=true/);
  });
});
