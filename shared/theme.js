// Light and dark theme for all games.
// The page head sets data-theme before paint. This module binds the buttons.

const KEY = "games_theme_v1";

function writeTheme(value) {
  try {
    localStorage.setItem(KEY, value);
  } catch {}
}

export function initTheme() {
  const root = document.documentElement;
  let theme = root.getAttribute("data-theme") === "dark" ? "dark" : "light";

  function apply(next, persist) {
    theme = next === "dark" ? "dark" : "light";
    root.setAttribute("data-theme", theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#121212" : "#f5f4f1");
    document.querySelectorAll(".theme-btn").forEach((button) => {
      const dark = theme === "dark";
      button.textContent = dark ? "☀️" : "🌙";
      const label = dark ? "Светлая тема" : "Тёмная тема";
      button.title = label;
      button.setAttribute("aria-label", label);
    });
    if (persist) writeTheme(theme);
  }

  document.querySelectorAll(".theme-btn").forEach((button) => {
    button.addEventListener("click", () => {
      apply(theme === "dark" ? "light" : "dark", true);
    });
  });

  apply(theme, false);
  return {
    get: () => theme,
  };
}
