import { randomBytes } from "node:crypto";
import { ApiError, type AuthTokenResponse, type EvalApiClient } from "./api-client.js";
import type { EvalAuthMode } from "./env.js";
import type { EvalLogger, WalletSummary } from "./types.js";

export type AccountMode = EvalAuthMode;

export interface PoolAccount {
  id: string;
  mode: AccountMode;
  token: string;
  email: string | null;
  name: string | null;
  userId: string | null;
  obligations: Set<string>;
  wallet: WalletSummary | null;
}

export interface AccountAllocation {
  account: PoolAccount;
  wallet: WalletSummary;
}

export interface AccountAllocator {
  initialize(): Promise<void>;
  preflightToken(): string;
  selectForRoot(input: {
    rootCaseId: string;
    familyCaseIds: string[];
    coinCost: number;
  }): Promise<AccountAllocation>;
  selectForDependent(input: {
    caseId: string;
    parentCaseId: string;
    descendantCaseIds: string[];
    coinCost: number;
  }): Promise<AccountAllocation>;
  releaseObligation(caseId: string): void;
  releaseObligations(caseIds: string[]): void;
  accountSummaries(): Array<{ id: string; mode: string }>;
}

export class AccountError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AccountError";
  }
}

export class InsufficientFundsError extends AccountError {
  constructor(message: string) {
    super(message);
    this.name = "InsufficientFundsError";
  }
}

export interface AccountPoolAuthConfig {
  mode: AccountMode;
  token: string | null;
  email: string | null;
  password: string | null;
  allowBootstrap: boolean;
}

export interface AccountPoolConfig {
  mailhogUrl: string;
  bootstrapEmailDomain: string;
  bootstrapPollIntervalMs: number;
  otpTimeoutMs: number;
  accountReadyTimeoutMs: number;
  mailhogTimeoutMs?: number;
}

export type AccountPoolApi = Pick<
  EvalApiClient,
  "signup" | "verifyOtp" | "login" | "getWallet"
>;

export interface AccountPoolDeps {
  api: AccountPoolApi;
  auth: AccountPoolAuthConfig;
  config: AccountPoolConfig;
  logger: EvalLogger;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  randomSuffix?: () => string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function matchesAddressEntry(entry: unknown, targetLower: string): boolean {
  if (typeof entry === "string") {
    return entry.toLowerCase().includes(targetLower);
  }
  if (!entry || typeof entry !== "object") return false;
  const addressEntry = entry as {
    Mailbox?: unknown;
    Domain?: unknown;
    Address?: unknown;
  };
  if (
    typeof addressEntry.Address === "string" &&
    addressEntry.Address.toLowerCase().includes(targetLower)
  ) {
    return true;
  }
  const joined = `${String(addressEntry.Mailbox ?? "")}@${String(addressEntry.Domain ?? "")}`;
  return joined.toLowerCase() === targetLower;
}

function normalizeEmailList(item: unknown, target: string): boolean {
  if (!item || typeof item !== "object") return false;
  const record = item as {
    To?: unknown;
    Content?: { Headers?: { To?: unknown } };
  };
  const targetLower = target.toLowerCase();

  const topLevelTo = record.To;
  if (Array.isArray(topLevelTo)) {
    for (const entry of topLevelTo) {
      if (matchesAddressEntry(entry, targetLower)) return true;
    }
  } else if (typeof topLevelTo === "string" && topLevelTo.toLowerCase().includes(targetLower)) {
    return true;
  }

  const headersTo = record.Content?.Headers?.To;
  const headerValues = Array.isArray(headersTo)
    ? headersTo
    : typeof headersTo === "string"
      ? [headersTo]
      : [];
  for (const value of headerValues) {
    if (matchesAddressEntry(value, targetLower)) return true;
  }
  return false;
}

export function extractOtpFromBody(body: string): string | null {
  if (!body) return null;
  const text = body
    .replace(/=\r?\n/g, "")
    .replace(/=3D/gi, "=")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
  const direct = /verification code is\s*(\d{6})/i.exec(text);
  if (direct) return direct[1] ?? null;
  const nearby = /(?:otp|verification code)[^0-9]{0,30}(\d{6})/i.exec(text);
  if (nearby) return nearby[1] ?? null;
  return null;
}

export function extractOtpFromMailHog(
  payload: unknown,
  email: string,
): string | null {
  if (!payload || typeof payload !== "object") return null;
  const items = (payload as { items?: unknown }).items;
  if (!Array.isArray(items)) return null;
  for (const item of items) {
    if (!normalizeEmailList(item, email)) continue;
    const record = item as {
      Content?: { Body?: unknown };
      Raw?: unknown;
    };
    const candidates: string[] = [];
    if (typeof record.Content?.Body === "string") {
      candidates.push(record.Content.Body);
    }
    if (typeof record.Raw === "string") candidates.push(record.Raw);
    for (const body of candidates) {
      const otp = extractOtpFromBody(body);
      if (otp) return otp;
    }
  }
  return null;
}

export class AccountPool implements AccountAllocator {
  private readonly api: AccountPoolApi;
  private readonly auth: AccountPoolAuthConfig;
  private readonly config: AccountPoolConfig;
  private readonly logger: EvalLogger;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly randomSuffix: () => string;
  private readonly accounts: PoolAccount[] = [];
  private readonly caseAccountIds = new Map<string, string>();
  private initialized = false;
  private bootstrapCount = 0;

