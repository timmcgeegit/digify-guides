(function () {
  'use strict';

  var scriptEl = document.currentScript;
  var GUIDE_SLUG = (scriptEl && scriptEl.getAttribute('data-guide')) || 'default';
  var CONTAINER_SEL = (scriptEl && scriptEl.getAttribute('data-container')) || 'article.case-body';
  var API_BASE = '/api/comments/' + encodeURIComponent(GUIDE_SLUG);
  var AUTHOR_KEY = 'digify-guides:author';
  var MODE_KEY = 'digify-guides:comment-mode';
  var HINT_KEY = 'digify-guides:hint-dismissed';

  function loadBool(key, fallback) {
    try {
      var v = localStorage.getItem(key);
      if (v === '1') return true;
      if (v === '0') return false;
      return fallback;
    } catch (e) {
      return fallback;
    }
  }

  function saveBool(key, val) {
    try {
      localStorage.setItem(key, val ? '1' : '0');
    } catch (e) {}
  }

  function isTouchDevice() {
    return (
      (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) ||
      'ontouchstart' in window ||
      navigator.maxTouchPoints > 0
    );
  }

  var state = {
    comments: [],
    filter: 'open', // 'open' | 'resolved'
    drawerOpen: false,
    activeCommentId: null,
    pinModeFigId: null,
    replyingToId: null,
    pending: null, // open composer target
    // Collapsible bottom dock + Comment mode toggle (default OFF for clean native reading/copy/links)
    commentMode: loadBool(MODE_KEY, false),
    hintDismissed: loadBool(HINT_KEY, false),
    dockExpanded: false,
    capturedSelection: null, // live selection captured while Comment mode is ON
    tapTarget: null, // { el, captured } when tapping a block in Comment mode
  };

  var els = {
    railBtn: null,
    railCount: null,
    hintBar: null,
    selBtn: null,
    dockWrap: null,
    drawerBackdrop: null,
    drawer: null,
    modalBackdrop: null,
    ghostPin: null,
  };

  var selTimer = null;

  // ── Utilities ────────────────────────────────────────────────────────
  function djb2(str) {
    var h = 5381;
    for (var i = 0; i < str.length; i++) {
      h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    }
    return (h >>> 0).toString(36);
  }

  function loadAuthor() {
    try {
      return localStorage.getItem(AUTHOR_KEY) || '';
    } catch (e) {
      return '';
    }
  }

  function saveAuthor(name) {
    try {
      localStorage.setItem(AUTHOR_KEY, name);
    } catch (e) {}
  }

  function relTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    var diff = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
    if (diff < 60) return 'just now';
    if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
    if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
    if (diff < 604800) return Math.floor(diff / 86400) + 'd ago';
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'class') node.className = attrs[k];
        else if (k === 'text') node.textContent = attrs[k];
        else if (k.indexOf('on') === 0 && typeof attrs[k] === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), attrs[k]);
        } else if (attrs[k] !== null && attrs[k] !== undefined) {
          node.setAttribute(k, String(attrs[k]));
        }
      });
    }
    if (children) {
      (Array.isArray(children) ? children : [children]).forEach(function (ch) {
        if (ch === null || ch === undefined) return;
        node.appendChild(typeof ch === 'string' ? document.createTextNode(ch) : ch);
      });
    }
    return node;
  }

  function svgIcon(name, size) {
    var s = size || 15;
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', String(s));
    svg.setAttribute('height', String(s));
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    var paths = [];
    if (name === 'chevron-down') {
      paths = ['M4 6l4 4 4-4'];
    } else if (name === 'close') {
      paths = ['M4 4l8 8', 'M12 4l-8 8'];
    } else if (name === 'plus') {
      paths = ['M8 3.25v9.5', 'M3.25 8h9.5'];
    } else if (name === 'chat') {
      paths = ['M2.75 3.5h10.5a1 1 0 0 1 1 1v6.25a1 1 0 0 1-1 1H6.5L3.25 14v-2.25h-.5a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1z'];
    }
    paths.forEach(function (d) {
      var p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    });
    return svg;
  }

  function getContainer() {
    return document.querySelector(CONTAINER_SEL) || document.body;
  }

  function getOpenCount() {
    return state.comments.filter(function (c) {
      return !c.archived && !c.resolved;
    }).length;
  }

  // ── Anchor Assignment (Prose + Tables + Figures) ─────────────────────
  var ANCHOR_SELECTOR = 'p, li, blockquote, h1, h2, h3, h4, summary, figcaption, td, th, .ledger-val';

  function initAnchorsAndTargets() {
    var container = getContainer();
    var seen = Object.create(null);

    // 1. Prose & table cell anchors
    container.querySelectorAll(ANCHOR_SELECTOR).forEach(function (node) {
      if (node.closest('[data-comments-ui]')) return;
      if (node.dataset.anchor) return;
      var txt = (node.textContent || '').trim();
      if (!txt) return;
      var base = djb2(txt.slice(0, 80));
      seen[base] = (seen[base] || 0) + 1;
      node.dataset.anchor = seen[base] > 1 ? base + '-' + seen[base] : base;
    });

    // 2. Tables & table rows
    container.querySelectorAll('.tbl-wrap').forEach(function (wrap, tIdx) {
      var tbl = wrap.querySelector('table');
      if (!tbl || tbl.dataset.tableId) return;
      var tableId = 'tbl-' + (tIdx + 1);
      tbl.dataset.tableId = tableId;

      var bar = el('div', { class: 'dg-tbl-bar', 'data-comments-ui': 'true' }, [
        el('span', { text: 'Table ' + (tIdx + 1) + ' · Comment on cells, rows, or full table' }),
        el('button', {
          type: 'button',
          class: 'dg-mini-btn',
          'data-tbl-btn': tableId,
          text: '+ Comment on table',
          onClick: function () {
            openComposer({
              kind: 'table',
              anchorId: tableId,
              anchorLabel: 'Table ' + (tIdx + 1),
              anchorText: '',
              quote: 'Table ' + (tIdx + 1) + ' comparison',
              offset: 0,
              pin: null,
            });
          },
        }),
      ]);
      wrap.parentNode.insertBefore(bar, wrap);

      tbl.querySelectorAll('tbody tr').forEach(function (tr, rIdx) {
        var firstCell = tr.querySelector('td');
        var rowLabel = firstCell ? (firstCell.textContent || '').trim() : 'Row ' + (rIdx + 1);
        var rowId = tableId + '-row-' + (rIdx + 1);
        tr.dataset.rowId = rowId;
        tr.classList.add('dg-row-commentable');
        var lastCell = tr.querySelector('td:last-child');
        if (lastCell) {
          var btn = el('button', {
            type: 'button',
            class: 'dg-row-btn',
            'data-row-btn': rowId,
            'data-comments-ui': 'true',
            title: 'Comment on "' + rowLabel + '" row',
            text: '+',
            onClick: function (e) {
              e.stopPropagation();
              var existing = activeCommentsForAnchor(rowId);
              if (existing.length > 0 && !e.shiftKey) {
                openDrawer(existing[0].id);
                return;
              }
              openComposer({
                kind: 'table-row',
                anchorId: rowId,
                anchorLabel: 'Table · ' + rowLabel,
                anchorText: rowLabel,
                quote: 'Table row: ' + rowLabel,
                offset: 0,
                pin: null,
              });
            },
          });
          lastCell.appendChild(btn);
        }
      });
    });

    // 3. Figures & SVG diagrams (pin overlay + controls)
    container.querySelectorAll('figure.case-figure').forEach(function (fig, fIdx) {
      if (fig.dataset.figId) return;
      var figId = 'fig-' + (fIdx + 1);
      fig.dataset.figId = figId;

      var numEl = fig.querySelector('.fig-num');
      var titleEl = fig.querySelector('.fig-title');
      var figCode = numEl ? numEl.textContent.trim() : 'FIG 0' + (fIdx + 1);
      var figTitle = titleEl ? titleEl.textContent.trim() : 'Diagram ' + (fIdx + 1);
      fig.dataset.figLabel = figCode + ' · ' + figTitle;

      var svg = fig.querySelector('svg');
      if (svg && !svg.parentElement.classList.contains('dg-fig-stage')) {
        var stage = el('div', { class: 'dg-fig-stage', 'data-fig-stage': figId });
        svg.parentNode.insertBefore(stage, svg);
        stage.appendChild(svg);
        var pinLayer = el('div', { class: 'dg-pin-layer', 'data-pin-layer': figId });
        stage.appendChild(pinLayer);

        stage.addEventListener('click', function (e) {
          if (state.pinModeFigId !== figId) return;
          if (e.target.closest('.dg-pin')) return;
          var rect = svg.getBoundingClientRect();
          if (!rect.width || !rect.height) return;
          var xPct = Math.max(2, Math.min(98, ((e.clientX - rect.left) / rect.width) * 100));
          var yPct = Math.max(2, Math.min(98, ((e.clientY - rect.top) / rect.height) * 100));
          xPct = Math.round(xPct * 10) / 10;
          yPct = Math.round(yPct * 10) / 10;
          showGhostPin(pinLayer, xPct, yPct);
          exitPinMode();
          openComposer({
            kind: 'diagram-pin',
            anchorId: figId,
            anchorLabel: figCode + ' — ' + figTitle,
            anchorText: figTitle,
            quote: figCode + ' (' + figTitle + ')',
            offset: 0,
            pin: { xPct: xPct, yPct: yPct },
          });
        });
      }

      var head = fig.querySelector('.fig-head');
      if (head) {
        var actions = el('div', { class: 'dg-fig-actions', 'data-comments-ui': 'true' }, [
          el('button', {
            type: 'button',
            class: 'dg-mini-btn',
            'data-pin-toggle': figId,
            text: '+ Pin on diagram',
            onClick: function () {
              if (state.pinModeFigId === figId) exitPinMode();
              else enterPinMode(figId, fig, figCode);
            },
          }),
          el('button', {
            type: 'button',
            class: 'dg-mini-btn',
            'data-fig-btn': figId,
            text: '+ Comment',
            onClick: function () {
              exitPinMode();
              openComposer({
                kind: 'diagram',
                anchorId: figId,
                anchorLabel: figCode + ' — ' + figTitle,
                anchorText: figTitle,
                quote: figCode + ': ' + figTitle,
                offset: 0,
                pin: null,
              });
            },
          }),
        ]);
        head.appendChild(actions);
      }
    });

    // 4. Compact, dismissible inline review hint under hero meta
    var hero = container.querySelector('.case-hero');
    if (hero && !hero.querySelector('.dg-hint-bar')) {
      els.hintBar = el('div', { class: 'dg-hint-bar', 'data-comments-ui': 'true' }, [
        el('div', { class: 'dg-hint-text' }, [
          el('strong', { text: 'Inline review: ' }),
          'Turn on Comment mode to highlight text, tap table cells, or pin diagrams.',
        ]),
        el('div', { class: 'dg-hint-actions' }, [
          el('button', {
            type: 'button',
            class: 'dg-hint-enable',
            text: 'Enable',
            onClick: function () {
              state.dockExpanded = true;
              setCommentMode(true);
            },
          }),
          el('button', {
            type: 'button',
            class: 'dg-hint-dismiss',
            'aria-label': 'Dismiss review hint',
            title: 'Dismiss',
            onClick: function () {
              state.hintDismissed = true;
              saveBool(HINT_KEY, true);
              updateHintVisibility();
            },
          }, [svgIcon('close', 13)]),
        ]),
      ]);
      hero.appendChild(els.hintBar);
      updateHintVisibility();
    }
  }

  function updateHintVisibility() {
    if (!els.hintBar) return;
    els.hintBar.style.display = state.hintDismissed || state.commentMode ? 'none' : 'flex';
  }

  function enterPinMode(figId, fig, figCode) {
    exitPinMode();
    state.pinModeFigId = figId;
    var stage = fig.querySelector('[data-fig-stage="' + figId + '"]');
    if (stage) stage.classList.add('pin-mode');
    var btn = fig.querySelector('[data-pin-toggle="' + figId + '"]');
    if (btn) btn.classList.add('active');

    var banner = el('div', { class: 'dg-pin-banner', 'data-pin-banner': figId, 'data-comments-ui': 'true' }, [
      el('span', { text: 'PIN MODE: Click or tap anywhere on ' + figCode + ' to drop a comment pin (Esc to cancel)' }),
      el('button', { type: 'button', text: 'Cancel', onClick: exitPinMode }),
    ]);
    var scroll = fig.querySelector('.fig-scroll');
    if (scroll) fig.insertBefore(banner, scroll);
  }

  function exitPinMode() {
    if (!state.pinModeFigId) return;
    document.querySelectorAll('.dg-fig-stage.pin-mode').forEach(function (s) {
      s.classList.remove('pin-mode');
    });
    document.querySelectorAll('[data-pin-toggle].active').forEach(function (b) {
      b.classList.remove('active');
    });
    document.querySelectorAll('[data-pin-banner]').forEach(function (b) {
      b.remove();
    });
    state.pinModeFigId = null;
  }

  function showGhostPin(pinLayer, xPct, yPct) {
    clearGhostPin();
    var ghost = el('span', { class: 'dg-pin dg-ghost', text: '+' });
    ghost.style.left = xPct + '%';
    ghost.style.top = yPct + '%';
    pinLayer.appendChild(ghost);
    els.ghostPin = ghost;
  }

  function clearGhostPin() {
    if (els.ghostPin) {
      els.ghostPin.remove();
      els.ghostPin = null;
    }
  }

  // ── Top Rail Button ──────────────────────────────────────────────────
  function initRailButton() {
    var railInner = document.querySelector('.rail-inner');
    var printBtn = document.querySelector('.rail-inner .print-btn');
    els.railCount = el('span', { class: 'dg-rail-count zero', text: '0' });
    els.railBtn = el(
      'button',
      {
        type: 'button',
        class: 'dg-rail-btn',
        'data-comments-ui': 'true',
        onClick: function () {
          if (state.drawerOpen) closeDrawer();
          else openDrawer();
        },
      },
      ['Comments ', els.railCount]
    );
    if (railInner && printBtn) {
      railInner.insertBefore(els.railBtn, printBtn);
    } else if (railInner) {
      railInner.appendChild(els.railBtn);
    }
  }

  // ── Collapsible Bottom Bubble / Bar ──────────────────────────────────
  function setCommentMode(on) {
    state.commentMode = Boolean(on);
    saveBool(MODE_KEY, state.commentMode);
    if (!state.commentMode) {
      clearTapTarget();
      state.capturedSelection = null;
      hideSelBtn();
      exitPinMode();
    } else {
      // Immediately check if user already has text selected
      evaluateSelection();
    }
    renderDock();
    updateHintVisibility();
  }

  function clearTapTarget() {
    if (state.tapTarget && state.tapTarget.el) {
      state.tapTarget.el.removeAttribute('data-tap-selected');
    }
    state.tapTarget = null;
  }

  function renderDock() {
    if (!els.dockWrap) {
      els.dockWrap = el('div', { class: 'dg-dock-wrap', 'data-comments-ui': 'true' });
      document.body.appendChild(els.dockWrap);
    }
    els.dockWrap.innerHTML = '';

    var openCount = getOpenCount();
    var hasActiveTarget = Boolean(state.commentMode && (state.capturedSelection || state.tapTarget));
    var showExpanded = state.dockExpanded || hasActiveTarget;
    els.dockWrap.classList.toggle('expanded', showExpanded);

    // Collapsed single bubble
    if (!showExpanded) {
      var bubbleKids = [
        el('span', { class: 'dg-bubble-dot', 'aria-hidden': 'true' }),
        svgIcon('chat', 14),
        el('span', { text: state.commentMode ? 'Comment ON' : 'Comment' }),
      ];
      if (openCount > 0) {
        bubbleKids.push(el('span', { class: 'dg-bubble-badge', text: String(openCount) }));
      }
      els.dockWrap.appendChild(
        el(
          'button',
          {
            type: 'button',
            class: 'dg-bubble' + (state.commentMode ? ' mode-on' : ''),
            'aria-label': 'Open comment controls',
            onClick: function () {
              state.dockExpanded = true;
              renderDock();
            },
          },
          bubbleKids
        )
      );
      return;
    }

    // Expanded bottom bar
    var dockKids = [];

    // Contextual action strip when text is selected OR a block is tapped in Comment mode
    if (state.commentMode && state.capturedSelection) {
      var cap = state.capturedSelection;
      dockKids.push(
        el('div', { class: 'dg-dock-context' }, [
          el('span', { class: 'dg-dock-snippet', text: '“' + cap.quote + '”' }),
          el('button', {
            type: 'button',
            class: 'dg-dock-cta',
            text: '+ Comment',
            onMousedown: function (e) {
              e.preventDefault();
            },
            onClick: function () {
              var payload = state.capturedSelection;
              state.capturedSelection = null;
              hideSelBtn();
              try {
                window.getSelection().removeAllRanges();
              } catch (err) {}
              renderDock();
              openComposer(payload);
            },
          }),
          el(
            'button',
            {
              type: 'button',
              class: 'dg-dock-clear',
              'aria-label': 'Clear selection',
              onClick: function () {
                state.capturedSelection = null;
                hideSelBtn();
                try {
                  window.getSelection().removeAllRanges();
                } catch (err) {}
                renderDock();
              },
            },
            [svgIcon('close', 14)]
          ),
        ])
      );
    } else if (state.commentMode && state.tapTarget) {
      var tap = state.tapTarget.captured;
      dockKids.push(
        el('div', { class: 'dg-dock-context' }, [
          el('span', { class: 'dg-dock-snippet', text: tap.anchorLabel ? tap.anchorLabel + ': ' + tap.quote : '“' + tap.quote + '”' }),
          el('button', {
            type: 'button',
            class: 'dg-dock-cta',
            text: '+ Comment',
            onClick: function () {
              var payload = state.tapTarget.captured;
              clearTapTarget();
              renderDock();
              openComposer(payload);
            },
          }),
          el(
            'button',
            {
              type: 'button',
              class: 'dg-dock-clear',
              'aria-label': 'Clear selected block',
              onClick: function () {
                clearTapTarget();
                renderDock();
              },
            },
            [svgIcon('close', 14)]
          ),
        ])
      );
    }

    // Main single-row controls
    var toggleBtn = el(
      'button',
      {
        type: 'button',
        class: 'dg-mode-toggle' + (state.commentMode ? ' on' : ''),
        'aria-pressed': state.commentMode ? 'true' : 'false',
        onClick: function () {
          setCommentMode(!state.commentMode);
        },
      },
      [
        el('span', { class: 'dg-switch-track', 'aria-hidden': 'true' }, [el('span', { class: 'dg-switch-knob' })]),
        el('span', { text: state.commentMode ? 'Comment ON' : 'Comment OFF' }),
      ]
    );

    var threadsBtn = el(
      'button',
      {
        type: 'button',
        class: 'dg-dock-btn',
        'aria-label': 'Open comments drawer (' + openCount + ' open)',
        title: 'Threads (' + openCount + ')',
        onClick: function () {
          openDrawer();
        },
      },
      [
        svgIcon('chat', 14),
        el('span', { class: 'dg-dock-threads-label', text: 'Threads' }),
        el('span', {
          class: 'dg-dock-count' + (openCount > 0 ? ' has-open' : ''),
          text: String(openCount),
        }),
      ]
    );

    var pageNoteBtn = el(
      'button',
      {
        type: 'button',
        class: 'dg-dock-btn',
        title: 'Add a general note on this page',
        onClick: function () {
          openComposer({
            kind: 'page',
            anchorId: 'page',
            anchorLabel: 'General Note',
            anchorText: '',
            quote: '',
            offset: 0,
            pin: null,
          });
        },
      },
      [svgIcon('plus', 13), el('span', { text: 'Note' })]
    );

    var collapseBtn = el(
      'button',
      {
        type: 'button',
        class: 'dg-dock-collapse',
        title: 'Collapse to bubble',
        'aria-label': 'Collapse comment bar to single bubble',
        onClick: function () {
          state.dockExpanded = false;
          clearTapTarget();
          state.capturedSelection = null;
          hideSelBtn();
          renderDock();
        },
      },
      [svgIcon('chevron-down', 16)]
    );

    dockKids.push(
      el('div', { class: 'dg-dock-row' }, [
        toggleBtn,
        el('span', { class: 'dg-dock-sep', 'aria-hidden': 'true' }),
        threadsBtn,
        pageNoteBtn,
        el('span', { class: 'dg-dock-sep push-right', 'aria-hidden': 'true' }),
        collapseBtn,
      ])
    );

    // Concise single-line mode status
    dockKids.push(
      el('div', { class: 'dg-dock-tip' }, [
        el('strong', { text: state.commentMode ? 'Comment mode · ' : 'Reading mode · ' }),
        state.commentMode
          ? 'highlight text or tap any paragraph or table cell'
          : 'native highlight, copy & links untouched',
      ])
    );

    els.dockWrap.appendChild(el('div', { class: 'dg-dock' }, dockKids));
  }

  // ── Text Selection & Tap-Block Handling (Gated by commentMode) ───────
  function hideSelBtn() {
    if (els.selBtn) {
      els.selBtn.remove();
      els.selBtn = null;
    }
  }

  function computeOffsetInAnchor(anchorEl, range) {
    try {
      var pre = document.createRange();
      pre.selectNodeContents(anchorEl);
      pre.setEnd(range.startContainer, range.startOffset);
      return pre.toString().length;
    } catch (e) {
      return 0;
    }
  }

  function evaluateSelection() {
    if (!state.commentMode || state.pending || state.pinModeFigId) {
      hideSelBtn();
      if (state.capturedSelection) {
        state.capturedSelection = null;
        renderDock();
      }
      return;
    }

    var sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      hideSelBtn();
      if (state.capturedSelection) {
        state.capturedSelection = null;
        renderDock();
      }
      return;
    }

    var quote = sel.toString().trim();
    if (quote.length < 2) {
      hideSelBtn();
      if (state.capturedSelection) {
        state.capturedSelection = null;
        renderDock();
      }
      return;
    }

    var range = sel.getRangeAt(0);
    var common = range.commonAncestorContainer;
    var startEl = common.nodeType === 1 ? common : common.parentElement;
    if (!startEl || startEl.closest('[data-comments-ui]')) {
      hideSelBtn();
      return;
    }

    var container = getContainer();
    if (!container.contains(startEl)) {
      hideSelBtn();
      return;
    }

    var anchorEl = startEl.closest('[data-anchor]');
    if (!anchorEl) {
      var sc = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
      anchorEl = sc && sc.closest('[data-anchor]');
    }
    if (!anchorEl) {
      hideSelBtn();
      return;
    }

    var rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      hideSelBtn();
      return;
    }

    var isCell = anchorEl.tagName === 'TD' || anchorEl.tagName === 'TH';
    var anchorLabel = '';
    if (isCell) {
      var tr = anchorEl.closest('tr');
      var firstTd = tr && tr.querySelector('td');
      anchorLabel = 'Table cell' + (firstTd ? ' · ' + (firstTd.textContent || '').trim() : '');
    } else if (anchorEl.tagName === 'FIGCAPTION') {
      var fig = anchorEl.closest('figure');
      anchorLabel = fig && fig.dataset.figLabel ? fig.dataset.figLabel + ' caption' : 'Figure caption';
    }

    var captured = {
      kind: isCell ? 'table-cell' : 'text',
      anchorId: anchorEl.dataset.anchor,
      anchorLabel: anchorLabel,
      anchorText: (anchorEl.textContent || '').trim().slice(0, 280),
      quote: quote.slice(0, 500),
      offset: computeOffsetInAnchor(anchorEl, range),
      pin: null,
    };

    clearTapTarget();
    state.capturedSelection = captured;
    renderDock();

    // On touch / iOS devices, keep the button ONLY in the bottom dock so it never collides with Apple's native Copy/Look Up menu.
    if (isTouchDevice()) {
      hideSelBtn();
      return;
    }

    // On desktop fine-pointer devices, also show the crisp floating "+ Comment" button above the selection
    hideSelBtn();
    var btn = el('button', {
      type: 'button',
      class: 'dg-sel-btn',
      'data-comments-ui': 'true',
      text: '+ Comment',
      onMousedown: function (e) {
        e.preventDefault();
      },
      onClick: function (e) {
        e.preventDefault();
        e.stopPropagation();
        hideSelBtn();
        state.capturedSelection = null;
        try {
          window.getSelection().removeAllRanges();
        } catch (err) {}
        renderDock();
        openComposer(captured);
      },
    });
    var left = Math.max(70, Math.min(window.innerWidth - 70, rect.left + rect.width / 2));
    var top = Math.max(46, rect.top - 8);
    btn.style.left = left + 'px';
    btn.style.top = top + 'px';
    document.body.appendChild(btn);
    els.selBtn = btn;
  }

  function scheduleSelectionCheck(delayMs) {
    clearTimeout(selTimer);
    selTimer = setTimeout(evaluateSelection, delayMs);
  }

  function handleContainerClick(e) {
    // Only tap-select blocks when Comment mode is explicitly ON
    if (!state.commentMode || state.pending || state.pinModeFigId || state.drawerOpen) return;

    // Never hijack links, buttons, controls, summaries, or existing comment marks
    if (e.target.closest('a, button, summary, input, textarea, select, label, mark.dg-mark, [data-comments-ui]')) {
      return;
    }

    // If the user just made a text selection, let selection handling own it
    var sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length >= 2) {
      return;
    }

    var anchorEl = e.target.closest('[data-anchor]');
    if (!anchorEl) {
      if (state.tapTarget) {
        clearTapTarget();
        renderDock();
      }
      return;
    }

    // Toggle off if tapping the same block again
    if (state.tapTarget && state.tapTarget.el === anchorEl) {
      clearTapTarget();
      renderDock();
      return;
    }

    clearTapTarget();
    var fullText = (anchorEl.textContent || '').trim();
    if (!fullText) return;

    var isCell = anchorEl.tagName === 'TD' || anchorEl.tagName === 'TH';
    var anchorLabel = '';
    if (isCell) {
      var tr = anchorEl.closest('tr');
      var firstTd = tr && tr.querySelector('td');
      anchorLabel = 'Table cell' + (firstTd ? ' · ' + (firstTd.textContent || '').trim() : '');
    } else if (anchorEl.tagName === 'FIGCAPTION') {
      var fig = anchorEl.closest('figure');
      anchorLabel = fig && fig.dataset.figLabel ? fig.dataset.figLabel + ' caption' : 'Figure caption';
    }

    anchorEl.setAttribute('data-tap-selected', 'true');
    state.tapTarget = {
      el: anchorEl,
      captured: {
        kind: isCell ? 'table-cell' : 'text',
        anchorId: anchorEl.dataset.anchor,
        anchorLabel: anchorLabel,
        anchorText: fullText.slice(0, 280),
        quote: fullText.slice(0, 140) + (fullText.length > 140 ? '…' : ''),
        offset: 0,
        pin: null,
      },
    };
    renderDock();
    updateHintVisibility();
  }

  // ── Rendering Highlights, Pins & Row Badges ──────────────────────────
  function activeCommentsForAnchor(anchorId) {
    return state.comments.filter(function (c) {
      return !c.archived && c.anchorId === anchorId;
    });
  }

  function unwrapAllMarks() {
    document.querySelectorAll('mark.dg-mark').forEach(function (mark) {
      var parent = mark.parentNode;
      if (!parent) return;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
      parent.normalize();
    });
  }

  function wrapQuoteInElement(elNode, quote, offset, comment) {
    if (!elNode || !quote) return false;
    var cleanQuote = quote.replace(/…$/, '');
    var walker = document.createTreeWalker(elNode, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        if (n.parentElement && n.parentElement.closest('[data-comments-ui]')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    var nodes = [];
    var full = '';
    var cur;
    while ((cur = walker.nextNode())) {
      nodes.push({ node: cur, start: full.length, end: full.length + cur.nodeValue.length });
      full += cur.nodeValue;
    }

    var idx = -1;
    if (typeof offset === 'number' && offset >= 0 && full.slice(offset, offset + cleanQuote.length) === cleanQuote) {
      idx = offset;
    } else {
      idx = full.indexOf(cleanQuote);
    }
    if (idx === -1) return false;

    var endIdx = idx + cleanQuote.length;
    var slices = [];
    nodes.forEach(function (info) {
      if (info.end <= idx || info.start >= endIdx) return;
      var s = Math.max(0, idx - info.start);
      var e = Math.min(info.node.nodeValue.length, endIdx - info.start);
      if (e > s) slices.push({ node: info.node, start: s, end: e });
    });

    for (var i = slices.length - 1; i >= 0; i--) {
      var sl = slices[i];
      var r = document.createRange();
      r.setStart(sl.node, sl.start);
      r.setEnd(sl.node, sl.end);
      var mark = el('mark', {
        class:
          'dg-mark' +
          (comment.resolved ? ' dg-resolved' : '') +
          (state.activeCommentId === comment.id ? ' dg-active' : ''),
        'data-comment-id': comment.id,
        title: comment.author + ': ' + comment.body.slice(0, 100),
        onClick: function (e) {
          e.stopPropagation();
          openDrawer(comment.id);
        },
      });
      try {
        r.surroundContents(mark);
      } catch (err) {}
    }
    return true;
  }

  function renderAnnotations() {
    var visible = state.comments.filter(function (c) {
      return !c.archived;
    });
    var openCount = getOpenCount();

    if (els.railCount) {
      els.railCount.textContent = String(openCount);
      els.railCount.classList.toggle('zero', openCount === 0);
    }

    unwrapAllMarks();
    var container = getContainer();
    visible.forEach(function (c) {
      if (c.kind !== 'text' && c.kind !== 'table-cell') return;
      var target = container.querySelector('[data-anchor="' + CSS.escape(c.anchorId) + '"]');
      if (!target && c.anchorText) {
        var all = container.querySelectorAll('[data-anchor]');
        for (var i = 0; i < all.length; i++) {
          if ((all[i].textContent || '').trim().indexOf(c.quote.replace(/…$/, '')) !== -1) {
            target = all[i];
            break;
          }
        }
      }
      if (target) wrapQuoteInElement(target, c.quote, c.offset, c);
    });

    document.querySelectorAll('[data-pin-layer]').forEach(function (layer) {
      var figId = layer.getAttribute('data-pin-layer');
      layer.querySelectorAll('.dg-pin:not(.dg-ghost)').forEach(function (p) {
        p.remove();
      });

      var pins = visible.filter(function (c) {
        return c.kind === 'diagram-pin' && c.anchorId === figId && c.pin;
      });
      pins.forEach(function (c, idx) {
        var pinNum = idx + 1;
        c._pinNumber = pinNum;
        var btn = el('button', {
          type: 'button',
          class:
            'dg-pin' +
            (c.resolved ? ' dg-resolved' : '') +
            (state.activeCommentId === c.id ? ' dg-active' : ''),
          'data-pin-comment': c.id,
          text: String(pinNum),
          title: '#' + pinNum + ' · ' + c.author + ': ' + c.body.slice(0, 120),
          onClick: function (e) {
            e.stopPropagation();
            openDrawer(c.id);
          },
        });
        btn.style.left = c.pin.xPct + '%';
        btn.style.top = c.pin.yPct + '%';
        layer.appendChild(btn);
      });

      var figOpen = visible.filter(function (c) {
        return (c.kind === 'diagram' || c.kind === 'diagram-pin') && c.anchorId === figId && !c.resolved;
      }).length;
      var figBtn = document.querySelector('[data-fig-btn="' + figId + '"]');
      if (figBtn) {
        figBtn.textContent = figOpen > 0 ? '+ Comment (' + figOpen + ')' : '+ Comment';
      }
    });

    document.querySelectorAll('[data-tbl-btn]').forEach(function (btn) {
      var tblId = btn.getAttribute('data-tbl-btn');
      var cnt = visible.filter(function (c) {
        return c.kind === 'table' && c.anchorId === tblId && !c.resolved;
      }).length;
      btn.textContent = cnt > 0 ? '+ Comment on table (' + cnt + ')' : '+ Comment on table';
    });

    document.querySelectorAll('[data-row-btn]').forEach(function (btn) {
      var rowId = btn.getAttribute('data-row-btn');
      var cnt = visible.filter(function (c) {
        return c.kind === 'table-row' && c.anchorId === rowId && !c.resolved;
      }).length;
      btn.textContent = cnt > 0 ? String(cnt) : '+';
      btn.classList.toggle('has-comments', cnt > 0);
    });

    renderDock();
    if (state.drawerOpen) renderDrawer();
  }

  // ── Jump from Drawer Card -> Page Target ─────────────────────────────
  function pulseElement(node) {
    if (!node) return;
    node.scrollIntoView({ behavior: 'smooth', block: 'center' });
    node.classList.add('dg-pulse');
    setTimeout(function () {
      node.classList.remove('dg-pulse');
    }, 1800);
  }

  function focusCommentTarget(c) {
    state.activeCommentId = c.id;
    renderAnnotations();

    if (c.kind === 'diagram-pin') {
      var pin = document.querySelector('[data-pin-comment="' + CSS.escape(c.id) + '"]');
      var fig = document.querySelector('figure[data-fig-id="' + CSS.escape(c.anchorId) + '"]');
      if (fig) fig.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (pin) {
        pin.classList.add('dg-active');
        setTimeout(function () {
          if (state.activeCommentId !== c.id) pin.classList.remove('dg-active');
        }, 2000);
      }
    } else if (c.kind === 'diagram') {
      pulseElement(document.querySelector('figure[data-fig-id="' + CSS.escape(c.anchorId) + '"]'));
    } else if (c.kind === 'table') {
      pulseElement(document.querySelector('table[data-table-id="' + CSS.escape(c.anchorId) + '"]'));
    } else if (c.kind === 'table-row') {
      pulseElement(document.querySelector('tr[data-row-id="' + CSS.escape(c.anchorId) + '"]'));
    } else if (c.kind === 'text' || c.kind === 'table-cell') {
      var mark = document.querySelector('mark[data-comment-id="' + CSS.escape(c.id) + '"]');
      if (mark) {
        mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else {
        pulseElement(document.querySelector('[data-anchor="' + CSS.escape(c.anchorId) + '"]'));
      }
    }
  }

  // ── Composer Modal ───────────────────────────────────────────────────
  function closeComposer() {
    state.pending = null;
    clearGhostPin();
    if (els.modalBackdrop) {
      els.modalBackdrop.remove();
      els.modalBackdrop = null;
    }
  }

  function kindBadgeText(kind, label, pinNum) {
    if (kind === 'diagram-pin') return (label || 'Diagram') + (pinNum ? ' · PIN #' + pinNum : ' · PIN');
    if (kind === 'diagram') return label || 'DIAGRAM';
    if (kind === 'table-row') return label || 'TABLE ROW';
    if (kind === 'table-cell') return label || 'TABLE CELL';
    if (kind === 'table') return label || 'TABLE';
    if (kind === 'page') return 'GENERAL NOTE';
    return label || 'INLINE TEXT';
  }

  function openComposer(pending) {
    closeComposer();
    state.pending = pending;

    var nameInput = el('input', {
      type: 'text',
      class: 'dg-input',
      placeholder: 'Your name',
      value: loadAuthor(),
      maxlength: '80',
    });
    var bodyInput = el('textarea', {
      class: 'dg-textarea',
      placeholder: 'Write your question or feedback…',
      maxlength: '4000',
    });
    var errEl = el('p', { class: 'dg-error', text: '' });
    errEl.style.display = 'none';

    var submitBtn = el('button', { type: 'submit', class: 'dg-btn-primary', text: 'Post comment' });

    function doSubmit(e) {
      if (e) e.preventDefault();
      var author = nameInput.value.trim();
      var body = bodyInput.value.trim();
      if (!author) {
        errEl.textContent = 'Please enter your name.';
        errEl.style.display = 'block';
        nameInput.focus();
        return;
      }
      if (!body) {
        errEl.textContent = 'Please enter a comment.';
        errEl.style.display = 'block';
        bodyInput.focus();
        return;
      }
      saveAuthor(author);
      submitBtn.disabled = true;
      submitBtn.textContent = 'Saving…';
      errEl.style.display = 'none';

      fetch(API_BASE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: pending.kind,
          author: author,
          body: body,
          quote: pending.quote || '',
          anchorId: pending.anchorId || '',
          anchorLabel: pending.anchorLabel || '',
          anchorText: pending.anchorText || '',
          offset: pending.offset || 0,
          pin: pending.pin || null,
        }),
      })
        .then(function (r) {
          return r.json().then(function (d) {
            return { ok: r.ok, data: d };
          });
        })
        .then(function (res) {
          if (!res.ok) throw new Error((res.data && res.data.error) || 'Failed to save comment');
          state.comments.push(res.data.comment);
          var newId = res.data.comment.id;
          closeComposer();
          state.filter = 'open';
          renderAnnotations();
          openDrawer(newId);
        })
        .catch(function (err) {
          errEl.textContent = err.message || 'Could not save comment.';
          errEl.style.display = 'block';
          submitBtn.disabled = false;
          submitBtn.textContent = 'Post comment';
        });
    }

    bodyInput.addEventListener('keydown', function (e) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') doSubmit(e);
    });

    var form = el('form', { onSubmit: doSubmit }, [
      el('label', { class: 'dg-field' }, [
        el('span', { class: 'dg-field-label', text: 'Your name' }),
        nameInput,
      ]),
      el('label', { class: 'dg-field' }, [
        el('span', { class: 'dg-field-label', text: 'Comment' }),
        bodyInput,
      ]),
      errEl,
      el('div', { class: 'dg-modal-actions' }, [
        el('button', { type: 'button', class: 'dg-btn-secondary', text: 'Cancel', onClick: closeComposer }),
        submitBtn,
      ]),
    ]);

    var contextText = pending.quote || pending.anchorLabel || '';
    var modalChildren = [
      el('div', { class: 'dg-modal-head' }, [
        el('div', {}, [
          el('p', { class: 'dg-modal-eyebrow', text: kindBadgeText(pending.kind, pending.anchorLabel) }),
          el('h3', { class: 'dg-modal-title', text: 'Add a comment' }),
        ]),
        el(
          'button',
          {
            type: 'button',
            class: 'dg-drawer-close',
            'aria-label': 'Close comment composer',
            onClick: closeComposer,
          },
          [svgIcon('close', 14)]
        ),
      ]),
    ];
    if (contextText) {
      modalChildren.push(
        el('div', {
          class: 'dg-modal-context',
          text: pending.kind === 'text' || pending.kind === 'table-cell' ? '“' + contextText + '”' : contextText,
        })
      );
    }
    modalChildren.push(form);

    var modal = el(
      'div',
      {
        class: 'dg-modal',
        onClick: function (e) {
          e.stopPropagation();
        },
      },
      modalChildren
    );
    var backdrop = el(
      'div',
      { class: 'dg-modal-backdrop', 'data-comments-ui': 'true', onClick: closeComposer },
      modal
    );
    document.body.appendChild(backdrop);
    els.modalBackdrop = backdrop;

    if (nameInput.value.trim()) bodyInput.focus();
    else nameInput.focus();
  }

  // ── Slide-Over Drawer ────────────────────────────────────────────────
  function openDrawer(focusId) {
    state.drawerOpen = true;
    if (focusId) {
      state.activeCommentId = focusId;
      var target = state.comments.find(function (c) {
        return c.id === focusId;
      });
      if (target) state.filter = target.resolved ? 'resolved' : 'open';
    }
    renderDrawer();
    if (focusId) {
      var card = document.querySelector('[data-drawer-card="' + CSS.escape(focusId) + '"]');
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  function closeDrawer() {
    state.drawerOpen = false;
    state.activeCommentId = null;
    state.replyingToId = null;
    if (els.drawerBackdrop) {
      els.drawerBackdrop.remove();
      els.drawerBackdrop = null;
    }
    if (els.drawer) {
      els.drawer.remove();
      els.drawer = null;
    }
    renderAnnotations();
  }

  function patchComment(id, bodyObj) {
    return fetch(API_BASE + '/' + encodeURIComponent(id), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyObj),
    })
      .then(function (r) {
        return r.json().then(function (d) {
          return { ok: r.ok, data: d };
        });
      })
      .then(function (res) {
        if (!res.ok) throw new Error((res.data && res.data.error) || 'Update failed');
        var idx = state.comments.findIndex(function (c) {
          return c.id === id;
        });
        if (idx !== -1) state.comments[idx] = res.data.comment;
        renderAnnotations();
      });
  }

  function copyCommentsAsMarkdown(btn) {
    var open = state.comments.filter(function (c) {
      return !c.archived && !c.resolved;
    });
    var lines = ['# Comments on ' + GUIDE_SLUG, ''];
    if (open.length === 0) {
      lines.push('_No open comments._');
    } else {
      open.forEach(function (c, i) {
        var tag = kindBadgeText(c.kind, c.anchorLabel, c._pinNumber);
        lines.push('## ' + (i + 1) + '. [' + tag + '] ' + c.author + ' (' + c.createdAt.slice(0, 10) + ')');
        if (c.quote) lines.push('> ' + c.quote);
        if (c.pin) lines.push('_Diagram pin: x=' + c.pin.xPct + '%, y=' + c.pin.yPct + '%_');
        lines.push('', c.body, '');
        (c.replies || []).forEach(function (r) {
          lines.push('- **' + r.by + ':** ' + r.body);
        });
        if (c.replies && c.replies.length) lines.push('');
      });
    }
    var text = lines.join('\n');
    function showCopied() {
      var orig = btn.textContent;
      btn.textContent = 'Copied!';
      setTimeout(function () {
        btn.textContent = orig;
      }, 1500);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(showCopied).catch(function () {
        fallbackCopy(text, showCopied);
      });
    } else {
      fallbackCopy(text, showCopied);
    }
  }

  function fallbackCopy(text, onSuccess) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      if (onSuccess) onSuccess();
    } catch (e) {}
  }

  function renderDrawer() {
    if (els.drawerBackdrop) els.drawerBackdrop.remove();
    if (els.drawer) els.drawer.remove();

    var active = state.comments.filter(function (c) {
      return !c.archived;
    });
    var openItems = active.filter(function (c) {
      return !c.resolved;
    });
    var resolvedItems = active.filter(function (c) {
      return c.resolved;
    });
    var shown = state.filter === 'resolved' ? resolvedItems : openItems;

    var listNodes = [];
    if (shown.length === 0) {
      listNodes.push(
        el('p', {
          class: 'dg-empty',
          text:
            state.filter === 'open'
              ? 'No open comments yet. Turn Comment mode ON from the bottom-right bubble to highlight text or tap any paragraph/table cell, or click "+ Pin on diagram" on any figure.'
              : 'No resolved comments yet.',
        })
      );
    } else {
      shown.forEach(function (c) {
        var cardKids = [
          el('div', { class: 'dg-card-top' }, [
            el('span', { class: 'dg-badge', text: kindBadgeText(c.kind, c.anchorLabel, c._pinNumber) }),
            el('span', { class: 'dg-time', text: relTime(c.createdAt) }),
          ]),
        ];

        if (c.quote) {
          cardKids.push(
            el('p', {
              class: 'dg-card-quote',
              text: c.kind === 'text' || c.kind === 'table-cell' ? '“' + c.quote + '”' : c.quote,
            })
          );
        }

        cardKids.push(el('p', { class: 'dg-card-author', text: c.author }));
        cardKids.push(el('p', { class: 'dg-card-body', text: c.body }));

        if (c.replies && c.replies.length > 0) {
          var repWrap = el('div', { class: 'dg-replies' });
          c.replies.forEach(function (r) {
            repWrap.appendChild(
              el('div', { class: 'dg-reply' }, [
                el('div', { class: 'dg-reply-meta' }, [
                  el('strong', { text: r.by }),
                  ' · ' + relTime(r.at),
                ]),
                el('p', { class: 'dg-reply-body', text: r.body }),
              ])
            );
          });
          cardKids.push(repWrap);
        }

        var actionsRow = el('div', { class: 'dg-card-actions' }, [
          el('button', {
            type: 'button',
            class: 'dg-link-btn',
            text: state.replyingToId === c.id ? 'Cancel reply' : 'Reply',
            onClick: function (e) {
              e.stopPropagation();
              state.replyingToId = state.replyingToId === c.id ? null : c.id;
              renderDrawer();
            },
          }),
          el('button', {
            type: 'button',
            class: 'dg-link-btn',
            text: c.resolved ? 'Reopen' : 'Resolve',
            onClick: function (e) {
              e.stopPropagation();
              patchComment(c.id, {
                action: c.resolved ? 'reopen' : 'resolve',
                by: loadAuthor() || 'reviewer',
              });
            },
          }),
          el('button', {
            type: 'button',
            class: 'dg-link-btn danger',
            text: 'Archive',
            onClick: function (e) {
              e.stopPropagation();
              patchComment(c.id, { action: 'archive', by: loadAuthor() || 'reviewer' });
            },
          }),
        ]);
        cardKids.push(actionsRow);

        if (state.replyingToId === c.id) {
          var rName = el('input', {
            type: 'text',
            class: 'dg-input',
            placeholder: 'Your name',
            value: loadAuthor(),
          });
          var rBody = el('textarea', {
            class: 'dg-textarea',
            placeholder: 'Write a reply…',
          });
          var rErr = el('p', { class: 'dg-error', text: '' });
          rErr.style.display = 'none';
          var rBtn = el('button', { type: 'submit', class: 'dg-btn-primary', text: 'Send reply' });

          var rForm = el(
            'form',
            {
              class: 'dg-reply-form',
              onClick: function (e) {
                e.stopPropagation();
              },
              onSubmit: function (e) {
                e.preventDefault();
                var by = rName.value.trim();
                var body = rBody.value.trim();
                if (!by || !body) {
                  rErr.textContent = 'Enter your name and reply.';
                  rErr.style.display = 'block';
                  return;
                }
                saveAuthor(by);
                rBtn.disabled = true;
                patchComment(c.id, { action: 'reply', by: by, body: body })
                  .then(function () {
                    state.replyingToId = null;
                    renderDrawer();
                  })
                  .catch(function (err) {
                    rErr.textContent = err.message || 'Reply failed';
                    rErr.style.display = 'block';
                    rBtn.disabled = false;
                  });
              },
            },
            [rName, rBody, rErr, el('div', { class: 'dg-modal-actions' }, [rBtn])]
          );
          cardKids.push(rForm);
        }

        var card = el(
          'div',
          {
            class:
              'dg-card' +
              (c.resolved ? ' dg-resolved' : '') +
              (state.activeCommentId === c.id ? ' dg-active' : ''),
            'data-drawer-card': c.id,
            onClick: function () {
              focusCommentTarget(c);
            },
          },
          cardKids
        );
        listNodes.push(card);
      });
    }

    var copyBtn = el('button', {
      type: 'button',
      class: 'dg-mini-btn',
      text: 'Copy MD',
      onClick: function () {
        copyCommentsAsMarkdown(copyBtn);
      },
    });

    els.drawerBackdrop = el('div', {
      class: 'dg-drawer-backdrop',
      'data-comments-ui': 'true',
      onClick: closeDrawer,
    });

    els.drawer = el('aside', { class: 'dg-drawer', 'data-comments-ui': 'true', 'aria-label': 'Comments' }, [
      el('div', { class: 'dg-drawer-head' }, [
        el('h2', { class: 'dg-drawer-title', text: 'Comments (' + openItems.length + ' open)' }),
        el(
          'button',
          {
            type: 'button',
            class: 'dg-drawer-close',
            'aria-label': 'Close',
            onClick: closeDrawer,
          },
          [svgIcon('close', 14)]
        ),
      ]),
      el('div', { class: 'dg-drawer-toolbar' }, [
        el('div', { class: 'dg-filter-tabs' }, [
          el('button', {
            type: 'button',
            class: 'dg-filter-btn' + (state.filter === 'open' ? ' active' : ''),
            text: 'Open (' + openItems.length + ')',
            onClick: function () {
              state.filter = 'open';
              renderDrawer();
            },
          }),
          el('button', {
            type: 'button',
            class: 'dg-filter-btn' + (state.filter === 'resolved' ? ' active' : ''),
            text: 'Resolved (' + resolvedItems.length + ')',
            onClick: function () {
              state.filter = 'resolved';
              renderDrawer();
            },
          }),
        ]),
        el('div', { style: 'display:inline-flex;gap:0.35rem;' }, [
          el('button', {
            type: 'button',
            class: 'dg-mini-btn',
            text: '+ Page note',
            onClick: function () {
              openComposer({
                kind: 'page',
                anchorId: 'page',
                anchorLabel: 'General Note',
                anchorText: '',
                quote: '',
                offset: 0,
                pin: null,
              });
            },
          }),
          copyBtn,
        ]),
      ]),
      el('div', { class: 'dg-drawer-list' }, listNodes),
    ]);

    document.body.appendChild(els.drawerBackdrop);
    document.body.appendChild(els.drawer);
  }

  // ── Load & Wire Events ───────────────────────────────────────────────
  function fetchComments() {
    fetch(API_BASE, { cache: 'no-store' })
      .then(function (r) {
        return r.ok ? r.json() : { comments: [] };
      })
      .then(function (data) {
        state.comments = Array.isArray(data.comments) ? data.comments : [];
        renderAnnotations();
      })
      .catch(function () {});
  }

  function boot() {
    initAnchorsAndTargets();
    initRailButton();
    renderDock();
    fetchComments();

    // Track iOS handle drags & desktop selection reliably via selectionchange
    document.addEventListener('selectionchange', function () {
      if (!state.commentMode) return;
      scheduleSelectionCheck(160);
    });

    document.addEventListener('mouseup', function () {
      if (!state.commentMode) return;
      scheduleSelectionCheck(30);
    });

    document.addEventListener('keyup', function (e) {
      if (e.key === 'Escape') {
        exitPinMode();
        hideSelBtn();
        clearTapTarget();
        if (state.pending) closeComposer();
        else if (state.drawerOpen) closeDrawer();
        renderDock();
        return;
      }
      if (!state.commentMode) return;
      scheduleSelectionCheck(40);
    });

    getContainer().addEventListener('click', handleContainerClick);
    window.addEventListener('scroll', hideSelBtn, { passive: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
