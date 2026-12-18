/**
 * wrkr design overlay — Scout-style learn-by-demonstration for reaching UI states.
 * Injected into target pages via the browser proxy. Handles element highlighting,
 * click interception, info extraction, and recording mode.
 *
 * Modes: browse | mapping | recording
 * - browse: normal page interaction
 * - mapping: click sends element info via postMessage (no actual click)
 * - recording: capture clicks, fills, selects, hovers, scrolls, keypresses, navigations
 */
(function () {
  'use strict';

  let mode = 'browse';
  const WRKR_OVERLAY_ID = 'wrkr-design-overlay';
  const WRKR_TOOLTIP_ID = 'wrkr-design-tooltip';

  // Create overlay element for highlighting
  function createOverlay() {
    if (document.getElementById(WRKR_OVERLAY_ID)) return;
    const overlay = document.createElement('div');
    overlay.id = WRKR_OVERLAY_ID;
    overlay.style.cssText = `
      position: fixed;
      pointer-events: none;
      z-index: 999999;
      border: 2px solid #3b82f6;
      background: rgba(59, 130, 246, 0.15);
      box-sizing: border-box;
      transition: all 0.05s ease-out;
      display: none;
    `;
    document.body.appendChild(overlay);
  }

  // Create tooltip element
  function createTooltip() {
    if (document.getElementById(WRKR_TOOLTIP_ID)) return;
    const tooltip = document.createElement('div');
    tooltip.id = WRKR_TOOLTIP_ID;
    tooltip.style.cssText = `
      position: fixed;
      z-index: 1000000;
      background: rgba(17, 24, 39, 0.95);
      color: #f3f4f6;
      font-family: ui-monospace, monospace;
      font-size: 11px;
      padding: 6px 10px;
      border-radius: 6px;
      max-width: 320px;
      box-shadow: 0 4px 12px rgba(0,0,0,0.3);
      pointer-events: none;
      display: none;
      line-height: 1.4;
    `;
    document.body.appendChild(tooltip);
  }

  function getXPath(el) {
    if (!el || el.nodeType !== 1) return '';
    const parts = [];
    let current = el;
    while (current && current.nodeType === 1) {
      if (current.id && !current.id.includes(':') && !current.id.startsWith('__')) {
        parts.unshift(`//*[@id="${current.id}"]`);
        break;
      }
      let idx = 1;
      let sib = current.previousSibling;
      while (sib) {
        if (sib.nodeType === 1 && sib.tagName === current.tagName) idx++;
        sib = sib.previousSibling;
      }
      const tag = current.tagName.toLowerCase();
      parts.unshift(`/${tag}[${idx}]`);
      current = current.parentNode;
    }
    return parts.length ? '//' + parts.join('/') : '';
  }

  function getCssSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    const testId = el.getAttribute('data-testid') || el.getAttribute('data-test-id');
    if (testId) return `[data-testid="${testId}"]`;
    if (el.id && !el.id.includes(':') && !el.id.startsWith('__')) {
      return `#${el.id}`;
    }
    if (el.getAttribute('aria-label')) {
      return `[aria-label="${el.getAttribute('aria-label')}"]`;
    }
    const parts = [];
    let current = el;
    let depth = 0;
    while (current && current.nodeType === 1 && depth < 5) {
      let sel = current.tagName.toLowerCase();
      if (current.className && typeof current.className === 'string') {
        const classes = current.className.trim().split(/\s+/).filter((c) => c && !c.includes(':'));
        if (classes.length > 0 && classes.length <= 3) {
          sel += '.' + classes.slice(0, 3).join('.');
        }
      }
      const parent = current.parentNode;
      if (parent && parent.children) {
        const idx = Array.from(parent.children).indexOf(current) + 1;
        if (idx > 0) sel += `:nth-child(${idx})`;
      }
      parts.unshift(sel);
      current = parent;
      depth++;
    }
    return parts.join(' > ');
  }

  function getKeyStyles(el) {
    const cs = getComputedStyle(el);
    return {
      color: cs.color,
      background_color: cs.backgroundColor,
      font_size: cs.fontSize,
      font_family: cs.fontFamily,
      font_weight: cs.fontWeight,
      padding: cs.padding,
      margin: cs.margin,
      border_radius: cs.borderRadius,
      width: cs.width,
      height: cs.height,
      display: cs.display,
      visibility: cs.visibility,
      opacity: cs.opacity,
      position: cs.position,
      cursor: cs.cursor,
      line_height: cs.lineHeight,
      letter_spacing: cs.letterSpacing,
      text_align: cs.textAlign,
      text_decoration: cs.textDecoration,
      border: cs.border,
      box_shadow: cs.boxShadow,
      overflow: cs.overflow,
      flex_direction: cs.flexDirection,
      align_items: cs.alignItems,
      justify_content: cs.justifyContent,
      gap: cs.gap,
      transform: cs.transform,
      transition: cs.transition,
      z_index: cs.zIndex,
      min_width: cs.minWidth,
      max_width: cs.maxWidth,
      min_height: cs.minHeight,
      max_height: cs.maxHeight,
      outline: cs.outline,
      box_sizing: cs.boxSizing,
      flex_grow: cs.flexGrow,
      flex_shrink: cs.flexShrink,
      grid_template_columns: cs.gridTemplateColumns,
      grid_template_rows: cs.gridTemplateRows,
    };
  }

  function getElementInfo(el) {
    if (!el || el.nodeType !== 1) return null;
    const rect = el.getBoundingClientRect();
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id || null,
      class_name: typeof el.className === 'string' ? el.className : null,
      test_id: el.getAttribute('data-testid') || el.getAttribute('data-test-id') || null,
      aria_label: el.getAttribute('aria-label') || null,
      text_content: (el.textContent || '').trim().slice(0, 100) || null,
      xpath: getXPath(el),
      css_selector: getCssSelector(el),
      bounding_box: {
        x: rect.x + window.scrollX,
        y: rect.y + window.scrollY,
        width: rect.width,
        height: rect.height,
      },
      computed_styles: getKeyStyles(el),
    };
  }

  function highlightElement(el) {
    const overlay = document.getElementById(WRKR_OVERLAY_ID);
    if (!overlay || !el) return;
    const rect = el.getBoundingClientRect();
    overlay.style.display = 'block';
    overlay.style.left = rect.left + window.scrollX + 'px';
    overlay.style.top = rect.top + window.scrollY + 'px';
    overlay.style.width = rect.width + 'px';
    overlay.style.height = rect.height + 'px';
  }

  function hideHighlight() {
    const overlay = document.getElementById(WRKR_OVERLAY_ID);
    if (overlay) overlay.style.display = 'none';
  }

  function showTooltip(el, clientX, clientY) {
    const tooltip = document.getElementById(WRKR_TOOLTIP_ID);
    if (!tooltip || !el) return;
    const info = getElementInfo(el);
    if (!info) return;
    const lines = [
      `<strong>${info.tag}</strong>`,
      info.test_id ? `data-testid="${info.test_id}"` : null,
      info.id ? `#${info.id}` : null,
      info.aria_label ? `aria-label="${info.aria_label}"` : null,
      info.css_selector ? `selector: ${info.css_selector.slice(0, 60)}${info.css_selector.length > 60 ? '…' : ''}` : null,
    ].filter(Boolean);
    tooltip.innerHTML = lines.join('<br>');
    tooltip.style.display = 'block';
    tooltip.style.left = Math.min(clientX + 12, window.innerWidth - 330) + 'px';
    tooltip.style.top = (clientY + 12) + 'px';
  }

  function hideTooltip() {
    const tooltip = document.getElementById(WRKR_TOOLTIP_ID);
    if (tooltip) tooltip.style.display = 'none';
  }

  // Initialize on DOM ready
  function init() {
    createOverlay();
    createTooltip();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Highlight on hover (mapping and recording modes)
  document.addEventListener(
    'mouseover',
    (e) => {
      if (mode === 'browse') return;
      if (e.target.closest('#' + WRKR_OVERLAY_ID)) return;
      if (e.target.closest('#' + WRKR_TOOLTIP_ID)) return;
      highlightElement(e.target);
      showTooltip(e.target, e.clientX, e.clientY);
    },
    true
  );

  document.addEventListener(
    'mouseout',
    (e) => {
      if (mode === 'browse') return;
      if (!e.relatedTarget || !e.target.contains(e.relatedTarget)) {
        hideHighlight();
        hideTooltip();
      }
    },
    true
  );

  // Click interception
  document.addEventListener(
    'click',
    (e) => {
      if (mode === 'mapping') {
        e.preventDefault();
        e.stopPropagation();
        const info = getElementInfo(e.target);
        if (info) {
          window.parent.postMessage(
            { type: 'wrkr-element-selected', element: info },
            '*'
          );
        }
      } else if (mode === 'recording') {
        const info = getElementInfo(e.target);
        if (info) {
          window.parent.postMessage(
            {
              type: 'wrkr-step',
              event: 'click',
              element: info,
              timestamp: Date.now(),
            },
            '*'
          );
        }
      }
    },
    true
  );

  // Input recording
  document.addEventListener(
    'input',
    (e) => {
      if (mode !== 'recording') return;
      const info = getElementInfo(e.target);
      if (info) {
        window.parent.postMessage(
          {
            type: 'wrkr-step',
            event: 'fill',
            element: info,
            value: e.target.value,
            timestamp: Date.now(),
          },
          '*'
        );
      }
    },
    true
  );

  // Select/change recording
  document.addEventListener(
    'change',
    (e) => {
      if (mode !== 'recording') return;
      const info = getElementInfo(e.target);
      if (info) {
        const value = e.target.value != null ? String(e.target.value) : '';
        window.parent.postMessage(
          {
            type: 'wrkr-step',
            event: 'change',
            element: info,
            value,
            timestamp: Date.now(),
          },
          '*'
        );
      }
    },
    true
  );

  // Hover recording (debounced to avoid spam)
  let hoverTarget = null;
  let hoverTimer = null;
  document.addEventListener(
    'mouseenter',
    (e) => {
      if (mode !== 'recording') return;
      if (e.target.closest('#' + WRKR_OVERLAY_ID)) return;
      hoverTarget = e.target;
      if (hoverTimer) clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => {
        const info = getElementInfo(hoverTarget);
        if (info) {
          window.parent.postMessage(
            {
              type: 'wrkr-step',
              event: 'hover',
              element: info,
              timestamp: Date.now(),
            },
            '*'
          );
        }
        hoverTimer = null;
      }, 200);
    },
    true
  );

  // Keypress recording
  document.addEventListener(
    'keydown',
    (e) => {
      if (mode !== 'recording') return;
      const activeEl = document.activeElement;
      const info = activeEl ? getElementInfo(activeEl) : getPlaceholderElement();
      if (info) {
        window.parent.postMessage(
          {
            type: 'wrkr-step',
            event: 'keypress',
            element: info,
            value: e.key,
            timestamp: Date.now(),
          },
          '*'
        );
      }
    },
    true
  );

  // Minimal element placeholder for events without a target (scroll, navigate)
  function getPlaceholderElement() {
    const body = document.body;
    return body
      ? getElementInfo(body)
      : {
          tag: 'body',
          id: null,
          class_name: null,
          test_id: null,
          aria_label: null,
          text_content: null,
          xpath: '/html/body',
          css_selector: 'body',
          bounding_box: null,
        };
  }

  // Scroll recording
  let scrollTimer = null;
  window.addEventListener(
    'scroll',
    () => {
      if (mode !== 'recording') return;
      if (scrollTimer) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        const direction = window.scrollY > (window._wrkr_lastScrollY || 0) ? 'down' : 'up';
        window._wrkr_lastScrollY = window.scrollY;
        window.parent.postMessage(
          {
            type: 'wrkr-step',
            event: 'scroll',
            element: getPlaceholderElement(),
            value: direction,
            timestamp: Date.now(),
          },
          '*'
        );
        scrollTimer = null;
      }, 100);
    },
    { passive: true }
  );

  // Navigation recording (SPA)
  const origPushState = history.pushState;
  const origReplaceState = history.replaceState;

  history.pushState = function (...args) {
    origPushState.apply(this, args);
    if (mode === 'recording') {
      window.parent.postMessage(
        {
          type: 'wrkr-step',
          event: 'navigate',
          element: getPlaceholderElement(),
          value: window.location.href,
          timestamp: Date.now(),
        },
        '*'
      );
    }
  };

  history.replaceState = function (...args) {
    origReplaceState.apply(this, args);
    if (mode === 'recording') {
      window.parent.postMessage(
        {
          type: 'wrkr-step',
          event: 'navigate',
          element: getPlaceholderElement(),
          value: window.location.href,
          timestamp: Date.now(),
        },
        '*'
      );
    }
  };

  // Listen for mode changes from parent
  window.addEventListener('message', (e) => {
    if (!e.data || typeof e.data !== 'object') return;
    const d = e.data;

    if (d.type === 'wrkr-set-mode') {
      mode = d.mode || 'browse';
      if (mode === 'browse') {
        hideHighlight();
        hideTooltip();
      }
      return;
    }

    // State triggering: dispatch events to simulate UI states
    if (d.type === 'wrkr-trigger-state') {
      const { state, selector } = d;
      const el = selector ? document.querySelector(selector) : null;
      if (!el) {
        window.parent.postMessage({ type: 'wrkr-trigger-error', error: 'element not found', selector }, '*');
        return;
      }
      switch (state) {
        case 'hover':
          el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, view: window }));
          el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, view: window }));
          break;
        case 'focus':
          el.focus();
          el.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
          break;
        case 'active':
          el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, view: window }));
          break;
        case 'disabled':
          el.setAttribute('disabled', '');
          break;
        case 'checked':
          if (el.type === 'checkbox' || el.type === 'radio') el.checked = true;
          else if (el.getAttribute('role') === 'checkbox') el.setAttribute('aria-checked', 'true');
          break;
        case 'expanded':
          el.setAttribute('aria-expanded', 'true');
          break;
        case 'custom':
          if (d.classList) el.classList.add(...(Array.isArray(d.classList) ? d.classList : [d.classList]));
          if (d.attributes && typeof d.attributes === 'object') {
            for (const [k, v] of Object.entries(d.attributes)) el.setAttribute(k, String(v));
          }
          break;
        default:
          window.parent.postMessage({ type: 'wrkr-trigger-error', error: 'unknown state', state }, '*');
      }
      return;
    }

    // Theme switching
    if (d.type === 'wrkr-set-theme') {
      const { theme, method } = d;
      const root = document.documentElement;
      if (method === 'media-query') {
        const style = document.getElementById('wrkr-theme-override') || document.createElement('style');
        style.id = 'wrkr-theme-override';
        style.textContent = theme === 'dark'
          ? ':root { color-scheme: dark; }'
          : theme === 'light'
            ? ':root { color-scheme: light; }'
            : '';
        if (!style.parentNode) document.head.appendChild(style);
        if (typeof window.matchMedia !== 'undefined') {
          const mq = window.matchMedia('(prefers-color-scheme: dark)');
          const override = theme === 'dark' ? 'dark' : theme === 'light' ? 'light' : mq.matches ? 'dark' : 'light';
          root.style.colorScheme = override;
        }
      } else if (method === 'data-attribute') {
        root.setAttribute('data-theme', theme || '');
      } else if (method === 'class') {
        root.classList.remove('light', 'dark', 'theme-light', 'theme-dark');
        if (theme) root.classList.add(theme);
      }
      return;
    }

    // Element screenshot: get bounds for cropping
    if (d.type === 'wrkr-capture-element') {
      const { selector } = d;
      const el = selector ? document.querySelector(selector) : null;
      if (!el) {
        window.parent.postMessage({ type: 'wrkr-element-bounds', error: 'element not found', selector }, '*');
        return;
      }
      const rect = el.getBoundingClientRect();
      const computedStyles = getKeyStyles(el);
      window.parent.postMessage({
        type: 'wrkr-element-bounds',
        selector,
        x: rect.x + window.scrollX,
        y: rect.y + window.scrollY,
        width: rect.width,
        height: rect.height,
        computedStyles,
      }, '*');
    }
  });
})();
