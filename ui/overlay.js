// Screen-glow overlay: shows the mode from main (off, listen, work, act) as a data attribute; ui/overlay.css draws it.
window.glow?.onMode(mode => { document.body.dataset.mode = mode; });
