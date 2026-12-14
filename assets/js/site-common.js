/* YuanU Medical Concierge · Site Common JS · Round-3
   Accessible mobile navigation (hamburger). Runs on every page via
   <script src="assets/js/site-common.js" defer></script>. */
(function () {
  function ready(fn) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', fn);
    } else {
      fn();
    }
  }

  ready(function () {
    var topbar = document.querySelector('.topbar');
    var nav = topbar && topbar.querySelector('.nav');
    var inner = topbar && topbar.querySelector('.topbar-inner');
    if (!topbar || !nav || !inner) return;
    if (document.getElementById('navToggle')) return;

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'navToggle';
    btn.className = 'nav-toggle';
    btn.setAttribute('aria-label', 'Open menu / 打开菜单');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', 'siteNav');
    btn.innerHTML = '<span></span><span></span><span></span>';
    nav.id = 'siteNav';

    // Place before .lang-toggle when present, else at the end.
    var langToggle = inner.querySelector('.lang-toggle');
    if (langToggle) {
      inner.insertBefore(btn, langToggle);
    } else {
      inner.appendChild(btn);
    }

    function isOpen() {
      return nav.classList.contains('open');
    }

    function setOpen(open) {
      if (open) {
        // Drawer sits just below the real header height (round-5 fix:
        // no 135px trapped window, no double scrollbars).
        var topbarBottom = topbar.getBoundingClientRect().bottom;
        var top = Math.max(0, Math.round(topbarBottom + window.scrollY));
        nav.style.top = top + 'px';
        // Lock page scroll while the drawer is open (single scrollbar).
        document.documentElement.style.overflow = 'hidden';
        document.body.style.overflow = 'hidden';
      } else {
        nav.style.top = '';
        document.documentElement.style.overflow = '';
        document.body.style.overflow = '';
      }
      nav.classList.toggle('open', open);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.setAttribute('aria-label', open ? 'Close menu / 关闭菜单' : 'Open menu / 打开菜单');
      if (open) {
        var firstLink = nav.querySelector('a');
        if (firstLink) firstLink.focus();
      }
    }

    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      setOpen(!isOpen());
    });

    // Close after choosing a destination.
    nav.addEventListener('click', function (e) {
      if (e.target && e.target.closest('a')) {
        setOpen(false);
      }
    });

    // Escape closes; focus returns to the toggle.
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && isOpen()) {
        setOpen(false);
        btn.focus();
      }
    });

    // Toggle closes when clicking anywhere outside the nav.
    document.addEventListener('click', function (e) {
      if (isOpen() && !nav.contains(e.target) && !btn.contains(e.target)) {
        setOpen(false);
      }
    });

    // Close on resize back to desktop.
    window.addEventListener('resize', function () {
      if (window.innerWidth > 720 && isOpen()) setOpen(false);
    });
  });

  /* Collapse inline multi-column grids on narrow screens.
     Inline style="grid-template-columns: ..." defeats page-level media
     queries, so we re-set it via style (inline specificity). Autofit grids
     (auto-fill / auto-fit) already reflow responsively and are left alone. */
  var gridOrigins = [];
  ready(function () {
    function trackCount(v) {
      var n = 0;
      var m;
      var re = /repeat\(([^)]+)\)/g;
      while ((m = re.exec(v))) {
        if (/auto-fill|auto-fit/.test(m[1])) return 0;
        var num = parseInt(m[1], 10);
        if (!isNaN(num)) n += num;
      }
      var rest = v.replace(/repeat\([^)]*\)/g, '');
      n += rest.split(',').length;
      return n;
    }
    function applyGrids() {
      var narrow = window.innerWidth <= 720;
      var els = document.querySelectorAll('[style*="grid-template-columns"]');
      els.forEach(function (el) {
        var v = el.style.getPropertyValue('grid-template-columns') || '';
        if (!v) return;
        var count = trackCount(v);
        var record = gridOrigins.filter(function (r) { return r.el === el; })[0];
        if (count >= 2 && /\d+(\.\d+)?fr|\bfr\b/.test(v)) {
          if (!record) {
            record = { el: el, original: v, priority: el.style.getPropertyPriority('grid-template-columns') };
            gridOrigins.push(record);
          }
          if (narrow) {
            el.style.setProperty('grid-template-columns', '1fr', 'important');
          } else if (!narrow) {
            el.style.setProperty('grid-template-columns', record.original, record.priority);
          }
        }
      });
      // Restore when widening back to desktop.
      if (!narrow) {
        gridOrigins.forEach(function (r) {
          r.el.style.setProperty('grid-template-columns', r.original, r.priority);
        });
        gridOrigins = [];
      }
    }
    applyGrids();
    window.addEventListener('resize', applyGrids);
  });
})();