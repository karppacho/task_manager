/* Deliberately ES5 classic JavaScript: this screen must work before the modern application can be parsed. */
(function (window, document, navigator) {
  'use strict';

  var ua = navigator.userAgent || '';
  var ios = /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  var android = /Android/i.test(ua);
  var screen = document.getElementById('startup-status');
  var title = document.getElementById('startup-title');
  var message = document.getElementById('startup-message');
  var hint = document.getElementById('startup-hint');
  var retry = document.getElementById('startup-retry');
  var productName = screen.getAttribute && screen.getAttribute('data-product-name');

  function below(version, major, minor) {
    return Number(version[1]) < major || (Number(version[1]) === major && Number(version[2] || 0) < minor);
  }

  function oldBrowser() {
    var version;
    if (ios) {
      // CriOS/FxiOS are app versions, not the iOS WebKit version. Desktop-mode iPad identifies its core with Version/.
      version = /(?:CPU(?: iPhone)? OS|iPhone OS) (\d+)[._](\d+)/.exec(ua) || /Version\/(\d+)(?:\.(\d+))?/.exec(ua);
      return version ? below(version, 16, 4) : false;
    }
    version = /(?:Edg|EdgA)\/(\d+)/.exec(ua);
    if (version) return below(version, 111, 0);
    version = /(?:Chrome|Chromium)\/(\d+)/.exec(ua);
    if (version) return below(version, 111, 0);
    version = /Firefox\/(\d+)/.exec(ua);
    if (version) return below(version, 114, 0);
    version = /Version\/(\d+)(?:\.(\d+))?/.exec(ua);
    return Boolean(version && /Safari\//.test(ua) && below(version, 16, 4));
  }

  function requiredFeatures() {
    return Boolean(
      window.Promise && window.Promise.prototype.finally && window.Map && window.Set && window.Symbol &&
      window.URL && window.URLSearchParams && window.fetch && window.AbortController && window.globalThis &&
      window.Object.fromEntries && window.ResizeObserver && window.IntersectionObserver &&
      window.HTMLDialogElement && window.HTMLDialogElement.prototype.showModal &&
      window.crypto && window.crypto.randomUUID
    );
  }

  function show(heading, text, detail, button) {
    title.textContent = heading;
    message.textContent = text;
    hint.textContent = detail;
    retry.textContent = button;
    retry.removeAttribute('hidden');
    screen.removeAttribute('hidden');
  }

  var allowed = !oldBrowser() && requiredFeatures();
  if (!allowed) {
    var heading = 'Обновите браузер';
    var instruction = ios
      ? 'Обновите iOS или iPadOS до версии 16.4 или новее, затем откройте эту же ссылку в Safari.'
      : android
        ? 'Обновите Chrome и Android System WebView через магазин приложений, затем откройте эту же ссылку.'
        : 'Обновите браузер: Chrome или Edge 111+, Firefox 114+, Safari 16.4+. Затем откройте эту же ссылку.';
    if (!oldBrowser() && !window.isSecureContext && window.location.protocol === 'http:') {
      heading = 'Откройте защищённый адрес';
      instruction = 'Откройте защищённый адрес приложения (HTTPS), который вам прислали. Этот адрес не даёт браузеру нужные возможности.';
    }
    show(heading, 'Этому браузеру недоступны возможности, нужные для ' + (productName || 'этого приложения') + '.', instruction, 'Проверить снова');
  }

  retry.addEventListener('click', function () { window.location.reload(); });
  window.TaskManagerStartup = {
    allowed: allowed,
    ready: function () { screen.setAttribute('hidden', ''); },
    failed: function () {
      show('Не удалось загрузить приложение', 'Проверьте подключение к серверу и повторите попытку.', 'Ссылка и приглашение сохранятся при повторе.', 'Повторить');
    }
  };
}(window, document, navigator));