  constructor(deps: AccountPoolDeps) {
    this.api = deps.api;
    this.auth = deps.auth;
    this.config = deps.config;
    this.logger = deps.logger;
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.randomSuffix = deps.randomSuffix ?? (() => randomBytes(4).toString("hex"));
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.auth.mode === "token") {
      if (!this.auth.token) {
        throw new AccountError("Auth mode is token but EVAL_AUTH_TOKEN is missing");
      }
      this.accounts.push({
        id: "configured-token",
        mode: "token",
        token: this.auth.token,
        email: null,
        name: null,
        userId: null,
        obligations: new Set(),
        wallet: null,
      });
      this.logger.info("Using configured bearer token for eval API requests");
    } else if (this.auth.mode === "credentials") {
      if (!this.auth.email || !this.auth.password) {
        throw new AccountError(
          "Auth mode is credentials but EVAL_EMAIL/EVAL_PASSWORD are missing",
        );
      }
      let login: AuthTokenResponse;
      try {
        login = await this.api.login({
          email: this.auth.email,
          password: this.auth.password,
        });
      } catch (error) {
        throw new AccountError(
          `Failed to log in with EVAL_EMAIL/EVAL_PASSWORD: ${errorMessage(error)}`,
          { cause: error },
        );
      }
      this.accounts.push({
        id: "configured-account",
        mode: "credentials",
        token: login.token,
        email: this.auth.email,
        name: login.user?.name ?? null,
        userId: login.user?.id ?? null,
        obligations: new Set(),
        wallet: null,
      });
      this.logger.info("Authenticated configured eval account", {
        accountId: "configured-account",
      });
    } else {
      if (!this.auth.allowBootstrap) {
        throw new AccountError(
          "Bootstrap auth mode requires EVAL_ALLOW_BOOTSTRAP=true",
        );
      }
      const account = await this.createBootstrapAccount(1);
      this.logger.info("Bootstrapped initial eval account", {
        accountId: account.id,
        balanceCoins: account.wallet.balanceCoins,
      });
    }
    this.initialized = true;
  }

  private assertInitialized(): void {
    if (!this.initialized) {
      throw new AccountError("Account pool is not initialized");
    }
  }

  preflightToken(): string {
    this.assertInitialized();
    const first = this.accounts[0];
    if (!first) throw new AccountError("No eval account is available");
    return first.token;
  }

  listPoolAccounts(): PoolAccount[] {
    return this.accounts;
  }

  getPoolAccount(id: string): PoolAccount | null {
    return this.accounts.find((account) => account.id === id) ?? null;
  }

