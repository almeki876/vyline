import { describe, expect, test } from "bun:test";
import { api } from "../api/client.js";
import { normalizeAccountId, useAuthStore } from "./authStore.js";

describe("normalizeAccountId", () => {
  test("maps internal content sessions back to the owning account", () => {
    expect(normalizeAccountId("main:content")).toBe("main");
    expect(normalizeAccountId("work")).toBe("work");
    expect(normalizeAccountId(null)).toBeNull();
  });
});

describe("logout lifecycle", () => {
  test("logs out locally without deleting the saved credential", async () => {
    const originalLogout = api.auth.logout;
    const originalAccounts = api.auth.accounts;
    const calls: string[] = [];
    api.auth.logout = async (accountId) => {
      calls.push(accountId);
      return { ok: true, accountId };
    };
    api.auth.accounts = async () => ({
      ok: true,
      active: [],
      saved: ["account-a"],
      sessions: [],
    });
    useAuthStore.setState({ activeAccountId: "account-a", accounts: ["account-a"] });

    try {
      await useAuthStore.getState().logout("account-a");
      expect(calls).toEqual(["account-a"]);
      expect(useAuthStore.getState().activeAccountId).toBeNull();
      expect(useAuthStore.getState().saved).toEqual(["account-a"]);
    } finally {
      api.auth.logout = originalLogout;
      api.auth.accounts = originalAccounts;
      useAuthStore.setState({
        activeAccountId: null,
        accounts: [],
        saved: [],
        sessions: [],
        loading: false,
        initialized: false,
        error: null,
      });
    }
  });
});

describe("onLoginSuccess (subdevice connect landing)", () => {
  test("refreshes accounts/sessions so the switcher is not empty until reload", async () => {
    const originalAccounts = api.auth.accounts;
    api.auth.accounts = async () => ({
      ok: true,
      active: ["audit-dummy-a", "audit-dummy-b"],
      saved: ["audit-dummy-a", "audit-dummy-b"],
      sessions: [
        {
          accountId: "audit-dummy-a",
          savedAt: "2026-12-26T00:00:00.000Z",
          hasToken: true,
          displayName: "ダミーA",
        },
        {
          accountId: "audit-dummy-b",
          savedAt: "2026-12-26T00:00:00.000Z",
          hasToken: true,
          displayName: "ダミーB",
        },
      ],
    });
    // State as after opening /login unauthenticated (self-pairing entry).
    useAuthStore.setState({
      activeAccountId: null,
      accounts: [],
      saved: [],
      sessions: [],
      initialized: true,
    });
    try {
      await useAuthStore.getState().onLoginSuccess("audit-dummy-a");
      expect(useAuthStore.getState().accounts).toEqual(["audit-dummy-a", "audit-dummy-b"]);
      expect(useAuthStore.getState().sessions.map((s) => s.displayName)).toEqual([
        "ダミーA",
        "ダミーB",
      ]);
      expect(useAuthStore.getState().activeAccountId).toBe("audit-dummy-a");
    } finally {
      api.auth.accounts = originalAccounts;
      useAuthStore.setState({
        activeAccountId: null,
        accounts: [],
        saved: [],
        sessions: [],
        loading: false,
        initialized: false,
        error: null,
      });
    }
  });
});

describe("switchAccount race", () => {
  test("a slow earlier switch does not overwrite the latest switch", async () => {
    const originalSwitch = api.auth.switch_;
    const originalAccounts = api.auth.accounts;
    const gate: { release: (() => void) | null } = { release: null };
    api.auth.switch_ = async (accountId) => {
      if (accountId === "account-a") {
        await new Promise<void>((resolve) => {
          gate.release = resolve;
        });
      }
      return { ok: true, accountId };
    };
    api.auth.accounts = async () => ({
      ok: true,
      active: ["account-a", "account-b"],
      saved: ["account-a", "account-b"],
      sessions: [],
    });
    useAuthStore.setState({ activeAccountId: null, accounts: [], error: null });
    try {
      const slowA = useAuthStore.getState().switchAccount("account-a");
      await useAuthStore.getState().switchAccount("account-b");
      expect(useAuthStore.getState().activeAccountId).toBe("account-b");
      gate.release?.();
      await slowA;
      // 先に始めた切替が後から完了しても、最新の選択を上書きしない。
      expect(useAuthStore.getState().activeAccountId).toBe("account-b");
    } finally {
      api.auth.switch_ = originalSwitch;
      api.auth.accounts = originalAccounts;
      useAuthStore.setState({
        activeAccountId: null,
        accounts: [],
        saved: [],
        sessions: [],
        loading: false,
        initialized: false,
        error: null,
      });
    }
  });
});
