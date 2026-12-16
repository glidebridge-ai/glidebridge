'use strict';
// Runs only in the hidden diagram window (app/diagram.mjs). It turns Mermaid
// source into SVG text; the chat window shows that text as an <img>, so no
// script or link inside the diagram can run there.
let diagramCount = 0;
window.renderDiagram = async (source, dark) => {
  try {
    window.mermaid.initialize({
      startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'default',
      htmlLabels: false, flowchart: {htmlLabels: false}, suppressErrorRendering: true,
      maxTextSize: 20000, maxEdges: 500, fontFamily: 'Segoe UI, Arial, sans-serif'
    });
    const {svg} = await window.mermaid.render('gbDiagram' + (++diagramCount), source);
    // Give the image its natural size, so a small diagram is not stretched.
    const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
    const box = root.viewBox?.baseVal;
    if (box?.width > 0 && box?.height > 0) {
      root.setAttribute('width', String(Math.ceil(box.width)));
      root.setAttribute('height', String(Math.ceil(box.height)));
      root.style.removeProperty('max-width');
    }
    return {ok: true, svg: new XMLSerializer().serializeToString(root)};
  } catch (err) {
    return {ok: false, message: String(err?.message || err || 'Unknown diagram error.')};
  } finally {
    document.body.replaceChildren();
  }
};