  private async refreshWallet(account: PoolAccount): Promise<WalletSummary> {
    try {
      const wallet = await this.api.getWallet(account.token);
      account.wallet = wallet;
      return wallet;
    } catch (error) {
      throw new AccountError(
        `Failed to refresh wallet for account ${account.id}: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }

  private async createBootstrapAccount(
    requiredCoins: number,
  ): Promise<PoolAccount & { wallet: WalletSummary }> {
    if (!this.auth.allowBootstrap) {
      throw new InsufficientFundsError(
        "No eval account has enough coins and account bootstrapping is disabled (set EVAL_ALLOW_BOOTSTRAP=true to allow extra accounts)",
      );
    }

    this.bootstrapCount += 1;
    const count = this.bootstrapCount;
    const id = `bootstrap-${count}`;
    const suffix = this.randomSuffix();
    const email = `eval-${this.now().toString(36)}-${count}-${suffix}@${this.config.bootstrapEmailDomain}`;
    const name = `Eval Runner ${count}`;
    const password = `Eval!${randomBytes(12).toString("hex")}`;

    try {
      await this.api.signup({ name, email, password });
    } catch (error) {
      throw new AccountError(
        `Bootstrap signup failed for ${id}: ${errorMessage(error)}`,
        { cause: error },
      );
    }

    const otp = await this.waitForOtp(id, email);
    let verified: AuthTokenResponse;
    try {
      verified = await this.api.verifyOtp({ email, otp });
    } catch (error) {
      throw new AccountError(
        `Bootstrap OTP verification failed for ${id}: ${errorMessage(error)}`,
        { cause: error },
      );
    }

    const wallet = await this.waitForWalletBalance(
      id,
      verified.token,
      requiredCoins,
    );
    const account: PoolAccount & { wallet: WalletSummary } = {
      id,
      mode: "bootstrap",
      token: verified.token,
      email,
      name: verified.user?.name ?? name,
      userId: verified.user?.id ?? null,
      obligations: new Set(),
      wallet,
    };
    this.accounts.push(account);
    return account;
  }

  private async fetchMailHogMessages(): Promise<unknown> {
    const url = `${this.config.mailhogUrl.replace(/\/+$/, "")}/api/v2/messages?limit=200`;
    const controller = new AbortController();
    const timeoutMs = this.config.mailhogTimeoutMs ?? 10_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`MailHog HTTP ${response.status}`);
      }
      const text = await response.text();
      return text.trim() ? JSON.parse(text) : null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async waitForOtp(accountId: string, email: string): Promise<string> {
    const deadline = this.now() + this.config.otpTimeoutMs;
    let lastError: string | null = null;
    while (true) {
      try {
        const payload = await this.fetchMailHogMessages();
        const otp = extractOtpFromMailHog(payload, email);
        if (otp) return otp;
      } catch (error) {
        lastError = errorMessage(error);
      }
      if (this.now() >= deadline) {
        throw new AccountError(
          `Timed out after ${this.config.otpTimeoutMs}ms waiting for OTP email for ${accountId} at ${this.config.mailhogUrl}${lastError ? ` (${lastError})` : ""}`,
        );
      }
      await this.sleep(this.config.bootstrapPollIntervalMs);
    }
  }

  private async waitForWalletBalance(
    accountId: string,
    token: string,
    requiredCoins: number,
  ): Promise<WalletSummary> {
    const deadline = this.now() + this.config.accountReadyTimeoutMs;
    let lastError: string | null = null;
    let lastBalance: number | null = null;
    while (true) {
      try {
        const wallet = await this.api.getWallet(token);
        lastError = null;
        lastBalance = wallet.balanceCoins;
        if (wallet.balanceCoins >= requiredCoins) return wallet;
      } catch (error) {
        if (error instanceof ApiError && !error.transient) {
          throw new AccountError(
            `Wallet request failed while preparing ${accountId}: ${error.message}`,
            { cause: error },
          );
        }
        lastError = errorMessage(error);
      }
      if (this.now() >= deadline) {
        throw new AccountError(
          `Timed out after ${this.config.accountReadyTimeoutMs}ms waiting for ${accountId} wallet to reach ${requiredCoins} coins (last balance: ${
            lastBalance === null ? "unknown" : lastBalance
          }${lastError ? `, error: ${lastError}` : ""})`,
        );
      }
      await this.sleep(this.config.bootstrapPollIntervalMs);
    }
  }

  async selectForRoot(input: {
    rootCaseId: string;
    familyCaseIds: string[];
    coinCost: number;
  }): Promise<AccountAllocation> {
    this.assertInitialized();
    const family = new Set(input.familyCaseIds);
    family.add(input.rootCaseId);
    const familySize = family.size;
    const descendants = [...family].filter((id) => id !== input.rootCaseId);

    const balances: string[] = [];
    for (const account of [...this.accounts]) {
      const wallet = await this.refreshWallet(account);
      const requiredCoins =
        input.coinCost * (familySize + account.obligations.size);
      if (wallet.balanceCoins >= requiredCoins) {
        for (const descendant of descendants) {
          account.obligations.add(descendant);
        }
        this.caseAccountIds.set(input.rootCaseId, account.id);
        return { account, wallet };
      }
      balances.push(
        `${account.id}=${wallet.balanceCoins}/${requiredCoins}`,
      );
    }

    if (!this.auth.allowBootstrap) {
      throw new InsufficientFundsError(
        `Insufficient coins for case "${input.rootCaseId}" (family of ${familySize} case(s), ${input.coinCost} coins each): ${balances.join(", ") || "no accounts"}. Set EVAL_ALLOW_BOOTSTRAP=true to create extra accounts.`,
      );
    }

    const requiredCoins = input.coinCost * familySize;
    const created = await this.createBootstrapAccount(requiredCoins);
    for (const descendant of descendants) {
      created.obligations.add(descendant);
    }
    this.caseAccountIds.set(input.rootCaseId, created.id);
    this.logger.info("Created extra bootstrap eval account", {
      accountId: created.id,
      requiredCoins,
    });
    return { account: created, wallet: created.wallet };
  }

  async selectForDependent(input: {
    caseId: string;
    parentCaseId: string;
    descendantCaseIds: string[];
    coinCost: number;
  }): Promise<AccountAllocation> {
    this.assertInitialized();
    const accountId = this.caseAccountIds.get(input.parentCaseId);
    if (!accountId) {
      throw new AccountError(
        `No account assignment found for prerequisite case "${input.parentCaseId}"`,
      );
    }
    const account = this.accounts.find((item) => item.id === accountId);
    if (!account) {
      throw new AccountError(`Account "${accountId}" is not available`);
    }
    const wallet = await this.refreshWallet(account);
    const remaining = new Set(account.obligations);
    remaining.delete(input.caseId);
    for (const descendant of input.descendantCaseIds) {
      remaining.add(descendant);
    }
    const requiredCoins = input.coinCost * (1 + remaining.size);
    if (wallet.balanceCoins < requiredCoins) {
      throw new InsufficientFundsError(
        `Insufficient coins for follow-up case "${input.caseId}" on account ${account.id}: balance=${wallet.balanceCoins}, required=${requiredCoins} (${input.coinCost} coins for this case plus ${remaining.size} pending descendant(s)). Follow-up cases must run on their prerequisite's account.`,
      );
    }
    account.obligations = remaining;
    this.caseAccountIds.set(input.caseId, account.id);
    return { account, wallet };
  }

  releaseObligation(caseId: string): void {
    for (const account of this.accounts) {
      account.obligations.delete(caseId);
    }
  }

  releaseObligations(caseIds: string[]): void {
    for (const caseId of caseIds) {
      this.releaseObligation(caseId);
    }
  }

  accountSummaries(): Array<{ id: string; mode: string }> {
    return this.accounts.map((account) => ({
      id: account.id,
      mode: account.mode,
    }));
  }
}
