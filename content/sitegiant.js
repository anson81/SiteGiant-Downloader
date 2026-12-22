/**
 * SiteGiant content script — ISOLATED world.
 *
 * Everything that knows about SiteGiant's DOM lives here. This script never
 * touches files, downloads, or disk: it drives pages and reports back URLs.
 * The background worker does the rest.
 *
 * Each command is a discrete step that does NOT survive a navigation, because
 * two of SiteGiant's actions navigate the page out from under us:
 *   - submitting the orders export modal navigates to /orders/export
 *   - Bulk Tools -> Batch Edit navigates to /items/batch-edit
 * So the background worker sequences the steps and waits for loads between
 * them, rather than this script trying to drive a whole run.
 */
(() => {
  'use strict';

  if (window.__sgDlLoaded) return;
  window.__sgDlLoaded = true;

  /* ------------------------------------------------------------------ *
   * Service-worker heartbeat.
   *
   * MV3 workers die after ~30s idle. Every message resets that timer, so a
   * slow export poll would otherwise kill the worker mid-run. Learned the
   * hard way on the Shopee twin — do not remove.
   * ------------------------------------------------------------------ */
  let heartbeat = null;

  function startHeartbeat() {
    if (heartbeat) return;
    heartbeat = setInterval(() => {
      try {
        chrome.runtime.sendMessage({ type: 'ping' }).catch(() => {});
      } catch (_) {
        stopHeartbeat();
      }
    }, 10000);
  }

  function stopHeartbeat() {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
  }

  /* ------------------------------------------------------------------ *
   * Small DOM helpers.
   * ------------------------------------------------------------------ */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const style = window.getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
  }

  /** Polls fn until it returns something truthy, or gives up. */
  async function waitFor(fn, { timeout = 15000, interval = 200, label = 'element' } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
      let result;
      try {
        result = fn();
      } catch (_) {
        result = null;
      }
      if (result) return result;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
      await sleep(interval);
    }
  }

  function mouseEvent(type, el) {
    const rect = el.getBoundingClientRect();
    return new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
    });
  }

  /**
   * A full press sequence. React ignores a bare .click() in several places, so
   * the pointer/mouse events lead — but the activation itself happens EXACTLY
   * ONCE.
   *
   * The first version dispatched a synthetic 'click' and then also called
   * el.click(), which fires the handler twice. On calendar arrows that moved
   * two months per press; on a submit button it would ask SiteGiant for two
   * exports.
   */
  function fullClick(el) {
    if (!el) return false;
    el.dispatchEvent(mouseEvent('pointerover', el));
    el.dispatchEvent(mouseEvent('mouseover', el));
    el.dispatchEvent(mouseEvent('mousedown', el));
    el.dispatchEvent(mouseEvent('mouseup', el));
    if (typeof el.click === 'function') el.click();
    else el.dispatchEvent(mouseEvent('click', el));
    return true;
  }

  /**
   * Hover. The Bulk Tools menu on /items opens on hover and IGNORES clicks
   * entirely — confirmed on the live page 2026-08-06.
   */
  function hover(el) {
    if (!el) return false;
    el.dispatchEvent(mouseEvent('pointerover', el));
    el.dispatchEvent(mouseEvent('mouseover', el));
    el.dispatchEvent(mouseEvent('mouseenter', el));
    el.dispatchEvent(mouseEvent('mousemove', el));
    return true;
  }

  function squash(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  /**
   * Finds a clickable element whose visible text matches.
   *
   * `p` is in the list because SiteGiant's 3-dot menu items are paragraphs:
   * <p class="un-dots-option"><i/><span>Export </span><b><span>Orders</span></b></p>
   * Leaving it out meant the matcher never looked at the only element that
   * could match, and Orders failed while Stock & Cost sailed through.
   */
  function findByText(re, selector = 'a,button,li,div,span,p') {
    const nodes = Array.from(document.querySelectorAll(selector));
    return nodes.find((el) => {
      if (!isVisible(el)) return false;
      // Only match the element that directly holds the text, not every ancestor.
      const own = squash(el.textContent);
      if (!re.test(own)) return false;
      return !Array.from(el.children).some((child) => re.test(squash(child.textContent)));
    });
  }

  /* ------------------------------------------------------------------ *
   * Login.
   * ------------------------------------------------------------------ */
  function checkLogin() {
    const url = location.href;
    if (/\/(login|signin)\b/i.test(url)) return { ok: false };
    const text = squash(document.body?.innerText).toLowerCase();
    if (/log ?in to (your )?account|sign in to continue/.test(text)) return { ok: false };
    return { ok: true };
  }

  /* ------------------------------------------------------------------ *
   * Export queues.
   *
   * Both queues are read the same way: collect the CDN links. A row that is
   * still Pending has NO link and an EMPTY File Name cell, so the presence of
   * a link is the honest "ready" signal — never "is the word Download on the
   * page", which is true the moment the table renders.
   *
   * Rows are newest-first, confirmed on the live page.
   * ------------------------------------------------------------------ */
  const CDN = 'cdn1.sgliteasset.com';

  function basename(url) {
    try {
      return decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    } catch (_) {
      return '';
    }
  }

  /** `pattern` is tested against the file's folder and name: `items/batch_edit_...zip`. */
  function collectLinks(pattern) {
    return Array.from(document.querySelectorAll('a[href]'))
      .map((a) => a.href)
      .filter((href) => href.includes(CDN))
      .map((href) => ({ url: href, name: basename(href) }))
      .filter(({ url, name }) => {
        const folder = url.split('/').slice(-2, -1)[0];
        return pattern.test(`${folder}/${name}`);
      });
  }

  /**
   * Reads an export list, waiting for it to actually render first.
   *
   * The table is drawn by JavaScript after the page load event, so reading
   * immediately can see an empty table and wrongly conclude that nothing has
   * ever been exported — which then creates a needless export. An empty list is
   * still a legitimate answer, so this gives up quickly rather than hanging.
   */
  async function readQueue(pattern) {
    try {
      await waitFor(() => collectLinks(pattern).length > 0, {
        timeout: 5000,
        interval: 200,
        label: 'the export list',
      });
    } catch (_) {
      /* genuinely empty */
    }
    return collectLinks(pattern);
  }

  // The shop id is optional. SiteGiant started inserting it on 2026-10-21 —
  // `batch_edit_3359_basic_info_all_...` — and the Stock & Cost reader, which
  // looked for `batch_edit_basic_info_all_`, stopped seeing finished exports:
  // it pressed Refresh until the run timed out with the file right there.
  const ordersQueue = () => readQueue(/^orders\/Orders_(\d+_)?\d/);
  // SiteGiant's returns queue (/marketplaces/marketplace-order-return/export): an .xlsx,
  // not a zip, in its own CDN folder; the shop id is optional here too.
  const returnsQueue = () =>
    readQueue(/^marketplace_order_return\/Customer_Return_Refund_(\d+_)?\d/);
  // The Failed Delivery and Return export lands in the same queue and folder (17 Nov 2026).
  const failedQueue = () =>
    readQueue(/^marketplace_order_return\/Failed_Delivery_Return_(\d+_)?\d/);
  const batchQueue = () => readQueue(/^items\/batch_edit_(\d+_)?basic_info_all_/);

  /**
   * Pending rows carry a badge. Used only to tell "still building" apart from
   * "nothing was ever requested", which changes the error message.
   */
  function pendingCount() {
    return Array.from(document.querySelectorAll('*')).filter(
      (el) =>
        isVisible(el) &&
        squash(el.textContent) === 'Pending' &&
        !Array.from(el.children).some((c) => squash(c.textContent) === 'Pending')
    ).length;
  }

  /* ------------------------------------------------------------------ *
   * Orders export modal.
   * ------------------------------------------------------------------ */

  /**
   * Opens the 3-dot menu. Click first, hover as a fallback.
   *
   * SiteGiant rebuilt this menu around 2026-10-07: the trigger went from
   * div.ellipsis-btn to <button aria-label="More Actions">, and the items from
   * p.un-dots-option to <button role="option">. Both old selectors are kept in
   * case an account is still served the old page.
   *
   * There is deliberately NO text fallback for the trigger any more. It matched
   * "•••" and the first such thing on /orders is the PAGINATION ellipsis — so
   * when the real button changed, every run clicked the page numbers and then
   * waited for a menu that was never going to open. Failing to find the
   * trigger is a clearer error than clicking the wrong one.
   */
  async function openOrdersMenu() {
    const trigger = await waitFor(
      () =>
        document.querySelector('button[aria-label="More Actions"]') ||
        document.querySelector('div.ellipsis-btn'),
      { label: 'the orders 3-dot menu' }
    );

    fullClick(trigger);

    // "Exported" sits in the same menu, so the text match must be exact.
    const find = () =>
      Array.from(document.querySelectorAll('[role="option"], p.un-dots-option')).find(
        (el) => isVisible(el) && /^Export Orders$/i.test(squash(el.textContent))
      ) || findByText(/^Export Orders$/i);

    let item = null;
    try {
      item = await waitFor(find, {
        timeout: 2500,
        label: 'the Export Orders menu item',
      });
    } catch (_) {
      // Some SiteGiant menus open on hover only (Bulk Tools on /items does).
      hover(trigger);
      item = await waitFor(find, {
        timeout: 5000,
        label: 'the Export Orders menu item',
      });
    }
    return item;
  }

  /** Local YYYY-MM-DD, which is exactly what the calendar cells carry. */
  function isoDate(date) {
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    return `${date.getFullYear()}-${mm}-${dd}`;
  }

  function openPicker() {
    return document.querySelector('.ant-picker-dropdown:not(.ant-picker-dropdown-hidden)');
  }

  /** Whole months between two YYYY-MM-DD strings, b minus a. */
  function monthsBetween(isoA, isoB) {
    const [ay, am] = isoA.split('-').map(Number);
    const [by, bm] = isoB.split('-').map(Number);
    return (by - ay) * 12 + (bm - am);
  }

  /**
   * The YYYY-MM actually on display in the left panel.
   *
   * `ant-picker-cell-in-view` marks the cells belonging to the shown month,
   * which is the only honest source: the grid's first cell is a trailing day of
   * the month before.
   */
  function displayedMonth(panel) {
    const cell = panel.querySelector('td.ant-picker-cell-in-view');
    return cell && cell.title ? cell.title.slice(0, 7) : null;
  }

  /** Scrolls the open calendar to a given YYYY-MM. */
  async function scrollToMonth(month) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const panel = openPicker();
      if (!panel) return null;

      const shownMonth = displayedMonth(panel);
      if (!shownMonth || shownMonth === month) return panel;

      const diff = monthsBetween(`${shownMonth}-01`, `${month}-01`);
      const back = diff < 0;
      const magnitude = Math.abs(diff);
      const button = panel.querySelector(
        magnitude >= 12
          ? back
            ? '.ant-picker-header-super-prev-btn'
            : '.ant-picker-header-super-next-btn'
          : back
            ? '.ant-picker-header-prev-btn'
            : '.ant-picker-header-next-btn'
      );
      if (!button) return panel;
      fullClick(button);
      await sleep(210);
    }
    return openPicker();
  }

  /**
   * Focuses a field and scrolls the calendar to a month.
   *
   * Both halves matter. The field must be clicked because the picker decides
   * for itself which one a pick lands in otherwise — that is how the END date
   * once ended up in the START box. And the month must be re-scrolled every
   * time because the calendar jumps back to TODAY after every pick, so anything
   * read without scrolling first describes the wrong months.
   */
  async function openFieldAt(input, month) {
    // The calendar has to be open AFTER the settle, not just once before it.
    //
    // Watched on the live dialog 2026-10-16: the calendar opened on the first
    // click, then closed BY ITSELF ~0.7s later, and the next click took 1.8s to
    // bring it back. A dropdown that is about to close also still matches
    // openPicker() for a moment. So one click and a fixed 300ms sometimes
    // handed back no calendar at all, and the pick that followed was reported
    // as "SiteGiant would not accept 2026-09-16" — a date it accepts happily.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      fullClick(input);
      // A click alone does not always move the calendar to this field. Seen
      // live 22 Dec 2026: after an end-date pick the END box stayed active,
      // so every day before the current start stayed greyed out and the start
      // pick failed with "would not accept 2026-10-24 ... earliest 2026-11-01".
      // Focusing the box is what makes the calendar switch.
      if (typeof input.focus === 'function') input.focus();
      try {
        await waitFor(openPicker, { timeout: 5000, label: 'the date picker' });
      } catch (_) {
        continue;
      }
      await sleep(300);
      await waitFor(() => fieldActive(input), { timeout: 1500, interval: 100, label: 'the date field' }).catch(() => null);
      if (openPicker()) return scrollToMonth(month);
    }
    throw new Error("SiteGiant's calendar kept closing before a date could be picked");
  }

  /**
   * Whether the range calendar is picking for this box. The active box's
   * wrapper carries `ant-picker-input-active`; a page without that class
   * gives no answer, so it counts as yes.
   */
  function fieldActive(input) {
    const wrap = input.parentElement;
    if (!wrap || !wrap.classList || !wrap.classList.contains('ant-picker-input')) return true;
    return wrap.classList.contains('ant-picker-input-active');
  }

  /** Takes a date if the picker allows it. Returns false if it is refused. */
  async function takeCell(panel, iso) {
    if (!panel) return false;
    const cell = panel.querySelector(`td.ant-picker-cell[title="${iso}"]`);
    if (!cell || cell.classList.contains('ant-picker-cell-disabled')) return false;
    fullClick(cell.querySelector('.ant-picker-cell-inner') || cell);
    await sleep(600);
    return true;
  }

  /**
   * The earliest date this field will accept at or after a target month.
   *
   * Scrolling to the target month is not enough on its own: for anything more
   * than a month or so back, EVERY cell there is disabled and there is nothing
   * to take. Asking for March showed March and April both entirely greyed, and
   * the walk gave up. So when the target month offers nothing, this walks
   * FORWARD until it finds the nearest month that does — that date is the
   * stepping stone which drags the window back.
   */
  async function earliestReachable(input, month) {
    let panel = await openFieldAt(input, month);

    for (let attempt = 0; attempt < 16 && panel; attempt += 1) {
      const offered = earliestOffered(panel);
      if (offered) return offered;

      const next = panel.querySelector('.ant-picker-header-next-btn');
      if (!next) return null;
      fullClick(next);
      await sleep(190);
      panel = openPicker();
    }
    return null;
  }

  /** The earliest date the picker is currently willing to accept. */
  function earliestOffered(panel) {
    const open = Array.from(panel.querySelectorAll('td.ant-picker-cell-in-view'))
      .filter((c) => !c.classList.contains('ant-picker-cell-disabled'))
      .map((c) => c.title)
      .filter(Boolean)
      .sort();
    return open[0] ?? null;
  }


  /**
   * Sets both dates, walking the picker back when the target is out of reach.
   *
   * SiteGiant allows a date only within ~31 days of whatever is already chosen,
   * and with NOTHING chosen it anchors that window near today. Naively picking
   * the target start first therefore fails on anything older than about three
   * months — which is what made a request for May die on 2026-05-01.
   * (Re-measured after the October redesign, 2026-10-16: with nothing chosen
   * every date was on offer, and a start of 16 Sep allowed ends up to 17 Oct —
   * the start plus 31 days. The walk below still holds for either behaviour.)
   *
   * But the window RATCHETS: every pick re-anchors it to the other field, so
   * taking the earliest date on offer drags the whole window back ~31 days, and
   * repeating that reaches any date. Measured on the live dialog 2026-08-08:
   *
   *   end := 09 May (earliest first pick)  ->  start could then reach 07 Apr
   *   start := 07 Apr                      ->  end could then reach   08 Apr
   *   end := 08 Apr                        ->  start could then reach 01 Apr
   *
   * Anson worked this out by hand before the code did. The loop below is that
   * same manoeuvre: reach for the target, and if it is refused, take the
   * earliest date offered and try again from there.
   */
  async function pickRange(startISO, endISO, startInput, endInput) {
    const targetMonth = endISO.slice(0, 7);
    const fields = () => `${squash(startInput.value)}|${squash(endInput.value)}`;
    let placed = false;

    for (let step = 0; step < 40; step += 1) {
      const before = fields();

      // START MOVES FIRST. The end can never precede the start, so from a
      // settled range both fields refuse an earlier date until the start gives
      // way: with 01-04 → 30-04 on screen, 31-03 was refused as an end AND
      // 01-03 as a start.
      const startStone = await earliestReachable(startInput, targetMonth);
      if (startStone) {
        const panel = await openFieldAt(startInput, startStone.slice(0, 7));
        await takeCell(panel, startStone);
      }

      // With the start dragged back, try for the end we actually want.
      let endPanel = await openFieldAt(endInput, targetMonth);
      if (await takeCell(endPanel, endISO)) {
        placed = true;
        break;
      }

      // Not yet — pull the end back as far as it will go and try again.
      const endStone = await earliestReachable(endInput, targetMonth);
      if (endStone) {
        endPanel = await openFieldAt(endInput, endStone.slice(0, 7));
        await takeCell(endPanel, endStone);
      }

      // Nothing moved. Without this the walk spins forever: once the earliest
      // date on offer is the one already in the box, every further pass repeats
      // itself. Seen live reaching for December from a settled March.
      if (fields() === before) {
        throw new Error(
          `SiteGiant stopped letting the dates move back — ${endISO} is as far as it will go`
        );
      }
    }

    if (!placed) throw new Error(`Could not set the end date to ${endISO}`);

    // The start is within a month of the end now, so it goes straight in —
    // but it has to be looked for in ITS OWN month, not the end's.
    //
    // This opened the panel at `targetMonth`, which is the END's month. Whenever
    // the window crosses a month boundary the start is in the previous one, and
    // the cell simply is not on that page: a 29-day window ending 14 Aug starts
    // 17 July, the panel showed August, and the pick failed with "SiteGiant
    // would not accept 2026-07-17 as the start date" — a report of refusal for a
    // date nobody had actually offered it. A calendar-month run hid this,
    // because there start and end share a month and the two are the same.
    const finalPanel = await openFieldAt(startInput, startISO.slice(0, 7));
    if (!(await takeCell(finalPanel, startISO))) {
      // Say which failure it was. "Would not accept" once covered a calendar
      // that had simply closed, and sent the diagnosis after SiteGiant's limits.
      const panel = openPicker();
      if (!panel) {
        throw new Error(`SiteGiant's calendar closed before ${startISO} could be picked as the start date`);
      }
      throw new Error(
        `SiteGiant would not accept ${startISO} as the start date — the earliest it offered was ${earliestOffered(panel) ?? 'nothing'}`
      );
    }
    await sleep(400);
  }

  /** Waits for the export dialog to be on screen and returns its root. */
  function waitForModal() {
    return waitFor(
      () => {
        const root = document.querySelector('.ant-modal-root, .ant-modal-wrap');
        return root && isVisible(root) ? root : null;
      },
      { label: 'the export dialog' }
    );
  }

  /** The visible text of a radio's option, e.g. "Order info with products". */
  function radioLabel(radio) {
    const label = radio.closest('label') || (radio.id && document.querySelector(`label[for="${radio.id}"]`));
    return squash(label ? label.textContent : radio.parentElement && radio.parentElement.textContent);
  }

  /**
   * Finds a radio by its value, or failing that by its label text. SiteGiant
   * renames labels ("Order Info with Products" became "Order info with
   * products" on 16 Dec 2026) more often than it renames values, so the value
   * leads and the label is the fallback.
   */
  function findRadio(modal, value, labelRe) {
    const radios = Array.from(modal.querySelectorAll('input[type=radio]')).filter((r) => !r.disabled);
    return (
      radios.find((r) => r.value === value) ||
      (labelRe ? radios.find((r) => labelRe.test(radioLabel(r))) : null) ||
      null
    );
  }

  /**
   * Ticks a radio inside the dialog if it is not already on. Shared by every
   * export: the value attributes differ, the dance does not.
   *
   * 16 Dec 2026: SiteGiant's new radios (an sr-only <input> inside a <label>)
   * ignore a scripted click on the LABEL - it reports success and nothing is
   * ticked. A click on the input itself works. So the input goes first, the
   * label and the drawn circle are fallbacks, and each try gets time to settle
   * before the next, rather than one try and a 200 ms verdict.
   */
  async function chooseRadio(modal, value, what, labelRe) {
    let radio;
    try {
      radio = await waitFor(() => findRadio(modal, value, labelRe), { timeout: 10000, label: what });
    } catch (_) {
      const seen = Array.from(modal.querySelectorAll('input[type=radio]'))
        .map(radioLabel)
        .filter(Boolean);
      throw new Error(
        `SiteGiant's export dialog no longer offers ${what}` +
          (seen.length ? ` - it shows: ${seen.join(', ')}` : ' - it shows no options at all') +
          '. The extension needs an update.'
      );
    }

    const label = radio.closest('label');
    const tries = [
      () => radio.click(),
      () => label && fullClick(label),
      () => label && label.firstElementChild && fullClick(label.firstElementChild),
    ];
    for (const attempt of tries) {
      if (radio.checked) break;
      attempt();
      await waitFor(() => radio.checked, { timeout: 1500, interval: 100, label: what }).catch(() => null);
    }
    if (!radio.checked) {
      throw new Error(`Could not select ${what} - the option is there but would not tick. The extension needs an update.`);
    }
    return radio;
  }

  /**
   * "Export by date range", then the two dates. The orders and returns dialogs
   * share this exactly - antd pickers, readOnly inputs, the ratcheting window -
   * so the walk in pickRange() is written once.
   */
  async function setExportDates(modal, startISO, endISO) {
    // Already on by default in both dialogs; tick it only when it is offered
    // and off. A dialog without it falls through to the date fields check.
    if (findRadio(modal, 'dateRange', /by date range/i)) {
      await chooseRadio(modal, 'dateRange', '"Export by date range"', /by date range/i);
    }

    const startInput = modal.querySelector('input[placeholder="Start Date" i]');
    const endInput = modal.querySelector('input[placeholder="End Date" i]');
    if (!startInput || !endInput) throw new Error('Could not find the date fields');

    await pickRange(isoDate(new Date(startISO)), isoDate(new Date(endISO)), startInput, endInput);

    if (!squash(startInput.value) || !squash(endInput.value)) {
      throw new Error('The dates did not stick - SiteGiant may have changed its date picker');
    }
  }

  async function ordersSubmit({ startISO, endISO }) {
    const item = await openOrdersMenu();
    fullClick(item);

    const modal = await waitForModal();

    // "Order Info with Products". Without this the export carries no line
    // items, so no SKUs, so ProfitLens would import revenue with no cost.
    await chooseRadio(modal, 'withProduct', '"Order info with products"', /^order info with products?$/i);

    // Export by date range rather than current selection or filter results.
    await setExportDates(modal, startISO, endISO);

    const submit = await waitFor(
      () => {
        const scoped = Array.from(modal.querySelectorAll('button')).filter(isVisible);
        return scoped.find((b) => /^Export$/i.test(squash(b.textContent)));
      },
      { label: 'the Export button' }
    );

    fullClick(submit);

    // Submitting is a form POST that NAVIGATES to /orders/export. The
    // background worker waits for that load; this context is about to die.
    return { ok: true };
  }

  /* ------------------------------------------------------------------ *
   * Customer Return and Refund export - Orders -> Order Return ->
   * Marketplace -> Manage. Mapped live 2 Nov 2026.
   *
   * The 3-dot trigger is a <button> whose class carries `group/ellipsis`. Its
   * menu holds "Export Customer Return And Refund" and "Exported". The dialog's
   * Export action is a text LINK at its top right (the x is top left), not a
   * button inside .ant-modal-body, so it is found by exact text in the dialog.
   * ------------------------------------------------------------------ */
  async function returnsSubmit({ startISO, endISO }) {
    return exportFromReturnPage({ startISO, endISO, menu: /^Export Customer Return (and|&) Refund$/i, menuName: 'Export Customer Return And Refund' });
  }

  /**
   * Failed Delivery and Return export - the tab beside Customer Return and
   * Refund on the same page. Mapped live 17 Nov 2026: the same 3-dot menu
   * ("Export Failed Delivery and Return", "Exported"), the same dialog
   * (`productInfo`, a date range) and the same queue. Its date range filters
   * on the ORDER date: 1-17 Nov answered "No record found!" for parcels that
   * failed in November on October orders.
   */
  async function failedSubmit({ startISO, endISO }) {
    const tab = await waitFor(
      () => Array.from(document.querySelectorAll('[role="tab"]')).find((t) => isVisible(t) && /Failed Delivery/i.test(t.textContent)),
      { timeout: 10000, label: 'the Failed Delivery and Return tab' }
    );
    fullClick(tab);
    // 22 Dec 2026: this wait used to swallow its own timeout and carry on, so
    // a tab that never opened went unnoticed. Now it is the end of the step.
    try {
      await waitFor(() => (tab.getAttribute('aria-selected') === 'true' ? true : null), { timeout: 5000, label: 'the Failed Delivery tab to open' });
    } catch (_) {
      throw new Error(
        'Could not open the "Failed Delivery and Return" tab on SiteGiant\'s Order Return page, so nothing was exported. ' +
          'The extension needs an update if SiteGiant changed that page.'
      );
    }
    await sleep(1200);
    return exportFromReturnPage({
      startISO,
      endISO,
      menu: /^Export Failed Delivery (and|&) Return$/i,
      menuName: 'Export Failed Delivery and Return',
      // The dialog is titled after the tab it exports; anything else would make a Customer Return file.
      dialogTitle: /Failed Delivery/i,
    });
  }

  /**
   * "Sync Customer Return Order" - asks SiteGiant to fetch the newest returns
   * from every shop before anything is exported (Anson, 17 Nov 2026). Mapped
   * live: the button opens "Sync Summary" with "Date Created Between" already
   * set to the last 30 days and a Sync button; pressed, it lists INSERT and
   * Update per shop ("QFM Shopee>> Total:0"), each line gaining its Total as
   * that shop finishes (about a second on 17 Nov). Closed with its x.
   */
  async function returnsSync() {
    const button = await waitFor(
      () => Array.from(document.querySelectorAll('button')).find((b) => isVisible(b) && /^Sync Customer Return Order$/i.test(squash(b.textContent))),
      { timeout: 10000, label: 'the Sync Customer Return Order button' }
    );
    fullClick(button);
    const modal = await waitForModal();
    const go = await waitFor(
      () => Array.from(modal.querySelectorAll('button')).find((b) => isVisible(b) && /^Sync$/i.test(squash(b.textContent))),
      { label: 'the Sync button in the Sync Summary' }
    );
    fullClick(go);

    // Done when at least one shop is listed and every listed shop has its Total.
    const finished = () => {
      const lines = modal.innerText.split('\n').filter((l) => l.includes('>>'));
      return lines.length > 0 && lines.every((l) => /Total:\s*\d+/i.test(l)) ? lines : null;
    };
    let lines = null;
    try {
      lines = await waitFor(finished, { timeout: 90000, interval: 500, label: 'SiteGiant to finish syncing returns' });
    } catch (_) {
      /* still syncing after 90 s: carry on with what SiteGiant has */
    }
    const text = modal.innerText;
    const total = (part) =>
      (part || '').split('\n').reduce((sum, l) => sum + Number((/Total:\s*(\d+)/i.exec(l) || [])[1] || 0), 0);
    const [, insertPart, updatePart] = /INSERT([\s\S]*?)Update([\s\S]*)/i.exec(text) || [];

    const close = modal.querySelector('[aria-label="close"], .ant-modal-close');
    if (close) fullClick(close);
    else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(600);

    return { ok: true, finished: Boolean(lines), inserted: total(insertPart), updated: total(updatePart) };
  }

  async function exportFromReturnPage({ startISO, endISO, menu, menuName, dialogTitle = null }) {
    let trigger;
    try {
      trigger = await waitFor(() => document.querySelector('button[class*="group/ellipsis"]'), {
        timeout: 10000,
        label: 'the returns 3-dot menu',
      });
    } catch (_) {
      throw new Error(
        "Could not find the 3-dot menu on SiteGiant's Order Return page " +
          '(Orders -> Order Return -> Marketplace -> Manage). Is the Customer Return and ' +
          'Refund tab open, and has SiteGiant changed the page?'
      );
    }

    fullClick(trigger);

    const find = () =>
      Array.from(document.querySelectorAll('[role="option"], [role="menuitem"], li, p, button, a')).find(
        (el) => isVisible(el) && menu.test(squash(el.textContent))
      );
    let item;
    try {
      item = await waitFor(find, { timeout: 4000, label: `the ${menuName} item` });
    } catch (_) {
      hover(trigger);
      try {
        item = await waitFor(find, { timeout: 4000, label: `the ${menuName} item` });
      } catch (_) {
        throw new Error(
          `The 3-dot menu on the Order Return page opened without "${menuName}" in it - SiteGiant may have changed its menu.`
        );
      }
    }
    fullClick(item);

    const modal = await waitForModal();
    if (dialogTitle && !dialogTitle.test(squash(modal.innerText || modal.textContent))) {
      const close = modal.querySelector('[aria-label="close"], .ant-modal-close');
      if (close) fullClick(close);
      throw new Error(
        `SiteGiant opened the wrong export dialog ("${squash(modal.innerText || modal.textContent).slice(0, 60)}") ` +
          `instead of "${menuName}", so nothing was exported.`
      );
    }

    // "Order return info with products". The plain "info" export has no iSKU,
    // Returned Quantity or Restored Quantity, which ProfitLens needs to cost
    // what came back.
    await chooseRadio(modal, 'productInfo', '"Order return info with products"', /return info with products?/i);

    await setExportDates(modal, startISO, endISO);

    const submit = await waitFor(
      () => {
        const exact = (el) =>
          isVisible(el) &&
          /^Export$/i.test(squash(el.textContent)) &&
          !Array.from(el.children).some((c) => /^Export$/i.test(squash(c.textContent)));
        const all = Array.from(modal.querySelectorAll('button, a, [role="button"], span, div'));
        return all.find((el) => exact(el) && /^(BUTTON|A)$/.test(el.tagName)) || all.find(exact);
      },
      { label: 'the Export link in the dialog' }
    );
    const startUrl = location.href;
    const notices = new Map();
    fullClick(submit);

    // Export is an AJAX call (seen live 22 Dec 2026: GET .../exportMarketplaceOrderReturn).
    // Leaving the page at once could abort it, so wait for the dialog to close
    // (or the URL to change) and a beat more, noting every notice on the way.
    const settled = await settleAfterExport(modal, startUrl, { onTick: () => noteNotices(notices) });
    noteNotices(notices);
    const said = Array.from(notices.values());
    // "No record found!" (a 422 from SiteGiant): no file is made, so there is nothing to wait for.
    const empty = said.some((n) => /No record found/i.test(n.text));
    const refused = said.find((n) => n.error && !/No record found/i.test(n.text));
    if (refused) throw new Error(`SiteGiant refused the export: "${refused.text}". Nothing was exported.`);
    if (!settled && !empty) {
      throw new Error(`SiteGiant's "${menuName}" dialog stayed open after Export, and SiteGiant said nothing. Nothing was exported.`);
    }
    return { ok: true, settled, empty, notices: said.map((n) => n.text) };
  }

  /**
   * SiteGiant's pop-up notices ("No record found!" sits in a red
   * `.notification-error` for about five seconds). Read while waiting, not
   * after: by the time a wait ends the notice can be gone.
   */
  function noteNotices(into) {
    for (const el of document.querySelectorAll('.notification, .ant-message-notice, .ant-notification-notice, [role="alert"]')) {
      const text = squash(el.textContent);
      if (!text || into.has(text)) continue;
      const cls = String(el.className || '');
      into.set(text, { text: text.slice(0, 200), error: /error|fail/i.test(cls) || /^error\b/i.test(text) });
    }
  }

  /**
   * Whether the export dialog is still on screen.
   *
   * `waitForModal` returns `.ant-modal-root`, and a closed dialog leaves that
   * root in the page at full width and zero height (seen live 22 Dec 2026), which
   * isVisible() counts as visible. Only the `.ant-modal-wrap` inside it is
   * hidden. Reading the root made every close look like "still open", so the
   * "No record found!" notice had gone before anyone looked for it.
   */
  function dialogShown(modal) {
    if (!modal || modal.isConnected === false) return false;
    const wrap =
      typeof modal.matches === 'function' && modal.matches('.ant-modal-wrap')
        ? modal
        : typeof modal.querySelector === 'function'
          ? modal.querySelector('.ant-modal-wrap')
          : null;
    return isVisible(wrap || modal);
  }

  /**
   * Waits (up to `timeout` ms) for the export dialog to close or the address to
   * change, then `after` ms more so the request has left the page. Resolves with
   * 'closed', 'navigated', or null when neither happened in time. `onTick` runs
   * on every look, so notices that come and go are still seen.
   */
  async function settleAfterExport(modal, startUrl, { timeout = 10000, after = 1500, onTick = () => {} } = {}) {
    let how = null;
    try {
      how = await waitFor(
        () => {
          onTick();
          return location.href !== startUrl ? 'navigated' : !dialogShown(modal) ? 'closed' : null;
        },
        { timeout, interval: 200, label: 'the export dialog to close' }
      );
    } catch (_) {
      return null;
    }
    for (let waited = 0; waited < after; waited += 250) {
      onTick();
      await sleep(250);
    }
    return how;
  }

  /**
   * The rows of an export list, newest first: SiteGiant's own row number, its
   * status, and the file name once there is a link. A Pending row has a number
   * but no link, so this sees an export that has started but not finished,
   * which the link readers above cannot.
   */
  async function exportList() {
    const read = () =>
      Array.from(document.querySelectorAll('tbody tr'))
        .map((tr) => {
          const cells = Array.from(tr.children);
          const no = Number(squash(cells[0] && cells[0].textContent));
          if (!Number.isInteger(no) || no <= 0) return null;
          const link = Array.from(tr.querySelectorAll('a[href]')).find((a) => a.href.includes(CDN));
          return {
            no,
            status: squash(cells[3] && cells[3].textContent),
            name: link ? basename(link.href) : '',
          };
        })
        .filter(Boolean);
    try {
      await waitFor(() => read().length > 0, { timeout: 5000, interval: 200, label: 'the export list' });
    } catch (_) {
      /* genuinely empty */
    }
    const rows = read();
    return { rows, top: rows.reduce((max, r) => Math.max(max, r.no), 0) };
  }
  // Lets tools/test-returns-export.js exercise the wait on its own. Absent in
  // the browser: only that test's sandbox sets the flag.
  if (window.__sgDlWantsTestHook) window.__sgDlTest = { settleAfterExport, dialogShown, noteNotices };

  /* ------------------------------------------------------------------ *
   * Batch Edit — the stock & cost export.
   *
   * Reached by navigating straight to /items/batch-edit. The Bulk Tools menu
   * on /items opens on hover only, but going direct skips it entirely.
   * ------------------------------------------------------------------ */
  async function batchGenerate() {
    const infoType = await waitFor(
      () => document.querySelector('input[type=radio][value="basic_info"]'),
      { label: 'the Basic Info option' }
    );
    if (!infoType.checked) {
      fullClick(infoType.closest('label') || infoType);
      await sleep(200);
    }

    const filterAll = document.querySelector('input[type=radio][value="all"]');
    if (filterAll && !filterAll.checked) {
      fullClick(filterAll.closest('label') || filterAll);
      await sleep(200);
    }

    const generate = await waitFor(
      () =>
        Array.from(document.querySelectorAll('button'))
          .filter(isVisible)
          .find((b) => /^Generate$/i.test(squash(b.textContent))),
      { label: 'the Generate button' }
    );

    fullClick(generate);
    return { ok: true };
  }

  /** The Exported List has its own Refresh button — cheaper than a reload. */
  async function batchRefresh() {
    const btn = Array.from(document.querySelectorAll('button'))
      .filter(isVisible)
      .find((b) => /^Refresh$/i.test(squash(b.textContent)));
    if (btn) {
      fullClick(btn);
      await sleep(600);
    }
    return { ok: true, refreshed: Boolean(btn) };
  }

  /* ------------------------------------------------------------------ *
   * Message plumbing.
   * ------------------------------------------------------------------ */
  async function handle(msg) {
    switch (msg.type) {
      case 'ping':
        return { ok: true, url: location.href };
      case 'checkLogin':
        return checkLogin();
      case 'ordersQueue':
        return { rows: await ordersQueue(), pending: pendingCount() };
      case 'returnsQueue':
        return { rows: await returnsQueue(), pending: pendingCount() };
      case 'returnsSubmit':
        return returnsSubmit(msg);
      case 'failedQueue':
        return { rows: await failedQueue(), pending: pendingCount() };
      case 'failedSubmit':
        return failedSubmit(msg);
      case 'exportList':
        return exportList();
      case 'returnsSync':
        return returnsSync();
      case 'batchQueue':
        return { rows: await batchQueue(), pending: pendingCount() };
      case 'ordersSubmit':
        return ordersSubmit(msg);
      case 'batchGenerate':
        return batchGenerate();
      case 'batchRefresh':
        return batchRefresh();
      case 'startHeartbeat':
        startHeartbeat();
        return { ok: true };
      case 'stopHeartbeat':
        stopHeartbeat();
        return { ok: true };
      default:
        return { error: `Unknown command: ${msg.type}` };
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    handle(msg)
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ error: err?.message || String(err) }));
    return true; // keep the channel open for the async reply
  });

  startHeartbeat();
})();
