// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  getLocale,
  messages,
  setLocale,
  t,
  toggleLocale,
  tr,
  type MessageKey,
} from "@ludensagent/console/i18n";

afterEach(() => {
  setLocale("zh-CN");
  localStorage.removeItem("ludens.console.locale");
});

describe("console i18n", () => {
  it("defaults to zh-CN and toggles cleanly between zh-CN and en", () => {
    expect(getLocale()).toBe("zh-CN");
    expect(t("nav.overview")).toBe("总览");
    expect(tr("中文", "English")).toBe("中文");

    expect(toggleLocale()).toBe("en");
    expect(getLocale()).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(localStorage.getItem("ludens.console.locale")).toBe("en");
    expect(t("nav.overview")).toBe("Overview");
    expect(tr("中文", "English")).toBe("English");

    expect(toggleLocale()).toBe("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");
  });

  it("provides non-empty English translations for every non-blank message key", () => {
    setLocale("en");
    for (const key of Object.keys(messages) as MessageKey[]) {
      if (key === "topbar.brandSub") continue;
      expect(t(key).trim().length, `missing en translation for ${key}`).toBeGreaterThan(0);
    }
  });
});
