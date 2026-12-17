(function () {
  'use strict';

  var LS_THEME = 'games_theme_v1';
  var LS_LANG = 'games_index_lang_v1';
  var root = document.documentElement;
  var themeBtn = document.getElementById('btn-theme');
  var flagBtns = Array.prototype.slice.call(document.querySelectorAll('.flag-btn'));

  var I18N = {
    ru: {
      appTitle: 'Игры',
      subtitle: 'Игры с друзьями',
      crocodileName: 'Крокодил',
      footer: 'Игры · мультиплеер через Supabase Realtime',
      themeDark: 'Тёмная тема',
      themeLight: 'Светлая тема'
    },
    en: {
      appTitle: 'Games',
      subtitle: 'Games with friends',
      crocodileName: 'Crocodile',
      footer: 'Games · multiplayer over Supabase Realtime',
      themeDark: 'Dark theme',
      themeLight: 'Light theme'
    }
  };

  function loadLang() {
    try {
      var v = localStorage.getItem(LS_LANG);
      if (v === 'en' || v === 'ru') return v;
    } catch (e) {}
    return 'ru';
  }

  var currentLang = loadLang();
  var currentTheme = root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';

  function t(key) {
    var dict = I18N[currentLang] || I18N.ru;
    return dict[key] !== undefined ? dict[key] : I18N.ru[key];
  }

  function updateFlags() {
    flagBtns.forEach(function (b) {
      var active = b.dataset.lang === currentLang;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function updateThemeButton() {
    var dark = currentTheme === 'dark';
    themeBtn.textContent = dark ? '☀️' : '🌙';
    var label = t(dark ? 'themeLight' : 'themeDark');
    themeBtn.title = label;
    themeBtn.setAttribute('aria-label', label);
  }

  function applyLanguage() {
    root.lang = currentLang;
    document.title = t('appTitle');
    document.querySelectorAll('[data-i18n]').forEach(function (el) {
      // Keep the text from index.html when a key is missing, so an old cached
      // script cannot blank a new card.
      var value = t(el.dataset.i18n);
      if (value !== undefined) el.textContent = value;
    });
    updateFlags();
    updateThemeButton();
  }

  function setLang(code) {
    if (code !== 'en' && code !== 'ru') return;
    if (code === currentLang) return;
    currentLang = code;
    try { localStorage.setItem(LS_LANG, code); } catch (e) {}
    applyLanguage();
  }

  function applyTheme(theme, persist) {
    currentTheme = theme === 'dark' ? 'dark' : 'light';
    root.setAttribute('data-theme', currentTheme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', currentTheme === 'dark' ? '#16120f' : '#f4efe6');
    if (persist) {
      try { localStorage.setItem(LS_THEME, currentTheme); } catch (e) {}
    }
    updateThemeButton();
  }

  themeBtn.addEventListener('click', function () {
    applyTheme(currentTheme === 'dark' ? 'light' : 'dark', true);
  });

  flagBtns.forEach(function (b) {
    b.addEventListener('click', function () { setLang(b.dataset.lang); });
  });

  var items = Array.prototype.slice.call(document.querySelectorAll('.item'));
  if (items.length) {
    var show = function (el) { el.classList.add('in'); };
    if ('IntersectionObserver' in window) {
      var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (e) {
          if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); }
        });
      }, { threshold: 0.01 });
      requestAnimationFrame(function () {
        items.forEach(function (el) { io.observe(el); });
      });
    } else {
      requestAnimationFrame(function () {
        items.forEach(show);
      });
    }
  }

  applyTheme(currentTheme, false);
  applyLanguage();
})();
