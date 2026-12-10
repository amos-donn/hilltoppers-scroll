// Reports this page's height to the Hilltoppers shell, so the Scroll can sit in
// a Topping frame with "Fit content".
//
// The protocol is the same one the menu topping uses (hilltoppers-topping-v1):
// the shell passes `host` and `session` on the iframe URL, then posts a
// `context` message with the chosen height mode. We report only while that mode
// is `content`. In a normal tab nothing is sent.
(() => {
  const params = new URLSearchParams(location.search);
  const host = params.get('host');
  const session = params.get('session');
  const content = document.querySelector('[data-topping-content]');
  if (!host || !session || !content || parent === window) return;

  let enabled = false;
  let frame = 0;
  let lastHeight = 0;

  function schedule() {
    if (!enabled || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      // Measure the content wrapper, not document.scrollHeight: the deck is
      // viewport-sized, so the latter would only ever grow.
      const bounds = content.getBoundingClientRect();
      const body = getComputedStyle(document.body);
      const height = Math.ceil(
        bounds.bottom +
          window.scrollY +
          (parseFloat(body.paddingBottom) || 0) +
          (parseFloat(body.marginBottom) || 0),
      );
      if (height <= 0 || height === lastHeight) return;
      lastHeight = height;
      parent.postMessage(
        { channel: 'hilltoppers-topping-v1', session, type: 'resize', height },
        host,
      );
    });
  }

  new ResizeObserver(schedule).observe(content);

  window.addEventListener('message', (event) => {
    if (event.source !== parent || event.origin !== host) return;
    const data = event.data;
    if (
      data?.channel !== 'hilltoppers-topping-v1' ||
      data.session !== session ||
      data.type !== 'context'
    ) {
      return;
    }
    enabled = data.heightMode === 'content';
    schedule();
  });

  window.addEventListener('resize', schedule);
})();
