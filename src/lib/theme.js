// Theme resolution + application. Every .apex root must carry an explicit
// data-theme ("light"|"dark") because shared.css only defines light tokens for
// [data-theme="light"]; "auto" resolves against the OS preference.
import { STORAGE } from "./config.js";

const mql = () => window.matchMedia("(prefers-color-scheme: dark)");

export function resolveTheme(pref) {
  if (pref === "light" || pref === "dark") return pref;
  return mql().matches ? "dark" : "light"; // "auto" or unset
}

export async function getThemePref() {
  const s = (await chrome.storage.local.get(STORAGE.settings))[STORAGE.settings] || {};
  return s.theme || "auto";
}

export async function applyTheme() {
  const t = resolveTheme(await getThemePref());
  document.querySelectorAll(".apex").forEach((el) => el.setAttribute("data-theme", t));
  return t;
}

export async function setThemePref(pref) {
  const s = (await chrome.storage.local.get(STORAGE.settings))[STORAGE.settings] || {};
  await chrome.storage.local.set({ [STORAGE.settings]: { ...s, theme: pref } });
  return applyTheme();
}

// When in "auto", follow live OS changes.
mql().addEventListener("change", async () => {
  if ((await getThemePref()) === "auto") applyTheme();
});
