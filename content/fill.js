// TTD Quick Fill — content script.
// Runs only on the two official TTD booking sites. It reads the saved pilgrims
// from extension storage (or receives them from the popup), writes them into
// the booking form the way a user typing would, and reports back exactly which
// fields were verified. It never presses Continue, Pay or Submit.
//
// Field names below are facts about the TTD web forms as served in 2026; they
// are the only knowledge of the site this file depends on.
(() => {
  "use strict";
  const ext = globalThis.browser ?? globalThis.chrome;
  const HOST_MAIN = "ttdevasthanams.ap.gov.in";

  // ---------------------------------------------------------------- forms --
  // Special Entry Darshan (SED) and Sri PAT (SPAT) share one "pilgrim details" page.
  const PILGRIM_PATHS = ["/pilgrim-details", "/spat/pilgrim-details"];
  const ROW = { name: "fname", age: "age", gender: "gender", idType: "photoIdType", idNumber: "idProofNumber" };
  const GENERAL = { email: "emailId", city: "city", state: "state", country: "country", pincode: "pincode" };
  // 0.4.1: Vaikunta Dwara Darshanam Electronic DIP (/seva-dip/seva-dip-form): same field component, its own field names.
  const ROWS_DEFAULT = ROW, GENERAL_DEFAULT = GENERAL;
  const ROW_DIP = { name: "name", age: "age", gender: "gender", idType: "idType", idNumber: "idNumber" };
  const GENERAL_DIP = { email: "pilgrimEmail", country: "pilgrimCountry", state: "pilgrimState", city: "pilgrimCity", pincode: "pilgrimPincode" };
  // Srivani Trust donation darshan: numbered fields per person (fName1, age1, ... on the live
  // site; the index is read from the page rather than assumed), native <select>s.
  const SRIVANI = (i) => ({ name: `fName${i}`, age: `age${i}`, gender: `gender${i}`, idType: `proofS${i}`, idNumber: `proofId${i}` });
  const srivaniRows = () => [...document.querySelectorAll('input[name^="fName"]')]
    .map((el) => el.name.match(/^fName(\d+)$/)?.[1]).filter(Boolean).sort((a, b) => a - b);

  function pageKind() {
    if (location.hostname === HOST_MAIN && PILGRIM_PATHS.includes(location.pathname)) return "pilgrim-details";
    if (location.hostname === HOST_MAIN && /\/slot-booking$/.test(location.pathname) && byName(ROW.name).length) return "pilgrim-details";   // 0.3.1: Arjitha seva (/arjitha-seva/slot-booking?section=pilgrim-details) reuses the same form
    if (location.hostname === HOST_MAIN && /^\/seva-dip\/seva-dip-form/.test(location.pathname) && byName(ROW_DIP.name).length) return "seva-dip";   // 0.4.1
    if (srivaniRows().length) return "srivani";
    if (globalThis.__ttdqfGeneric?.detect()) return "generic";   // 0.3.0: label-matched forms (content/generic.js)
    return null;
  }

  // ------------------------------------------------------------------ dom --
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const visible = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const enabled = (el) => !!el && !el.disabled && !el.readOnly && !el.closest("[inert]");
  const byName = (name) => [...document.querySelectorAll(`input[name="${name}"], select[name="${name}"]`)].filter(visible);

  async function waitFor(fn, timeoutMs = 2000, stepMs = 50) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() >= end) return null;
      await sleep(stepMs);
    }
  }

  // A click as the page would receive it from a user: pointer + mouse events at the element's centre.
  function click(el) {
    el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    const r = el.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, pointerId: 1, pointerType: "mouse", isPrimary: true };
    el.dispatchEvent(new PointerEvent("pointerdown", { ...init, buttons: 1 }));
    el.dispatchEvent(new MouseEvent("mousedown", { ...init, buttons: 1 }));
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    el.dispatchEvent(new PointerEvent("pointerup", init));
    el.dispatchEvent(new MouseEvent("mouseup", init));
    el.dispatchEvent(new MouseEvent("click", { ...init, detail: 1 }));
  }

  // Sets a value so that React (and plain pages) notice it: prefer the browser's own
  // editing command, fall back to the prototype setter plus an input event.
  async function setValue(el, value) {
    el.focus({ preventScroll: true });
    try {
      el.setSelectionRange?.(0, el.value.length);
    } catch { /* type=number and friends refuse selection ranges */ }
    // 0.3.2: the site's new field component ignores untrusted events (an untrusted change reverts the field, and the
    // value it shows settles only after React has re-rendered). On a React-managed field: type through the browser's
    // editing command (a trusted change), fall back to the page's own React onChange (content/react-bridge.js), never
    // send a synthetic input/change event, wait for the value to settle, then blur (the page validates on blur).
    if (globalThis.__ttdqfReact?.has(el)) {
      try { document.execCommand("insertText", false, value); } catch { /* not supported here */ }
      const settled = async () => (await waitFor(() => el.value === value, 400)) || (globalThis.__ttdqfReact.setText(el, value), await waitFor(() => el.value === value, 400));
      await settled();
      el.blur();
      if (!(await settled())) return;
      el.focus({ preventScroll: true }); el.blur();   // the blur validator runs again on the settled value
      return;
    }
    let done = false;
    try {
      done = document.execCommand("insertText", false, value) && el.value === value;
    } catch { /* not supported here */ }
    if (!done) {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: value }));
    }
    // 0.3.2: the site's new field component ignores untrusted events: it reverts the field to its last known value on
    // an untrusted change, and it learns the new value only after React has flushed. So on a React-managed field: hand
    // the value to the page's own onChange (content/react-bridge.js), send no synthetic change event, give React a
    // moment, and only then blur (the page validates on blur). Other fields keep the old sequence unchanged.
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.blur();
  }

  function setSelect(select, wanted) {
    const target = wanted.toLowerCase();
    const option = [...select.options].find((o) => o.textContent.trim().toLowerCase() === target)
      || [...select.options].find((o) => o.textContent.trim().toLowerCase().includes(target) || o.value.toLowerCase().includes(target));
    if (!option) return false;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, option.value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return select.value === option.value;
  }

  // The SED/SPAT page uses combo-box inputs whose choices appear as list items after a click.
  async function chooseCombo(input, wanted) {
    if (input.value.trim() === wanted) return true;
    click(input);
    const findOption = () => {
      const scope = input.closest("form") || document;
      return [...scope.querySelectorAll('li[role="option"], li')].filter(visible).find((li) => li.textContent.trim() === wanted);
    };
    let option = await waitFor(findOption, 300);
    // 0.3.2: the new field component opens only on a trusted click; ask its React onClick instead (content/react-bridge.js)
    if (!option && globalThis.__ttdqfReact?.click(input)) option = await waitFor(findOption, 2500);
    if (!option) return false;
    click(option);
    await waitFor(() => input.value.trim() === wanted, 300);
    if (input.value.trim() !== wanted && globalThis.__ttdqfReact?.click(option)) await waitFor(() => input.value.trim() === wanted, 1500);   // 0.3.2: gated option
    if (input.value.trim() !== wanted) return false;
    input.blur();
    return true;
  }

  // Validation marker TTD renders next to a rejected field.
  const hasError = (el) => !!el.closest("div")?.parentElement?.querySelector('img[src*="erroricon"], [aria-invalid="true"]');

  // -------------------------------------------------------------- filling --
  async function fillText(el, value, label, report) {
    if (!enabled(el)) { report.warnings.push(`${label}: field is disabled, left as is.`); return false; }
    if (el.value.trim()) {
      if (el.value.trim() === value) return true;
      report.warnings.push(`${label}: already had a value, left as is.`);
      return false;
    }
    await setValue(el, value);
    await sleep(60);
    if (el.value.trim() !== value) { report.warnings.push(`${label}: the page did not accept the value.`); return false; }
    if (hasError(el)) report.warnings.push(`${label}: the page shows a validation error.`);
    return true;
  }

  async function fillPilgrimDetails(pilgrims, contact, report, ROW_ = ROW, GENERAL_ = GENERAL) {
    const ROW = ROW_, GENERAL = GENERAL_;   // 0.4.1: the e-DIP form passes its own field names
    const persons = ROW !== ROWS_DEFAULT && byName("noofperson")[0];   // 0.4.1: e-DIP shows one row until "Number of Persons" is chosen
    if (persons && pilgrims.length > byName(ROW.name).length) {
      // up to 4 on the Vaikunta Dwara e-DIP (special darshan); other e-DIPs usually allow 2: take the largest the list offers
      for (let n = Math.min(pilgrims.length, 4); n >= 2; n--) {
        if (await chooseCombo(persons, String(n).padStart(2, "0"))) { await waitFor(() => byName(ROW.name).length >= n, 2000); break; }
      }
    }
    const names = byName(ROW.name);
    if (!names.length) throw new Error("No pilgrim rows found on this page.");
    const rows = names.map((_, i) => Object.fromEntries(Object.entries(ROW).map(([k, n]) => [k, byName(n)[i]])));
    const emptyRows = rows.filter((r) => Object.values(r).every((el) => el && !el.value.trim()));
    if (!emptyRows.length) throw new Error("Every pilgrim row already has details. Clear a row to fill it.");
    if (emptyRows.length < pilgrims.length) report.warnings.push(`Only ${emptyRows.length} empty row(s); ${pilgrims.length - emptyRows.length} pilgrim(s) not filled.`);

    for (let i = 0; i < Math.min(pilgrims.length, emptyRows.length); i++) {
      const p = pilgrims[i], row = emptyRows[i], who = p.name;
      let ok = await fillText(row.name, p.name, `${who} · name`, report);
      ok = (await fillText(row.age, p.age, `${who} · age`, report)) && ok;
      if (!(await chooseCombo(row.gender, p.gender))) { report.warnings.push(`${who} · gender: choose it manually.`); ok = false; }
      // The ID-type list is enabled only after the age is accepted; wait for it.
      await waitFor(() => enabled(row.idType) || (row.idType?.readOnly && !row.idType.disabled), 1500);   // 0.3.2: the new combo input is readOnly by design
      if (!(await chooseCombo(row.idType, p.idType))) { report.warnings.push(`${who} · ID type: choose it manually.`); ok = false; }
      await waitFor(() => enabled(row.idNumber), 1500);
      ok = (await fillText(row.idNumber, p.idNumber, `${who} · ID number`, report)) && ok;
      if (ok) report.filled.push(who);
    }

    // General details (one set per booking) — only empty, editable fields and only saved values.
    for (const [key, name] of Object.entries(GENERAL)) {
      const value = contact?.[key];
      const el = byName(name)[0];
      if (!value || !el || el.value.trim()) continue;
      if (GENERAL !== GENERAL_DEFAULT && el.readOnly && !el.disabled) {   // 0.4.1: e-DIP country is a dropdown; the state/city wait for it
        if (!(await chooseCombo(el, value))) report.warnings.push(`General · ${key}: choose it manually.`);
        await sleep(300);
        continue;
      }
      if (!enabled(el)) continue;
      await fillText(el, value, `General · ${key}`, report);
    }
  }

  async function fillSrivani(pilgrims, report) {
    const rows = srivaniRows();
    for (let i = 0; i < pilgrims.length; i++) {
      const p = pilgrims[i], who = p.name;
      if (!rows[i]) { report.warnings.push(`${who}: no row ${i + 1} on this page (choose the number of persons first).`); continue; }
      const f = SRIVANI(rows[i]);
      const nameEl = byName(f.name)[0];
      if (!nameEl) { report.warnings.push(`${who}: no row ${i + 1} on this page.`); continue; }
      let ok = await fillText(nameEl, p.name, `${who} · name`, report);
      const ageEl = byName(f.age)[0];
      if (ageEl) ok = (await fillText(ageEl, p.age, `${who} · age`, report)) && ok;
      await sleep(300); // the page enables the ID-type list after age
      const genderEl = byName(f.gender)[0];
      if (genderEl && !setSelect(genderEl, p.gender)) { report.warnings.push(`${who} · gender: choose it manually.`); ok = false; }
      const typeEl = byName(f.idType)[0];
      if (typeEl) {
        await waitFor(() => typeEl.options.length > 1, 2000);
        if (!setSelect(typeEl, p.idType === "Passport" ? "passport" : "aadha")) { report.warnings.push(`${who} · ID type: choose it manually.`); ok = false; }
        await sleep(200);
      }
      const idEl = byName(f.idNumber)[0];
      if (idEl) ok = (await fillText(idEl, p.idNumber, `${who} · ID number`, report)) && ok;
      if (ok) report.filled.push(who);
    }
  }

  let busy = false;
  async function fill(pilgrims, contact) {
    if (busy) return { ok: false, error: "A fill is already running." };
    const kind = pageKind();
    if (!kind) return { ok: false, error: "Open a TTD pilgrim-details or Srivani booking form first." };
    if (!Array.isArray(pilgrims) || !pilgrims.length) return { ok: false, error: "No pilgrims selected. Open the extension and tick at least one." };
    const report = { ok: true, page: kind, filled: [], warnings: [] };
    busy = true;
    setStatus("Filling… do not type until it finishes.", "busy");
    try {
      if (kind === "pilgrim-details") await fillPilgrimDetails(pilgrims, contact, report);
      else if (kind === "seva-dip") await fillPilgrimDetails(pilgrims, contact, report, ROW_DIP, GENERAL_DIP);   // 0.4.1
      else if (kind === "generic") await globalThis.__ttdqfGeneric.fill(pilgrims, report, { fillText, chooseCombo, setSelect, waitFor, sleep, enabled });
      else await fillSrivani(pilgrims, report);
    } catch (err) {
      report.ok = false;
      report.error = err?.message || String(err);
    } finally {
      busy = false;
    }
    const summary = report.ok
      ? `Filled ${report.filled.length} of ${pilgrims.length}. ${report.warnings.length ? report.warnings.join(" ") : "Review the form, then continue yourself."}`
      : report.error;
    setStatus(summary, report.ok ? (report.warnings.length ? "warn" : "ok") : "error");
    return report;
  }

  // ------------------------------------------------------------ messaging --
  ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || sender.id !== ext.runtime.id) return undefined;
    if (message.type === "STATUS") {
      sendResponse({ page: pageKind(), rows: byName(pageKind() === "seva-dip" ? ROW_DIP.name : ROW.name).length });
      return undefined;
    }
    if (message.type === "FILL") {
      fill(message.pilgrims, message.contact).then(sendResponse);
      return true;
    }
    return undefined;
  });

  // -------------------------------------------------------------- on-page --
  let statusEl = null;
  function setStatus(text, state) {
    if (!statusEl) {
      statusEl = document.createElement("div");
      statusEl.id = "ttdqf-status";
      statusEl.setAttribute("role", "status");
      document.body.appendChild(statusEl);
    }
    statusEl.textContent = text;
    statusEl.dataset.state = state;
    statusEl.hidden = false;
    clearTimeout(statusEl._timer);
    if (state !== "busy") statusEl._timer = setTimeout(() => { statusEl.hidden = true; }, 12000);
  }

  function mountButton() {
    if (document.getElementById("ttdqf-fab") || !pageKind()) return;
    const btn = document.createElement("button");
    btn.id = "ttdqf-fab";
    btn.type = "button";
    btn.textContent = "Fill pilgrims";
    btn.title = "TTD Quick Fill: fill the saved, selected pilgrims into this form";
    btn.addEventListener("click", async (e) => {
      if (!e.isTrusted || busy) return;
      try {
        // The background script reads storage (and decrypts, if a passphrase is set); the key never reaches this page.
        const { locked, pilgrims, contact } = await ext.runtime.sendMessage({ type: "READ" });
        if (locked) { setStatus("Locked. Open TTD Quick Fill from the toolbar, enter your passphrase, then try again.", "warn"); return; }
        const { profiles, active } = await globalThis.TTDQF.profiles.list(ext);     // 0.4.0: the profile chosen beside the button, else the ticks
        const chosen = globalThis.TTDQF.profiles.choose(pilgrims, profiles, active);
        if (chosen.profile && !chosen.pilgrims.length) { setStatus(`Profile "${chosen.profile.name}" has no saved pilgrims left.`, "warn"); return; }
        await fill(chosen.pilgrims, contact);
      } catch (err) {
        setStatus(/invalidated/i.test(err?.message) ? "Extension was updated — reload this page." : (err?.message || "Fill failed."), "error");
      }
    });
    document.body.appendChild(btn);
    mountProfileSelect();
  }

  // 0.4.0: a profile picker beside the button, shown only when profiles exist (shared/profiles.js).
  async function mountProfileSelect() {
    const { profiles, active } = await globalThis.TTDQF.profiles.list(ext);
    document.getElementById("ttdqf-profile")?.remove();
    if (!profiles.length || !document.getElementById("ttdqf-fab")) return;
    const sel = document.createElement("select");
    sel.id = "ttdqf-profile";
    sel.title = "TTD Quick Fill: which saved group to fill";
    const opt = (value, text) => { const o = document.createElement("option"); o.value = value; o.textContent = text; return o; };
    sel.append(opt("", "Ticked pilgrims"), ...profiles.map((p) => opt(p.id, `${p.name} (${p.pilgrimIds.length})`)));
    sel.value = profiles.some((p) => p.id === active) ? active : "";
    sel.addEventListener("change", () => globalThis.TTDQF.profiles.setActive(ext, sel.value));
    document.body.appendChild(sel);
  }

  // The TTD site is a single-page app: watch for route changes.
  let lastPath = null;
  const observer = new MutationObserver(() => {
    if (location.pathname !== lastPath) { lastPath = location.pathname; document.getElementById("ttdqf-fab")?.remove(); document.getElementById("ttdqf-profile")?.remove(); }
    mountButton();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  mountButton();
})();
