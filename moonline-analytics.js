/* Optional Google Analytics 4 tag for the standalone game. */
(() => {
  'use strict';

  const measurementId = document.currentScript?.dataset.measurementId?.trim();
  if (!/^G-[A-Z0-9]+$/.test(measurementId || '') || !/^https?:$/.test(location.protocol)) return;

  const dataLayer = window.dataLayer ||= [];
  function gtag() {
    dataLayer.push(arguments);
  }

  gtag('js', new Date());
  gtag('config', measurementId);
  let tagUnavailable = false;
  window.trackMoonlineEvent = (name, parameters = {}) => {
    if (tagUnavailable) return;
    gtag('event', name, { ...parameters, game_name: 'moonline', send_to: measurementId });
  };

  const tag = document.createElement('script');
  tag.async = true;
  tag.src = 'https://www.googletagmanager.com/gtag/js?id=' + measurementId;
  tag.addEventListener('error', () => { tagUnavailable = true; }, { once: true });
  document.head.append(tag);
})();
